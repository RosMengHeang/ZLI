import { describe, expect, it } from "vitest";

import { formatTokens, formatUsd, limitTone, loginName, windowGroups, windowLabel } from "./usage.js";

describe("usage formatting", () => {
  it("names limit windows the way the desktop does", () => {
    expect(windowLabel({ durationMinutes: 300 })).toBe("5-hour");
    expect(windowLabel({ durationMinutes: 10_080, scope: "Fable" })).toBe("Weekly · Fable");
    expect(windowLabel({ scope: "2.5 Pro" })).toBe("2.5 Pro");
    expect(windowLabel({})).toBe("Plan");
  });

  it("keeps a plan's fallback pools apart from its own windows, shortest first", () => {
    const window = (windowId: string, rest: object) =>
      ({ windowId, label: windowId, usedPercent: 10, ...rest }) as never;
    const groups = windowGroups([
      window("plan", { durationMinutes: 43_200 }),
      window("core-month", { kind: "fallback", scope: "Droid Core", durationMinutes: 43_200 }),
      window("core-5h", { kind: "fallback", scope: "Droid Core", durationMinutes: 300 }),
    ]);
    expect(groups.map((group) => [group.title, group.windows.map((entry) => entry.durationMinutes)])).toEqual([
      [undefined, [43_200]],
      ["Droid Core", [300, 43_200]],
    ]);
    expect(windowGroups([])).toEqual([]);
  });

  it("names the login only when an agent has more than its usual one", () => {
    const usual = { provider: "codex", accountId: "usual" } as const;
    const saved = { provider: "codex", accountId: "8d1f" } as const;
    const accounts = [{ id: "8d1f", label: "Work" }];
    expect(loginName(usual, [usual, { provider: "droid", accountId: "usual" }], accounts)).toBeUndefined();
    expect(loginName(usual, [usual, saved], accounts)).toBe("Usual login");
    expect(loginName(saved, [saved], accounts)).toBe("Work");
    expect(loginName(saved, [saved], [])).toBeUndefined();
  });

  it("still tells logins apart when the desktop does not send their names", () => {
    const usual = { provider: "codex", accountId: "usual" } as const;
    const first = { provider: "codex", accountId: "8d1f" } as const;
    const second = { provider: "codex", accountId: "77ab" } as const;
    expect(loginName(first, [usual, first], [])).toBe("Saved login");
    expect([usual, first, second].map((entry) => loginName(entry, [usual, first, second], []))).toEqual([
      "Usual login",
      "Saved login 1",
      "Saved login 2",
    ]);
  });

  it("warns as a window fills", () => {
    expect(limitTone(10)).toBe("green");
    expect(limitTone(75)).toBe("amber");
    expect(limitTone(95)).toBe("red");
  });

  it("formats cost and tokens compactly", () => {
    expect(formatUsd(0)).toBe("$0");
    expect(formatUsd(0.004)).toBe("<$0.01");
    expect(formatUsd(12.345)).toBe("$12.35");
    expect(formatUsd(1234.5)).toBe("$1,235");
    expect(formatTokens(950)).toBe("950");
    expect(formatTokens(4_200)).toBe("4.2K");
    expect(formatTokens(48_000)).toBe("48K");
    expect(formatTokens(3_100_000)).toBe("3.1M");
  });
});
