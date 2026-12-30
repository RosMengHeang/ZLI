import { copyFile, lstat, mkdtemp, rm, stat, utimes } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { isEnvFile } from "@zli-v2/contracts";
import * as z from "zod";

import { DEFAULT_UNTRACKED_LIMITS, oversizedUntracked, windowsRefusesName } from "../checkpoints/untrackedLimits.js";
import type { GitProcess } from "../git/GitProcess.js";
import { whenUnlocked } from "../git/whenUnlocked.js";

export class MoveError extends Error {}

type Git = Pick<GitProcess, "run">;

const ObjectId = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u);

/** A branch's work at one moment: its last commit, what is staged, and what is in the folder. */
export const WorkState = z.object({
  branch: z.string().min(1).max(255),
  head: ObjectId,
  stagedTree: ObjectId,
  filesTree: ObjectId,
  /** Untracked paths left out: .env files, too big, a Git repository of their own, or not readable by Git here. */
  leftOut: z.array(z.string().min(1).max(4_000)).max(2_000),
});
export type WorkState = z.infer<typeof WorkState>;

export const WorkPackage = WorkState.extend({
  /** A commit on top of `head` that holds the staged tree, and one on top of that with the files. */
  work: ObjectId,
});
export type WorkPackage = z.infer<typeof WorkPackage>;

const GIT_TIMEOUT_MS = 15 * 60_000;
/** Commits ZLI makes to carry a tree. They never land on a branch, so nobody's name goes on them. */
const CARRIER = {
  GIT_AUTHOR_NAME: "ZLI",
  GIT_AUTHOR_EMAIL: "zli@localhost",
  GIT_COMMITTER_NAME: "ZLI",
  GIT_COMMITTER_EMAIL: "zli@localhost",
};

export const moveRef = (moveId: string) => `refs/zli/moves/${moveId}`;

async function line(git: Git, args: readonly string[], cwd: string, env?: Record<string, string>): Promise<string> {
  return (await git.run(args, { cwd, timeoutMs: GIT_TIMEOUT_MS, ...(env ? { env } : {}) })).stdout.trim();
}

export async function optionalLine(git: Git, args: readonly string[], cwd: string): Promise<string | undefined> {
  try {
    return (await line(git, args, cwd)) || undefined;
  } catch {
    return undefined;
  }
}

