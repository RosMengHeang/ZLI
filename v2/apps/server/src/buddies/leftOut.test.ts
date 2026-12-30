import { describe, expect, it } from "vitest";

import { LeftOut } from "./leftOut.js";

const MINUTE = 60_000;

describe("LeftOut", () => {
  it("leaves an agent out for 30 minutes, or until it is cleared", () => {
    const out = new LeftOut();
    out.add("claude-code", "sign-in", 0);
    expect(out.why("claude-code", 29 * MINUTE)).toBe("sign-in");
    expect(out.why("claude-code", 31 * MINUTE)).toBeUndefined();
    out.add("claude-code", "start", 0);
    out.clear("claude-code");
    expect(out.why("claude-code", 0)).toBeUndefined();
  });
});
