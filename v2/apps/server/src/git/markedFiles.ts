import { createHash } from "node:crypto";
import { lstat, readlink } from "node:fs/promises";
import { join } from "node:path";

import { GitProcessError, type GitRunOptions } from "./GitProcess.js";
import { whenUnlocked } from "./whenUnlocked.js";

/** The part of GitProcess these need, so Changes can pass its own runner. */
export type Git = {
  run(args: readonly string[], options: GitRunOptions): Promise<{ stdout: string }>;
};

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

/** A file's entry in the index: its tag, file mode, and the id of its text there. */
export type IndexEntry = { tag: string; mode: string; oid: string };

/** The marked files `wanted` picks, by path from the top of the repository. Files in a conflict have no one entry. */
export async function markedEntries(
  git: Git,
  cwd: string,
  wanted: (tag: string) => boolean = isMarked,
): Promise<Map<string, IndexEntry>> {
  const { stdout } = await git.run(["ls-files", "-v", "-s", "--full-name", "-z", "--", ":/"], {
    cwd,
    maxOutputBytes: MAX_LIST_BYTES,
  });
  const entries = new Map<string, IndexEntry>();
  for (const line of stdout.split("\0")) {
    const [, tag = "", mode = "", oid = "", stage, path] = /^(.) (\d+) ([\da-f]+) (\d)\t(.+)$/su.exec(line) ?? [];
    if (path && stage === "0" && wanted(tag)) entries.set(path, { tag, mode, oid });
  }
  return entries;
}

export type OnDisk = { kind: "file" | "link"; oid: string; mode: number } | { kind: "folder" | "missing" | "other" };

/**
 * What is on disk at `paths` below `top`, with the ids git would give the text. A file is hashed the way git would add
 * it, so one that differs only in its line endings counts as the same. Links are never followed.
 */
export async function readOnDisk(git: Git, top: string, paths: Iterable<string>, oidLength: number) {
  const found = new Map<string, OnDisk>();
  const files: { path: string; mode: number }[] = [];
  for (const path of paths) {
    const info = await lstat(join(top, path)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
      throw error;
    });
    if (!info) found.set(path, { kind: "missing" });
    else if (info.isFile()) files.push({ path, mode: info.mode });
    else if (info.isSymbolicLink()) {
      const target = await readlink(join(top, path), { encoding: "buffer" });
      const hash = createHash(oidLength === 64 ? "sha256" : "sha1")
        .update(`blob ${target.length}\0`)
        .update(target);
      found.set(path, { kind: "link", oid: hash.digest("hex"), mode: info.mode });
    } else found.set(path, { kind: info.isDirectory() ? "folder" : "other" });
  }
  if (files.length > 0) {
    const input = files.map((file) => `${quoted(file.path)}\n`).join("");
    const options = { cwd: top, input, maxOutputBytes: MAX_LIST_BYTES };
    const oids = (await git.run(["hash-object", "--stdin-paths"], options)).stdout.trim().split(/\r?\n/u);
    if (oids.length !== files.length) throw new Error("Git could not read the marked files.");
    files.forEach((file, index) => {
      found.set(file.path, { kind: "file", oid: oids[index] ?? "", mode: file.mode });
    });
  }
  return found;
}

/** A path as git reads it from a list with one on each line. */
function quoted(path: string): string {
  if (!path.startsWith('"') && !path.includes("\n")) return path;
  return `"${path.replace(/[\\"]/gu, "\\$&").replaceAll("\n", "\\n")}"`;
}

/** Whether git tracks who may run a file here. Windows has no such bit, and some drives turn it off. */
export async function tracksModes(git: Git, cwd: string): Promise<boolean> {
  if (process.platform === "win32") return false;
  const set = await git.run(["config", "--type=bool", "--default=true", "core.fileMode"], { cwd });
  return set.stdout.trim() !== "false";
}

