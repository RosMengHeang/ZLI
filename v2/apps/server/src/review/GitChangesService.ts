import { copyFile, lstat, mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  type GitChangeResult,
  type GitChangesCommand,
  GitCopyFromResult,
  type GitHunkAction,
  type GitStash,
  type GitStashAction,
  GitStashListResult,
  GitStashResult,
  type ProjectBranchResult,
  type RuntimeProjection,
} from "@zli-v2/contracts";

import { folderInRepository } from "../git/folderInRepository.js";
import { GitProcessError } from "../git/GitProcess.js";
import {
  editedMarkedFiles,
  type Git,
  hidingEdits,
  indexTags,
  isMarked,
  markedEntries,
  topOf,
} from "../git/markedFiles.js";
import { isConflict, parseStatusZ } from "./gitStatus.js";
import { hunkPatch, partDiffArgs } from "./hunkPatch.js";
import { type ProcessResult, type ProcessRunner, redactSecrets, runProcess } from "./PullRequestService.js";

/** A failure the person can act on; the message is shown as is. */
export class GitChangesError extends Error {
  override readonly name = "GitChangesError";
}

const GIT_TIMEOUT_MS = 30_000;
const STASH_TIMEOUT_MS = 120_000;
const MAX_DIFF_BYTES = 4 * 1024 * 1024;
/** Room for the status of about 100,000 files; the default cuts it off after a few thousand. */
const MAX_STATUS_BYTES = 16 * 1024 * 1024;
const MAX_STASHES = 200;
const MAX_STASH_MESSAGE = 500;
const STASH_MOVED = "The stash list changed since it was shown. Look at the list again, then retry.";
const OK: GitChangeResult = { ok: true };

/** Rejects paths that could leave the worktree or read as an option. Git also gets `--` and literal pathspecs. */
export function assertChangePath(value: string): void {
  if (
    !value ||
    value.includes("\0") ||
    value.includes("\\") ||
    value.startsWith("-") ||
    value.startsWith("/") ||
    /^[A-Za-z]:/u.test(value) ||
    value.split("/").some((part) => part === "..")
  ) {
    throw new GitChangesError(`ZLI cannot change this path: ${value}`);
  }
}

export class GitChangesService {
  /** Git for the shared helpers; a failure there stops the change rather than letting it go on unchecked. */
  private readonly reader: Git = {
    run: async (args, options) => {
      const result = await this.git(args, options.cwd, options);
      if (result.code === 0) return result;
      const message = gitFailure("could not check for marked files", result);
      throw new GitProcessError(message, result.code, args, result.stdout, result.stderr);
    },
  };

  constructor(private readonly runner: ProcessRunner = runProcess) {}

  /** Stages files, deletions and new files included; without paths, every change in the worktree. */
  async stage(cwd: string, paths?: readonly string[]): Promise<GitChangeResult> {
    for (const path of paths ?? []) assertChangePath(path);
    const own = paths ? await this.fromFolder(cwd, paths) : ["."];
    for (const batch of pathBatches(own)) {
      await this.mustRun(["--literal-pathspecs", "add", "--all", "--", ...batch], cwd, "could not stage the changes");
    }
    return OK;
  }

  /** `git reset` rather than `git restore --staged`, because it also works before the first commit. */
  async unstage(cwd: string, paths?: readonly string[]): Promise<GitChangeResult> {
    for (const path of paths ?? []) assertChangePath(path);
    const own = paths ? await this.fromFolder(cwd, paths) : ["."];
    await this.assertTrackedOnceUnstaged(cwd, paths);
    await hidingEdits(
      this.reader,
      cwd,
      async () => {
        for (const batch of pathBatches(own)) {
          await this.mustRun(
            ["--literal-pathspecs", "reset", "--quiet", "--", ...batch],
            cwd,
            "could not unstage the changes",
          );
        }
      },
      { hide: false },
    );
    return OK;
  }

