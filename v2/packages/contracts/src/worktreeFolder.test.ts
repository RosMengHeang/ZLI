import { describe, expect, it } from "vitest";

import { worktreeFolderName } from "./worktreeFolder.js";

describe("worktreeFolderName", () => {
  it("names the folder after the branch plus a piece of the worktree id", () => {
    expect(worktreeFolderName("main", "3ea17094-d208-4b11-b9e2-505537ffb985")).toBe("main-ffb985");
    expect(worktreeFolderName("fix/pr-speed", "f7b8f90d-9e62-4670-bfd2-f7904306893e")).toBe("fix-pr-speed-06893e");
  });

  it("gives two worktrees on the same branch different folders", () => {
    const first = worktreeFolderName("main", "3ea17094-d208-4b11-b9e2-505537ffb985");
    const second = worktreeFolderName("main", "f7b8f90d-9e62-4670-bfd2-f7904306893e");
    expect(first).not.toBe(second);
  });

  it("keeps only characters that are safe in a folder name, and stays short", () => {
    expect(worktreeFolderName("feat/Ünïcode branch:*?", "00000000-0000-4000-8000-000000000abc")).toBe(
      "feat-n-code-branch-000abc",
    );
    expect(worktreeFolderName("--/..", "00000000-0000-4000-8000-000000000abc")).toBe("worktree-000abc");
    const long = worktreeFolderName("a".repeat(200), "00000000-0000-4000-8000-000000000abc");
    expect(long).toBe(`${"a".repeat(40)}-000abc`);
  });

  it("never ends in a dot, which Windows drops from folder names", () => {
    expect(worktreeFolderName("release.", "00000000-0000-4000-8000-000000000abc")).toBe("release-000abc");
  });
});
