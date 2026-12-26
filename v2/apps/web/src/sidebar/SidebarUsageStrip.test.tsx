// @vitest-environment jsdom

import type { Account, PlanLimitReading, PlanLimitWindow } from "@zli-v2/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { reloadPlanLimits, resetPlanLimitsStore, usePlanLimits } from "../limits/limits.js";
import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import { DEFAULT_SETTINGS, updateAppSettings } from "../settings/appSettings.js";
import { ringsThatFit, SidebarPlanLimits, SidebarUsageStrip } from "./SidebarUsageStrip.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

// A Saturday, so a reset 3 days out lands on Tuesday.
const now = Date.parse("2026-01-10T12:00:00.000Z");
const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
const work = { id: "work", provider: "claude-code", kind: "sign-in", label: "Work" } as Account;

const fiveHour = (usedPercent: number, extra: Partial<PlanLimitWindow> = {}): PlanLimitWindow => ({
  durationMinutes: 300,
  usedPercent,
  resetsAt: at(47),
  ...extra,
});
const week = (usedPercent: number, extra: Partial<PlanLimitWindow> = {}): PlanLimitWindow => ({
  durationMinutes: 10_080,
  usedPercent,
  resetsAt: at(3 * 1_440 - 180),
  ...extra,
});

function reading(
  provider: string,
  windows: PlanLimitWindow[],
  extra: Partial<PlanLimitReading> = {},
): PlanLimitReading {
  return { provider, accountId: "usual", state: "ok", windows, ...extra } as PlanLimitReading;
}

async function render(
  readings: readonly PlanLimitReading[] | undefined,
  options: {
    currentKey?: string;
    hidden?: string[];
    pinned?: string;
    combined?: string[];
    room?: number;
    onOpenSettings?: () => void;
    onOpenUsage?: () => void;
    /** The agent whose ring to open, by name. */
    open?: string;
  } = {},
) {
  const container = document.createElement("div");
  document.body.append(container);
  await act(async () => {
    createRoot(container).render(
      <SidebarUsageStrip
        readings={readings}
        providers={undefined}
        accounts={[work]}
        now={now}
        currentKey={options.currentKey}
        hidden={options.hidden}
        pinned={options.pinned}
        combined={options.combined}
        room={options.room}
        timeZone="UTC"
        onOpenSettings={options.onOpenSettings ?? (() => undefined)}
        onOpenUsage={options.onOpenUsage}
      />,
    );
  });
  if (options.open) await act(async () => ring(container, options.open as string).click());
  return container;
}

function ring(container: ParentNode, name: string): HTMLButtonElement {
  const found = container.querySelector<HTMLButtonElement>(`button[aria-label="${name} plan limits"]`);
  if (!found) throw new Error(`No ring for ${name}`);
  return found;
}

/** The rings in order, by the agent their mark shows. */
const rings = (container: ParentNode) =>
  [...container.querySelectorAll(".usage-ring")].map((entry) =>
    [...(entry.querySelector(".provider-mark")?.classList ?? [])]
      .find((name) => name.startsWith("provider-mark-"))
      ?.slice("provider-mark-".length),
  );

/** How full each of an agent's rings is drawn, outer (weekly) first, from 0 to 1. */
function fills(target: Element): number[] {
  return [...target.querySelectorAll(".usage-ring-fill")].map((circle) => {
    const [filled, total] = (circle.getAttribute("stroke-dasharray") ?? "").split(" ").map(Number);
    return Math.round(((filled ?? 0) / (total ?? 1)) * 100) / 100;
  });
}
const circleTones = (target: Element) =>
  [...target.querySelectorAll(".usage-ring-circle")].map((circle) =>
    circle.classList.contains("is-full") ? "full" : circle.classList.contains("is-warning") ? "warning" : "ok",
  );

// Intl puts a narrow no-break space before AM and PM.
const plain = (text: string | null | undefined) => (text ?? "").replace(/ /gu, " ");

function description(container: HTMLElement): string {
  const id = container.querySelector(".usage-rings")?.getAttribute("aria-describedby");
  return plain(id ? document.getElementById(id)?.textContent : "");
}

// The narrow wording; the wide one is the same line with "Resets in" in front, and CSS picks between them.
const shortText = (node: Element) => {
  const copy = node.cloneNode(true) as Element;
  for (const long of copy.querySelectorAll(".reset-long")) long.remove();
  return copy.textContent;
};
const lines = (container: HTMLElement) =>
  [...container.querySelectorAll(".usage-strip-window")].map((line) => plain(shortText(line)));
const labels = (container: HTMLElement) =>
  [...container.querySelectorAll(".usage-strip-list .usage-strip-window-label")].map((label) => label.textContent);
const names = (container: HTMLElement) =>
  [...container.querySelectorAll(".usage-strip-name")].map((name) => name.textContent);
const card = (container: ParentNode) => container.querySelector<HTMLElement>(".usage-card");

afterEach(() => {
  document.body.replaceChildren();
  window.localStorage.clear();
});