async function withIndex<T>(run: (env: { GIT_INDEX_FILE: string }) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "zli-move-index-"));
  try {
    return await run({ GIT_INDEX_FILE: join(directory, "index") });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Writing many small files one at a time is slow on Windows. Git uses this only for a large checkout. */
const MANY_WRITERS = ["-c", `checkout.workers=${Math.max(4, Math.min(16, availableParallelism()))}`];

/**
 * Runs `read` on a copy of the folder's index. Even `write-tree` locks the index it reads, which fails while an agent's
 * or the person's own Git holds that lock, and makes theirs fail the other way round.
 */
async function onIndexCopy<T>(git: Git, cwd: string, read: (env: { GIT_INDEX_FILE: string }) => Promise<T>) {
  const index = resolve(cwd, await line(git, ["rev-parse", "--git-path", "index"], cwd));
  return withIndex(async (env) => {
    const written = await stat(index).catch(() => undefined);
    if (written) {
      await copyFile(index, env.GIT_INDEX_FILE);
      // Git reads a file again when it is as new as the index, so the copy must not look newer than the original.
      await utimes(env.GIT_INDEX_FILE, written.atime, written.mtime);
    }
    return read(env);
  });
}

const stagedTree = (git: Git, cwd: string) => onIndexCopy(git, cwd, (env) => line(git, ["write-tree"], cwd, env));

/** The files in the folder as a tree, without touching what the person staged. */
const filesTree = (git: Git, cwd: string, leftOut: readonly string[]) =>
  onIndexCopy(git, cwd, async (env) => {
    const exclude = leftOut.map((path) => `:(exclude,literal)${path}`);
    await git.run(["add", "--all", "--", ".", ...exclude], { cwd, env, timeoutMs: GIT_TIMEOUT_MS });
    return line(git, ["write-tree"], cwd, env);
  });

/** Every .env file Git tracks or, with `--others`, one that is neither tracked nor ignored. */
export async function envFiles(git: Git, cwd: string, which: "--cached" | "--others"): Promise<string[]> {
  const args = ["ls-files", which, "--exclude-standard", "-z", "--", ":(glob,icase)**/.env*"];
  const { stdout } = await git.run(args, { cwd, timeoutMs: GIT_TIMEOUT_MS });
  return [...new Set(stdout.split("\0").filter((path) => path && isEnvFile(path)))];
}

export async function readWork(git: Git, cwd: string): Promise<WorkState> {
  const [head, branch, unmerged] = await Promise.all([
    optionalLine(git, ["rev-parse", "--verify", "HEAD"], cwd),
    optionalLine(git, ["symbolic-ref", "--short", "HEAD"], cwd),
    optionalLine(git, ["ls-files", "--unmerged"], cwd),
  ]);
  if (!head) throw new MoveError("This project has no commits yet. Make a first commit, then move the chat.");
  if (!branch) throw new MoveError("This folder is not on a branch. Check out a branch, then move the chat.");
  if (unmerged) throw new MoveError("This folder has merge conflicts. Finish the merge, then move the chat.");
  const [oversized, secrets] = await Promise.all([
    oversizedUntracked(git, cwd, DEFAULT_UNTRACKED_LIMITS),
    envFiles(git, cwd, "--others"),
  ]);
  const inside = (path: string) => oversized.some((left) => path === left || path.startsWith(`${left}/`));
  const leftOut = [...oversized, ...secrets.filter((path) => !inside(path))].sort();
  const [staged, files] = await Promise.all([stagedTree(git, cwd), filesTree(git, cwd, leftOut)]);
  return { branch, head, stagedTree: staged, filesTree: files, leftOut };
}

/** Whether two readings of one folder hold the same work. */
export function sameWork(left: WorkState, right: WorkState): boolean {
  return (
    left.branch === right.branch &&
    left.head === right.head &&
    left.stagedTree === right.stagedTree &&
    left.filesTree === right.filesTree
  );
}

/** Writes the branch's work as one Git bundle, without the commits the other machine has. */
export async function packWork(
  git: Git,
  cwd: string,
  input: { moveId: string; bundlePath: string; have: readonly string[] },
): Promise<WorkPackage> {
  const state = await readWork(git, cwd);
  const staged = await line(git, ["commit-tree", state.stagedTree, "-p", state.head, "-m", "staged"], cwd, CARRIER);
  const work = await line(git, ["commit-tree", state.filesTree, "-p", staged, "-m", "files"], cwd, CARRIER);
  const ref = moveRef(input.moveId);
  await git.run(["update-ref", ref, work], { cwd });
  try {
    const known: string[] = [];
    for (const commit of input.have) {
      if (await optionalLine(git, ["rev-parse", "--verify", "--quiet", `${commit}^{commit}`], cwd)) known.push(commit);
      // The newest shared commit covers its history; a few more cover merges.
      if (known.length >= 8) break;
    }
    await git.run(["bundle", "create", input.bundlePath, ref, ...known.map((commit) => `^${commit}`)], {
      cwd,
      timeoutMs: GIT_TIMEOUT_MS,
    });
  } finally {
    await git.run(["update-ref", "-d", ref], { cwd }).catch(() => undefined);
  }
  return { ...state, work };
}

/**
 * Git for anything that touches what another machine sent. A repository can name hooks, file monitors and filters, and
 * so can the person's own config. Even `write-tree` runs some of them, so every command goes through here with all of
 * them off instead of each caller remembering to.
 */
export async function guardedGit(git: Git, cwd: string): Promise<Git> {
  const off = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "submodule.recurse=false"];
  const listed = await optionalLine(git, ["config", "--name-only", "--get-regexp", "^filter\\."], cwd);
  const names = new Set(
    (listed ?? "")
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((key) => key.slice("filter.".length, key.lastIndexOf("."))),
  );
  for (const name of names) {
    // `-c` splits at the first equals sign, so such a filter could not be turned off.
    if (name.includes("=")) throw new MoveError("This machine's Git has a filter ZLI cannot turn off.");
    for (const part of ["smudge", "clean", "process"]) off.push("-c", `filter.${name}.${part}=`);
    off.push("-c", `filter.${name}.required=false`);
  }
  return { run: (args, options) => git.run([...off, ...args], options) };
}

async function requireCommit(git: Git, cwd: string, commit: string): Promise<void> {
  if ((await optionalLine(git, ["cat-file", "-t", commit], cwd)) !== "commit")
    throw new MoveError("The package does not hold the commits it lists.");
}

