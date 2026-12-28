import { lstat, mkdir, readFile, realpath, stat, symlink } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

import type { GitProcess } from "../git/GitProcess.js";
import { copyTree, isWithin, nearestExistingAncestor } from "./WorktreeCopy.js";

export type WorktreeIncludeSkipReason =
  | "missing"
  | "glob"
  | "negation"
  | "traversal"
  | "tracked"
  | "not_ignored"
  | "mark_not_set"
  | "target_exists";

export type WorktreeIncludeReport = {
  copied: string[];
  skipped: Array<{ entry: string; reason: WorktreeIncludeSkipReason }>;
};

export async function applyWorktreeInclude(options: {
  repoPath: string;
  worktreePath: string;
  /** Where the project sits inside the worktree, such as "packages/app/". Files go to the same place there. */
  folder?: string;
  git: Pick<GitProcess, "run">;
  configPath?: string;
  platform?: NodeJS.Platform;
}): Promise<WorktreeIncludeReport> {
  const report: WorktreeIncludeReport = { copied: [], skipped: [] };
  const configPath = options.configPath ?? resolve(options.repoPath, ".worktreeinclude");
  let config: string;
  try {
    config = await readFile(configPath, "utf8");
  } catch (error) {
    if (isNotFoundError(error)) return report;
    throw error;
  }

  const repoRoot = await realpath(options.repoPath);
  const worktreeRoot = await realpath(options.worktreePath);
  const linkFilter =
    (options.platform ?? process.platform) === "win32"
      ? async (source: string, target: string) => {
          const outcome = await copyFolderLink(source, target, repoRoot, worktreeRoot, options.folder);
          if (outcome === "unsafe") {
            report.skipped.push({
              entry: relative(options.repoPath, source).split(sep).join("/"),
              reason: "traversal",
            });
          }
          return outcome === "copy";
        }
      : undefined;
  for (const line of config.split(/\r?\n/u)) {
    const entry = line.trim();
    if (!entry || entry.startsWith("#")) continue;
    const skip = validateEntry(entry);
    if (skip) {
      report.skipped.push({ entry, reason: skip });
      continue;
    }
    const sourcePath = resolve(options.repoPath, entry);
    const targetPath = resolve(options.worktreePath, options.folder ?? "", entry);
    if (!isWithin(resolve(options.repoPath), sourcePath) || !isWithin(resolve(options.worktreePath), targetPath)) {
      report.skipped.push({ entry, reason: "traversal" });
      continue;
    }
    if (!(await exists(sourcePath))) {
      report.skipped.push({ entry, reason: "missing" });
      continue;
    }
    const [tracked, ignored] = await Promise.all([
      isTracked(options.git, options.repoPath, entry),
      isIgnored(options.git, options.repoPath, entry),
    ]);
    if (tracked || !ignored) {
      report.skipped.push({ entry, reason: tracked ? "tracked" : "not_ignored" });
      continue;
    }
    if (await exists(targetPath)) {
      report.skipped.push({ entry, reason: "target_exists" });
      continue;
    }
    // The branch can hold a link where one of the folders on the way would be.
    const root = await realpath(options.worktreePath);
    const place = await nearestExistingAncestor(
      resolve(root, relative(resolve(options.worktreePath), targetPath)),
      root,
    );
    if (place !== root && !isWithin(root, place)) {
      report.skipped.push({ entry, reason: "traversal" });
      continue;
    }
    // Or a file.
    if (!(await lstat(place)).isDirectory()) {
      report.skipped.push({ entry, reason: "target_exists" });
      continue;
    }
    const skippedBefore = report.skipped.length;
    await mkdir(dirname(targetPath), { recursive: true });
    await copyTree(sourcePath, targetPath, {
      recursive: true,
      errorOnExist: true,
      force: false,
      ...(linkFilter ? { filter: linkFilter } : {}),
    });
    // The entry itself can be a link that was refused, which leaves nothing copied.
    if (report.skipped.length === skippedBefore || (await exists(targetPath))) report.copied.push(entry);
  }
  return report;
}

/**
 * Windows lets only administrators and developer mode make symbolic links, so copying a pnpm node_modules failed
 * and took the worktree with it. Anyone may make a junction, which does the same for a folder. It points at the
 * same place inside the worktree, never back into the project: `git worktree remove` before Git 2.54 empties the
 * folder a junction leads to. The branch can hold a link where a folder on that way would be, so the real place
 * is checked, and a link that would leave the worktree is not made. A link to somewhere outside the project stays
 * a link.
 */
async function copyFolderLink(
  source: string,
  target: string,
  repoRoot: string,
  worktreeRoot: string,
  folderInWorktree = "",
): Promise<"copy" | "linked" | "unsafe"> {
  if (!(await lstat(source)).isSymbolicLink()) return "copy";
  const folder = await realpath(source).catch(() => undefined);
  if (!folder || !isWithin(repoRoot, folder) || !(await stat(folder)).isDirectory()) return "copy";
  const destination = resolve(worktreeRoot, folderInWorktree, relative(repoRoot, folder));
  // One level below the destination, so the destination itself is looked at first. A dangling link has no real place.
  const place = await nearestExistingAncestor(resolve(destination, "child"), worktreeRoot).catch(() => undefined);
  if (!place || !isWithin(worktreeRoot, place, true)) return "unsafe";
  await symlink(destination, target, "junction");
  return "linked";
}

function validateEntry(entry: string): WorktreeIncludeSkipReason | undefined {
  if (entry.startsWith("!")) return "negation";
  if (/[?*[]/u.test(entry)) return "glob";
  if (isAbsolute(entry) || entry.split(/[\\/]/u).some((part) => part === "..")) return "traversal";
  return undefined;
}

async function isTracked(git: Pick<GitProcess, "run">, repoPath: string, entry: string): Promise<boolean> {
  try {
    await git.run(["ls-files", "--error-unmatch", "--", entry], { cwd: repoPath });
    return true;
  } catch {
    return false;
  }
}

async function isIgnored(git: Pick<GitProcess, "run">, repoPath: string, entry: string): Promise<boolean> {
  try {
    await git.run(["check-ignore", "--quiet", "--", entry], { cwd: repoPath });
    return true;
  } catch {
    return false;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isNotFoundError(error)) return false;
    throw error;
  }
}

function isNotFoundError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}
