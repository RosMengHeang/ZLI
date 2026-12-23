import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdtemp, rm, rmdir, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  type CheckpointCommand,
  CheckpointDiffResult,
  CheckpointForkResult,
  CheckpointRestoreResult,
  CommandId,
  MAX_CHECKPOINT_FILES,
  MAX_MARKED_PATHS,
  MAX_SKIPPED_PATHS,
  type RuntimeProjection,
  type ThreadCheckpoint,
  ThreadId,
  type TurnCheckpointFile,
  WorktreeId,
} from "@zli-v2/contracts";

import { folderInRepository } from "../git/folderInRepository.js";
import { type GitProcess, GitProcessError } from "../git/GitProcess.js";
import type { Engine } from "../orchestration/Engine.js";
import { parseNumstat } from "../review/ReviewService.js";
import { exposeHiddenEdits, markedFiles, SEE_ALL } from "./hiddenEdits.js";
import {
  DEFAULT_UNTRACKED_LIMITS,
  excludePathspecs,
  oversizedUntracked,
  sweepTempObjects,
  type UntrackedLimits,
} from "./untrackedLimits.js";

class SnapshotTooSlow extends Error {}

/** A message the person can act on; anything else is reported as an unexpected failure. */
export class CheckpointError extends Error {}

/**
 * The worktree's files as a Git tree, taken before the agent saw the message, and the untracked paths too big
 * to include in it.
 */
export type TurnStart = { worktreeId: string; worktreePath: string } & Snapshot;

/** A snapshot's tree, the untracked paths it left out, and the files in it the person marked for git to ignore. */
type Snapshot = { tree: string; skipped: string[]; marked: string[] };

type NameStatus = { status: string; path: string; oldPath?: string };

const REF_ROOT = "refs/zli/checkpoints";
const SNAPSHOT_TIMEOUT_MS = 60_000;
/** How long a message waits for the snapshot before its turn. */
const CAPTURE_LIMIT_MS = 10_000;
/** A folder whose snapshot took longer is not tried again for this long, so messages do not keep waiting. */
const SLOW_FOLDER_MS = 10 * 60_000;
const TOO_SLOW_NOTE = "This turn can't be restored: ZLI could not save the files in time.";
const CHECKOUT_BATCH = 100;
const MAX_PATCH_CHARS = 200_000;
const MAX_TURN_ID = 200;
const BUSY_STATUSES = new Set(["working", "waiting"]);

/**
 * Saves the worktree's files before and after each agent turn, so a turn's changes can be shown
 * on their own and the files put back to how they were. Snapshots are Git trees written through a
 * temporary index, so the person's staged changes are never touched. Refs keep the trees from
 * being garbage collected until the session is deleted.
 */
export class TurnCheckpoints {
  private readonly tasks = new Set<Promise<void>>();
  private readonly unsubscribe: () => void;
  private readonly limits: UntrackedLimits;
  /** Git objects folders already swept for leftover temp objects since start-up. */
  private readonly swept = new Set<string>();
  /** `git rev-parse --git-path` answers per worktree folder; they only change if the folder is moved. */
  private readonly pathsByFolder = new Map<string, Promise<string[]>>();
  /** Worktree folders whose snapshot took too long, and when to try again. */
  private readonly slowFolders = new Map<string, number>();
  private readonly platform: NodeJS.Platform;
  private readonly captureLimitMs: number;

  constructor(
    private readonly engine: Engine,
    private readonly git: Pick<GitProcess, "run">,
    options: { limits?: UntrackedLimits; platform?: NodeJS.Platform; captureLimitMs?: number } = {},
  ) {
    this.captureLimitMs = options.captureLimitMs ?? CAPTURE_LIMIT_MS;
    this.platform = options.platform ?? process.platform;
    this.limits = options.limits ?? DEFAULT_UNTRACKED_LIMITS;
    this.unsubscribe = engine.subscribe((envelope) => {
      if (envelope.event.type === "session.deleted") this.track(this.dropRefs(envelope.event.threadIds));
    });
  }

  stop(): void {
    this.unsubscribe();
  }

  async waitForIdle(): Promise<void> {
    while (this.tasks.size > 0) await Promise.all([...this.tasks]);
  }