/** Whether what is on disk is the text git has for the file, with the same kind and, when tracked, run bit. */
export function isGitsVersion(entry: Pick<IndexEntry, "mode" | "oid">, disk: OnDisk, modes: boolean): boolean {
  if (disk.kind !== "file" && disk.kind !== "link") return false;
  if (disk.oid !== entry.oid) return false;
  // Without links on the drive, git keeps one as a plain file that holds its target.
  if (disk.kind === "link") return entry.mode === "120000";
  return entry.mode === "120000" || !modes || ((disk.mode & 0o100) !== 0) === (entry.mode === "100755");
}

/**
 * The files whose tag passes `wanted` and that differ on disk from the index, by their path from the top of the
 * repository, with what is there. Git itself reports none of these as changed. One deleted from disk has no text to
 * lose and is left out, as is a repository inside this one.
 */
export async function editedMarkedFiles(
  git: Git,
  cwd: string,
  wanted: (tag: string) => boolean = isMarked,
): Promise<Map<string, { entry: IndexEntry; disk: OnDisk }>> {
  const edited = new Map<string, { entry: IndexEntry; disk: OnDisk }>();
  const marked = [...(await markedEntries(git, cwd, wanted))].filter(([, entry]) => entry.mode !== "160000");
  const [first] = marked;
  if (!first) return edited;
  const modes = await tracksModes(git, cwd);
  const paths = marked.map(([path]) => path);
  const disk = await readOnDisk(git, await topOf(git, cwd), paths, first[1].oid.length);
  for (const [path, entry] of marked) {
    const found = disk.get(path);
    if (found && found.kind !== "missing" && !isGitsVersion(entry, found, modes))
      edited.set(path, { entry, disk: found });
  }
  return edited;
}

/** Whether two worktrees of a repository hold the same version of `path`, given from their top. */
export async function sameFile(git: Git, cwd: string, other: string, path: string): Promise<boolean> {
  try {
    const versions = await Promise.all(
      [cwd, other].map(async (folder) => (await readOnDisk(git, await topOf(git, folder), [path], 40)).get(path)),
    );
    const [left, right] = versions;
    return !!left && "oid" in left && !!right && "oid" in right && left.kind === right.kind && left.oid === right.oid;
  } catch {
    return false;
  }
}

export async function topOf(git: Git, cwd: string): Promise<string> {
  return (await git.run(["rev-parse", "--show-toplevel"], { cwd })).stdout.replace(/\r?\n$/u, "");
}

export const MARK_FLAGS = [
  ["--assume-unchanged", /[a-z]/u],
  ["--skip-worktree", /s/iu],
] as const;

/** One at a time per checkout: the first to finish would take the mark off the files the other still needs hidden. */
const turns = new Map<string, Promise<unknown>>();

type HidingOptions = {
  /** The branch `work` merges. */
  merging?: string;
  /** False for commands that only drop marks, or whose caller refuses the cases where they lose an edit. */
  hide?: boolean;
};

/**
 * Runs `work`, a git command that may write files or their index entries, without it losing edits in marked files or
 * their marks. A merge git gives up on, and a stash, put files marked assume-unchanged back to their committed text
 * without a word, but leave the ones marked skip-worktree alone. So the edited ones get that mark as well meanwhile.
 * A crash leaves at worst a file with one mark more, still hidden.
 */
export async function hidingEdits<T>(
  git: Git,
  cwd: string,
  work: () => Promise<T>,
  options: HidingOptions = {},
): Promise<T> {
  if ((await markedEntries(git, cwd)).size === 0) return work();
  const top = await topOf(git, cwd);
  const turn = (turns.get(top) ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => hideDuring(git, top, work, options));
  turns.set(top, turn);
  try {
    return await turn;
  } finally {
    if (turns.get(top) === turn) turns.delete(top);
  }
}

