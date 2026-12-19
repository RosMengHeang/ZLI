import type { WorktreeProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { branchChoices, filterBranches } from "./branches.js";

const worktree = (worktreeId: string, branch: string): WorktreeProjection =>
  ({ worktreeId, branch, status: "ready", projectId: "p", path: `/w/${branch}` }) as unknown as WorktreeProjection;

const checkout = worktree("c", "main");
const feature = worktree("f", "feature/login");

const result = {
  current: "main",
  defaultBranch: "main",
  local: ["zeta", "main", "feature/login", "busy"],
  remote: ["main", "release/1.4", "HEAD"],
  details: { busy: { worktreePath: "/elsewhere/busy" } },
};

describe("branchChoices", () => {
  it("puts the checkout's branch first, then worktrees, then the rest, then origin-only branches", () => {
    const choices = branchChoices(result, [checkout, feature], checkout);
    expect(choices.map((choice) => choice.branch)).toEqual(["main", "feature/login", "busy", "zeta", "release/1.4"]);
  });

  it("knows where each branch puts the chat", () => {
    const choices = branchChoices(result, [checkout, feature], checkout);
    const by = (name: string) => choices.find((choice) => choice.branch === name);
    expect(by("main")?.target).toEqual({ kind: "checkout" });
    expect(by("feature/login")?.target).toEqual({ kind: "existing", worktreeId: "f" });
    expect(by("zeta")?.target).toEqual({ kind: "branch", branch: "zeta" });
    expect(by("release/1.4")).toMatchObject({ remoteOnly: true, target: { kind: "branch", branch: "release/1.4" } });
    expect(by("busy")?.unavailable).toBe(true);
  });

  it("filters by every word typed", () => {
    const choices = branchChoices(result, [checkout, feature], checkout);
    expect(filterBranches(choices, "fea log").map((choice) => choice.branch)).toEqual(["feature/login"]);
    expect(filterBranches(choices, "  ")).toHaveLength(choices.length);
  });
});