  /** A marked file with no committed version has nowhere left to keep its mark, so git would list it as new. */
  private async assertTrackedOnceUnstaged(cwd: string, paths: readonly string[] | undefined): Promise<void> {
    const marked = await markedEntries(this.reader, cwd);
    if (marked.size === 0) return;
    // Names from the top of the repository, like the marked ones, also with diff.relative set.
    const args = [
      "-c",
      "diff.relative=false",
      "diff",
      "--cached",
      "--name-only",
      "--no-renames",
      "--diff-filter=A",
      "-z",
    ];
    const added = await this.reader.run(args, { cwd, maxOutputBytes: MAX_STATUS_BYTES });
    // Without paths only the project's folder is unstaged, which can sit below the top.
    const folder = paths ? "" : await this.folder(cwd);
    const within = (path: string) =>
      paths ? paths.some((from) => path === from || path.startsWith(`${from}/`)) : path.startsWith(folder);
    const lost = added.stdout.split("\0").find((path) => marked.has(path) && within(path));
    if (lost) {
      throw new GitChangesError(
        `${lost} is marked for git to ignore and was never committed. Unstaging it would drop the mark, and the next commit could take your local version in, so ZLI leaves it staged.`,
      );
    }
  }

  async discard(cwd: string, path: string): Promise<GitChangeResult> {
    assertChangePath(path);
    // The whole status, not just this path, so a rename shows with both of its names.
    const status = await this.mustRun(["status", "--porcelain=v1", "-z"], cwd, "could not read the worktree status", {
      maxOutputBytes: MAX_STATUS_BYTES,
    });
    const entry = parseStatusZ(status.stdout).find((candidate) => candidate.path === path);
    if (!entry) throw new GitChangesError(`${path} has no uncommitted changes to discard.`);
    if (isConflict(entry.xy)) {
      throw new GitChangesError(`${path} has a merge conflict. Resolve it, or abort the merge, instead of discarding.`);
    }
    const own = await this.fromFolder(cwd, entry.oldPath ? [path, entry.oldPath] : [path]);
    if (entry.xy !== "??") {
      // Listed for its staged half only; git says nothing of the edits on disk, which would go too.
      const tags = await indexTags(this.reader, cwd);
      const marked = [path, entry.oldPath ?? path].find((name) => isMarked(tags.get(name) ?? ""));
      if (marked) {
        throw new GitChangesError(
          `${marked} is marked for git to ignore, so ZLI leaves your local version alone. Unmark it to discard its changes.`,
        );
      }
    }
    if (entry.xy === "??") {
      await this.mustRun(
        ["--literal-pathspecs", "clean", "--force", "-d", "--", ...own],
        cwd,
        `could not delete ${path}`,
      );
      return OK;
    }
    await this.mustRun(
      ["--literal-pathspecs", "restore", "--source=HEAD", "--staged", "--worktree", "--", ...own],
      cwd,
      `could not discard the changes to ${path}`,
    );
    return OK;
  }

  /**
   * Stages, unstages, or discards one hunk by applying a patch of just that hunk: to the index, to the index in
   * reverse, or to the working tree in reverse. The hunk must match the current diff exactly.
   */
  async hunk(
    cwd: string,
    request: { path: string; action: GitHunkAction; index: number; hunk: string },
  ): Promise<GitChangeResult> {
    assertChangePath(request.path);
    const part = request.action === "unstage" ? "staged" : "unstaged";
    const [own = request.path] = await this.fromFolder(cwd, [request.path]);
    const diff = await this.mustRun(partDiffArgs(part, own), cwd, `could not read the diff of ${request.path}`, {
      maxOutputBytes: MAX_DIFF_BYTES,
    });
    const patch = hunkPatch(diff.stdout, request.index, request.hunk);
    if (!patch) {
      throw new GitChangesError(
        `The diff of ${request.path} changed since it was shown. Open the file again, then retry.`,
      );
    }
    const args =
      request.action === "stage"
        ? ["apply", "--cached", "--whitespace=nowarn", "-"]
        : request.action === "unstage"
          ? ["apply", "--cached", "--reverse", "--whitespace=nowarn", "-"]
          : ["apply", "--reverse", "--whitespace=nowarn", "-"];
    // Applying a patch to the index drops the file's marks, and with them what keeps its local text out of a commit.
    if (request.action === "unstage" && (await markedEntries(this.reader, cwd)).has(request.path)) {
      throw new GitChangesError(
        `${request.path} is marked for git to ignore, so ZLI cannot unstage part of it. Unstage the whole file.`,
      );
    }
    const result = await this.runner("git", args, { cwd, timeoutMs: GIT_TIMEOUT_MS, input: patch });
    if (result.code !== 0) throw new GitChangesError(gitFailure(`could not ${request.action} the hunk`, result));
    return OK;
  }