  /** Never throws, and gives up after a while: a turn without a starting snapshot simply gets no checkpoint. */
  async capture(threadId: string): Promise<TurnStart | undefined> {
    try {
      const projection = await this.engine.projection();
      const thread = projection.threads.find((candidate) => candidate.threadId === threadId);
      const worktree = projection.worktrees.find((candidate) => candidate.worktreeId === thread?.worktreeId);
      if (worktree?.status !== "ready") return undefined;
      const snapshot = await this.quickSnapshot(worktree.path);
      return { worktreeId: worktree.worktreeId, worktreePath: worktree.path, ...snapshot };
    } catch (error) {
      if (tookTooLong(error)) await this.noteTooSlow(threadId);
      return undefined;
    }
  }

  private async quickSnapshot(cwd: string): Promise<Snapshot> {
    if (Date.now() < (this.slowFolders.get(cwd) ?? 0)) throw new SnapshotTooSlow();
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        remember(this.slowFolders, cwd, Date.now() + SLOW_FOLDER_MS);
        controller.abort();
        reject(new SnapshotTooSlow());
      }, this.captureLimitMs);
    });
    try {
      return await Promise.race([this.snapshot(cwd, [], controller.signal), limit]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Says once per chat why a turn has no restore. */
  private async noteTooSlow(threadId: string): Promise<void> {
    try {
      const { messages = [] } = await this.engine.projection();
      if (messages.some((message) => message.threadId === threadId && message.text === TOO_SLOW_NOTE)) return;
      await this.systemMessage(ThreadId.parse(threadId), TOO_SLOW_NOTE);
    } catch {
      // The session may have been deleted meanwhile.
    }
  }

  private systemMessage(threadId: ThreadId, text: string): Promise<unknown> {
    return this.engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse(randomUUID()),
      command: { type: "thread.message", message: { messageId: randomUUID(), threadId, role: "system", text } },
    });
  }

  /** Records the turn when its files differ from the starting snapshot. Never throws. */
  async record(threadId: string, turnId: string, start: TurnStart): Promise<void> {
    try {
      const cwd = start.worktreePath;
      // Both trees leave out the same paths, so a folder that crossed a limit mid-turn is not a change.
      const ended = await this.snapshot(cwd, start.skipped);
      const end = ended.tree;
      const startTree = await this.withoutPaths(cwd, start.tree, newPaths(ended.skipped, start.skipped));
      if (end === startTree) return;
      const { files, fileCount, additions, deletions } = await this.changes(cwd, startTree, end);
      if (fileCount === 0) return;
      // With those marked during the turn, whose earlier text the start tree holds.
      const marked = [...new Set([...start.marked, ...ended.marked])].sort();
      const checkpointId = randomUUID();
      const refs = `${REF_ROOT}/${threadId}/${checkpointId}`;
      await this.git.run(["update-ref", `${refs}/start`, startTree], { cwd });
      await this.git.run(["update-ref", `${refs}/end`, end], { cwd });
      const checkpoint: Omit<ThreadCheckpoint, "recordedAt"> = {
        checkpointId,
        threadId: ThreadId.parse(threadId),
        worktreeId: WorktreeId.parse(start.worktreeId),
        turnId: boundedTurnId(turnId),
        startTree,
        endTree: end,
        ...(ended.skipped.length > 0 ? { skippedPaths: ended.skipped.slice(0, MAX_SKIPPED_PATHS) } : {}),
        includesMarkedFiles: true,
        ...(marked.length <= MAX_MARKED_PATHS ? { markedPaths: marked } : {}),
        folder: await folderInRepository(this.git, cwd),
        files,
        fileCount,
        additions,
        deletions,
      };
      await this.engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(randomUUID()),
        command: { type: "thread.checkpoint", checkpoint },
      });
    } catch (error) {
      // Otherwise the session was deleted mid-turn, or the folder is no longer a Git checkout.
      if (tookTooLong(error)) await this.noteTooSlow(threadId);
    }
  }

  async run(command: CheckpointCommand): Promise<unknown> {
    switch (command.type) {
      case "checkpoint.diff":
        return this.diff(command.checkpointId, command.path, command.throughCheckpointId);
      case "checkpoint.restore":
        return this.restore(command.checkpointId);
      case "checkpoint.fork":
        return this.fork(command);
    }
  }

  async diff(checkpointId: string, path: string, throughCheckpointId?: string): Promise<CheckpointDiffResult> {
    const { checkpoint, worktreePath } = await this.lookup(checkpointId);
    const through =
      throughCheckpointId && throughCheckpointId !== checkpointId
        ? (await this.lookup(throughCheckpointId)).checkpoint
        : checkpoint;
    if (through.worktreeId !== checkpoint.worktreeId) {
      throw new CheckpointError("Those turns ran in different worktrees.");
    }
    const file = [checkpoint, through]
      .flatMap((entry) => entry.files)
      .find((candidate) => candidate.path === path || candidate.oldPath === path);
    if (!file) throw new CheckpointError("That file did not change in this turn.");
    // The listed paths start at the top of the repository, wherever in it the project is.
    const paths = [...(file.oldPath ? [file.oldPath] : []), file.path].map((entry) => `:(top,literal)${entry}`);
    const result = await this.readTrees(() =>
      this.git.run(
        [
          "-c",
          "diff.relative=false",
          "diff",
          "--no-ext-diff",
          "--no-color",
          "--unified=3",
          "--find-renames",
          checkpoint.startTree,
          through.endTree,
          "--",
          ...paths,
        ],
        { cwd: worktreePath },
      ),
    );
    const truncated = result.stdout.length > MAX_PATCH_CHARS;
    return CheckpointDiffResult.parse({
      path: file.path,
      ...(file.oldPath ? { oldPath: file.oldPath } : {}),
      binary: file.binary,
      patch: truncated ? result.stdout.slice(0, MAX_PATCH_CHARS) : result.stdout,
      truncated,
    });
  }

  /**
   * Puts every file back to how it was when the turn started, including later turns' changes and
   * the person's own edits. The files as they were just before the restore are kept under a ref.
   *
   * In a project below the top of its repository, only the project's folder is restored. A turn's trees see the rest of
   * the repository only as it was staged or committed, so what else the turn changed there cannot be put back.
   */
  async restore(checkpointId: string): Promise<CheckpointRestoreResult> {
    const { checkpoint, worktreePath: cwd, projection } = await this.lookup(checkpointId);
    if (worktreeBusy(projection, checkpoint.worktreeId)) {
      throw new CheckpointError("An agent is working in this worktree. Wait for its turn to end, then restore.");
    }
    const folder = await folderInRepository(this.git, cwd);
    await this.assertSameProject(cwd, folder, checkpoint);
    const { current, target } = await this.alike(
      cwd,
      checkpoint.startTree,
      checkpoint.skippedPaths ?? [],
      checkpoint.includesMarkedFiles ? [] : await markedFiles(this.git, cwd),
    );
    if (current === target) return { changedFiles: 0 };
    await this.git.run(["update-ref", `${REF_ROOT}/${checkpoint.threadId}/${checkpointId}/before-restore`, current], {
      cwd,
    });
    const count = await this.writeTree(cwd, current, target);
    const outside = await this.changedOutside(cwd, folder, checkpoint);
    if (count === 0 && outside === 0) return { changedFiles: 0 };
    const note =
      outside > 0
        ? ` ${outside} ${outside === 1 ? "file" : "files"} outside the project folder also changed in that turn and ${outside === 1 ? "was" : "were"} left alone.`
        : "";
    await this.systemMessage(
      checkpoint.threadId,
      `Restored ${count} ${count === 1 ? "file" : "files"} to how they were before an earlier turn.${note} The agent was not told.`,
    );
    return CheckpointRestoreResult.parse({ changedFiles: count });
  }

  /**
   * Refuses a checkpoint that does not know the project where it is now. A repository can become part of a larger
   * one; the trees saved before that hold nothing below the project's new folder, and restoring one would delete
   * every file there. One saved before folders were cannot tell: its `app/x` may be this project's, or an inner folder
   * of a project called app.
   */
  private async assertSameProject(cwd: string, folder: string, checkpoint: ThreadCheckpoint): Promise<void> {
    const here = (path: string | undefined) => path?.startsWith(folder) === true;
    if ((checkpoint.folder ?? "") !== folder) {
      throw new CheckpointError(
        checkpoint.folder === undefined
          ? "This turn was saved before ZLI could restore a project inside a larger repository."
          : "This project has moved inside its repository since that turn, so its files can't be restored from it.",
      );
    }
    const saved = await this.readTrees(() => this.git.run(["ls-tree", "--name-only", checkpoint.startTree], { cwd }));
    if (saved.stdout.trim()) return;
    // Truly empty before the turn only when the turn found no file to change, delete or move there.
    const found = checkpoint.files.some((file) =>
      file.kind === "renamed" ? here(file.oldPath) : file.kind !== "added" && here(file.path),
    );
    if (found || !checkpoint.files.some((file) => here(file.path))) {
      throw new CheckpointError(
        "That turn has no saved files for this project, so restoring it would delete them all.",
      );
    }
  }

  /**
   * Copies files into a new worktree from another worktree as it is now (including changes that are
   * not committed) or from the start of a saved turn. Git worktrees of one project share their
   * objects, so a tree saved in one can be written out in another. Files the person marked for git to ignore stay
   * behind: the marks do not come along, so the next commit in the new worktree would take in what they hide.
   *
   * A project can be a folder of its repository while its new worktree is the whole repository. Only the project's
   * folder is copied then, to the same place.
   */
  async fork(command: Extract<CheckpointCommand, { type: "checkpoint.fork" }>): Promise<CheckpointForkResult> {
    const projection = await this.engine.projection();
    const target = projection.worktrees.find((candidate) => candidate.worktreeId === command.worktreeId);
    if (!target) throw new CheckpointError("The new worktree was not found.");
    if (target.status !== "ready") throw new CheckpointError("The new worktree is not ready.");
    if (worktreeBusy(projection, target.worktreeId)) {
      throw new CheckpointError("An agent is already working in the new worktree.");
    }
    let tree: string;
    let skipped: readonly string[];
    let marked: readonly string[];
    let folder: string;
    if (command.from.kind === "checkpoint") {
      const { checkpointId } = command.from;
      const checkpoint = projection.checkpoints?.find((candidate) => candidate.checkpointId === checkpointId);
      if (!checkpoint) throw new CheckpointError("This turn's changes are no longer saved.");
      tree = checkpoint.startTree;
      skipped = checkpoint.skippedPaths ?? [];
      if (checkpoint.includesMarkedFiles && !checkpoint.markedPaths) {
        throw new CheckpointError(
          "Too many files were marked assume-unchanged or skip-worktree in that turn, so ZLI can't leave them out of a copy.",
        );
      }
      marked = checkpoint.markedPaths ?? (await markedFiles(this.git, target.path));
      const home = projection.worktrees.find((candidate) => candidate.worktreeId === checkpoint.worktreeId);
      // An older checkpoint does not say, and its worktree may be gone. Most projects are at the top.
      folder = checkpoint.folder ?? (home ? await folderInRepository(this.git, home.path).catch(() => "") : "");
    } else {
      const { worktreeId } = command.from;
      const source = projection.worktrees.find((candidate) => candidate.worktreeId === worktreeId);
      if (!source) throw new CheckpointError("The worktree to copy from was removed.");
      if (source.status !== "ready") throw new CheckpointError("The worktree to copy from is not ready.");
      ({ tree, skipped, marked } = await this.snapshot(source.path));
      folder = await folderInRepository(this.git, source.path);
    }
    const into = await folderInRepository(this.git, target.path);
    if (!folder.startsWith(into) && !into.startsWith(folder)) {
      throw new CheckpointError("The new worktree is a different folder of the repository.");
    }
    // The target lies in a folder too big to have been saved, so there is nothing to copy into it.
    if (skipped.some((path) => into.startsWith(`${folder}${path}/`))) return { changedFiles: 0 };
    const skippedThere = skipped
      .map((path) => `${folder}${path}`)
      .filter((path) => path.startsWith(into))
      .map((path) => path.slice(into.length));
    const compared = await this.alike(target.path, tree, skippedThere, marked);
    if (compared.current === compared.target) return { changedFiles: 0 };
    return CheckpointForkResult.parse({
      changedFiles: await this.writeTree(
        target.path,
        compared.current,
        compared.target,
        // The project's folder as seen from the target: "" when the target is that folder, or inside it.
        folder.slice(into.length),
      ),
    });
  }

  /**
   * The files in `cwd` now, and `tree`, both leaving out the same untracked paths: the ones `tree` left out
   * and the ones too big now. A path left out on either side is never written or deleted, and neither are
   * the `marked` files, given from the top of the repository.
   */
  private async alike(
    cwd: string,
    tree: string,
    skipped: readonly string[],
    marked: readonly string[],
  ): Promise<{ current: string; target: string }> {
    const now = await this.snapshot(cwd, skipped);
    const target = await this.withoutPaths(cwd, tree, newPaths(now.skipped, skipped));
    return {
      current: await this.withoutFiles(cwd, now.tree, marked),
      target: await this.withoutFiles(cwd, target, marked),
    };
  }

  /** `tree` without `files`, given from the top of the repository, of which a sparse checkout can have more than fit a command line. */
  private async withoutFiles(cwd: string, tree: string, files: readonly string[]): Promise<string> {
    if (files.length === 0) return tree;
    return this.withIndex(async (env) => {
      await this.readTrees(() => this.git.run(["read-tree", tree], { cwd, env }));
      // Mode 0 removes an entry. Unlike --force-remove, this reads paths from the top wherever `cwd` is.
      const input = files.map((file) => `0 ${"0".repeat(tree.length)}\t${file}\0`).join("");
      await this.git.run(["update-index", "-z", "--index-info"], { cwd, env, input });
      return (await this.git.run(["write-tree"], { cwd, env })).stdout.trim();
    });
  }

  /** `tree` without `paths` (files or whole folders). */
  private async withoutPaths(cwd: string, tree: string, paths: readonly string[]): Promise<string> {
    if (paths.length === 0) return tree;
    return this.withIndex(async (env) => {
      await this.git.run(["read-tree", tree], { cwd, env });
      await this.git.run(
        ["rm", "-r", "--cached", "--quiet", "--ignore-unmatch", "--", ...paths.map((path) => `:(literal)${path}`)],
        { cwd, env },
      );
      return (await this.git.run(["write-tree"], { cwd, env })).stdout.trim();
    });
  }

  /**
   * Makes the files in `cwd` (snapshot `current`) match `tree`, or only those in its folder `within`. Returns how many
   * files changed. Git gives paths from the top of the repository; --relative leaves out the files outside `cwd` and
   * gives the others from there.
   */
  private async writeTree(cwd: string, current: string, tree: string, within = ""): Promise<number> {
    const diff = await this.readTrees(() =>
      this.git.run(["diff-tree", "-r", "-z", "--relative", "--no-renames", "--name-status", current, tree], { cwd }),
    );
    const changes = parseNameStatus(diff.stdout).filter((entry) => entry.path.startsWith(within));
    for (const change of changes.filter((entry) => entry.status === "D")) {
      await rm(join(cwd, change.path), { force: true });
      await removeEmptyParents(cwd, change.path);
    }
    const written = changes.filter((entry) => entry.status !== "D").map((entry) => entry.path);
    if (written.length > 0) {
      await this.withIndex(async (env) => {
        await this.git.run(["read-tree", tree], { cwd, env });
        for (let index = 0; index < written.length; index += CHECKOUT_BATCH) {
          const batch = written.slice(index, index + CHECKOUT_BATCH);
          await this.git.run(["checkout-index", "--force", "--", ...batch], { cwd, env });
        }
      });
    }
    return changes.length;
  }

  private async lookup(checkpointId: string): Promise<{
    checkpoint: ThreadCheckpoint;
    worktreePath: string;
    projection: RuntimeProjection;
  }> {
    const projection = await this.engine.projection();
    const checkpoint = projection.checkpoints?.find((candidate) => candidate.checkpointId === checkpointId);
    if (!checkpoint) throw new CheckpointError("This turn's changes are no longer saved.");
    const worktree = projection.worktrees.find((candidate) => candidate.worktreeId === checkpoint.worktreeId);
    if (!worktree) throw new CheckpointError("The worktree for this turn was removed.");
    if (worktree.status !== "ready") throw new CheckpointError("The worktree is not ready.");
    return { checkpoint, worktreePath: worktree.path, projection };
  }

  /**
   * `git add --all` into a copy of the real index, so files that cannot have changed are not read again. The copy,
   * rather than an empty index, also keeps ignored files the person added by force. Untracked files and
   * folders over the limits (build output missing from .gitignore) are left out of both ends of every turn.
   */
  private async snapshot(
    cwd: string,
    alsoSkip: readonly string[] = [],
    signal: AbortSignal | undefined = undefined,
  ): Promise<Snapshot> {
    // Every Git start costs tens of milliseconds on Windows, so the repository's paths are looked up once per
    // folder and the untracked-file scan runs beside that lookup.
    const [paths, folder, found] = await Promise.all([
      this.gitPaths(cwd),
      folderInRepository(this.git, cwd),
      oversizedUntracked(this.git, cwd, this.limits).catch(() => [] as string[]),
    ]);
    const indexPath = paths[0] ?? "index";
    const objectsDir = resolve(cwd, paths[1] ?? ".git/objects");
    if (!this.swept.has(objectsDir)) {
      this.swept.add(objectsDir);
      await sweepTempObjects(objectsDir, Date.now());
    }
    const skipped = [...new Set([...alsoSkip, ...found])].sort();
    return this.withIndex(async (env) => {
      const marked = (await copyIndex(resolve(cwd, indexPath), env.GIT_INDEX_FILE))
        ? await exposeHiddenEdits(this.git, cwd, folder, env, { platform: this.platform, signal })
        : this.forgetPaths(cwd);
      try {
        await this.git.run([...SEE_ALL, "add", "--all", "--", ".", ...excludePathspecs(skipped)], {
          cwd,
          env,
          timeoutMs: SNAPSHOT_TIMEOUT_MS,
          ...(signal ? { signal } : {}),
        });
      } catch (error) {
        // A timed-out add is killed mid-write and leaves its temp objects behind. Another Git writer sharing these
        // objects may have fresh ones of its own, so nothing is removed now: the next snapshot here sweeps again,
        // taking only folders old enough that no running command still owns them.
        this.swept.delete(objectsDir);
        throw error;
      }
      // A skipped path the real index already holds (staged or committed since) would come back in through the
      // copied index; it is taken out, so a restore never deletes it.
      for (let index = 0; index < skipped.length; index += CHECKOUT_BATCH) {
        const batch = skipped.slice(index, index + CHECKOUT_BATCH).map((path) => `:(literal)${path}`);
        await this.git.run([...SEE_ALL, "rm", "--cached", "-r", "-q", "--ignore-unmatch", "--", ...batch], {
          cwd,
          env,
        });
      }
      const tree = (await this.git.run([...SEE_ALL, "write-tree"], { cwd, env })).stdout.trim();
      return { tree, skipped, marked };
    });
  }

  /** How many files a turn changed outside the project's folder, of those its trees could see. */
  private async changedOutside(cwd: string, folder: string, checkpoint: ThreadCheckpoint): Promise<number> {
    if (!folder) return 0;
    const { stdout } = await this.git.run(
      ["diff-tree", "-r", "-z", "--no-renames", "--name-only", checkpoint.startTree, checkpoint.endTree],
      { cwd },
    );
    return stdout.split("\0").filter((path) => path && !path.startsWith(folder)).length;
  }

  /** With no index where it was, the repository may have moved, so the next snapshot looks its paths up again. */
  private forgetPaths(cwd: string): string[] {
    this.pathsByFolder.delete(cwd);
    return [];
  }

  private gitPaths(cwd: string): Promise<string[]> {
    const cached = this.pathsByFolder.get(cwd);
    if (cached) return cached;
    const lookup = this.git
      .run(["rev-parse", "--git-path", "index", "--git-path", "objects"], { cwd })
      .then((result) => result.stdout.trim().split(/\r?\n/u));
    // A failed lookup is not kept, so the next snapshot asks again.
    lookup.catch(() => this.pathsByFolder.delete(cwd));
    remember(this.pathsByFolder, cwd, lookup);
    return lookup;
  }

  private async withIndex<T>(work: (env: { GIT_INDEX_FILE: string }) => Promise<T>): Promise<T> {
    const directory = await mkdtemp(join(tmpdir(), "zli-checkpoint-"));
    try {
      return await work({ GIT_INDEX_FILE: join(directory, "index") });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private async changes(
    cwd: string,
    from: string,
    to: string,
  ): Promise<{ files: TurnCheckpointFile[]; fileCount: number; additions: number; deletions: number }> {
    const args = ["diff-tree", "-r", "-z", "--find-renames"];
    const [names, stats] = await Promise.all([
      this.git.run([...args, "--name-status", from, to], { cwd }),
      this.git.run([...args, "--numstat", from, to], { cwd }),
    ]);
    const entries = parseNameStatus(names.stdout);
    const byPath = new Map(parseNumstat(stats.stdout).map((entry) => [entry.path, entry]));
    let additions = 0;
    let deletions = 0;
    const files = entries.map((entry): TurnCheckpointFile => {
      const stat = byPath.get(entry.path);
      additions += stat?.additions ?? 0;
      deletions += stat?.deletions ?? 0;
      return {
        path: entry.path,
        ...(entry.oldPath ? { oldPath: entry.oldPath } : {}),
        kind: fileKind(entry.status),
        additions: stat?.additions ?? 0,
        deletions: stat?.deletions ?? 0,
        binary: stat?.binary ?? false,
      };
    });
    return { files: files.slice(0, MAX_CHECKPOINT_FILES), fileCount: files.length, additions, deletions };
  }

  private async readTrees<T>(read: () => Promise<T>): Promise<T> {
    try {
      return await read();
    } catch (error) {
      if (error instanceof Error && /bad object|not a tree|unknown revision/iu.test(error.message)) {
        throw new CheckpointError("This turn's saved files are no longer in Git.");
      }
      throw error;
    }
  }

  private async dropRefs(threadIds: readonly string[]): Promise<void> {
    const projection = await this.engine.projection();
    for (const worktree of projection.worktrees) {
      if (worktree.status !== "ready") continue;
      for (const threadId of threadIds) {
        try {
          const listed = await this.git.run(["for-each-ref", "--format=%(refname)", `${REF_ROOT}/${threadId}/`], {
            cwd: worktree.path,
          });
          for (const ref of listed.stdout.split(/\r?\n/u).filter(Boolean)) {
            await this.git.run(["update-ref", "-d", ref], { cwd: worktree.path });
          }
        } catch {
          // The folder may be gone or no longer a Git checkout.
        }
      }
    }
  }

  private track(task: Promise<void>): void {
    this.tasks.add(task);
    void task.then(
      () => this.tasks.delete(task),
      () => this.tasks.delete(task),
    );
  }
}

function tookTooLong(error: unknown): boolean {
  return error instanceof SnapshotTooSlow || (error instanceof GitProcessError && /timed out/u.test(error.message));
}

/** Keeps `value` for a folder, dropping the folder kept longest once there are too many. */
function remember<T>(byFolder: Map<string, T>, folder: string, value: T): void {
  byFolder.delete(folder);
  byFolder.set(folder, value);
  if (byFolder.size <= 500) return;
  const oldest = byFolder.keys().next().value;
  if (oldest !== undefined) byFolder.delete(oldest);
}

/**
 * Copies the real index with its time, which git needs to tell which files could have changed since. False when
 * there is none: a repository without commits or staged files.
 */
async function copyIndex(from: string, to: string): Promise<boolean> {
  try {
    // Read before the copy, so an index replaced in between only looks older than it is.
    const { mtimeMs } = await stat(from);
    await copyFile(from, to);
    const seconds = Math.floor(mtimeMs / 1_000);
    await utimes(to, seconds, seconds);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/** Parses `git diff-tree --name-status -z`: `M\0path\0`, or `R100\0old\0new\0` for renames and copies. */
export function parseNameStatus(stdout: string): NameStatus[] {
  const fields = stdout.split("\0");
  const entries: NameStatus[] = [];
  let index = 0;
  while (index < fields.length) {
    const code = fields[index] ?? "";
    const status = code.charAt(0);
    if (!/^[ACDMRTUX]$/u.test(status)) {
      index += 1;
      continue;
    }
    if (status === "R" || status === "C") {
      const oldPath = fields[index + 1];
      const path = fields[index + 2];
      index += 3;
      if (oldPath && path) entries.push({ status, path, oldPath });
      continue;
    }
    const path = fields[index + 1];
    index += 2;
    if (path) entries.push({ status, path });
  }
  return entries;
}

function worktreeBusy(projection: RuntimeProjection, worktreeId: string): boolean {
  return projection.threads.some((thread) => thread.worktreeId === worktreeId && BUSY_STATUSES.has(thread.status));
}

function fileKind(status: string): TurnCheckpointFile["kind"] {
  if (status === "A" || status === "C") return "added";
  if (status === "D") return "deleted";
  if (status === "R") return "renamed";
  return "modified";
}

/** Matches the turn id the usage records use, so a turn is named the same everywhere. */
/** Paths in `paths` that `known` does not have. */
function newPaths(paths: readonly string[], known: readonly string[]): string[] {
  const seen = new Set(known);
  return paths.filter((path) => !seen.has(path));
}

function boundedTurnId(turnId: string): string {
  return turnId.length <= MAX_TURN_ID ? turnId : createHash("sha256").update(turnId).digest("hex");
}

async function removeEmptyParents(root: string, path: string): Promise<void> {
  let directory = dirname(join(root, path));
  const top = resolve(root);
  while (resolve(directory) !== top && resolve(directory).startsWith(top)) {
    try {
      await rmdir(directory);
    } catch {
      return;
    }
    directory = dirname(directory);
  }
}