async function hideDuring<T>(
  git: Git,
  top: string,
  work: () => Promise<T>,
  { merging, hide = true }: HidingOptions,
): Promise<T> {
  const before = await indexTags(git, top);
  const edited = hide ? [...(await editedMarkedFiles(git, top)).keys()] : [];
  if (merging && edited.length > 0) await assertNoConflictIn(git, top, edited, merging);
  const hidden = edited.filter((path) => before.get(path) === "h");
  const setMark = async (flag: string, paths: readonly string[]) => {
    if (paths.length === 0) return;
    const input = paths.map((path) => `${path}\0`).join("");
    await whenUnlocked(() => git.run(["update-index", flag, "-z", "--stdin"], { cwd: top, input }));
  };
  let result: { value: T } | { error: unknown };
  try {
    await setMark("--skip-worktree", hidden);
    const now = hidden.length > 0 ? await indexTags(git, top) : before;
    // In a sparse checkout git decides on this mark by itself, and takes it off files that are on disk.
    const exposed = hidden.find((path) => now.get(path) !== "s");
    if (exposed) {
      throw new Error(
        `Git could lose your local version of ${exposed} here: it is marked assume-unchanged in a sparse checkout. Move your changes out of the file, then try again.`,
      );
    }
    result = { value: await work() };
  } catch (error) {
    result = { error };
  }
  const now = await indexTags(git, top);
  // Git drops marks from entries it writes, and the next commit of everything would take in what they hid. A file
  // in a conflict (M) cannot be marked, and the person has to see it.
  const marked = [...before].filter(([path, tag]) => isMarked(tag) && now.has(path) && now.get(path) !== "M");
  for (const [flag, mark] of MARK_FLAGS) {
    const lost = marked.filter(([path, tag]) => mark.test(tag) && !mark.test(now.get(path) ?? ""));
    await setMark(
      flag,
      lost.map(([path]) => path),
    );
  }
  // Last, so no file is without a mark in between.
  const extra = hidden.filter((path) => /s/iu.test(now.get(path) ?? ""));
  try {
    await setMark("--no-skip-worktree", extra);
  } catch {
    // Said this once: with the mark on, the file is not one ZLI hides again.
    const said = "error" in result ? messageOf(result.error) : "Git finished.";
    const files = extra.map((path) => `"${path}"`).join(" ");
    throw new Error(
      `${said} ZLI could not take its extra mark off your local edits. Run git update-index --no-skip-worktree ${files} in ${top}.`,
    );
  }
  if ("error" in result) throw result.error;
  return result.value;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Git refuses a merge that changes a file with local edits, except when the file is part of a conflict it shows, such
 * as one the branch deleted: then it writes over the file whatever its mark. Merging in memory first tells.
 */
async function assertNoConflictIn(git: Git, top: string, edited: readonly string[], ref: string): Promise<void> {
  const args = ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", "HEAD", ref];
  let conflicts: string[] = [];
  try {
    await git.run(args, { cwd: top, maxOutputBytes: MAX_LIST_BYTES });
  } catch (error) {
    if (!(error instanceof GitProcessError)) throw error;
    if (error.code === 129) conflicts = await changedOnEitherSide(git, top, edited, ref);
    else if (error.code === 1) conflicts = error.stdout.split("\0").slice(1);
    else throw error;
  }
  // When the branch has a folder of that name, git moves the file aside, to a name with a "~".
  const file = edited.find((path) => conflicts.some((name) => name === path || name.startsWith(`${path}~`)));
  if (file) {
    throw new Error(
      `The branch conflicts in ${file}, where you have local edits hidden from git, and merging would overwrite them. Move your changes out of the file, then merge again.`,
    );
  }
}

/**
 * For Git before 2.38, which cannot merge in memory: the files either side changed, renames included, that could make
 * one of `edited` conflict. A file can also stand where the other side has a folder.
 */
async function changedOnEitherSide(git: Git, top: string, edited: readonly string[], ref: string): Promise<string[]> {
  const options = { cwd: top, maxOutputBytes: MAX_LIST_BYTES };
  const bases = (await git.run(["merge-base", "--all", "HEAD", ref], options)).stdout.trim().split(/\s+/u);
  const changed = new Set<string>();
  for (const base of bases) {
    for (const side of ["HEAD", ref]) {
      const { stdout } = await git.run(["diff", "--name-status", "-M", "-z", base, side, "--"], options);
      // Between the names are one-letter codes, which at worst match a file of that name.
      for (const name of stdout.split("\0")) if (name) changed.add(name);
    }
  }
  return edited.filter((path) =>
    [...changed].some((name) => name === path || name.startsWith(`${path}/`) || path.startsWith(`${name}/`)),
  );
}