/** Brings the bundle's objects in under the move's own ref, and checks they are what the package says. */
export async function fetchWork(
  plainGit: Git,
  repo: string,
  input: { moveId: string; bundlePath: string; package: WorkPackage },
): Promise<void> {
  const ref = moveRef(input.moveId);
  const git = await guardedGit(plainGit, repo);
  try {
    await git.run(
      [
        "-c",
        "fetch.fsckObjects=true",
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "--no-recurse-submodules",
        "--no-auto-maintenance",
        "--force",
        input.bundlePath,
        `${ref}:${ref}`,
      ],
      { cwd: repo, timeoutMs: GIT_TIMEOUT_MS },
    );
  } catch (error) {
    throw new MoveError(`Git refused the package: ${error instanceof Error ? error.message.slice(0, 300) : "unknown"}`);
  }
  const { package: work } = input;
  await requireCommit(git, repo, work.head);
  const facts = await line(git, ["rev-parse", ref, `${ref}^{tree}`, `${ref}^`, `${ref}^^{tree}`, `${ref}^^`], repo);
  const [tip, files, , staged, head] = facts.split(/\r?\n/u);
  if (tip !== work.work || files !== work.filesTree || staged !== work.stagedTree || head !== work.head)
    throw new MoveError("The package's files do not match its list.");
}

/** Fills `path` with a commit this machine already has, so that `checkoutWork` only writes what differs from it. */
export async function warmWork(
  plainGit: Git,
  repo: string,
  input: { path: string; commit: string; signal: AbortSignal },
): Promise<void> {
  const { path, commit, signal } = input;
  const git = await guardedGit(plainGit, repo);
  await git.run(["worktree", "add", "--no-checkout", "--detach", path, commit], { cwd: repo, signal });
  await git.run([...MANY_WRITERS, "read-tree", "--reset", "-u", commit], {
    cwd: path,
    timeoutMs: GIT_TIMEOUT_MS,
    signal,
  });
}

/**
 * Makes `path` a worktree with the package's commits, staged changes and files, then checks it against them. `warmed`
 * says, once `warmWork` has ended, whether it filled the folder.
 */
export async function checkoutWork(
  plainGit: Git,
  repo: string,
  input: { path: string; branch: string; package: WorkPackage; warmed?: Promise<boolean> },
): Promise<void> {
  const { package: work, path } = input;
  const git = await guardedGit(plainGit, repo);
  const early = await input.warmed;
  // What a stopped early start left would be in the way.
  if (early === false) await removeWork(plainGit, repo, { path });
  const before = early ? await line(git, ["rev-parse", "HEAD"], path) : undefined;
  await git.run(
    before
      ? ["branch", "--no-track", "--", input.branch, work.head]
      : ["worktree", "add", "--no-checkout", "-b", input.branch, path, work.head],
    { cwd: repo },
  );
  try {
    if (before) await git.run(["symbolic-ref", "HEAD", `refs/heads/${input.branch}`], { cwd: path });
    if ((await optionalLine(git, ["config", "--type=bool", "--get", "core.ignorecase"], path)) === "true") {
      const listed = await git.run(["ls-tree", "-r", "-z", "--name-only", work.work], { cwd: path });
      const [clash] = pathProblems(listed.stdout.split("\0").filter(Boolean)).caseClashes;
      if (clash)
        throw new MoveError(`This system cannot keep ${clash} apart from a file whose name differs only by case.`);
    }
    // Between two trees Git looks only at the paths that differ.
    const step = before ? ["read-tree", "-m", "-u", before, work.work] : ["read-tree", "--reset", "-u", work.work];
    await git.run([...MANY_WRITERS, ...step], { cwd: path, timeoutMs: GIT_TIMEOUT_MS });
    // Git reads again only files that changed since it wrote them, as when two names are one file on this system.
    if ((await filesTree(git, path, [])) !== work.filesTree)
      throw new MoveError("Some files could not be written here as they were, so nothing was moved.");
    // `--reset` keeps what the index knows of files that stay the same, so the next status does not read them all.
    await git.run(["read-tree", "--reset", work.stagedTree], { cwd: path });
  } catch (error) {
    await removeWork(plainGit, repo, { path, branch: input.branch });
    throw error;
  }
}

export async function removeWork(
  plainGit: Git,
  repo: string,
  input: { path: string; branch?: string | undefined },
): Promise<void> {
  const git = await guardedGit(plainGit, repo);
  await git.run(["worktree", "remove", "--force", input.path], { cwd: repo }).catch(() => undefined);
  if (input.branch) await git.run(["branch", "-D", "--", input.branch], { cwd: repo }).catch(() => undefined);
}

/**
 * Whether a file the new tree adds would land on something already in the folder. Git replaces ignored files, such as
 * `.env`, without a word, so they are looked for here.
 */
async function somethingInTheWay(git: Git, cwd: string, from: string, to: string): Promise<boolean> {
  const listed = await git.run(["diff-tree", "-r", "-z", "--no-renames", "--name-only", "--diff-filter=A", from, to], {
    cwd,
  });
  for (const path of listed.stdout.split("\0").filter(Boolean)) {
    const parts = path.split("/");
    for (let depth = 1; depth <= parts.length; depth += 1) {
      const found = await lstat(join(cwd, ...parts.slice(0, depth))).catch(() => undefined);
      if (!found) break;
      if (depth === parts.length || !found.isDirectory()) return true;
    }
  }
  return false;
}