describe("SidebarUsageStrip", () => {
  it("shows nothing while loading or when no login reports limits", async () => {
    expect((await render(undefined)).innerHTML).toBe("");
    expect((await render([])).innerHTML).toBe("");
    const apiKey = reading("codex", [], { state: "unavailable" });
    const neverSignedIn = reading("claude-code", [], { state: "signed-out" });
    expect((await render([apiKey, neverSignedIn])).innerHTML).toBe("");
  });

  it("draws the weekly limit outside and the 5-hour one inside, and still describes every login", async () => {
    const container = await render([
      reading("claude-code", [fiveHour(10), week(41)]),
      reading("codex", [fiveHour(86), week(12)]),
    ]);
    expect(container.querySelector(".usage-rings")?.getAttribute("aria-label")).toBe("Plan limits");
    expect(rings(container)).toEqual(["claude-code", "codex"]);
    const codex = ring(container, "Codex");
    expect(codex.getAttribute("aria-expanded")).toBe("false");
    expect(fills(codex)).toEqual([0.12, 0.86]);
    expect(codex.classList.contains("is-double")).toBe(true);
    // Each ring warns on its own; the agent's alert follows its fullest limit.
    expect(circleTones(codex)).toEqual(["ok", "warning"]);
    expect(codex.classList.contains("is-warning")).toBe(true);
    expect(codex.getAttribute("data-tooltip")).toBe(
      "Codex: 5-hour limit 86% used, resets in 47m; weekly limit 12% used, resets in 2d 21h",
    );
    expect(fills(ring(container, "Claude Code"))).toEqual([0.41, 0.1]);
    expect(ring(container, "Claude Code").getAttribute("data-tooltip")).toBe(
      "Claude Code: 5-hour limit 10% used, resets in 47m; weekly limit 41% used, resets in 2d 21h",
    );
    // The rings carry no words or numbers; the tooltip and the description say them.
    expect(container.querySelector(".usage-rings")?.textContent).toBe(description(container));
    expect(card(container)).toBeNull();
    expect(description(container)).toContain("Claude Code: 10% of the 5-hour limit used");
    expect(description(container)).toContain("Codex: 86% of the 5-hour limit used");
  });

  it("puts the pinned agent first, then the selected one, until the pinned one has no login here", async () => {
    const readings = [
      reading("claude-code", [fiveHour(10)]),
      reading("codex", [fiveHour(86)]),
      reading("gemini", [fiveHour(5)]),
    ];
    const selected = await render(readings, { currentKey: "gemini:usual" });
    expect(rings(selected)).toEqual(["gemini", "claude-code", "codex"]);
    expect(ring(selected, "Gemini").classList.contains("is-current")).toBe(true);
    document.body.replaceChildren();
    const pinned = await render(readings, { currentKey: "gemini:usual", pinned: "codex" });
    expect(rings(pinned)).toEqual(["codex", "gemini", "claude-code"]);
    document.body.replaceChildren();
    const gone = await render(readings, { currentKey: "gemini:usual", pinned: "cursor-agent" });
    expect(rings(gone)).toEqual(["gemini", "claude-code", "codex"]);
  });

  it("goes red with a dot when a limit is spent, and skips a window that just reset", async () => {
    const spent = await render([reading("claude-code", [fiveHour(86), week(100)])]);
    const claude = ring(spent, "Claude Code");
    expect(claude.classList.contains("is-full")).toBe(true);
    expect(fills(claude)).toEqual([1, 0.86]);
    expect(circleTones(claude)).toEqual(["full", "warning"]);
    expect(claude.querySelector(".usage-ring-alert")).not.toBeNull();
    document.body.replaceChildren();
    const reset = await render([reading("codex", [fiveHour(95, { resetsAt: at(-2) }), week(12)])]);
    const codex = ring(reset, "Codex");
    // The 5-hour limit just reset, so only the weekly ring is left.
    expect(fills(codex)).toEqual([0.12]);
    expect(codex.classList.contains("is-double")).toBe(false);
    expect(codex.classList.contains("is-warning")).toBe(false);
    expect(codex.querySelector(".usage-ring-alert")).toBeNull();
  });

  it("draws one ring for a plan with one of the two, or its fullest limit when it has neither", async () => {
    const day = (usedPercent: number, scope: string): PlanLimitWindow => ({
      durationMinutes: 1_440,
      usedPercent,
      resetsAt: at(600),
      scope,
    });
    const month = {
      durationMinutes: 43_200,
      usedPercent: 52,
      resetsAt: at(20 * 1_440),
      kind: "spend",
    } as PlanLimitWindow;
    const container = await render([
      reading("codex", [week(31)]),
      reading("gemini", [day(58, "2.5 Pro"), day(12, "2.5 Flash")]),
      reading("cursor-agent", [month]),
    ]);
    expect(fills(ring(container, "Codex"))).toEqual([0.31]);
    expect(fills(ring(container, "Gemini"))).toEqual([0.58]);
    expect(ring(container, "Gemini").getAttribute("data-tooltip")).toMatch(/^Gemini: .*58% used/u);
    expect(container.querySelectorAll(".usage-ring.is-double")).toHaveLength(0);
  });

  it("dims an agent with no numbers and says why in its tooltip", async () => {
    const container = await render([
      reading("claude-code", [], { accountId: "work", state: "error", message: "Claude did not answer." }),
    ]);
    const claude = ring(container, "Claude Code");
    expect(claude.classList.contains("is-stale")).toBe(true);
    expect(fills(claude)).toEqual([0]);
    expect(claude.querySelector(".usage-ring-alert")).not.toBeNull();
    expect(claude.getAttribute("data-tooltip")).toBe("Claude Code: Could not check");
  });

  it("leaves out a saved login that is signed out or needs signing in again", async () => {
    const signedOut = reading("claude-code", [], { accountId: "work", state: "signed-out" });
    const stale = reading("codex", [], { accountId: "side", state: "expired" });
    expect((await render([signedOut, stale])).innerHTML).toBe("");
  });

  it("opens a ring's card with a circle per limit and one reset format", async () => {
    const container = await render(
      [reading("codex", [fiveHour(34), week(12)]), reading("claude-code", [fiveHour(10)])],
      { open: "Codex" },
    );
    const codex = ring(container, "Codex");
    expect(codex.getAttribute("aria-expanded")).toBe("true");
    expect(codex.getAttribute("aria-controls")).toBe(card(container)?.id);
    expect(codex.getAttribute("data-tooltip")).toBeNull();
    expect(card(container)?.getAttribute("aria-label")).toBe("Codex usage");
    // Only the opened agent's logins.
    expect(names(container)).toEqual(["Codex"]);
    expect(plain(card(container)?.querySelector(".usage-strip-big")?.textContent)).toBe("34%of the 5-hour limit");
    expect(container.querySelectorAll(".usage-strip-list .usage-strip-ring")).toHaveLength(2);
    expect(lines(container)).toEqual(["5h34%47m", "Week12%2d 21h"]);
    expect([...container.querySelectorAll(".usage-strip-window .reset-long")].map((node) => node.textContent)).toEqual([
      "Resets in 47m",
      "Resets in 2d 21h",
    ]);
    const resets = [...container.querySelectorAll(".usage-strip-window-reset")];
    expect(resets.map((reset) => plain(reset.getAttribute("data-tooltip")))).toEqual([
      "Resets in 47m, at 12:47 PM",
      "Resets in 2d 21h, at Tue 9:00 AM",
    ]);
    expect(
      [...container.querySelectorAll(".usage-strip-list .usage-strip-window-label")].map((label) =>
        label.getAttribute("data-tooltip"),
      ),
    ).toEqual(["5-hour limit", "Weekly limit"]);
    expect(description(container)).toContain(
      "Codex: 34% of the 5-hour limit used, resets in 47m at 12:47 PM; 12% of the weekly limit used, resets in 2d 21h at Tue 9:00 AM.",
    );
  });

  it("closes the card from its ring, Close, Escape, or a click outside, and switches between agents", async () => {
    const container = await render([reading("codex", [fiveHour(34)]), reading("claude-code", [fiveHour(10)])], {
      open: "Codex",
    });
    await act(async () => ring(container, "Codex").click());
    expect(card(container)).toBeNull();
    expect(ring(container, "Codex").getAttribute("aria-expanded")).toBe("false");

    await act(async () => ring(container, "Codex").click());
    await act(async () => ring(container, "Claude Code").click());
    expect(card(container)?.getAttribute("aria-label")).toBe("Claude Code usage");
    expect(ring(container, "Codex").getAttribute("aria-expanded")).toBe("false");

    await act(async () => card(container)?.querySelector<HTMLButtonElement>('button[aria-label="Close"]')?.click());
    expect(card(container)).toBeNull();

    await act(async () => ring(container, "Codex").click());
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(card(container)).toBeNull();

    await act(async () => ring(container, "Codex").click());
    const outside = document.createElement("div");
    document.body.append(outside);
    await act(async () => {
      outside.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(card(container)).toBeNull();
    // Nothing about the card is kept for the next window.
    expect(window.localStorage.length).toBe(0);
  });

  it("hands the rings and the card to the caller to place, and nothing when there is nothing to show", async () => {
    const slots: { line: boolean; panel: boolean }[] = [];
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const draw = (readings: PlanLimitReading[]) =>
      act(async () =>
        root.render(
          <SidebarUsageStrip
            readings={readings}
            providers={undefined}
            accounts={[]}
            now={now}
            onOpenSettings={() => undefined}
          >
            {({ line, panel }) => {
              slots.push({ line: Boolean(line), panel: Boolean(panel) });
              return (
                <footer>
                  {panel}
                  {line}
                </footer>
              );
            }}
          </SidebarUsageStrip>,
        ),
      );
    await draw([]);
    expect(slots.at(-1)).toEqual({ line: false, panel: false });
    await draw([reading("codex", [fiveHour(34)])]);
    expect(slots.at(-1)).toEqual({ line: true, panel: false });
    await act(async () => ring(container, "Codex").click());
    expect(slots.at(-1)).toEqual({ line: true, panel: true });
    expect(container.querySelector("footer .usage-rings")).not.toBeNull();
    act(() => root.unmount());
  });

  it("opens Settings and the usage report from the card, closing it", async () => {
    const onOpenSettings = vi.fn();
    const onOpenUsage = vi.fn();
    const container = await render([reading("codex", [fiveHour(34)])], {
      open: "Codex",
      onOpenSettings,
      onOpenUsage,
    });
    const button = (text: string) =>
      [...container.querySelectorAll("button")].find((entry) => entry.textContent === text);
    await act(async () => button("Choose agents")?.click());
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(card(container)).toBeNull();
    await act(async () => ring(container, "Codex").click());
    await act(async () => button("Usage and cost")?.click());
    expect(onOpenUsage).toHaveBeenCalledTimes(1);
  });

  it("fills each limit's circle by the share used and warns from 80%", async () => {
    const container = await render([reading("claude-code", [fiveHour(86), week(100)])], { open: "Claude Code" });
    const [first, second] = container.querySelectorAll(".usage-strip-window");
    expect(first?.classList.contains("is-warning")).toBe(true);
    expect(second?.classList.contains("is-full")).toBe(true);
    const dash = first?.querySelector(".usage-strip-ring-fill")?.getAttribute("stroke-dasharray") ?? "";
    const [filled, total] = dash.split(" ").map(Number);
    expect((filled ?? 0) / (total ?? 1)).toBeCloseTo(0.86);
  });

  it("shows only the windows a plan has", async () => {
    const container = await render([reading("codex", [week(31)])], { open: "Codex" });
    expect(lines(container)).toEqual(["Week31%2d 21h"]);
  });

  it("explains a missing reset instead of making one up", async () => {
    const container = await render(
      [reading("claude-code", [fiveHour(0, { resetsAt: undefined }), week(40, { resetsAt: undefined })])],
      { open: "Claude Code" },
    );
    expect(lines(container)).toEqual(["5h0%Starts when used", "Week40%Reset time unknown"]);
  });

  it("hides an old share once its window has reset", async () => {
    const container = await render([reading("codex", [fiveHour(95, { resetsAt: at(-2) }), week(12)])], {
      open: "Codex",
    });
    expect(lines(container)[0]).toBe("5h–Reset, checking");
    expect(description(container)).toContain("the 5-hour limit just reset");
  });

  it("adds the model limit that will stop the agent first", async () => {
    const container = await render(
      [reading("claude-code", [fiveHour(10), week(41), week(92, { scope: "Fable" }), week(5, { scope: "Sonnet" })])],
      { open: "Claude Code" },
    );
    expect(labels(container)).toEqual(["5h", "Week", "Fable"]);
  });

  describe("with a fallback pool", () => {
    const core = (durationMinutes: number, usedPercent: number, resetsAt?: string): PlanLimitWindow => ({
      durationMinutes,
      usedPercent,
      kind: "fallback",
      scope: "Droid Core",
      ...(resetsAt ? { resetsAt } : {}),
    });
    const month = (usedPercent: number): PlanLimitWindow => ({
      durationMinutes: 43_200,
      usedPercent,
      resetsAt: at(8 * 1_440 + 14 * 60),
    });
    /** The columns' cells line by line, as a person reads them. */
    const table = (container: HTMLElement) => {
      const cells = [...(container.querySelector(".usage-strip-columns")?.children ?? [])].map((cell) =>
        plain(cell.textContent),
      );
      return Array.from({ length: cells.length / 3 }, (_, line) => cells.slice(line * 3, line * 3 + 3));
    };

    it("puts the pool in a column to the right, one line per length", async () => {
      const container = await render(
        [
          reading("droid", [
            fiveHour(0, { resetsAt: undefined }),
            week(0, { resetsAt: undefined }),
            month(82),
            core(43_200, 95, at(8 * 1_440 + 21 * 60)),
            core(300, 0),
            core(10_080, 26, at(2 * 1_440 + 120)),
          ]),
        ],
        { open: "Droid" },
      );
      expect(table(container)).toEqual([
        ["", "Standard", "Droid Core"],
        ["5h", "0%", "0%"],
        ["Week", "0%", "26%2d 2h"],
        ["Month", "82%8d 14h", "95%8d 21h"],
      ]);
      const cells = [...container.querySelectorAll(".usage-strip-cell")];
      expect(cells.map((cell) => cell.classList.contains("is-warning"))).toEqual([
        false,
        false,
        false,
        false,
        true,
        true,
      ]);
      expect(cells[1]?.getAttribute("data-tooltip")).toBe("Droid Core 5-hour limit: starts when used");
      expect(plain(cells[3]?.getAttribute("data-tooltip"))).toBe(
        "Droid Core weekly limit: resets in 2d 2h, at Mon 2:00 PM",
      );
    });

    it("leaves a cell empty for a length only one side has", async () => {
      const container = await render([reading("droid", [week(12), core(300, 5, at(47))])], { open: "Droid" });
      expect(table(container)).toEqual([
        ["", "Standard", "Droid Core"],
        ["5h", "", "5%47m"],
        ["Week", "12%2d 21h", ""],
      ]);
    });

    it("lists the pool alone in full when the plan reports no limits of its own", async () => {
      const container = await render([reading("droid", [core(43_200, 40, at(47))])], { open: "Droid" });
      expect(container.querySelector(".usage-strip-columns")).toBeNull();
      expect(container.querySelector(".usage-strip-pool")?.textContent).toBe("Droid Core");
      expect(lines(container)).toEqual(["Month40%47m"]);
    });
  });

  it("does not say when a login was last checked, even when its numbers are old", async () => {
    const container = await render(
      [
        reading("codex", [fiveHour(34)], { checkedAt: at(-2) }),
        reading("codex", [fiveHour(20)], { accountId: "work", checkedAt: at(-600) }),
      ],
      { open: "Codex", combined: ["codex"] },
    );
    expect(card(container)?.textContent).not.toMatch(/checked/iu);
    expect(container.querySelectorAll(".usage-strip-row.is-stale")).toHaveLength(1);
  });

  it("names the usual login only beside another login of the same agent", async () => {
    const readings = [
      reading("claude-code", [fiveHour(10)]),
      reading("claude-code", [week(63)], { accountId: "work" }),
      reading("codex", [fiveHour(34)]),
    ];
    const claude = await render(readings, { open: "Claude Code", combined: ["claude-code"] });
    expect(rings(claude)).toEqual(["claude-code", "codex"]);
    expect(names(claude)).toEqual(["Claude CodeUsual login", "Claude CodeWork"]);
    document.body.replaceChildren();
    const codex = await render(readings, { open: "Codex" });
    expect(names(codex)).toEqual(["Codex"]);
  });

  it("says why a saved login has no numbers, and dims old ones", async () => {
    const container = await render(
      [
        reading("claude-code", [], { accountId: "work", state: "expired", message: "Sign in again, please." }),
        reading("codex", [fiveHour(34)], { state: "error", message: "Codex did not answer." }),
      ],
      { open: "Codex" },
    );
    expect(rings(container)).toEqual(["codex"]);
    expect(ring(container, "Codex").classList.contains("is-stale")).toBe(true);
    expect(names(container)).toEqual(["CodexCould not check"]);
    const rows = container.querySelectorAll(".usage-strip-row");
    expect(rows[0]?.classList.contains("is-stale")).toBe(true);
    expect(rows[0]?.getAttribute("title")).toBe("Codex did not answer.");
  });

  it("lists every login of the agent in its card and marks the selected one", async () => {
    const container = await render(
      [
        reading("claude-code", [fiveHour(1)]),
        reading("claude-code", [fiveHour(2)], { accountId: "work" }),
        reading("codex", [fiveHour(3)]),
        reading("codex", [fiveHour(4)], { accountId: "spare" }),
        reading("codex", [fiveHour(5)], { accountId: "other" }),
      ],
      { currentKey: "codex:other", open: "Codex", combined: ["codex", "claude-code"] },
    );
    expect(rings(container)).toEqual(["codex", "claude-code"]);
    expect(ring(container, "Codex").classList.contains("is-current")).toBe(true);
    expect(fills(ring(container, "Codex"))).toEqual([0.05]);
    const rows = container.querySelectorAll(".usage-strip-row");
    expect(rows).toHaveLength(3);
    expect(rows[2]?.classList.contains("is-current")).toBe(true);
    expect(container.querySelectorAll(".usage-strip-row.is-current")).toHaveLength(1);
    expect(description(container)).toContain("selected agent");
  });

  it("gives each login its own ring and card unless the agent's logins are combined", async () => {
    const readings = [
      reading("claude-code", [week(10)]),
      reading("claude-code", [week(100)], { accountId: "work" }),
      reading("codex", [week(34)]),
    ];
    const container = await render(readings, { currentKey: "claude-code:work", open: "Claude Code Work" });
    expect(rings(container)).toEqual(["claude-code", "claude-code", "codex"]);
    expect(fills(ring(container, "Claude Code Usual login"))).toEqual([0.1]);
    expect(ring(container, "Claude Code Work").classList.contains("is-current")).toBe(true);
    expect(ring(container, "Claude Code Usual login").classList.contains("is-current")).toBe(false);
    expect(ring(container, "Codex").getAttribute("data-tooltip")).toMatch(/^Codex: /u);
    expect(card(container)?.getAttribute("aria-label")).toBe("Claude Code Work usage");
    expect(card(container)?.querySelector(".usage-card-hd")?.textContent).toBe("Claude Code Work");
    expect(names(container)).toEqual(["Claude CodeWork"]);

    await act(async () => ring(container, "Claude Code Usual login").click());
    expect(names(container)).toEqual(["Claude CodeUsual login"]);

    document.body.replaceChildren();
    const together = await render(readings, { combined: ["claude-code"], open: "Claude Code" });
    expect(rings(together)).toEqual(["claude-code", "codex"]);
    expect(fills(ring(together, "Claude Code"))).toEqual([1]);
    expect(names(together)).toEqual(["Claude CodeUsual login", "Claude CodeWork"]);
  });

  it("counts how many rings fit side by side, never overlapping", () => {
    expect(ringsThatFit(0)).toBe(0);
    expect(ringsThatFit(31)).toBe(0);
    expect(ringsThatFit(32)).toBe(1);
    expect(ringsThatFit(100)).toBe(3);
    expect(ringsThatFit(167)).toBe(4);
    expect(ringsThatFit(168)).toBe(5);
    expect(ringsThatFit(220)).toBe(6);
  });

  it("puts an agent's logins back in one ring when they do not fit, the agent with the most first", async () => {
    const logins = (provider: string, ids: string[]) =>
      ids.map((accountId) => reading(provider, [fiveHour(10)], { accountId }));
    const container = await render(
      [
        ...logins("claude-code", ["usual", "a", "b", "c"]),
        ...logins("droid", ["usual", "d", "e"]),
        ...logins("codex", ["usual", "f", "g", "h"]),
        reading("gemini", [fiveHour(10)]),
      ],
      { room: 6 },
    );
    expect(rings(container)).toEqual(["claude-code", "droid", "droid", "droid", "codex", "gemini"]);
    expect(container.querySelector(".usage-ring-more")).toBeNull();
  });

  it("keeps the selected agent's logins apart the longest", async () => {
    const container = await render(
      [
        reading("claude-code", [fiveHour(10)]),
        reading("claude-code", [fiveHour(20)], { accountId: "work" }),
        reading("codex", [fiveHour(30)]),
        reading("codex", [fiveHour(40)], { accountId: "team" }),
      ],
      { room: 3, currentKey: "codex:team" },
    );
    expect(rings(container)).toEqual(["codex", "codex", "claude-code"]);
  });

  it("shows +N for the agents that still do not fit, and lists their logins in its card", async () => {
    const container = await render(
      [
        reading("claude-code", [fiveHour(10)]),
        reading("droid", [fiveHour(20)]),
        reading("codex", [fiveHour(30)]),
        reading("gemini", [fiveHour(40)]),
      ],
      { room: 3 },
    );
    expect(rings(container)).toEqual(["claude-code", "droid"]);
    const more = container.querySelector<HTMLButtonElement>(".usage-ring-more");
    expect(more?.textContent).toBe("+2");
    expect(more?.getAttribute("aria-label")).toBe("2 more plan limits");
    expect(more?.getAttribute("data-tooltip")).toBe("Codex, Gemini");
    await act(async () => more?.click());
    expect(card(container)?.getAttribute("aria-label")).toBe("More logins usage");
    expect(names(container)).toEqual(["Codex", "Gemini"]);
    expect(card(container)?.querySelector(".usage-strip-big")).toBeNull();
    await act(async () => more?.click());
    expect(card(container)).toBeNull();
  });

  it("leaves out a usual login whose limits were never read, and agents switched off", async () => {
    const container = await render(
      [
        reading("codex", [], { state: "error", message: "Codex did not answer." }),
        reading("opencode", [], { state: "expired" }),
        reading("claude-code", [fiveHour(10)]),
        reading("gemini", [fiveHour(5)]),
      ],
      { hidden: ["gemini"], open: "Claude Code" },
    );
    expect(rings(container)).toEqual(["claude-code"]);
    expect(names(container)).toEqual(["Claude Code"]);
  });
});

describe("SidebarPlanLimits", () => {
  afterEach(() => {
    window.localStorage.clear();
    updateAppSettings(() => structuredClone(DEFAULT_SETTINGS));
    resetPlanLimitsStore();
  });

  async function mount() {
    const dispatch = vi.fn(async (request: { commandId: string }) => ({
      commandId: request.commandId,
      accepted: true,
      result: { readings: [reading("claude-code", [fiveHour(10)]), reading("codex", [fiveHour(20)])] },
    }));
    const bridge = {
      runtime: { getProjection: async () => undefined, onProjection: () => () => undefined, dispatch },
    } as unknown as ZliBridge;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <RuntimeProvider bridge={bridge}>
          <SidebarPlanLimits
            providers={undefined}
            accounts={[]}
            now={now}
            timeZone="UTC"
            onOpenSettings={() => undefined}
          />
        </RuntimeProvider>,
      );
    });
    return { container, dispatch, root };
  }

  it("reads no limits once turned off in Settings", async () => {
    updateAppSettings((current) => ({ ...current, sidebarLimits: { enabled: false, hidden: [] } }));
    const { container, dispatch, root } = await mount();
    expect(container.innerHTML).toBe("");
    expect(dispatch).not.toHaveBeenCalled();
    act(() => root.unmount());
  });

  it("shows the agents left on once turned on in Settings", async () => {
    updateAppSettings((current) => ({ ...current, sidebarLimits: { enabled: true, hidden: ["codex"] } }));
    const { container, dispatch, root } = await mount();
    expect(dispatch).toHaveBeenCalled();
    expect(rings(container)).toEqual(["claude-code"]);
    act(() => root.unmount());
  });

  it("puts the agent pinned in Settings first", async () => {
    updateAppSettings((current) => ({
      ...current,
      sidebarLimits: { enabled: true, hidden: [], pinned: "codex" },
    }));
    const { container, root } = await mount();
    expect(rings(container)).toEqual(["codex", "claude-code"]);
    act(() => root.unmount());
  });

  it("drops the rings of an agent or login switched off in Providers, and brings them back once on", async () => {
    updateAppSettings((current) => ({ ...current, agentsOff: ["codex"] }));
    const { container, root } = await mount();
    expect(rings(container)).toEqual(["claude-code"]);
    await act(async () => {
      updateAppSettings((current) => ({ ...current, agentsOff: [], accountsOff: ["claude-code:usual"] }));
    });
    expect(rings(container)).toEqual(["codex"]);
    await act(async () => {
      updateAppSettings((current) => ({ ...current, accountsOff: [] }));
    });
    expect(rings(container)).toEqual(["claude-code", "codex"]);
    act(() => root.unmount());
  });

  it("polls again shortly when the runtime reports pending slow logins, and refreshes on online", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const commands: Array<{ refresh?: boolean }> = [];
      const dispatch = vi.fn(async (request: { commandId: string; command: { refresh?: boolean } }) => {
        calls += 1;
        commands.push(request.command);
        if (calls === 1) {
          return {
            commandId: request.commandId,
            accepted: true,
            result: { readings: [reading("claude-code", [fiveHour(10)])], pending: true },
          };
        }
        return {
          commandId: request.commandId,
          accepted: true,
          result: {
            readings: [reading("claude-code", [fiveHour(10)]), reading("codex", [fiveHour(20)])],
          },
        };
      });
      const bridge = {
        runtime: { getProjection: async () => undefined, onProjection: () => () => undefined, dispatch },
      } as unknown as ZliBridge;
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(
          <RuntimeProvider bridge={bridge}>
            <SidebarPlanLimits
              providers={undefined}
              accounts={[]}
              now={now}
              timeZone="UTC"
              onOpenSettings={() => undefined}
            />
          </RuntimeProvider>,
        );
      });
      expect(rings(container)).toEqual(["claude-code"]);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(rings(container)).toEqual(["claude-code", "codex"]);
      expect(calls).toBe(2);

      window.dispatchEvent(new Event("online"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_500);
      });
      expect(calls).toBe(3);
      expect(commands[2]?.refresh).toBe(true);
      act(() => root.unmount());
    } finally {
      vi.useRealTimers();
    }
  });

  it("follows up on pending results from reloadPlanLimits and does not dispatch after unmount", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const dispatch = vi.fn(
        async (request: { commandId: string; command: { refresh?: boolean; partial?: boolean } }) => {
          calls += 1;
          if (calls === 1) {
            return {
              commandId: request.commandId,
              accepted: true,
              result: { readings: [reading("claude-code", [fiveHour(10)])] },
            };
          }
          if (calls === 2) {
            return {
              commandId: request.commandId,
              accepted: true,
              result: { readings: [reading("claude-code", [fiveHour(10)])], pending: true },
            };
          }
          return {
            commandId: request.commandId,
            accepted: true,
            result: {
              readings: [reading("claude-code", [fiveHour(10)]), reading("codex", [fiveHour(35)])],
            },
          };
        },
      );
      const bridge = {
        runtime: { getProjection: async () => undefined, onProjection: () => () => undefined, dispatch },
      } as unknown as ZliBridge;
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(
          <RuntimeProvider bridge={bridge}>
            <SidebarPlanLimits
              providers={undefined}
              accounts={[]}
              now={now}
              timeZone="UTC"
              onOpenSettings={() => undefined}
            />
          </RuntimeProvider>,
        );
      });
      expect(rings(container)).toEqual(["claude-code"]);

      await act(async () => {
        await reloadPlanLimits(dispatch as never);
      });
      expect(calls).toBe(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(calls).toBe(3);
      expect(rings(container)).toEqual(["claude-code", "codex"]);

      // Overlapping focus + visibilitychange land while a read may run; the follow-up they cause
      // settles before unmount, and nothing dispatches afterwards.
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      act(() => root.unmount());
      const callsAfterUnmount = calls;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * 60_000);
      });
      expect(calls).toBe(callsAfterUnmount);
    } finally {
      vi.useRealTimers();
    }
  });

  it("completes a pending reloadPlanLimits after the last mounted scheduler unmounts", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const dispatch = vi.fn(async (request: { commandId: string }) => {
        calls += 1;
        if (calls === 1) {
          return {
            commandId: request.commandId,
            accepted: true,
            result: { readings: [reading("claude-code", [fiveHour(10)])] },
          };
        }
        if (calls === 2) {
          return {
            commandId: request.commandId,
            accepted: true,
            result: { readings: [reading("claude-code", [fiveHour(10)])], pending: true },
          };
        }
        return {
          commandId: request.commandId,
          accepted: true,
          result: { readings: [reading("claude-code", [fiveHour(10)]), reading("codex", [fiveHour(45)])] },
        };
      });
      const bridge = {
        runtime: { getProjection: async () => undefined, onProjection: () => () => undefined, dispatch },
      } as unknown as ZliBridge;
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(
          <RuntimeProvider bridge={bridge}>
            <SidebarPlanLimits
              providers={undefined}
              accounts={[]}
              now={now}
              timeZone="UTC"
              onOpenSettings={() => undefined}
            />
          </RuntimeProvider>,
        );
      });

      await act(async () => {
        await reloadPlanLimits(dispatch as never);
      });
      expect(calls).toBe(2);

      // Unmount before the 2 s pending poll fires: the headless follow-up must still complete it.
      act(() => root.unmount());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(calls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not dispatch after unmount on overlapping focus, and preserves forced recovery refreshes", async () => {
    vi.useFakeTimers();
    try {
      const pendingResolvers: Array<() => void> = [];
      const commands: Array<{ refresh?: boolean }> = [];
      let onConnectionHandler: ((connected: boolean) => void) | undefined;
      const dispatch = vi.fn(
        (request: { commandId: string; command: { refresh?: boolean } }) =>
          new Promise((resolve) => {
            commands.push(request.command);
            pendingResolvers.push(() =>
              resolve({
                commandId: request.commandId,
                accepted: true,
                result: { readings: [reading("claude-code", [fiveHour(10)])] },
              }),
            );
          }),
      );
      const bridge = {
        runtime: {
          getProjection: async () => undefined,
          onProjection: () => () => undefined,
          onConnection: (cb: (connected: boolean) => void) => {
            onConnectionHandler = cb;
            return () => undefined;
          },
          connected: async () => true,
          dispatch,
        },
      } as unknown as ZliBridge;
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(
          <RuntimeProvider bridge={bridge}>
            <SidebarPlanLimits
              providers={undefined}
              accounts={[]}
              now={now}
              timeZone="UTC"
              onOpenSettings={() => undefined}
            />
          </RuntimeProvider>,
        );
      });
      expect(commands).toHaveLength(1);

      // Reconnect fires while the initial non-refresh read is in flight.
      onConnectionHandler?.(false);
      onConnectionHandler?.(true);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      // Release the initial read; the queued recovery refresh must run with refresh: true.
      await act(async () => {
        pendingResolvers.shift()?.();
        await Promise.resolve();
      });
      expect(commands).toHaveLength(2);
      expect(commands[1]?.refresh).toBe(true);
      await act(async () => {
        pendingResolvers.shift()?.();
        await Promise.resolve();
      });

      // Now start a focus read, overlap another focus, and unmount before it settles.
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("focus"));
      expect(commands).toHaveLength(3);
      act(() => root.unmount());
      await act(async () => {
        pendingResolvers.shift()?.();
        await Promise.resolve();
      });
      expect(commands).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("schedules a 2 s pending follow-up after wake recovery instead of keeping a stale 5-minute timer", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const dispatch = vi.fn(async (request: { commandId: string }) => {
        calls += 1;
        if (calls === 1) {
          return {
            commandId: request.commandId,
            accepted: true,
            result: { readings: [reading("claude-code", [fiveHour(10)])] },
          };
        }
        if (calls === 2) {
          return {
            commandId: request.commandId,
            accepted: true,
            result: { readings: [reading("claude-code", [fiveHour(10)])], pending: true },
          };
        }
        return {
          commandId: request.commandId,
          accepted: true,
          result: { readings: [reading("claude-code", [fiveHour(10)]), reading("codex", [fiveHour(25)])] },
        };
      });
      const bridge = {
        runtime: { getProjection: async () => undefined, onProjection: () => () => undefined, dispatch },
      } as unknown as ZliBridge;
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(
          <RuntimeProvider bridge={bridge}>
            <SidebarPlanLimits
              providers={undefined}
              accounts={[]}
              now={now}
              timeZone="UTC"
              onOpenSettings={() => undefined}
            />
          </RuntimeProvider>,
        );
      });
      expect(calls).toBe(1);

      // Simulate a 10-minute system sleep jump where Date.now() jumps ahead while timers were frozen.
      const realNow = Date.now();
      vi.setSystemTime(realNow + 10 * 60_000);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      // Wake settle timer (3 s) fires and returns pending: true.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3_000);
      });
      expect(calls).toBe(2);
      // Pending follow-up must fire in 2 s (not wait 5 minutes).
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      expect(calls).toBe(3);
      expect(rings(container)).toEqual(["claude-code", "codex"]);
      act(() => root.unmount());
    } finally {
      vi.useRealTimers();
    }
  });

  it("shares one scheduler across multiple mounts and keeps loading on empty pending results", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const states: string[] = [];
      const dispatch = vi.fn(async (request: { commandId: string }) => {
        calls += 1;
        if (calls === 1) {
          return { commandId: request.commandId, accepted: true, result: { readings: [], pending: true } };
        }
        return {
          commandId: request.commandId,
          accepted: true,
          result: {
            readings: [
              reading("claude-code", [fiveHour(10, { resetsAt: new Date(Date.now() + 60 * 60_000).toISOString() })]),
            ],
          },
        };
      });
      const bridge = {
        runtime: { getProjection: async () => undefined, onProjection: () => () => undefined, dispatch },
      } as unknown as ZliBridge;
      const Probe = () => {
        const state = usePlanLimits();
        states.push(state.status);
        return null;
      };
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(
          <RuntimeProvider bridge={bridge}>
            <Probe />
            <Probe />
          </RuntimeProvider>,
        );
      });
      // Two mounts must trigger only one initial read, and empty pending must remain loading.
      expect(calls).toBe(1);
      expect(states.at(-1)).toBe("loading");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_000);
      });
      // One shared 2 s poll runs (not two), and now transitions to ready.
      expect(calls).toBe(2);
      expect(states.at(-1)).toBe("ready");

      // Advance 5 minutes: only one shared poll fires.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5 * 60_000);
      });
      expect(calls).toBe(3);
      act(() => root.unmount());
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not inflate error backoff during repeated pending snapshots", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const dispatch = vi.fn(async (request: { commandId: string }) => {
        calls += 1;
        if (calls <= 3) {
          return {
            commandId: request.commandId,
            accepted: true,
            result: { readings: [reading("codex", [], { state: "error", message: "Offline" })], pending: true },
          };
        }
        return {
          commandId: request.commandId,
          accepted: true,
          result: { readings: [reading("codex", [], { state: "error", message: "Offline" })] },
        };
      });
      const bridge = {
        runtime: { getProjection: async () => undefined, onProjection: () => () => undefined, dispatch },
      } as unknown as ZliBridge;
      const container = document.createElement("div");
      document.body.append(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(
          <RuntimeProvider bridge={bridge}>
            <SidebarPlanLimits
              providers={undefined}
              accounts={[]}
              now={now}
              timeZone="UTC"
              onOpenSettings={() => undefined}
            />
          </RuntimeProvider>,
        );
      });
      // Three pending snapshots (at 0s, 2s, 4s), then settled error at 6s.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_000);
      });
      expect(calls).toBe(4);
      // First real error retry must happen at 15 s (not backed off to 60 s).
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(calls).toBe(5);
      act(() => root.unmount());
    } finally {
      vi.useRealTimers();
    }
  });
});
