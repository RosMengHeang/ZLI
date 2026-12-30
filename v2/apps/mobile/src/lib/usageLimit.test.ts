import { describe, expect, it } from "vitest";

import { formatResetIn, usageLimitCopy } from "./usageLimit.js";

const now = Date.parse("2026-12-01T10:00:00Z");
const later = (minutes: number) => new Date(now + minutes * 60_000).toISOString();

describe("formatResetIn", () => {
  it("counts down in minutes, hours, and days", () => {
    expect(formatResetIn(later(0.5), now)).toBe("1m");
    expect(formatResetIn(later(45), now)).toBe("45m");
    expect(formatResetIn(later(130), now)).toBe("2h 10m");
    expect(formatResetIn(later(120), now)).toBe("2h");
    expect(formatResetIn(later(60 * 26), now)).toBe("1d 2h");
    expect(formatResetIn(undefined, now)).toBeUndefined();
    expect(formatResetIn("not a date", now)).toBeUndefined();
  });
});

describe("usageLimitCopy", () => {
  it("offers to resume at reset while the reset is ahead", () => {
    expect(usageLimitCopy({ resetsAt: later(90) }, now)).toEqual({
      short: "Limit reached, resets in 1h 30m",
      detail: "Resets in 1h 30m.",
      action: "resume",
    });
  });

  it("offers to cancel once auto-resume is on", () => {
    expect(usageLimitCopy({ resetsAt: later(90), autoResume: true }, now).action).toBe("cancel");
  });

  it("offers to continue after the reset, unless it continues by itself", () => {
    expect(usageLimitCopy({ resetsAt: later(-5) }, now).action).toBe("continue");
    expect(usageLimitCopy({ resetsAt: later(-5), autoResume: true }, now).action).toBeUndefined();
  });

  it("asks for a message when the reset time is unknown", () => {
    expect(usageLimitCopy({}, now).action).toBeUndefined();
  });
});
