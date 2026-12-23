import type { PlanLimitReading, PlanLimitWindow } from "@zli-v2/contracts";
import { describe, expect, it, vi } from "vitest";

import {
  detailWindows,
  formatPercent,
  formatResetClock,
  formatResetIn,
  isOldReading,
  limitKey,
  limitProviders,
  nextPollDelay,
  readPlanLimits,
  reloadPlanLimits,
  resetText,
  showsReading,
  visibleWindows,
  windowLabel,
  windowName,
} from "./limits.js";

const now = Date.parse("2026-01-10T12:00:00.000Z");
const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();

const usage = (
  durationMinutes: number,
  usedPercent: number,
  extra: Partial<PlanLimitWindow> = {},
): PlanLimitWindow => ({
  durationMinutes,
  usedPercent,
  ...extra,
});

// Intl puts a narrow no-break space before AM and PM.
const plain = (text: string | undefined) => text?.replace(/\u202f/gu, " ");

describe("visibleWindows", () => {
  it("shows every whole-plan window, shortest first", () => {
    const windows = visibleWindows({ windows: [usage(10_080, 12), usage(300, 34)] });
    expect(windows.map(windowLabel)).toEqual(["5h", "Week"]);
  });

  it("shows one circle for a weekly-only plan, not an empty 5-hour one", () => {
    expect(visibleWindows({ windows: [usage(10_080, 31)] }).map(windowLabel)).toEqual(["Week"]);
  });

  it("adds a model limit only when it is the one that will stop the agent", () => {
    const quiet = { windows: [usage(300, 10), usage(10_080, 50), usage(10_080, 20, { scope: "Sonnet" })] };
    expect(visibleWindows(quiet).map(windowLabel)).toEqual(["5h", "Week"]);
    const tight = { windows: [usage(300, 10), usage(10_080, 50), usage(10_080, 70, { scope: "Fable" })] };
    expect(visibleWindows(tight).map(windowLabel)).toEqual(["5h", "Week", "Fable"]);
    const nearlyFull = { windows: [usage(10_080, 95), usage(10_080, 85, { scope: "Opus" })] };
    expect(visibleWindows(nearlyFull).map(windowLabel)).toEqual(["Week", "Opus"]);
  });

  it("shows a paid monthly cap only when the plan has no windows of its own", () => {
    const spend = usage(43_200, 40, { kind: "spend" });
    expect(visibleWindows({ windows: [usage(300, 1), spend] }).map(windowLabel)).toEqual(["5h"]);
    expect(visibleWindows({ windows: [spend] }).map(windowLabel)).toEqual(["Extra"]);
  });

  it("shows every model limit when the plan is limited only per model, as Gemini is", () => {
    const windows = [
      { scope: "2.5 Flash", usedPercent: 0 },
      { scope: "2.5 Pro", usedPercent: 58 },
    ];
    expect(visibleWindows({ windows }).map(windowLabel)).toEqual(["2.5 Pro", "2.5 Flash"]);
    expect(windowName({ scope: "2.5 Pro", usedPercent: 58 })).toBe("2.5 Pro");
  });

  it("shows a Cursor pool next to the month when the pool is fuller", () => {
    const windows = [
      usage(43_200, 44),
      usage(43_200, 71, { scope: "API models" }),
      usage(43_200, 20, { scope: "Auto models" }),
    ];
    expect(visibleWindows({ windows }).map(windowLabel)).toEqual(["Month", "API models"]);
  });

  it("caps a row at three circles", () => {
    const windows = [
      usage(300, 90),
      usage(10_080, 81),
      usage(10_080, 99, { scope: "Fable" }),
      usage(10_080, 95, { scope: "Opus" }),
    ];
    expect(visibleWindows({ windows }).map(windowLabel)).toEqual(["5h", "Week", "Fable"]);
  });

  describe("Droid Core", () => {
    const core = (durationMinutes: number, usedPercent: number) =>
      usage(durationMinutes, usedPercent, { kind: "fallback", scope: "Droid Core" });

    it("stays out of the row while standard usage lasts", () => {
      const windows = [usage(300, 20), usage(10_080, 40), usage(43_200, 60), core(300, 0), core(43_200, 50)];
      expect(visibleWindows({ windows }).map(windowLabel)).toEqual(["5h", "Week", "Month"]);
    });

    it("shows next to the standard window that ran out, since Droid now runs on it", () => {
      const windows = [usage(300, 20), usage(10_080, 100), usage(43_200, 70), core(300, 5), core(43_200, 30)];
      const shown = visibleWindows({ windows });
      expect(shown.map(windowLabel)).toEqual(["Week", "Droid Core Month"]);
      expect(shown.map(windowName)).toEqual(["weekly", "Droid Core monthly"]);
    });

    it("takes the last circle when it is nearly full itself", () => {
      const windows = [usage(300, 20), usage(10_080, 40), usage(43_200, 60), core(43_200, 85)];
      expect(visibleWindows({ windows }).map(windowLabel)).toEqual(["5h", "Week", "Droid Core Month"]);
    });

    it("lists every standard and Droid Core window on the card and in Settings", () => {
      const windows = [
        usage(300, 72),
        usage(10_080, 66),
        usage(43_200, 74),
        core(300, 0),
        core(10_080, 26),
        core(43_200, 95),
      ];
      expect(detailWindows({ windows }).map(windowLabel)).toEqual([
        "5h",
        "Week",
        "Month",
        "Droid Core 5h",
        "Droid Core Week",
        "Droid Core Month",
      ]);
    });
  });
});

