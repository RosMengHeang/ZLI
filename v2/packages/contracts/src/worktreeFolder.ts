const MAX_BRANCH_PART = 40;

/**
 * The folder name for a new worktree: its branch, made safe for a folder name, plus the end of its worktree id.
 * A worktree can switch branch and keep its folder, so a name made from the branch alone can already be in use
 * when another worktree asks for that branch. The id part keeps every worktree's folder its own.
 */
export function worktreeFolderName(branch: string, worktreeId: string): string {
  const trim = (value: string) => value.replace(/^[-.]+|[-.]+$/gu, "");
  const slug =
    trim(trim(branch.replace(/[^a-zA-Z0-9._-]/gu, "-").replace(/-{2,}/gu, "-")).slice(0, MAX_BRANCH_PART)) ||
    "worktree";
  const suffix = worktreeId
    .replace(/[^a-zA-Z0-9]/gu, "")
    .slice(-6)
    .toLowerCase();
  return `${slug}-${suffix}`;
}
