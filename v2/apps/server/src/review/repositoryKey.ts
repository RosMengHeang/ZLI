import { access, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

/**
 * What the worktrees of one repository have in common: its shared Git folder. A folder ZLI cannot place, or one
 * with Git settings of its own, is only the same as itself.
 */
export async function repositoryKey(cwd: string): Promise<string> {
  try {
    const dotGit = join(cwd, ".git");
    let gitDir = dotGit;
    let common = dotGit;
    if (!(await stat(dotGit)).isDirectory()) {
      const link = /^gitdir: (.+)/u.exec(await readFile(dotGit, "utf8"))?.[1]?.trim();
      if (!link) return cwd;
      gitDir = resolve(cwd, link);
      common = await readFile(join(gitDir, "commondir"), "utf8").then(
        (path) => resolve(gitDir, path.trim()),
        () => gitDir,
      );
    }
    const ownSettings = await access(join(gitDir, "config.worktree")).then(
      () => true,
      () => false,
    );
    return ownSettings ? cwd : common;
  } catch {
    return cwd;
  }
}
