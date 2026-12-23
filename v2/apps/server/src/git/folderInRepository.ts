import { stat } from "node:fs/promises";
import { join } from "node:path";

import type { GitProcess } from "./GitProcess.js";

/**
 * Where `cwd` sits inside its repository, such as "packages/app/", or "" at the top and outside any repository. Git
 * prints most paths from the top of the repository, while commands and the file system take them from `cwd`.
 *
 * Never remembered: a project's repository can become part of a larger one while ZLI runs.
 */
export async function folderInRepository(git: Pick<GitProcess, "run">, cwd: string): Promise<string> {
  // A worktree or checkout at the top has its own .git, which answers without starting a process.
  const own = await stat(join(cwd, ".git")).catch(() => undefined);
  if (own?.isFile() || (own && (await stat(join(cwd, ".git", "HEAD")).catch(() => undefined)))) return "";
  try {
    // Only the last line break is git's; a folder's name can hold others.
    return (await git.run(["rev-parse", "--show-prefix"], { cwd })).stdout.replace(/\r?\n$/u, "");
  } catch (error) {
    if (error instanceof Error && /not a git repository/iu.test(error.message)) return "";
    throw error;
  }
}
