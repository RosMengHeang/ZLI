import { lstat, mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { folderInRepository } from "../git/folderInRepository.js";
import { type GitProcess, GitProcessError } from "../git/GitProcess.js";
import { editedMarkedFiles, indexTags, isMarked, MARK_FLAGS, sameFile, topOf } from "../git/markedFiles.js";
import { pathBatches } from "../review/GitChangesService.js";
import { applyWorktreeInclude, type WorktreeIncludeReport } from "./WorktreeInclude.js";

export const NOT_GIT_WORKTREE_MESSAGE =
  "This folder is not a Git repository, so it cannot have worktrees. Start the agent in the current checkout, or run git init in the folder first.";

export type WorktreeState =
  | "queued"
  | "fetching"
  | "creating"
  | "bootstrapping"
  | "ready"
  | "failed"
  | "cancelling"
  | "cancelled";

export type WorktreeCreateRequest = {
  jobId: string;
  repoPath: string;
  workspaceRoot: string;
  worktreePath: string;
  branch: string;
  baseRef?: string;
  snapshotPath?: string;
  checkoutExistingBranch?: boolean;
  /** Fetch the base branch and start from its remote copy. Uses the local branch when that cannot be done. */
  fromRemote?: boolean;
  includeFile?: string;
  bootstrap?: (context: { worktreePath: string; signal: AbortSignal }) => Promise<void>;
  onState?: (state: WorktreeState) => void;
};

export type WorktreeCreateResult = {
  jobId: string;
  worktreePath: string;
  branch: string;
  status: "ready";
  includeReport?: WorktreeIncludeReport;
};

export type WorktreeJob = {
  jobId: string;
  promise: Promise<WorktreeCreateResult>;
  cancel: () => boolean;
};

export type WorktreeRemoveRequest = {
  repoPath: string;
  workspaceRoot: string;
  worktreePath: string;
  branch?: string;
  force?: boolean;
  /** Deletes the branch only when it is merged, unless `force` is set. */
  deleteBranch?: boolean;
};

/** A file the person marked for git to leave alone. `onDisk` is false for one deleted, or left out by a sparse checkout. */
type MarkedFile = { path: string; tag: string; onDisk: boolean };

export class WorktreeError extends Error {
  constructor(
    readonly code:
      | "unsafe_worktree_path"
      | "unsafe_git_ref"
      | "target_exists"
      | "not_found"
      | "cancelled"
      | "cleanup_failed"
      | "git_locked"
      | "git_checkout_blocked"
      | "marked_edits"
      | "not_git_repository",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "WorktreeError";
  }
}

export class WorktreeService {
  private readonly jobs = new Map<string, WorktreeJob>();
  private readonly snapshotQueues = new Map<string, Promise<unknown>>();
  private readonly fetches = new Map<string, Promise<unknown>>();

  constructor(
    private readonly git: Pick<GitProcess, "run">,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  create(request: WorktreeCreateRequest): WorktreeJob {
    const existing = this.jobs.get(request.jobId);
    if (existing) return existing;

    const controller = new AbortController();
    const notify = request.onState ?? (() => {});
    const promise = this.runCreate(request, controller, notify);
    const job: WorktreeJob = {
      jobId: request.jobId,
      promise,
      cancel: () => {
        if (controller.signal.aborted) return false;
        notify("cancelling");
        controller.abort();
        return true;
      },
    };
    this.jobs.set(request.jobId, job);
    void promise.then(
      () => this.jobs.delete(request.jobId),
      () => this.jobs.delete(request.jobId),
    );
    return job;
  }

  cancel(jobId: string): boolean {
    return this.jobs.get(jobId)?.cancel() ?? false;
  }

  async remove(request: WorktreeRemoveRequest): Promise<{ removed: true; branchDeleted: boolean }> {
    const repoPath = assertAbsolute(request.repoPath, "repoPath");
    const worktreePath = await assertSafeWorktreePath(request.workspaceRoot, request.worktreePath);
    if (!request.force) await this.assertNoMarkedEdits(repoPath, worktreePath);
    try {
      await this.removeWorktree(repoPath, worktreePath, request.force === true);
    } catch (error) {
      if (!(error instanceof GitProcessError)) throw error;
      // Git has no worktree to remove here: the folder is not a repository, creation never finished, or the
      // folder is gone. The record can go; files git does not know about stay on disk.
      if (isNotGitRepository(error)) return { removed: true, branchDeleted: false };
      if (!isUnknownWorktree(error) && (await pathExists(worktreePath))) throw error;
      await this.git.run(["worktree", "prune"], { cwd: repoPath }).catch(() => undefined);
    }

    let branchDeleted = false;
    if (request.deleteBranch && request.branch) {
      assertSafeRef(request.branch);
      try {
        await this.git.run(["branch", request.force ? "-D" : "-d", request.branch], { cwd: repoPath });
        branchDeleted = true;
      } catch {
        // Without force, a branch with unmerged user work is preserved for review.
      }
    }
    return { removed: true, branchDeleted };
  }

  /**
   * Git keeps a worktree with unsaved changes unless forced, but does not see edits to marked files. Those that are
   * only a copy of the project folder's, as in a child, can go.
   */
  private async assertNoMarkedEdits(repoPath: string, worktreePath: string): Promise<void> {
    let edited: Iterable<string>;
    try {
      if (!(await pathExists(worktreePath))) return;
      edited = (await editedMarkedFiles(this.git, worktreePath)).keys();
    } catch (error) {
      // Not a worktree any more; removing it only drops the record.
      if (isNotGitRepository(error)) return;
      throw error;
    }
    for (const path of edited) {
      if (await sameFile(this.git, worktreePath, repoPath, path)) continue;
      throw new WorktreeError(
        "marked_edits",
        `This worktree has local changes in ${path}, which is marked for git to ignore. Copy them out, or force the removal to lose them.`,
      );
    }
  }

  /**
   * On Windows a file still open in an agent or a scanner, or a path over 260 characters, stops git part way: it
   * has forgotten the worktree by then but left its folder, and the rest is removed here, waiting for whatever
   * holds it. Git refuses unsaved or locked worktrees before it deletes anything, and still lists those.
   */
  private async removeWorktree(repoPath: string, worktreePath: string, force: boolean): Promise<void> {
    const longPaths = this.platform === "win32" ? ["-c", "core.longpaths=true"] : [];
    try {
      await this.git.run([...longPaths, "worktree", "remove", ...(force ? ["--force"] : []), worktreePath], {
        cwd: repoPath,
      });
    } catch (error) {
      if (this.platform !== "win32" || !(await this.stoppedDeleting(error, repoPath, worktreePath))) throw error;
      await rm(worktreePath, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }

  /** Whether git gave up while deleting this very folder, after dropping it from its worktrees. */
  private async stoppedDeleting(error: unknown, repoPath: string, worktreePath: string): Promise<boolean> {
    // A refusal is fatal, and can quote a path or a lock reason that reads like the message looked for here.
    if (!(error instanceof GitProcessError) || /^fatal:/mu.test(error.stderr)) return false;
    const comparable = (path: string) => path.replaceAll("\\", "/").toLowerCase();
    const names = [worktreePath, await realpath(worktreePath).catch(() => worktreePath)].map(comparable);
    const lines = error.stderr.split(/\r?\n/u).map(comparable);
    if (!names.some((name) => lines.some((line) => line.startsWith(`error: failed to delete '${name}': `)))) {
      return false;
    }
    const listed = await this.git
      .run(["worktree", "list", "--porcelain"], { cwd: repoPath, maxOutputBytes: 16 * 1024 * 1024 })
      .catch(() => undefined);
    const known = (listed?.stdout ?? "")
      .split(/\r?\n/u)
      .filter((line) => line.startsWith("worktree "))
      .map((line) => comparable(line.slice("worktree ".length)));
    // The main worktree is always listed, so an empty list means git could not tell.
    return known.length > 0 && !names.some((name) => known.includes(name));
  }

  /** False when `path` is not inside a Git repository; undefined when git could not tell. */
  async isRepository(path: string): Promise<boolean | undefined> {
    // Asked for every project at start-up. A folder with its own .git/HEAD needs no process to answer.
    const head = await stat(join(assertAbsolute(path, "path"), ".git", "HEAD")).catch(() => undefined);
    if (head?.isFile()) return true;
    try {
      await this.git.run(["rev-parse", "--is-inside-work-tree"], {
        cwd: assertAbsolute(path, "path"),
        timeoutMs: 10_000,
      });
      return true;
    } catch (error) {
      return isNotGitRepository(error) ? false : undefined;
    }
  }

  /** Branch checked out at `worktreePath`, or "HEAD" when detached. Reads only; never changes the checkout. */
  async currentBranch(worktreePath: string): Promise<string> {
    const cwd = assertAbsolute(worktreePath, "worktreePath");
    let branch: string;
    try {
      branch = (await this.git.run(["rev-parse", "--abbrev-ref", "HEAD"], { cwd, timeoutMs: 10_000 })).stdout.trim();
    } catch (error) {
      // A repository without commits has no HEAD to rev-parse, but its unborn branch still has a name.
      try {
        branch = (await this.git.run(["symbolic-ref", "--short", "HEAD"], { cwd, timeoutMs: 10_000 })).stdout.trim();
      } catch {
        throw error;
      }
    }
    if (!branch) throw new WorktreeError("not_found", "Git did not report a branch for this checkout.");
    return branch;
  }

  /**
   * The freshly fetched remote copy of `base` (the checked-out branch when omitted): its tracked upstream when it
   * has one, otherwise the same-named branch on origin. Undefined when there is no remote branch or the fetch
   * fails, so the caller keeps the local branch and an offline machine can still make worktrees.
   */
  private async remoteBase(
    repoPath: string,
    base: string | undefined,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const read = async (args: string[]) => {
      try {
        return (await this.git.run(args, { cwd: repoPath, timeoutMs: 10_000, signal })).stdout.trim();
      } catch {
        return "";
      }
    };
    const branch = base ?? (await read(["symbolic-ref", "--short", "HEAD"]));
    if (!branch || branch === "HEAD") return undefined;
    const [upstream, remoteList] = await Promise.all([
      read(["rev-parse", "--abbrev-ref", "--symbolic-full-name", `${branch}@{upstream}`]),
      read(["remote"]),
    ]);
    const remotes = remoteList.split(/\s+/u).filter(Boolean);
    const remote = upstream ? remotes.find((name) => upstream.startsWith(`${name}/`)) : undefined;
    const target = remote
      ? { remote, branch: upstream.slice(remote.length + 1) }
      : remotes.includes("origin")
        ? { remote: "origin", branch }
        : undefined;
    if (!target) return undefined;
    try {
      assertSafeRef(target.branch);
      await unlessAborted(this.fetchBranch(repoPath, target.remote, target.branch), signal);
    } catch {
      if (signal.aborted) throw new WorktreeError("cancelled", "Worktree creation was cancelled.");
      return undefined;
    }
    const ref = `${target.remote}/${target.branch}`;
    return (await read(["rev-parse", "--verify", "--quiet", `refs/remotes/${ref}`])) ? ref : undefined;
  }

  /**
   * Agents started together from one branch share a fetch. Separate ones race to move the same remote ref, and the
   * loser fails, which would quietly start its worktree from the older local branch.
   */
  private fetchBranch(repoPath: string, remote: string, branch: string): Promise<unknown> {
    const key = `${repoPath}\0${remote}\0${branch}`;
    const running = this.fetches.get(key);
    if (running) return running;
    const fetching = this.git
      .run(["fetch", "--no-tags", remote, branch], { cwd: repoPath, timeoutMs: 60_000 })
      .finally(() => this.fetches.delete(key));
    this.fetches.set(key, fetching);
    return fetching;
  }

  // Parallel starts from one repo take turns: two `git add` runs writing the same new objects fail on Windows.
  private snapshot(cwd: string, signal: AbortSignal) {
    const previous = this.snapshotQueues.get(cwd) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.takeSnapshot(cwd, signal));
    this.snapshotQueues.set(cwd, next);
    void next.then(
      () => this.snapshotQueues.get(cwd) === next && this.snapshotQueues.delete(cwd),
      () => this.snapshotQueues.get(cwd) === next && this.snapshotQueues.delete(cwd),
    );
    return next;
  }

  // A private index keeps the parent's staged and unstaged changes separate even during parallel starts.
  private async takeSnapshot(cwd: string, signal: AbortSignal) {
    const dir = await mkdtemp(join(tmpdir(), "zli-child-"));
    const env = { GIT_INDEX_FILE: join(dir, "index") };
    try {
      const head = async () => (await this.git.run(["rev-parse", "--verify", "HEAD"], { cwd, signal })).stdout.trim();
      const base = await head();
      // An empty index, so every file is read. A copy of the real one is faster, but git takes its word for files
      // whose size and time match, and an edit made in the same second as a git command can match.
      await this.git.run(["read-tree", base], { cwd, signal, env });
      await this.git.run(["add", "-A", "--", "."], { cwd, signal, env });
      const tree = (await this.git.run(["write-tree"], { cwd, signal, env })).stdout.trim();
      const marked = await this.markedFiles(cwd, signal);
      if (base !== (await head())) throw new Error("The parent changed branches. Start the task again.");
      return { base, tree, marked };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  private async markedFiles(cwd: string, signal: AbortSignal): Promise<MarkedFile[]> {
    const marked = [...(await indexTags(this.git, cwd, signal))].filter(([, tag]) => isMarked(tag));
    if (marked.length === 0) return [];
    const top = await topOf(this.git, cwd);
    const files: MarkedFile[] = [];
    for (const [path, tag] of marked) files.push({ path, tag, onDisk: await pathExists(join(top, path)) });
    return files;
  }

  /**
   * Gives the parent's marked files, which the snapshot copied with the person's edits, the same marks in the child.
   * Without them the child's next commit would take in what they hide, such as a password. A file that cannot be
   * marked goes back to its committed text, or away when it has none. Returns those.
   */
  private async carryMarks(cwd: string, marked: readonly MarkedFile[], signal: AbortSignal): Promise<string[]> {
    if (marked.length === 0) return [];
    const tags = await indexTags(this.git, cwd, signal);
    const wanted: MarkedFile[] = [];
    for (const file of marked) {
      const tag = tags.get(file.path) ?? "";
      if (tag === file.tag) continue;
      const here = await pathExists(join(cwd, file.path));
      // A sparse checkout left the file out of the parent only, so the child has the committed one.
      if (!file.onDisk && here) continue;
      // Or out of the child, which then has nothing to hide.
      if (!here && /s/iu.test(tag)) continue;
      wanted.push(file);
    }
    const tracked = wanted.filter((file) => tags.has(file.path));
    for (const [flag, mark] of MARK_FLAGS) {
      const paths = tracked.filter((file) => mark.test(file.tag)).map((file) => file.path);
      for (const batch of pathBatches(paths)) {
        // Whether it worked is read back below.
        await this.git.run(["update-index", flag, "--", ...batch], { cwd, signal }).catch(() => undefined);
      }
    }
    if (wanted.length === 0) return [];
    const now = await indexTags(this.git, cwd, signal);
    const left = wanted.filter((file) => now.get(file.path) !== file.tag).map((file) => file.path);
    for (const path of left) if (!now.has(path)) await rm(join(cwd, path), { force: true });
    for (const batch of pathBatches(left.filter((path) => now.has(path)))) {
      await this.git.run(["checkout-index", "--force", "--", ...batch], { cwd, signal });
    }
    return left;
  }

  private async runCreate(
    request: WorktreeCreateRequest,
    controller: AbortController,
    notify: (state: WorktreeState) => void,
  ): Promise<WorktreeCreateResult> {
    notify("queued");
    let created = false;
    const repoPath = assertAbsolute(request.repoPath, "repoPath");
    const worktreePath = await assertSafeWorktreePath(request.workspaceRoot, request.worktreePath);
    assertSafeRef(request.branch);
    if (request.baseRef) assertSafeRef(request.baseRef);
    await assertTargetAvailable(worktreePath);

    try {
      if (controller.signal.aborted) throw new WorktreeError("cancelled", "Worktree creation was cancelled.");
      const snapshot = request.snapshotPath ? await this.snapshot(request.snapshotPath, controller.signal) : undefined;
      let baseRef = snapshot?.base ?? request.baseRef;
      if (request.fromRemote && !request.checkoutExistingBranch) {
        notify("fetching");
        baseRef = (await this.remoteBase(repoPath, baseRef, controller.signal)) ?? baseRef;
      }
      notify("creating");
      await mkdir(dirname(worktreePath), { recursive: true });
      // Writing the files is most of the wait for a new chat; a few workers about halve it. Git before 2.32 ignores this.
      const args = ["-c", "checkout.workers=4", "worktree", "add"];
      if (request.checkoutExistingBranch) {
        args.push(worktreePath, request.branch);
      } else {
        args.push("--no-track", "-b", request.branch, worktreePath);
        if (baseRef) args.push(baseRef);
      }
      await this.git.run(args, { cwd: repoPath, signal: controller.signal });
      created = true;
      let unmarked: string[] = [];
      if (snapshot) {
        const options = { cwd: worktreePath, signal: controller.signal };
        await this.git.run(["read-tree", "-m", "-u", snapshot.base, snapshot.tree], options);
        await this.git.run(["restore", "--staged", "--", "."], options);
        unmarked = await this.carryMarks(worktreePath, snapshot.marked, controller.signal);
      }
      const includeReport = await applyWorktreeInclude({
        repoPath,
        worktreePath,
        folder: await folderInRepository(this.git, repoPath),
        git: this.git,
        ...(request.includeFile ? { configPath: request.includeFile } : {}),
      });
      for (const entry of unmarked) includeReport.skipped.push({ entry, reason: "mark_not_set" });
      if (request.bootstrap) {
        notify("bootstrapping");
        await request.bootstrap({ worktreePath, signal: controller.signal });
      }
      if (controller.signal.aborted) throw new WorktreeError("cancelled", "Worktree creation was cancelled.");
      notify("ready");
      return {
        jobId: request.jobId,
        worktreePath,
        branch: request.branch,
        status: "ready",
        includeReport,
      };
    } catch (error) {
      const cancelled = controller.signal.aborted || isAbortError(error);
      if (created) {
        try {
          await this.removeWorktree(repoPath, worktreePath, true);
        } catch (cleanupError) {
          notify("failed");
          throw new WorktreeError(
            "cleanup_failed",
            `Worktree creation failed and cleanup could not remove ${worktreePath}.`,
            { cause: cleanupError },
          );
        }
      }
      notify(cancelled ? "cancelled" : "failed");
      if (cancelled && !isWorktreeError(error)) {
        throw new WorktreeError("cancelled", "Worktree creation was cancelled.", { cause: error });
      }
      throw explainWorktreeGitFailure(error);
    }
  }
}

/** Settles with `work`, or rejects as soon as `signal` aborts; the work itself goes on for others sharing it. */
function unlessAborted(work: Promise<unknown>, signal: AbortSignal): Promise<unknown> {
  return new Promise((resolvePromise, reject) => {
    const onAbort = () => reject(new WorktreeError("cancelled", "Worktree creation was cancelled."));
    if (signal.aborted) onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolvePromise, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

async function assertTargetAvailable(worktreePath: string): Promise<void> {
  try {
    const stats = await lstat(worktreePath);
    if (stats.isDirectory() || stats.isFile() || stats.isSymbolicLink()) {
      throw new WorktreeError("target_exists", `Worktree target already exists: ${worktreePath}`);
    }
  } catch (error) {
    if (isNotFoundError(error)) return;
    throw error;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isNotFoundError(error)) return false;
    throw error;
  }
}

/** True when git failed because the folder is not inside a Git repository. */
export function isNotGitRepository(error: unknown): boolean {
  return error instanceof GitProcessError && /not a git repository/iu.test(`${error.stderr}\n${error.message}`);
}

function isUnknownWorktree(error: GitProcessError): boolean {
  return /is not a working tree|does not exist/iu.test(error.stderr);
}

async function assertSafeWorktreePath(workspaceRootInput: string, worktreePathInput: string): Promise<string> {
  const workspaceRoot = assertAbsolute(workspaceRootInput, "workspaceRoot");
  const worktreePath = assertAbsolute(worktreePathInput, "worktreePath");
  const root = resolve(workspaceRoot);
  const target = resolve(worktreePath);
  const child = relative(root, target);
  if (!child || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) {
    throw new WorktreeError("unsafe_worktree_path", `Worktree path must be inside ${root}.`);
  }
  return target;
}

function assertAbsolute(value: string, name: string): string {
  if (!isAbsolute(value)) throw new WorktreeError("unsafe_worktree_path", `${name} must be absolute.`);
  return resolve(value);
}

function assertSafeRef(ref: string): void {
  if (
    !ref ||
    ref.startsWith("-") ||
    ref.includes("\0") ||
    ref.includes("\\") ||
    /(^|\/)\.\.?($|\/)/u.test(ref) ||
    /[~^:?*[]/u.test(ref) ||
    ref.endsWith(".lock") ||
    ref.endsWith(".")
  ) {
    throw new WorktreeError("unsafe_git_ref", `Unsafe Git ref: ${ref}`);
  }
}

function isNotFoundError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function isWorktreeError(error: unknown): error is WorktreeError {
  return error instanceof WorktreeError;
}

/** Turn a raw git worktree failure into a message a person can act on. Other errors pass through. */
export function explainWorktreeGitFailure(error: unknown): unknown {
  if (!(error instanceof GitProcessError)) return error;
  const detail = `${error.stderr}\n${error.message}`;
  const normalized = detail.toLowerCase();
  const gitLine = firstGitLine(error.stderr);
  if (isNotGitRepository(error)) {
    return new WorktreeError("not_git_repository", NOT_GIT_WORKTREE_MESSAGE, { cause: error });
  }
  if (isGitLockFailure(normalized)) {
    return new WorktreeError(
      "git_locked",
      gitLine
        ? `Git could not create the worktree because a lock is held. Wait for the other Git process to finish, then retry. Git said: ${gitLine}`
        : "Git could not create the worktree because a lock is held. Wait for the other Git process to finish, then retry.",
      { cause: error },
    );
  }
  if (isGitCheckoutBlocked(normalized)) {
    return new WorktreeError(
      "git_checkout_blocked",
      gitLine
        ? `Git could not create the worktree. The branch is already checked out, or local changes would be overwritten. Commit, stash, or pick another branch, then retry. Git said: ${gitLine}`
        : "Git could not create the worktree. The branch is already checked out, or local changes would be overwritten. Commit, stash, or pick another branch, then retry.",
      { cause: error },
    );
  }
  return error;
}

function isGitLockFailure(detail: string): boolean {
  return (
    detail.includes(".lock") ||
    detail.includes("could not lock") ||
    detail.includes("unable to lock") ||
    detail.includes("another git process")
  );
}

function isGitCheckoutBlocked(detail: string): boolean {
  return (
    detail.includes("already checked out") ||
    detail.includes("already used by worktree") ||
    detail.includes("local changes") ||
    detail.includes("would be overwritten") ||
    detail.includes("contains modified or untracked") ||
    detail.includes("please commit or stash")
  );
}

function firstGitLine(stderr: string): string | undefined {
  const line = stderr
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0);
  if (!line) return undefined;
  return line.length > 240 ? `${line.slice(0, 237)}...` : line;
}