  async stashList(cwd: string): Promise<GitStashListResult> {
    return GitStashListResult.parse({ stashes: await this.stashes(cwd) });
  }

  /**
   * Stashes tracked and untracked changes. Ignored files stay, and so do edits in files marked for git to ignore. With
   * a staged change in such a file as well, git saves a stash and then fails to clear the changes, so that is refused.
   */
  async stash(cwd: string, message?: string): Promise<GitStashResult> {
    const edited = await editedMarkedFiles(this.reader, cwd);
    if (edited.size > 0) {
      const args = ["-c", "diff.relative=false", "diff", "--cached", "--name-only", "--no-renames", "-z"];
      const staged = await this.reader.run(args, { cwd, maxOutputBytes: MAX_STATUS_BYTES });
      const both = staged.stdout.split("\0").find((path) => edited.has(path));
      if (both) {
        throw new GitChangesError(
          `${both} has a staged change and local edits that are marked for git to ignore, and git cannot stash the one without the other. Unstage it first.`,
        );
      }
    }
    const text = (message ?? "").replace(/\s+/gu, " ").trim().slice(0, MAX_STASH_MESSAGE);
    const before = await this.stashTop(cwd);
    const args = ["stash", "push", "--include-untracked", ...(text ? ["--message", text] : [])];
    const result = await hidingEdits(this.reader, cwd, () =>
      this.runner("git", args, { cwd, timeoutMs: STASH_TIMEOUT_MS }),
    );
    if (result.code !== 0) throw new GitChangesError(gitFailure("could not stash the changes", result));
    const stashes = await this.stashes(cwd);
    const after = stashes[0]?.commit;
    return GitStashResult.parse({ stashes, created: !!after && after !== before });
  }

  async stashAction(
    cwd: string,
    request: { action: GitStashAction; index: number; commit: string },
  ): Promise<GitStashResult> {
    const ref = `stash@{${request.index}}`;
    const resolved = await this.git(["rev-parse", "--verify", "--quiet", ref], cwd);
    if (resolved.code !== 0 || resolved.stdout.trim() !== request.commit) throw new GitChangesError(STASH_MOVED);
    if (request.action !== "drop") await this.assertStashKeepsEdits(cwd, request.commit);
    const args = ["stash", request.action, "--quiet", ref];
    const result = await hidingEdits(
      this.reader,
      cwd,
      () => this.runner("git", args, { cwd, timeoutMs: STASH_TIMEOUT_MS }),
      { hide: false },
    );
    if (result.code !== 0) {
      // Applying can stop halfway with conflicts in the working tree; Git then keeps a popped stash.
      if (request.action !== "drop" && (await this.hasConflicts(cwd))) {
        return GitStashResult.parse({ stashes: await this.stashes(cwd), conflicted: true });
      }
      throw new GitChangesError(gitFailure(`could not ${request.action} the stash`, result));
    }
    return GitStashResult.parse({ stashes: await this.stashes(cwd) });
  }

