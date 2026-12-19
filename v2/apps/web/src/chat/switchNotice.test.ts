import type { RuntimeProjection, ThreadProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { switchSides } from "./switchNotice.js";

const thread = (fields: Record<string, unknown>) =>
  ({ threadId: "t1", provider: "droid", worktreeId: "w1", ...fields }) as ThreadProjection;

const providers = [
  {
    provider: "droid",
    displayName: "Droid",
    status: "found",
    path: "droid",
    models: [{ id: "star-6.3", label: "Star 6.3", isDefault: true }],
  },
  {
    provider: "claude-code",
    displayName: "Claude Code",
    status: "found",
    path: "claude",
    models: [{ id: "opus", label: "Opus 5.5" }],
  },
] as RuntimeProjection["providers"];

describe("switchSides", () => {
  it("names each end by its model, or the model the agent runs by default", () => {
    expect(switchSides(thread({}), thread({ provider: "claude-code", model: "opus" }), providers)).toEqual({
      from: { provider: "droid", label: "Star 6.3" },
      to: { provider: "claude-code", label: "Opus 5.5" },
    });
  });

  it("falls back to the agent's name when it lists no default model", () => {
    const sides = switchSides(thread({ provider: "codex" }), thread({ provider: "claude-code" }), providers);
    expect(sides?.from.label).toBe("Codex");
    expect(sides?.to.label).toBe("Claude Code");
  });

  it("names the login on both ends when only the login changed", () => {
    const labels = new Map([["work", "Work key"]]);
    expect(switchSides(thread({}), thread({ accountId: "work" }), providers, labels)).toEqual({
      from: { provider: "droid", label: "Star 6.3", account: "Usual login" },
      to: { provider: "droid", label: "Star 6.3", account: "Work key" },
    });
  });

  it("leaves a move to another branch to the text notice", () => {
    expect(switchSides(thread({}), thread({ worktreeId: "w2" }), providers)).toBeUndefined();
  });
});
