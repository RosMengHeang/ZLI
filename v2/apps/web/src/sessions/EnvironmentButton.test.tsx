// @vitest-environment jsdom

import { CommandId, type GitBranchesResult, type ReviewProjection } from "@zli-v2/contracts";
import { act, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { refreshPullRequest, resetPullRequestStoreForTests } from "../review/pullRequestStore.js";
import { buttonByLabel, cleanupRuntimeRenders, renderWithRuntime, worktree } from "../review/testRuntime.js";
import { commitPlan, EnvironmentButton, shortPath } from "./EnvironmentButton.js";

const BRANCHES: GitBranchesResult = {
  current: "feature",
  defaultBranch: "main",
  local: ["feature", "main"],
  remote: ["feature", "main"],
  details: { feature: { upstream: { name: "origin/feature", ahead: 0, behind: 0 } } },
};

const file = (path: string, staged: boolean, unstaged: boolean, additions = 3, deletions = 1) => ({
  path,
  kind: "modified" as const,
  staged,
  unstaged,
  additions,
  deletions,
  binary: false,
});

function review(files: ReviewProjection["files"], change: Partial<ReviewProjection> = {}): ReviewProjection {
  return {
    worktreeId: worktree.worktreeId,
    baseRef: "HEAD",
    branch: "feature",
    state: files.length > 0 ? "changes" : "clean",
    files,
    conflictFiles: [],
    updatedAt: "2026-01-01T10:00:00.000Z",
    ...change,
  };
}

let setReview: (next: ReviewProjection | undefined) => void = () => undefined;

function Harness({
  initial,
  noGit = false,
  onOpenChanges = () => undefined,
}: {
  initial: ReviewProjection | undefined;
  noGit?: boolean;
  onOpenChanges?: () => void;
}) {
  const [current, set] = useState(initial);
  setReview = set;
  return <EnvironmentButton worktree={worktree} review={current} noGit={noGit} onOpenChanges={onOpenChanges} />;
}

const popover = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="Environment"]');
const inPopover = (text: string) =>
  [...(popover()?.querySelectorAll("button") ?? [])].find((button) => button.textContent?.includes(text));

async function open() {
  await act(async () => {
    buttonByLabel("Environment")?.click();
  });
}

afterEach(async () => {
  await cleanupRuntimeRenders();
  resetPullRequestStoreForTests();
});

describe("commitPlan", () => {
  it("commits and pushes changes, pushes waiting commits, and says why when there is nothing to do", () => {
    expect(commitPlan(undefined, BRANCHES)).toMatchObject({ kind: "none", reason: "Reading the changes." });
    expect(commitPlan(review([file("a.ts", false, true)]), BRANCHES)).toEqual({
      kind: "commit",
      push: true,
      staged: false,
    });
    expect(
      commitPlan(review([file("a.ts", true, false)]), { ...BRANCHES, remote: [], defaultBranch: undefined }),
    ).toEqual({ kind: "commit", push: false, staged: true });
    expect(commitPlan(review([file("a.ts", false, true)], { state: "conflicted" }), BRANCHES)).toMatchObject({
      kind: "none",
    });
    expect(commitPlan(review([]), BRANCHES)).toEqual({ kind: "none", reason: "No changes to commit.", push: true });
    const ahead = { ...BRANCHES, details: { feature: { upstream: { name: "origin/feature", ahead: 2, behind: 0 } } } };
    expect(commitPlan(review([]), ahead)).toMatchObject({
      kind: "push",
      reason: "2 commits to push against origin/feature.",
    });
    const unpublished = { ...BRANCHES, current: "fix", local: ["fix", "main"], details: {} };
    expect(commitPlan(review([]), unpublished)).toEqual({ kind: "push", reason: "fix is not on origin yet." });
    // Committed changes against another base leave nothing to commit.
    expect(commitPlan(review([file("a.ts", false, false)], { baseRef: "main" }), BRANCHES).kind).toBe("none");
  });
});