  /**
   * A stash that deleted a file changed since then conflicts, and git writes the committed text over local edits it was
   * told to ignore with skip-worktree. The file may have been renamed since the stash was made.
   */
  private async assertStashKeepsEdits(cwd: string, stash: string): Promise<void> {
    const edited = await editedMarkedFiles(this.reader, cwd, (tag) => /s/iu.test(tag));
    if (edited.size === 0) return;
    const options = { cwd: await topOf(this.reader, cwd), maxOutputBytes: MAX_STATUS_BYTES };
    const deletions = ["diff", "--name-only", "--no-renames", "--diff-filter=D", "-z", `${stash}^1`, stash, "--"];
    const deleted = new Set((await this.reader.run(deletions, options)).stdout.split("\0").filter(Boolean));
    if (deleted.size === 0) return;
    const renames = ["diff", "--cached", "--name-status", "-M", "--diff-filter=R", "-z", `${stash}^1`, "--"];
    const renamed = (await this.reader.run(renames, options)).stdout.split("\0");
    // Each rename is its score, the old name and the new one.
    for (let at = 0; at + 2 < renamed.length; at += 3) {
      if (deleted.has(renamed[at + 1] ?? "")) deleted.add(renamed[at + 2] ?? "");
    }
    const lost = [...edited.keys()].find((path) => deleted.has(path));
    if (lost) {
      throw new GitChangesError(
        `This stash deletes ${lost}, and git could lose your local version of it: it is marked skip-worktree. Move your changes out of the file, then try again.`,
      );
    }
  }

  /**
   * Git lists changes by their path from the top of the repository, and Changes shows and sends them so, while git
   * and the file system take a path from the folder they work in. For a project below the top these differ, and the
   * wrong one can name another file. Files outside the project's folder are refused.
   */
  private async fromFolder(cwd: string, paths: readonly string[]): Promise<string[]> {
    const folder = await this.folder(cwd);
    return paths.map((path) => {
      if (!path.startsWith(folder) || path === folder) {
        throw new GitChangesError(`${path} is outside this project's folder, so ZLI leaves it alone.`);
      }
      return path.slice(folder.length);
    });
  }

  private folder(cwd: string): Promise<string> {
    const git = {
      run: (args: readonly string[], options: { cwd: string }) =>
        this.mustRun(args, options.cwd, "could not read the project's folder"),
    };
    return folderInRepository(git, cwd);
  }

  private async stashes(cwd: string): Promise<GitStash[]> {
    const result = await this.mustRun(
      ["stash", "list", `--max-count=${MAX_STASHES}`, "--format=%gd%x1f%H%x1f%gs%x1f%cI"],
      cwd,
      "could not list the stashes",
    );
    return parseStashList(result.stdout);
  }

  private async stashTop(cwd: string): Promise<string | undefined> {
    const result = await this.git(["rev-parse", "--verify", "--quiet", "refs/stash"], cwd);
    return result.code === 0 ? result.stdout.trim() || undefined : undefined;
  }

  private async hasConflicts(cwd: string): Promise<boolean> {
    const status = await this.git(["status", "--porcelain=v1", "-z"], cwd, { maxOutputBytes: MAX_STATUS_BYTES });
    return status.code === 0 && parseStatusZ(status.stdout).some((entry) => isConflict(entry.xy));
  }

