import { describe, expect, it } from "vitest";

import { formatTokens, formatUsd, limitTone, windowLabel } from "./usage.js";

describe("usage formatting", () => {
  it("names limit windows the way the desktop does", () => {
    expect(windowLabel({ durationMinutes: 300 })).toBe("5-hour");
    expect(windowLabel({ durationMinutes: 10_080, scope: "Fable" })).toBe("Weekly · Fable");
    expect(windowLabel({ scope: "2.5 Pro" })).toBe("2.5 Pro");
    expect(windowLabel({})).toBe("Plan");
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
