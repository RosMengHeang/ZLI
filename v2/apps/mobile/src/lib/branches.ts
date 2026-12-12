import type { GitBranchesResult, WorktreeProjection } from "@zli-v2/contracts";

/** Where a picked branch puts the new chat. */
export type BranchTarget =
  | { kind: "checkout" }
  | { kind: "existing"; worktreeId: string }
  | { kind: "branch"; branch: string };

export type BranchChoice = {
  branch: string;
  target: BranchTarget;
  /** Only on origin: picking it makes a local branch that tracks it. */
  remoteOnly: boolean;
  isDefault: boolean;
  /** Checked out in a folder ZLI does not list, so it cannot be opened here. */
  unavailable: boolean;
  /** Words under the name: where it is checked out, if anywhere. */
  note: string | undefined;
};

/**
 * The project's branches as places a chat can work: the checkout's own branch first, then the default branch, the
 * branches that already have a worktree, and the rest by name. Remote branches without a local copy come last.
 */
export function branchChoices(
  result: GitBranchesResult,
  worktrees: readonly WorktreeProjection[],
  checkout: WorktreeProjection | undefined,
): BranchChoice[] {
  const local = new Set(result.local);
  const names = [...result.local, ...result.remote.filter((name) => !local.has(name) && name !== "HEAD")];
  const choices = names.map((branch): BranchChoice => {
    const remoteOnly = !local.has(branch);
    const isDefault = branch === result.defaultBranch;
    if (checkout && checkout.branch === branch) {
      return {
        branch,
        target: { kind: "checkout" },
        remoteOnly,
        isDefault,
        unavailable: false,
        note: "Project folder",
      };
    }
    const worktree = worktrees.find(
      (candidate) => candidate.branch === branch && candidate.worktreeId !== checkout?.worktreeId,
    );
    if (worktree) {
      return {
        branch,
        target: { kind: "existing", worktreeId: worktree.worktreeId },
        remoteOnly,
        isDefault,
        unavailable: false,
        note: "Has a worktree",
      };
    }
    const elsewhere = result.details?.[branch]?.worktreePath;
    return {
      branch,
      target: { kind: "branch", branch },
      remoteOnly,
      isDefault,
      unavailable: elsewhere !== undefined,
      note: elsewhere ? "Checked out in another folder" : remoteOnly ? "On origin" : undefined,
    };
  });
  const rank = (choice: BranchChoice) =>
    choice.target.kind === "checkout"
      ? 0
      : choice.isDefault
        ? 1
        : choice.target.kind === "existing"
          ? 2
          : choice.remoteOnly
            ? 4
            : 3;
  return choices.sort((left, right) => rank(left) - rank(right) || left.branch.localeCompare(right.branch));
}

/** Branches whose name holds every word of the query, in any case. */
export function filterBranches(choices: readonly BranchChoice[], query: string): BranchChoice[] {
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return [...choices];
  return choices.filter((choice) => words.every((word) => choice.branch.toLowerCase().includes(word)));
}