/** Whether the folder a chat left can take its work back. Changes nothing. */
export async function canReturnWork(
  plainGit: Git,
  cwd: string,
  { left, package: work }: { left: WorkState; package: WorkPackage },
): Promise<boolean> {
  try {
    if (!sameWork(await readWork(plainGit, cwd), left)) return false;
    const git = await guardedGit(plainGit, cwd);
    await git.run(["merge-base", "--is-ancestor", left.head, work.head], { cwd });
    return !(await somethingInTheWay(git, cwd, left.filesTree, work.filesTree));
  } catch {
    return false;
  }
}

/**
 * Puts returned work into the folder the chat left, when nobody changed that folder since and the branch only moves
 * forward. Returns false, with the folder as it was, when it cannot.
 */
export async function returnWork(
  plainGit: Git,
  cwd: string,
  input: { left: WorkState; package: WorkPackage },
): Promise<boolean> {
  const { left, package: work } = input;
  try {
    if (!(await canReturnWork(plainGit, cwd, input))) return false;
    const git = await guardedGit(plainGit, cwd);
    await whenUnlocked(() => git.run(["read-tree", "--reset", left.filesTree], { cwd }));
    try {
      await git.run(["update-index", "-q", "--refresh"], { cwd }).catch(() => undefined);
      await whenUnlocked(() =>
        git.run([...MANY_WRITERS, "read-tree", "-m", "-u", left.filesTree, work.filesTree], {
          cwd,
          timeoutMs: GIT_TIMEOUT_MS,
        }),
      );
    } catch {
      await whenUnlocked(() => git.run(["read-tree", "--reset", left.stagedTree], { cwd }));
      return false;
    }
    await git.run(["update-ref", "-m", "zli: chat came back", "HEAD", work.head, left.head], { cwd });
    await whenUnlocked(() => git.run(["read-tree", "--reset", work.stagedTree], { cwd }));
    return true;
  } catch {
    return false;
  }
}

/** Commits of a branch, newest first: all of the recent ones, then ever fewer. */
export async function sampleCommits(git: Git, cwd: string): Promise<string[]> {
  const all = (await line(git, ["rev-list", "--max-count=6000", "HEAD"], cwd)).split(/\r?\n/u).filter(Boolean);
  const picked: string[] = [];
  for (let index = 0; index < all.length && picked.length < 400; index += index < 200 ? 1 : 60) {
    const commit = all[index];
    if (commit) picked.push(commit);
  }
  return picked;
}

/** A remote address without a login in it, and in one form for HTTPS and SSH. Local paths are left out. */
export function plainRemote(url: string): string | undefined {
  const trimmed = url.trim();
  const scp = /^(?:[^@/\s]+@)?([A-Za-z0-9.-]+\.[A-Za-z]{2,}):(?!\/\/)(.+)$/u.exec(trimmed);
  let host: string;
  let path: string;
  if (scp?.[1] && scp[2]) [host, path] = [scp[1], scp[2]];
  else {
    try {
      const parsed = new URL(trimmed);
      if (!["https:", "http:", "ssh:", "git:"].includes(parsed.protocol)) return undefined;
      [host, path] = [parsed.host, parsed.pathname];
    } catch {
      return undefined;
    }
  }
  const clean = path.replace(/^\/+|\/+$/gu, "").replace(/\.git$/u, "");
  return clean ? `https://${host.toLowerCase()}/${clean}` : undefined;
}

/** Paths a tree holds that Windows cannot store, and paths that differ only by case. */
export function pathProblems(paths: readonly string[]): { windowsUnsafe: string[]; caseClashes: string[] } {
  const bad = (path: string) =>
    path.length > 240 ||
    path
      .split("/")
      .some((part) => windowsRefusesName(part) || /[<>:"|?*\\]/u.test(part) || [...part].some((c) => c < " "));
  const seen = new Map<string, string>();
  const caseClashes: string[] = [];
  for (const path of paths) {
    const key = path.toLowerCase();
    if (seen.has(key)) caseClashes.push(path);
    else seen.set(key, path);
  }
  return { windowsUnsafe: paths.filter(bad).slice(0, 20), caseClashes: caseClashes.slice(0, 20) };
}

/** Whether `path` is an ordinary file, and how big. */
export async function plainFileSize(path: string): Promise<number | undefined> {
  try {
    if (!(await lstat(path)).isFile()) return undefined;
    return (await stat(path)).size;
  } catch {
    return undefined;
  }
}
