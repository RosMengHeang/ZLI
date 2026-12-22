import { lstat, stat, utimes } from "node:fs/promises";
import { join } from "node:path";

import type { GitProcess } from "../git/GitProcess.js";

/**
 * For every git command on a snapshot's private index. A file monitor that missed a change, and a sparse checkout
 * for files outside it, both make `git add` pass over an edit.
 */
export const SEE_ALL = ["-c", "core.fsmonitor=false", "-c", "core.sparseCheckout=false"] as const;

/** What a finished snapshot proved: every file last changed before `newest` has the content it has in `tree`. */
export type Proven = { tree: string; newest: bigint };

type Entry = { tag: string; path: string; ctimeNs: bigint; mtimeNs: bigint; size: bigint };

const LIST_TIMEOUT_MS = 60_000;
const MAX_LIST_BYTES = 256 * 1024 * 1024;
const STAT_CONCURRENCY = 64;
const FLAG_BATCH = 100;
const SECOND_NS = 1_000_000_000n;

/**
 * Makes `git add` on a copied index notice every edit. Git takes a file for unchanged when its size and its time in
 * whole seconds match the index, so an edit can hide behind them: one made in the second of a commit, one made
 * while a slow `git add` runs, or one that put the old time back. Marking files assume-unchanged or skip-worktree
 * hides edits too.
 *
 * Git reads a file whose time is not older than the index, so the copy is dated back to the oldest file that could
 * hide an edit. That is usually none, because the index also stores the time of a file's last change to the
 * nanosecond, and no edit leaves that as it was. On Windows git stores the creation time in its place, so there a
 * file counts as unchanged once an earlier snapshot (`proven`) read it. Returns the newest change seen.
 */
export async function exposeHiddenEdits(
  git: Pick<GitProcess, "run">,
  cwd: string,
  env: { GIT_INDEX_FILE: string },
  proven: Proven | undefined,
  platform: NodeJS.Platform,
): Promise<bigint> {
  const listed = await git.run([...SEE_ALL, "ls-files", "-v", "--debug", "-z"], {
    cwd,
    env,
    timeoutMs: LIST_TIMEOUT_MS,
    maxOutputBytes: MAX_LIST_BYTES,
  });
  const entries = parseIndex(listed.stdout);
  const assumed: string[] = [];
  const skipped: string[] = [];
  const doubtful: { path: string; ctimeNs: bigint; mtimeNs: bigint }[] = [];
  let newest = 0n;
  for (let start = 0; start < entries.length; start += STAT_CONCURRENCY) {
    const batch = entries.slice(start, start + STAT_CONCURRENCY);
    const infos = await Promise.all(
      batch.map((entry) => lstat(join(cwd, entry.path), { bigint: true }).catch(() => undefined)),
    );
    batch.forEach((entry, index) => {
      const info = infos[index];
      if (/[a-z]/u.test(entry.tag)) assumed.push(entry.path);
      // A skipped file that is not on disk is one a sparse checkout left out, not one the person deleted.
      if (info && /s/iu.test(entry.tag)) skipped.push(entry.path);
      if (!info || info.isDirectory()) return;
      if (info.ctimeNs > newest) newest = info.ctimeNs;
      // With another size or second git reads the file by itself. It keeps 32 bits of either.
      if (BigInt.asUintN(32, info.size) !== entry.size) return;
      if (BigInt.asUintN(32, info.mtimeNs / SECOND_NS) !== entry.mtimeNs / SECOND_NS) return;
      const untouched =
        platform !== "win32" &&
        // Some builds of git store whole seconds only, which prove nothing.
        entry.ctimeNs % SECOND_NS !== 0n &&
        info.ctimeNs === entry.ctimeNs &&
        info.mtimeNs === entry.mtimeNs;
      if (!untouched) doubtful.push({ path: entry.path, ctimeNs: info.ctimeNs, mtimeNs: info.mtimeNs });
    });
  }

  let unsure = doubtful;
  if (proven && doubtful.length > 0) {
    // The index can still hold a file's older content, so the snapshot's tree has to agree with it.
    const differing = await git
      .run([...SEE_ALL, "diff-index", "--cached", "--no-renames", "--name-only", "--relative", "-z", proven.tree], {
        cwd,
        env,
        maxOutputBytes: MAX_LIST_BYTES,
      })
      .then((result) => new Set(result.stdout.split("\0")))
      .catch(() => undefined);
    if (differing) {
      unsure = doubtful.filter((file) => file.ctimeNs >= proven.newest || differing.has(file.path));
    }
  }

  for (const [flag, paths] of [
    ["--no-assume-unchanged", assumed],
    ["--no-skip-worktree", skipped],
  ] as const) {
    for (let start = 0; start < paths.length; start += FLAG_BATCH) {
      await git.run([...SEE_ALL, "update-index", flag, "--", ...paths.slice(start, start + FLAG_BATCH)], { cwd, env });
    }
  }
  await dateBack(env.GIT_INDEX_FILE, unsure);
  return newest;
}

/** Gives the index the time of the oldest of `files`, or leaves its own when that is older. */
async function dateBack(indexPath: string, files: readonly { mtimeNs: bigint }[]): Promise<void> {
  let seconds = Math.floor((await stat(indexPath)).mtimeMs / 1_000);
  for (const file of files) seconds = Math.min(seconds, Number(file.mtimeNs / SECOND_NS));
  // Git reads a time of zero as "unknown" and then trusts every file. No checkpoint is better than a wrong one.
  if (seconds < 1) throw new Error("A file dated 1970 or earlier may hide an edit.");
  await utimes(indexPath, seconds, seconds);
}

const INDEX_ENTRY =
  /([A-Za-z?]) ([^\0]+)\0 {2}ctime: (\d+):(\d+)\n {2}mtime: (\d+):(\d+)\n {2}dev: \d+\tino: \d+\n {2}uid: \d+\tgid: \d+\n {2}size: (\d+)\tflags: [\da-f]+\n/uy;

/** Reads `git ls-files -v --debug -z`; throws when git prints it differently, since a file left out goes unchecked. */
export function parseIndex(stdout: string): Entry[] {
  const entries: Entry[] = [];
  INDEX_ENTRY.lastIndex = 0;
  let end = 0;
  for (let match = INDEX_ENTRY.exec(stdout); match; match = INDEX_ENTRY.exec(stdout)) {
    end = INDEX_ENTRY.lastIndex;
    const [, tag = "", path = "", ctime = "", ctimeNs = "", mtime = "", mtimeNs = "", size = ""] = match;
    entries.push({
      tag,
      path,
      ctimeNs: BigInt(ctime) * SECOND_NS + BigInt(ctimeNs),
      mtimeNs: BigInt(mtime) * SECOND_NS + BigInt(mtimeNs),
      size: BigInt(size),
    });
  }
  if (end !== stdout.length) throw new Error("Git listed its index in a form ZLI cannot read.");
  return entries;
}