describe("windowLabel and windowName", () => {
  it("names windows by length, never by slot", () => {
    expect([300, 1_440, 10_080, 43_200, 44_640, 120, 4_320].map((minutes) => windowLabel(usage(minutes, 0)))).toEqual([
      "5h",
      "Day",
      "Week",
      "Month",
      "Month",
      "2h",
      "3d",
    ]);
    expect(windowLabel({ usedPercent: 1 })).toBe("Limit");
    expect(windowName(usage(300, 0))).toBe("5-hour");
    expect(windowName(usage(10_080, 0, { scope: "Fable" }))).toBe("Fable weekly");
    expect(windowName(usage(43_200, 0, { kind: "spend" }))).toBe("extra usage");
  });
});

describe("showsReading", () => {
  const reading = (extra: Partial<PlanLimitReading>): PlanLimitReading => ({
    provider: "codex",
    accountId: "usual",
    state: "ok",
    windows: [usage(300, 1)],
    ...extra,
  });

  it("hides logins with no plan limits and a usual login whose limits were never read", () => {
    expect(showsReading(reading({}))).toBe(true);
    expect(showsReading(reading({ state: "unavailable", windows: [] }))).toBe(false);
    expect(showsReading(reading({ windows: [] }))).toBe(false);
    expect(showsReading(reading({ state: "signed-out", windows: [] }))).toBe(false);
    expect(showsReading(reading({ state: "expired", windows: [] }))).toBe(false);
    expect(showsReading(reading({ state: "error", windows: [] }))).toBe(false);
    expect(showsReading(reading({ state: "error" }))).toBe(true);
    expect(showsReading(reading({ state: "signed-out", accountId: "work", windows: [] }))).toBe(false);
    expect(showsReading(reading({ state: "expired", accountId: "work", windows: [] }))).toBe(false);
    expect(showsReading(reading({ state: "error", accountId: "work", windows: [] }))).toBe(true);
  });

  it("lists each agent with a login on the card once, in a fixed order", () => {
    expect(
      limitProviders([
        reading({ provider: "gemini" }),
        reading({ provider: "codex", state: "error", windows: [] }),
        reading({ provider: "claude-code", accountId: "work", state: "expired", windows: [] }),
        reading({ provider: "claude-code" }),
      ]),
    ).toEqual(["claude-code", "gemini"]);
  });
});

describe("resetText", () => {
  it("always says something about the reset, without making one up", () => {
    const timed = resetText(usage(300, 34, { resetsAt: at(130) }), now, "UTC");
    expect(timed.text).toBe("Resets in 2h 10m");
    expect(plain(timed.clock)).toBe("2:10 PM");
    expect(resetText(usage(300, 0), now).text).toBe("Starts when used");
    expect(resetText(usage(300, 20), now).text).toBe("Reset time unknown");
    expect(resetText(usage(43_200, 20, { kind: "spend" }), now).text).toBe("Resets monthly");
    expect(resetText(usage(300, 90, { resetsAt: at(-1) }), now)).toEqual({ text: "Reset, checking", passed: true });
  });
});

describe("formatResetClock", () => {
  it("gives the time within a day, the weekday this week, and the date later", () => {
    expect(plain(formatResetClock(at(47), now, "UTC"))).toBe("12:47 PM");
    expect(plain(formatResetClock(at(23 * 60), now, "UTC"))).toBe("11:00 AM");
    expect(plain(formatResetClock(at(3 * 1_440 - 180), now, "UTC"))).toBe("Tue 9:00 AM");
    expect(plain(formatResetClock(at(20 * 1_440), now, "UTC"))).toBe("Jan 30");
    expect(plain(formatResetClock("later", now, "UTC"))).toBeUndefined();
  });
});
describe("formatPercent", () => {
  it("never rounds up to a spent window", () => {
    expect(formatPercent(0)).toBe("0%");
    expect(formatPercent(33.6)).toBe("34%");
    expect(formatPercent(99.7)).toBe("99%");
    expect(formatPercent(100)).toBe("100%");
  });
});

describe("formatResetIn", () => {
  it("counts down from the real reset time only", () => {
    expect(formatResetIn(undefined, now)).toBeUndefined();
    expect(formatResetIn("soon", now)).toBeUndefined();
    expect(formatResetIn(at(-5), now)).toBe("under a minute");
    expect(formatResetIn(at(47), now)).toBe("47m");
    expect(formatResetIn(at(192), now)).toBe("3h 12m");
    expect(formatResetIn(at(120), now)).toBe("2h");
    expect(formatResetIn(at(52 * 60), now)).toBe("2d 4h");
    expect(formatResetIn(at(3 * 1_440), now)).toBe("3d");
  });
});

