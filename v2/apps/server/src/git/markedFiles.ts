import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";

import { parseStatusZ } from "../review/gitStatus.js";
import type { GitProcess } from "./GitProcess.js";

type Git = Pick<GitProcess, "run">;

const MAX_LIST_BYTES = 64 * 1024 * 1024;

/**
 * The tag `git ls-files -v` gives each tracked file, by its path from the top of the repository: "S" when it is
 * marked skip-worktree, and lowercase when it is marked assume-unchanged. People mark files such as a local config
 * so that git leaves their edits out of every status and commit.
 */
export async function indexTags(git: Git, cwd: string, signal?: AbortSignal): Promise<Map<string, string>> {
  const { stdout } = await git.run(["ls-files", "-v", "--full-name", "-z", "--", ":/"], {
    cwd,
    maxOutputBytes: MAX_LIST_BYTES,
    ...(signal ? { signal } : {}),
  });
  return new Map(
    stdout
      .split("\0")
      .filter((line) => line[1] === " ")
      .map((line) => [line.slice(2), line.charAt(0)]),
  );
}

export function isMarked(tag: string): boolean {
  return tag === "S" || isAssumed(tag);
}

export function isAssumed(tag: string): boolean {
  return /[a-z]/u.test(tag);
}

const HASH_BATCH = 50;

/**
 * The files whose tag passes `wanted` and whose text on disk differs from the index, by their path from the top of the
 * repository. Git itself reports none of these as changed.
 */
export async function editedMarkedFiles(git: Git, cwd: string, wanted: (tag: string) => boolean): Promise<string[]> {
  const listed = await git.run(["ls-files", "-v", "-s", "--full-name", "-z", "--", ":/"], {
    cwd,
    maxOutputBytes: MAX_LIST_BYTES,
  });
  const marked = listed.stdout.split("\0").flatMap((line) => {
    const [, tag = "", mode, oid = "", path = ""] = /^(.) (\d+) ([\da-f]+) \d\t(.+)$/su.exec(line) ?? [];
    // Mode 160000 is a repository inside this one, which has no text of its own here.
    return path && mode !== "160000" && wanted(tag) ? [{ oid, path }] : [];
  });
  if (marked.length === 0) return [];
  const top = await topOf(git, cwd);
  const edited: string[] = [];
  for (let start = 0; start < marked.length; start += HASH_BATCH) {
    const batch: typeof marked = [];
    for (const file of marked.slice(start, start + HASH_BATCH)) {
      if (await lstat(join(top, file.path)).catch(() => undefined)) batch.push(file);
    }
    if (batch.length === 0) continue;
    // Hashed the way git would add them, so a file that differs only in its line endings counts as the same.
    const hashed = await git.run(["hash-object", "--", ...batch.map((file) => file.path)], { cwd: top });
    const oids = hashed.stdout.trim().split(/\r?\n/u);
    edited.push(...batch.filter((file, index) => file.oid !== oids[index]).map((file) => file.path));
  }
  return edited;
}

/** Whether two worktrees of a repository hold the same bytes in `path`, given from their top. */
export async function sameFile(git: Git, cwd: string, other: string, path: string): Promise<boolean> {
  try {
    const [left, right] = await Promise.all([topOf(git, cwd), topOf(git, other)]);
    return (await readFile(join(left, path))).equals(await readFile(join(right, path)));
  } catch {
    return false;
  }
}

async function topOf(git: Git, cwd: string): Promise<string> {
  return (await git.run(["rev-parse", "--show-toplevel"], { cwd })).stdout.replace(/\r?\n$/u, "");
}

/**
 * Why merging `ref` into the checkout at `cwd` must not be tried, when that would lose the person's edits. A merge
 * that git refuses to start puts files marked assume-unchanged back to their committed text, so with such files
 * around, what git would refuse is found before asking it.
 */
export async function mergeBlocker(git: Git, cwd: string, ref: string): Promise<string | undefined> {
  const assumed = [...(await indexTags(git, cwd))].filter(([, tag]) => isAssumed(tag)).map(([path]) => path);
  if (assumed.length === 0) return undefined;
  const options = { cwd, maxOutputBytes: MAX_LIST_BYTES };
  const [incoming, status] = await Promise.all([
    git.run(["diff", "--name-only", "--no-renames", "-z", `HEAD...${ref}`], options),
    git.run(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], options),
  ]);
  const changes = incoming.stdout.split("\0").filter(Boolean);
  const inTheWay = (paths: readonly string[]) => {
    const exact = new Set(paths);
    const folders = new Set(paths.flatMap(foldersOf));
    // A file can also stand where the branch has a folder, or the other way round.
    return changes.find((path) => exact.has(path) || folders.has(path) || foldersOf(path).some((at) => exact.has(at)));
  };
  const marked = inTheWay(assumed);
  if (marked) {
    return `Merging would replace your local version of ${marked}, which is marked assume-unchanged. Move your changes out of the file and unmark it, then merge again.`;
  }
  const changed = inTheWay(parseStatusZ(status.stdout).map((entry) => entry.path));
  return changed ? `Local changes to ${changed} are in the way of this merge. Commit or move them first.` : undefined;
}

/** "a/b/c" is in "a" and "a/b". */
function foldersOf(path: string): string[] {
  const parts = path.split("/").slice(0, -1);
  return parts.map((_, index) => parts.slice(0, index + 1).join("/"));
}