describe("shortPath", () => {
  it("keeps the end of a long path", () => {
    expect(shortPath("C:/app")).toBe("C:/app");
    expect(shortPath("C:\\Users\\dev\\AppData\\Local\\Temp\\zli-v2-e2e-abc\\worktrees\\codex-xg5g", 30)).toBe(
      "…\\worktrees\\codex-xg5g",
    );
    expect(shortPath("/home/dev/a-very-long-folder-name-that-goes-on-and-on", 20).length).toBeLessThanOrEqual(20);
  });
});

describe("EnvironmentButton", () => {
  it("reads the changes when opened, then shows the folder, totals, and branch", async () => {
    const opened = vi.fn();
    const commands = await renderWithRuntime(<Harness initial={undefined} onOpenChanges={opened} />, (command) =>
      command.type === "review.git.branches" ? { result: BRANCHES } : { result: {} },
    );
    await open();
    expect(commands).toContainEqual({ type: "review.refresh", worktreeId: worktree.worktreeId, baseRef: "HEAD" });
    expect(inPopover("Changes")?.textContent).toContain("Reading");
    expect(popover()?.textContent).toContain("Local");
    expect(popover()?.textContent).toContain("C:/app");
    await act(async () => setReview(review([file("a.ts", false, true, 1200, 4), file("b.ts", false, true, 30, 0)])));
    expect(inPopover("Changes")?.textContent).toBe("Changes+1,230−4");
    expect(buttonByLabel("Branch feature")).toBeDefined();
    expect(inPopover("Commit and push")?.disabled).toBe(true);
    expect(popover()?.textContent).toContain(
      "Commits every change, new files included, then pushes the branch to origin.",
    );
    await act(async () => {
      inPopover("Changes")?.click();
    });
    expect(opened).toHaveBeenCalledOnce();
    expect(popover()).toBeNull();
  });

  it("commits, waits for Git's answer, then pushes", async () => {
    const commands = await renderWithRuntime(<Harness initial={review([file("a.ts", false, true)])} />, (command) =>
      command.type === "review.git.branches"
        ? { result: BRANCHES }
        : command.type === "review.pr.push"
          ? { result: { branch: "feature", remote: "origin" } }
          : { result: {} },
    );
    await open();
    const input = popover()?.querySelector<HTMLInputElement>('input[aria-label="Commit message"]');
    if (!input) throw new Error("no commit field");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "Fix the form");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      inPopover("Commit and push")?.click();
    });
    expect(commands).toContainEqual({
      type: "review.commit",
      worktreeId: worktree.worktreeId,
      message: "Fix the form",
    });
    expect(commands.some((command) => command.type === "review.pr.push")).toBe(false);
    expect(inPopover("Committing")).toBeDefined();
    await act(async () => setReview(review([], { updatedAt: "2026-01-01T10:01:00.000Z" })));
    await vi.waitFor(() => expect(popover()?.textContent).toContain("Committed and pushed feature to origin."));
    expect(commands.some((command) => command.type === "review.pr.push")).toBe(true);
  });

  it("shows Git's error and does not push when the commit fails", async () => {
    const commands = await renderWithRuntime(<Harness initial={review([file("a.ts", true, false)])} />, (command) =>
      command.type === "review.git.branches" ? { result: BRANCHES } : { result: {} },
    );
    await open();
    const input = popover()?.querySelector<HTMLInputElement>('input[aria-label="Commit message"]');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "Fix");
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(popover()?.textContent).toContain("Commits only the staged changes");
    await act(async () => {
      input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await act(async () =>
      setReview(
        review([file("a.ts", true, false)], { updatedAt: "2026-01-01T10:01:00.000Z", errorMessage: "hook failed" }),
      ),
    );
    expect(popover()?.querySelector('[role="alert"]')?.textContent).toBe("hook failed");
    expect(commands.some((command) => command.type === "review.pr.push")).toBe(false);
  });

  it("shows only the folder for a project without Git, and closes on Escape", async () => {
    const commands = await renderWithRuntime(<Harness initial={undefined} noGit />, () => ({ result: {} }));
    await open();
    expect(popover()?.textContent).toContain("not a Git repository");
    expect(inPopover("Changes")).toBeUndefined();
    expect(commands).toEqual([]);
    await act(async () => {
      popover()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(popover()).toBeNull();
    expect(document.activeElement).toBe(buttonByLabel("Environment"));
  });
});

function CardHarness({
  initial,
  onOpenChanges = () => undefined,
}: {
  initial: ReviewProjection | undefined;
  onOpenChanges?: () => void;
}) {
  const [host, setHost] = useState<HTMLDivElement | null>(null);
  const [current, set] = useState(initial);
  setReview = set;
  return (
    <>
      <div ref={setHost} data-testid="card-host" />
      <EnvironmentButton
        worktree={worktree}
        review={current}
        noGit={false}
        onOpenChanges={onOpenChanges}
        card={{
          open: true,
          host,
          onOpenChange: () => undefined,
          subAgentRef: (node) => node?.setAttribute("data-testid", "sub-agent-host"),
        }}
      />
    </>
  );
}

const card = () => document.querySelector<HTMLElement>('section[aria-label="Chat overview"]');
const inCard = (text: string) =>
  [...(card()?.querySelectorAll("button") ?? [])].find((button) => button.textContent?.includes(text));

describe("EnvironmentButton card", () => {
  it("is one Environment well of blocks, with no Context card, and Review opens Changes", async () => {
    const opened = vi.fn();
    await renderWithRuntime(
      <CardHarness
        initial={review([file("src/a.ts", false, true, 40, 2), file("b.ts", false, true, 1, 1)])}
        onOpenChanges={opened}
      />,
      (command) => (command.type === "review.git.branches" ? { result: BRANCHES } : { result: {} }),
    );
    const well = card()?.querySelector('section.zli-well[aria-label="Environment"]');
    expect(well).not.toBeNull();
    // Local is said by the machine row under the folder, not by the folder row.
    expect(well?.querySelector(".env-where")?.textContent).toContain("C:/app");
    expect(well?.querySelector(".env-where")?.textContent).not.toContain("Local");
    // The context moved to the composer's ring.
    expect(card()?.querySelector('[aria-label="Context"]')).toBeNull();
    expect(card()?.textContent).not.toContain("Session usage");
    const changes = well?.querySelector('[aria-label="Changes"]');
    expect(well?.lastElementChild?.getAttribute("data-testid")).toBe("sub-agent-host");
    expect(changes?.textContent).toContain("2 files not committed");
    expect([...(changes?.querySelectorAll(".ov-file-name") ?? [])].map((name) => name.textContent)).toEqual([
      "a.ts",
      "b.ts",
    ]);
    await act(async () => changes?.querySelector<HTMLButtonElement>('button[aria-label="Review changes"]')?.click());
    expect(opened).toHaveBeenCalledOnce();
  });

  it("has no commit row when nothing waits, and says once that nothing changed", async () => {
    await renderWithRuntime(<CardHarness initial={review([])} />, (command) =>
      command.type === "review.git.branches" ? { result: BRANCHES } : { result: {} },
    );
    expect(inCard("Commit & push")).toBeUndefined();
    expect(card()?.textContent).not.toContain("Up to date");
    expect(card()?.querySelector('[aria-label="Changes"]')?.textContent).toContain("No changes yet");
  });

  it("switches branch from a dropdown list instead of a dialog", async () => {
    const commands = await renderWithRuntime(<CardHarness initial={review([])} />, (command) =>
      command.type === "review.git.branches" || command.type === "review.git.switchBranch"
        ? { result: { ...BRANCHES, current: command.type === "review.git.switchBranch" ? "main" : "feature" } }
        : { result: {} },
    );
    await act(async () => buttonByLabel("Branch feature. Switch branch")?.click());
    const item = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (entry) => entry.textContent?.trim() === "main",
    );
    expect(item).toBeDefined();
    await act(async () => item?.click());
    expect(commands).toContainEqual({ type: "review.git.switchBranch", worktreeId: worktree.worktreeId, name: "main" });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("explains a failed switch under the branch row, not in the commit panel, until dismissed", async () => {
    await renderWithRuntime(<CardHarness initial={review([])} />, (command) =>
      command.type === "review.git.switchBranch"
        ? { error: "Switching to main would overwrite uncommitted changes." }
        : command.type === "review.git.branches"
          ? { result: BRANCHES }
          : { result: {} },
    );
    await act(async () => buttonByLabel("Branch feature. Switch branch")?.click());
    const item = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (entry) => entry.textContent?.trim() === "main",
    );
    await act(async () => item?.click());
    const problem = card()?.querySelector(".env-branch-error");
    expect(problem?.textContent).toContain("would overwrite uncommitted changes");
    expect(card()?.querySelector(".env-commit-panel")).toBeNull();
    await act(async () => problem?.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')?.click());
    expect(card()?.querySelector(".env-branch-error")).toBeNull();
  });

  it("says what Commit & push will do, and offers to commit without pushing", async () => {
    const commands = await renderWithRuntime(
      <CardHarness initial={review([file("a.ts", false, true)])} />,
      (command) => (command.type === "review.git.branches" ? { result: BRANCHES } : { result: {} }),
    );
    const row = inCard("Commit & push");
    // The files are counted once, above the row.
    expect(card()?.querySelector(".ov-local")?.textContent).toContain("1 file not committed");
    expect(row?.textContent).toBe("Commit & push");
    await act(async () => row?.click());
    expect(card()?.textContent).toContain(
      "Saves all 1 changed file as one commit on feature, then sends it to origin.",
    );
    const input = card()?.querySelector<HTMLInputElement>('input[aria-label="Commit message"]');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "Fix the header");
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => inCard("Commit only")?.click());
    expect(commands).toContainEqual({
      type: "review.commit",
      worktreeId: worktree.worktreeId,
      message: "Fix the header",
    });
    await act(async () =>
      setReview(review([file("a.ts", false, false)], { updatedAt: "2026-01-01T10:01:00.000Z", state: "clean" })),
    );
    expect(commands.some((command) => command.type === "review.pr.push")).toBe(false);
  });

  it("shows the pull request's title with one Merge button", async () => {
    await refreshPullRequest(
      async (request: unknown) => ({
        commandId: CommandId.parse((request as { commandId: string }).commandId),
        accepted: true,
        result: {
          branch: "feature",
          uncommittedFiles: 0,
          defaults: { title: "", body: "", base: "main" },
          pullRequest: {
            number: 139,
            url: "https://github.com/acme/app/pull/139",
            state: "OPEN",
            isDraft: false,
            title: "Welcome new installs with a three-step setup",
            checks: [{ name: "ci", state: "passed" }],
          },
        },
      }),
      worktree.worktreeId,
      true,
    );
    await renderWithRuntime(<CardHarness initial={review([])} />, (command) =>
      command.type === "review.git.branches" ? { result: BRANCHES } : { result: {} },
    );
    // With nothing to commit, the pull request's block takes the place of Changes.
    expect(card()?.querySelector('[aria-label="Changes"]')).toBeNull();
    expect(card()?.querySelector('section[aria-label="Pull request"] .ov-pr-title')?.textContent).toContain(
      "Welcome new installs with a three-step setup",
    );
    expect(card()?.textContent).toContain("#139");
    expect(card()?.querySelectorAll(".ov-pr")).toHaveLength(1);
    expect(card()?.textContent).not.toContain("Up to date");
    // A changed file brings Changes back, above the pull request.
    await act(async () => setReview(review([file("a.ts", false, true)])));
    const blocks = [...(card()?.querySelectorAll(".env-block-title") ?? [])].map((node) => node.textContent);
    expect(blocks).toEqual(["Changes", "Pull request"]);
    await act(async () => inCard("Merge")?.click());
    await vi.waitFor(() =>
      expect(document.querySelector('[role="dialog"][aria-label="Merge pull request"]')).not.toBeNull(),
    );
  });
});