describe("limitKey", () => {
  it("treats a missing account as the usual login", () => {
    expect(limitKey("codex", undefined)).toBe("codex:usual");
    expect(limitKey("codex", "work")).toBe("codex:work");
  });
});

describe("readPlanLimits", () => {
  const readings = [{ provider: "codex", accountId: "usual", state: "ok", windows: [] }];

  it("asks the runtime and checks the answer", async () => {
    const sent: unknown[] = [];
    const result = await readPlanLimits(async (request) => {
      sent.push(request);
      return { commandId: "c", accepted: true, result: { readings } } as never;
    }, true);
    expect(result).toEqual(readings);
    expect(sent[0]).toMatchObject({ command: { type: "limits.read", refresh: true } });
  });

  it("treats a runtime without limits as having none", async () => {
    const result = await readPlanLimits(
      async () =>
        ({
          commandId: "c",
          accepted: false,
          error: { code: "unavailable", message: "No", retryable: false },
        }) as never,
    );
    expect(result).toEqual([]);
  });

  it("rejects an unexpected answer", async () => {
    await expect(
      readPlanLimits(async () => ({ commandId: "c", accepted: true, result: { nope: 1 } }) as never),
    ).rejects.toThrow("unexpected");
  });
});

describe("nextPollDelay", () => {
  it("polls expired readings at 60 s and aligns near-term resets with the server 60 s floor", () => {
    expect(
      nextPollDelay(
        {
          ok: true,
          pending: false,
          readings: [{ provider: "codex", accountId: "usual", state: "expired", windows: [] }],
        },
        0,
        now,
      ),
    ).toBe(60_000);

    // Window resets in 10 s while checked just now: wait for the 60 s server floor instead of polling at 25 s.
    expect(
      nextPollDelay(
        {
          ok: true,
          pending: false,
          readings: [
            {
              provider: "codex",
              accountId: "usual",
              state: "ok",
              checkedAt: new Date(now).toISOString(),
              windows: [usage(300, 90, { resetsAt: new Date(now + 10_000).toISOString() })],
            },
          ],
        },
        0,
        now,
      ),
    ).toBe(60_000);

    // A window whose reset passed beyond the 15 s grace waits out the server's 60 s floor
    // instead of pinning the client at the 15 s error retry.
    expect(
      nextPollDelay(
        {
          ok: true,
          pending: false,
          readings: [
            {
              provider: "codex",
              accountId: "usual",
              state: "ok",
              checkedAt: new Date(now - 90_000).toISOString(),
              windows: [usage(300, 90, { resetsAt: new Date(now - 20_000).toISOString() })],
            },
          ],
        },
        0,
        now,
      ),
    ).toBe(60_000);

    // Within the grace, one poll at the 15 s error retry catches the fresh reading the server
    // schedules just after a reset.
    expect(
      nextPollDelay(
        {
          ok: true,
          pending: false,
          readings: [
            {
              provider: "codex",
              accountId: "usual",
              state: "ok",
              checkedAt: new Date(now - 90_000).toISOString(),
              windows: [usage(300, 90, { resetsAt: new Date(now - 5_000).toISOString() })],
            },
          ],
        },
        0,
        now,
      ),
    ).toBe(15_000);
  });
});

describe("reloadPlanLimits", () => {
  it("follows up on pending results itself when no scheduler is mounted", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const readings: PlanLimitReading[] = [{ provider: "codex", accountId: "usual", state: "ok", windows: [] }];
      const dispatch = vi.fn(async (request: { commandId: string; command: { refresh?: boolean } }) => {
        calls += 1;
        return calls === 1
          ? { commandId: request.commandId, accepted: true, result: { readings, pending: true } }
          : { commandId: request.commandId, accepted: true, result: { readings } };
      });
      const reload = reloadPlanLimits(dispatch as never);
      await vi.advanceTimersByTimeAsync(2_000);
      await reload;
      expect(calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("isOldReading", () => {
  it("does not call a reading current after its last check failed or once nobody has checked for a while", () => {
    const now = Date.parse("2026-03-02T10:00:00.000Z");
    const reading = (state: "ok" | "error", minutes: number) => ({
      provider: "codex" as const,
      accountId: "usual",
      state,
      windows: [],
      checkedAt: new Date(now - minutes * 60_000).toISOString(),
    });
    expect(isOldReading(reading("ok", 6), now)).toBe(false);
    expect(isOldReading(reading("ok", 12), now)).toBe(true);
    expect(isOldReading(reading("error", 0), now)).toBe(true);
  });
});

describe("formatResetClock formatters", () => {
  it("does not make new formatters for every update", () => {
    const now = Date.parse("2026-03-02T10:00:00.000Z");
    const resets = ["2026-03-02T12:00:00.000Z", "2026-03-05T12:00:00.000Z", "2026-03-20T12:00:00.000Z"];
    const read = () => resets.map((at) => formatResetClock(at, now, "UTC"));
    const first = read();
    const made = vi.spyOn(Intl, "DateTimeFormat");
    for (let update = 0; update < 50; update += 1) expect(read()).toEqual(first);
    expect(made).not.toHaveBeenCalled();
    made.mockRestore();
  });
});