  /**
   * Makes each path in `cwd` match the same path in `fromCwd` as it is on disk, so changes that are not committed
   * come along too. A path missing in `fromCwd` is deleted in `cwd`. Links and folders are refused rather than
   * followed, so nothing outside either worktree is read or written. Files marked for git to ignore are refused when
   * either side has local edits: those would be replaced, or land where nothing keeps them out of a commit.
   */
  async copyFrom(fromCwd: string, cwd: string, paths: readonly string[]): Promise<GitCopyFromResult> {
    for (const path of paths) assertChangePath(path);
    const wanted = [...new Set(paths)];
    const [sources, targets] = await Promise.all([this.fromFolder(fromCwd, wanted), this.fromFolder(cwd, wanted)]);
    const plan: { path: string; from: string; to: string; copy: boolean }[] = [];
    for (const [index, path] of wanted.entries()) {
      const from = sources[index] ?? path;
      const to = targets[index] ?? path;
      const source = await entryKind(fromCwd, from);
      const target = await entryKind(cwd, to);
      if (source === "other" || target === "other") {
        throw new GitChangesError(`${path} is a folder or a link, so ZLI cannot copy it. Copy it by hand.`);
      }
      if (source === "missing" && target === "missing") continue;
      plan.push({ path, from, to, copy: source === "file" });
    }
    const local = await Promise.all(
      [fromCwd, cwd].map((folder) =>
        editedMarkedFiles(this.reader, folder).catch((error: unknown) => {
          // A plain folder has no marks.
          if (error instanceof GitProcessError && /not a git repository/iu.test(error.message)) return new Map();
          throw error;
        }),
      ),
    );
    const marked = plan.find(({ path }) => local.some((edited) => edited.has(path)));
    if (marked) {
      throw new GitChangesError(
        `${marked.path} has local edits and is marked for git to ignore, so ZLI does not copy it. Copy it by hand.`,
      );
    }
    let copied = 0;
    let deleted = 0;
    for (const entry of plan) {
      const target = join(cwd, entry.to);
      if (entry.copy) {
        await mkdir(dirname(target), { recursive: true });
        await copyFile(join(fromCwd, entry.from), target);
        copied += 1;
      } else {
        await rm(target, { force: true });
        deleted += 1;
      }
    }
    return GitCopyFromResult.parse({ copied, deleted });
  }

  /** The branch checked out in a folder, or `git: false` when the folder is not a repository. Reads only. */
  async checkedOutBranch(cwd: string): Promise<ProjectBranchResult> {
    const [inside, head, sha] = await Promise.all([
      this.git(["rev-parse", "--is-inside-work-tree"], cwd),
      // symbolic-ref also names the unborn branch of a repository without commits, and fails when HEAD is detached.
      this.git(["symbolic-ref", "--quiet", "--short", "HEAD"], cwd),
      // Fails on an unborn branch, which has no commit yet.
      this.git(["rev-parse", "--short", "HEAD"], cwd),
    ]);
    if (inside.code !== 0) {
      if (/not a git repository/iu.test(inside.stderr)) return { git: false };
      throw new GitChangesError(gitFailure("could not read the folder", inside));
    }
    const branch = head.code === 0 ? head.stdout.trim() : "";
    const commit = sha.code === 0 ? sha.stdout.trim() : "";
    if (branch) return commit ? { git: true, branch, commit } : { git: true, branch };
    return commit ? { git: true, detachedAt: commit, commit } : { git: true };
  }

  private git(
    args: readonly string[],
    cwd: string,
    { maxOutputBytes, input }: { maxOutputBytes?: number; input?: string } = {},
  ): Promise<ProcessResult> {
    return this.runner("git", args, {
      cwd,
      timeoutMs: GIT_TIMEOUT_MS,
      ...(maxOutputBytes ? { maxOutputBytes } : {}),
      ...(input === undefined ? {} : { input }),
    });
  }

  private async mustRun(
    args: readonly string[],
    cwd: string,
    action: string,
    options: { maxOutputBytes?: number; input?: string } = {},
  ): Promise<ProcessResult> {
    const result = await this.git(args, cwd, options);
    if (result.code !== 0) throw new GitChangesError(gitFailure(action, result));
    return result;
  }
}

/** Windows starts no program with a command line over 32,767 characters, which a few hundred long paths reach. */
const MAX_PATH_CHARS = 24_000;

export function pathBatches(paths: readonly string[]): string[][] {
  const batches: string[][] = [];
  let chars = Number.POSITIVE_INFINITY;
  for (const path of paths) {
    // Two quotes and a space per argument.
    const length = path.length + 3;
    if (chars + length > MAX_PATH_CHARS) {
      batches.push([]);
      chars = 0;
    }
    batches.at(-1)?.push(path);
    chars += length;
  }
  return batches;
}

