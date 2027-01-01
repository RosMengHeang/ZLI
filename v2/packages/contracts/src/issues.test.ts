import { describe, expect, it } from "vitest";

import { IssueKey } from "./issues.js";
import { RuntimeCommand } from "./rpc.js";

describe("issue commands", () => {
  it("accept only issue numbers and identifiers as keys", () => {
    expect(IssueKey.safeParse("123").success).toBe(true);
    expect(IssueKey.safeParse("ENG-123").success).toBe(true);
    expect(IssueKey.safeParse("--repo=x").success).toBe(false);
    expect(IssueKey.safeParse("1; rm").success).toBe(false);
  });

  it("refuse API keys with spaces or control characters", () => {
    expect(RuntimeCommand.safeParse({ type: "issues.linear.connect", apiKey: "lin_api_x y" }).success).toBe(false);
    expect(RuntimeCommand.safeParse({ type: "issues.linear.connect", apiKey: "lin_api_xy" }).success).toBe(true);
  });
});
