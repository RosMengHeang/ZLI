import { describe, expect, it } from "vitest";

import { guestBranchName, guestDiscardCommand, guestMergeCommand, guestModeOf, guestPermission } from "./guestWork.js";

describe("guest modes", () => {
  it("asks read-only, whatever access the buddy or the chat has", () => {
    expect(guestPermission("ask", "full-access", "full-access")).toBe("read-only");
    expect(guestPermission("ask", undefined, "supervised")).toBe("read-only");
  });

  it("works with the asked-for access, else the chat's, else full access", () => {
    expect(guestPermission("work", "supervised", "full-access")).toBe("supervised");
    expect(guestPermission("work", undefined, "supervised")).toBe("supervised");
    expect(guestPermission("work", undefined, undefined)).toBe("full-access");
  });

  it("names the copy's branch after the chat's branch and the agent, and keeps it unique", () => {
    expect(guestBranchName("main", "Owl", [])).toBe("main-owl");
    expect(guestBranchName("feat/login", "Sky Blue", ["feat/login"])).toBe("feat/login-sky-blue");
    expect(guestBranchName("main", "Owl", ["main-owl", "Main-Owl-2"])).toBe("main-owl-3");
  });

  it("reads a guest's mode from where it runs and its access", () => {
    expect(guestModeOf({ worktreeId: "copy", permissionMode: "full-access" }, "chat")).toBe("work");
    expect(guestModeOf({ worktreeId: "chat", permissionMode: "read-only" }, "chat")).toBe("ask");
    expect(guestModeOf({ worktreeId: "chat", permissionMode: "full-access" }, "chat")).toBeUndefined();
  });

  it("merges the copy into the chat's branch, and discards it with its branch", () => {
    expect(guestMergeCommand({ worktreeId: "copy", targetBranch: "main", name: "Owl" })).toEqual({
      type: "review.merge",
      worktreeId: "copy",
      targetRef: "main",
      commitMessage: "Work from Owl",
    });
    expect(guestDiscardCommand("copy")).toEqual({
      type: "worktree.remove",
      worktreeId: "copy",
      force: true,
      deleteBranch: true,
    });
  });
});