/** Runs one staging or stash command in the worktree it names. */
export async function runGitChangesCommand(
  service: GitChangesService,
  projection: RuntimeProjection,
  command: GitChangesCommand,
): Promise<unknown> {
  const worktree = projection.worktrees.find((candidate) => candidate.worktreeId === command.worktreeId);
  if (!worktree) throw new GitChangesError("Worktree does not exist.");
  if (worktree.status !== "ready") throw new GitChangesError("Worktree is not ready.");
  const project = projection.projects.find((candidate) => candidate.projectId === worktree.projectId);
  if (project?.git === false) {
    throw new GitChangesError("This folder is not a Git repository. Run git init in the folder to stage changes.");
  }
  const cwd = worktree.path;
  switch (command.type) {
    case "review.git.copyFrom": {
      const from = projection.worktrees.find((candidate) => candidate.worktreeId === command.fromWorktreeId);
      if (!from) throw new GitChangesError("The worktree to copy from was removed.");
      if (from.status !== "ready") throw new GitChangesError("The worktree to copy from is not ready.");
      if (from.projectId !== worktree.projectId)
        throw new GitChangesError("Both worktrees must be in the same project.");
      if (from.worktreeId === worktree.worktreeId) throw new GitChangesError("Pick a different worktree to copy from.");
      return service.copyFrom(from.path, cwd, command.paths);
    }
    case "review.git.stage":
      return service.stage(cwd, command.paths);
    case "review.git.unstage":
      return service.unstage(cwd, command.paths);
    case "review.git.discard":
      return service.discard(cwd, command.path);
    case "review.git.hunk":
      return service.hunk(cwd, {
        path: command.path,
        action: command.action,
        index: command.index,
        hunk: command.hunk,
      });
    case "review.git.stashList":
      return service.stashList(cwd);
    case "review.git.stash":
      return service.stash(cwd, command.message);
    case "review.git.stashAction":
      return service.stashAction(cwd, { action: command.action, index: command.index, commit: command.commit });
  }
}

/**
 * What `path` is inside `root`, checking every folder on the way: a linked folder anywhere along the path counts
 * as "other", so a copy never follows it out of the worktree.
 */
async function entryKind(root: string, path: string): Promise<"file" | "missing" | "other"> {
  const parts = path.split("/");
  try {
    for (let depth = 1; depth < parts.length; depth += 1) {
      const folder = await lstat(join(root, ...parts.slice(0, depth)));
      if (!folder.isDirectory()) return "other";
    }
    const info = await lstat(join(root, ...parts));
    return info.isFile() ? "file" : "other";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || (error as NodeJS.ErrnoException).code === "ENOTDIR") {
      return "missing";
    }
    throw error;
  }
}

/** Parses `git stash list --format=%gd%x1f%H%x1f%gs%x1f%cI`. */
export function parseStashList(stdout: string): GitStash[] {
  const stashes: GitStash[] = [];
  for (const line of stdout.split(/\r?\n/u)) {
    const [selector, commit, subject, createdAt] = line.split("\x1f");
    const index = /^stash@\{(\d+)\}$/u.exec(selector ?? "")?.[1];
    if (index === undefined || !commit || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(commit)) continue;
    // Git writes "On <branch>: <message>" for a named stash and "WIP on <branch>: <sha> <subject>" otherwise.
    const match = /^(WIP on|On) ([^:]+): (.*)$/su.exec(subject ?? "");
    const branch = match?.[2];
    const message = match ? (match[1] === "WIP on" ? match[3]?.replace(/^[0-9a-f]+ /u, "") : match[3]) : subject;
    stashes.push({
      index: Number(index),
      commit,
      ...(branch && !branch.startsWith("(") ? { branch: branch.slice(0, 255) } : {}),
      message: (match?.[1] === "WIP on" ? `Work in progress: ${message ?? ""}` : (message ?? "")).slice(0, 1_000),
      ...(createdAt ? { createdAt: createdAt.slice(0, 40) } : {}),
    });
  }
  return stashes;
}

function gitFailure(action: string, result: ProcessResult): string {
  const detail = redactSecrets(result.stderr || result.stdout)
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-3)
    .join(" ");
  const bounded = detail.length > 400 ? `${detail.slice(0, 399)}…` : detail;
  return `Git ${action}.${bounded ? ` ${bounded}` : ""}`;
}
