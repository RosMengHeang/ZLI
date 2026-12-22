import { lstat, stat, utimes } from "node:fs/promises";
import { join } from "node:path";

import type { GitProcess } from "../git/GitProcess.js";

type Git = Pick<GitProcess, "run">;

/**
 * For every git command on a snapshot's private index. A file monitor that missed a change, a sparse checkout for
 * files outside it, and core.ignoreStat, which marks every file unchanged, all make `git add` pass over an edit.
 */
export const SEE_ALL = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.sparseCheckout=false",
  "-c",
  "core.ignoreStat=false",
] as const;

const LIST_TIMEOUT_MS = 60_000;
const MAX_LIST_BYTES = 256 * 1024 * 1024;
const STAT_CONCURRENCY = 256;

/** One `git ls-files -v -s -z` entry, and with `--debug` the times git stored for the file. */
const INDEX_ENTRY =
  /([A-Za-z?]) (\d{6}) ([\da-f]+) (\d)\t([^\0]+)\0(?: {2}ctime: (\d+):(\d+)\n {2}mtime: (\d+):(\d+)\n(?: {2}.*\n){3})?/guy;

/**
 * Makes `git add` on a copied index notice every edit. Git takes a file for unchanged when its size and its times in
 * whole seconds match the index, so an edit can hide behind them: one made in the second of a commit, or while a
 * slow `git add` runs. Marking files assume-unchanged or skip-worktree hides edits too.
 *
 * The index also stores those times to the nanosecond. A file that differs there, or is marked, is put into the index
 * again without its times, so git reads it, and only it. What stays hidden is an edit of the same size that also puts
 * the file's old time back, where the change time cannot tell: on Windows, where git stores the creation time in its
 * place, and on drives that keep none, such as exFAT.
 *
 * `prefix` is where `cwd` sits inside its repository, such as "packages/app/". Returns the marked files that are on
 * disk, or were deleted from it, as paths from the top of the repository.
 */
export async function exposeHiddenEdits(
  git: Git,
  cwd: string,
  prefix: string,
  env: { GIT_INDEX_FILE: string },
  options: { platform: NodeJS.Platform; signal?: AbortSignal | undefined },
): Promise<string[]> {
  const list = async (...format: string[]) => {
    const args = [...SEE_ALL, "ls-files", "-v", "-s", ...format, "-z"];
    const signal = options.signal ? { signal: options.signal } : {};
    return (await git.run(args, { cwd, env, timeoutMs: LIST_TIMEOUT_MS, maxOutputBytes: MAX_LIST_BYTES, ...signal }))
      .stdout;
  };
  // Git may print --debug differently one day. Without the times every file counts as different, and is read.
  const found =
    (await differing(await list("--debug"), true, cwd, prefix, options)) ??
    (await differing(await list(), false, cwd, prefix, options));
  if (!found) throw new Error("Git listed its index in a form ZLI cannot read.");
  const { again, marked } = found;
  if (again.length === 0) return marked;
  const { mtimeMs } = await stat(env.GIT_INDEX_FILE);
  await git.run([...SEE_ALL, "update-index", "-z", "--index-info"], { cwd, env, input: again.join("") });
  // Git also reads files as new as the index, so the rewritten one keeps the time of the original.
  await utimes(env.GIT_INDEX_FILE, mtimeMs / 1_000, mtimeMs / 1_000);
  return marked;
}

/** The entries to put in again, as `update-index --index-info` reads them, and the marked files among them. */
async function differing(
  listed: string,
  timed: boolean,
  cwd: string,
  prefix: string,
  options: { platform: NodeJS.Platform; signal?: AbortSignal | undefined },
): Promise<{ again: string[]; marked: string[] } | undefined> {
  // Some builds of git store whole seconds only. Their times prove nothing, and git's own check has to do.
  const precise = !timed || / {2}[cm]time: \d+:[1-9]/u.test(listed);
  const again: string[] = [];
  const marked: string[] = [];
  const check = async (entry: RegExpMatchArray) => {
    const [, tag = "", mode = "", oid = "", stage = "", path = "", ctime, ctimeNs = "", mtime, mtimeNs = ""] = entry;
    // Git always takes in a conflicted file, and looks into a repository inside this one by itself.
    if (stage !== "0" || mode === "160000") return;
    const info = await lstat(join(cwd, path), { bigint: true }).catch(() => undefined);
    // A skipped file that is not on disk is one a sparse checkout left out, not one the person deleted.
    if (!info && /s/iu.test(tag)) return;
    if (tag !== "H") marked.push(`${prefix}${path}`);
    const same =
      info &&
      `${info.mtimeNs}` === `${mtime}${mtimeNs.padStart(9, "0")}` &&
      (options.platform === "win32" || `${info.ctimeNs}` === `${ctime}${ctimeNs.padStart(9, "0")}`);
    if (tag !== "H" || (info && precise && !same)) again.push(`${mode} ${oid} 0\t${prefix}${path}\0`);
  };
  let end = 0;
  let batch: Promise<void>[] = [];
  for (const entry of listed.matchAll(INDEX_ENTRY)) {
    end = entry.index + entry[0].length;
    batch.push(check(entry));
    if (batch.length < STAT_CONCURRENCY) continue;
    await Promise.all(batch);
    batch = [];
    options.signal?.throwIfAborted();
  }
  await Promise.all(batch);
  return end === listed.length ? { again, marked } : undefined;
}

/**
 * Files marked assume-unchanged or skip-worktree, usually settings the person keeps to themselves, as paths from the
 * top of the repository.
 */
export async function markedFiles(git: Git, cwd: string): Promise<string[]> {
  const listed = await git.run([...SEE_ALL, "ls-files", "-v", "--full-name", "-z"], {
    cwd,
    timeoutMs: LIST_TIMEOUT_MS,
    maxOutputBytes: MAX_LIST_BYTES,
  });
  return listed.stdout
    .split("\0")
    .filter((line) => /^[a-zS] /u.test(line))
    .map((line) => line.slice(2));
}
