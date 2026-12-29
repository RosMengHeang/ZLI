import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import {
  type AgentLogin,
  CommandId,
  isEnvFile,
  MAX_MOVE_FILES,
  MOVE_CHUNK_BYTES,
  MOVE_COMMAND_TYPES,
  type MoveAgentChoice,
  type MoveCommand,
  type MoveFolderSource,
  MoveId,
  MovePackageInfo,
  MoveProjectIdentity,
  type MoveSource,
  type MoveStatus,
  type MoveTarget,
  movedNote,
  type RuntimeCommand,
  type RuntimeProjection,
  type ThreadAttachment,
  ThreadId,
  type ThreadProjection,
  WorktreeId,
  worktreeFolderName,
} from "@zli-v2/contracts";
import * as z from "zod";

import { type GitProcess, GitProcessError } from "../git/GitProcess.js";
import type { Engine } from "../orchestration/Engine.js";
import { conversationRecap } from "../providers/conversationRecap.js";
import { MAX_ATTACHMENT_BYTES } from "../rpc/attachments.js";
import { isConfined } from "../worktrees/confinedPath.js";
import { copySession, findSession, keepsSessionFiles, MAX_SESSION_BYTES, placeSession } from "./agentSessions.js";
import {
  chatBlockers,
  chatThreads,
  exportChat,
  isLive,
  type ReceivedChat,
  receiveChat,
  strictest,
} from "./ChatPackage.js";
import { checkFile, collectFiles, PackedFile, renameFiles, storedFilePath, storeFile } from "./chatFiles.js";
import {
  canReturnWork,
  checkoutWork,
  envFiles,
  fetchWork,
  guardedGit,
  MoveError,
  moveRef,
  optionalLine,
  packWork,
  pathProblems,
  plainFileSize,
  plainRemote,
  readWork,
  removeWork,
  returnWork,
  sameWork,
  sampleCommits,
  WorkPackage,
  warmWork,
} from "./GitPackage.js";
import { copySection, hashFile, openPackage, readRange, type SectionRange, writePackage } from "./packageFile.js";

const MAX_IGNORED_FILE_BYTES = 1024 * 1024;
const MAX_CHAT_BYTES = 256 * 1024 * 1024;
const BUSY = new Set(["starting", "working", "waiting"]);
const STALE_MS = 7 * 24 * 60 * 60_000;

const Header = z.object({
  project: MoveProjectIdentity,
  work: WorkPackage,
  /** The project's main branch, for a machine that has to make the project first. */
  base: z.object({ name: z.string().min(1).max(255), commit: WorkPackage.shape.head }),
  files: z.array(z.string().min(1).max(4_000)).max(MAX_MOVE_FILES),
  attachments: z.array(PackedFile).max(20_000),
  /** The agent's own record of the chat, when it came along. */
  session: z.object({ provider: z.enum(["claude-code", "codex"]) }).optional(),
  /** Only the project's files, for a new chat. */
  folder: z.literal(true).optional(),
  sections: z.array(z.number()),
});
type Header = z.infer<typeof Header>;
/** Where each part of an opened package lies. */
type Parts = {
  chat: SectionRange;
  bundle: SectionRange;
  files: SectionRange[];
  attachments: SectionRange[];
  session?: SectionRange;
};

const SourceState = z.object({
  role: z.literal("source"),
  moveId: MoveId,
  threadId: ThreadId,
  worktreeId: WorktreeId,
  cwd: z.string(),
  machineId: z.string(),
  machineLabel: z.string(),
  work: WorkPackage.optional(),
  package: MovePackageInfo.optional(),
});
/** A folder sent for a new chat. Its machine holds nothing back, so there is no chat to lock or let go. */
const FolderState = z.object({ role: z.literal("folder"), moveId: MoveId, package: MovePackageInfo });
const TargetState = z.object({
  role: z.literal("target"),
  moveId: MoveId,
  stage: z.enum(["receiving", "prepared", "live"]),
  /** Absent until the first part of it arrives. */
  package: MovePackageInfo.optional(),
  repo: z.string().optional(),
  /** ZLI made this project folder for the move, so undoing the move removes it. */
  madeRepo: z.boolean().optional(),
  worktreeId: WorktreeId.optional(),
  path: z.string().optional(),
  branch: z.string().optional(),
  /** Holds only a folder for a new chat. */
  folder: z.literal(true).optional(),
  /** The chat can go back to the folder it left, so no folder was made for it. */
  homeward: z.boolean().optional(),
  /** The worktree it went back to. */
  returned: WorktreeId.optional(),
  /** Chosen before the chat goes live, so a repeated step finds what the first one made. */
  nextThreadId: ThreadId.optional(),
});
type SourceState = z.infer<typeof SourceState>;
type TargetState = z.infer<typeof TargetState>;
const MoveState = z.discriminatedUnion("role", [SourceState, FolderState, TargetState]);
type MoveState = z.infer<typeof MoveState>;

export type MoveServiceOptions = {
  engine: Pick<Engine, "dispatchPromise" | "projection" | "history" | "threadSteps" | "archiveMessages">;
  /** Its output limit has to hold a whole project's file list. */
  git: GitProcess;
  /** Holds each move's state and, while it runs, its package. */
  dir: string;
  /** Where a project goes that this machine does not have yet. */
  projectsDir?: string;
  platform?: NodeJS.Platform;
  /** Where messages' pictures and files are stored, by thread. */
  attachmentsDir?: string;
  /** The folder an agent keeps its sessions in, under the given account or its default one. */
  agentHome?: (provider: ThreadProjection["provider"], accountId?: string) => Promise<string | undefined>;
  /** Who an agent is signed in as here, under the given account or its default one. */
  login?: (provider: ThreadProjection["provider"], accountId?: string) => Promise<AgentLogin | undefined>;
  /** Every login an agent can run under here. */
  logins?: (provider: ThreadProjection["provider"]) => Promise<NonNullable<MoveTarget["accounts"]>>;
  /** Runs zli.json setup in the new worktree, asking first as it does for any new worktree. */
  setup?: (context: {
    worktreeId: string;
    projectId: string;
    repoPath: string;
    worktreePath: string;
    signal: AbortSignal;
  }) => Promise<void>;
};

export function isMoveCommand(command: { type: string }): command is MoveCommand {
  return (MOVE_COMMAND_TYPES as readonly string[]).includes(command.type);
}

/**
 * One runtime's side of moving a chat. Every step can be repeated: a lost reply is answered by asking again. The
 * coordinator in the desktop app calls the steps; the order "departed there, then live here" is what keeps one copy.
 */
export class MoveService {
  readonly #tails = new Map<string, Promise<unknown>>();
  readonly #platform: NodeJS.Platform;
  /** Folders being filled ahead of their package. Gone after a restart, when the folder is made anew. */
  readonly #warming = new Map<string, { stop: AbortController; done: Promise<boolean> }>();

  constructor(private readonly options: MoveServiceOptions) {
    this.#platform = options.platform ?? process.platform;
  }

  run(command: MoveCommand): Promise<unknown> {
    if (command.type === "machine.move.describe") return this.describe(command.threadId, command.moveId);
    if (command.type === "machine.move.describe-folder")
      return this.describeFolder(command.worktreeId, command.provider, command.accountId);
    if (command.type === "machine.move.probe") return this.probe(command.project, command.commits, command.provider);
    const { moveId } = command;
    // Steps of one move run one at a time, so a repeated request never works beside the first.
    const previous = this.#tails.get(moveId) ?? Promise.resolve();
    const step = previous.catch(() => undefined).then(() => this.#step(command));
    this.#tails.set(moveId, step);
    const forget = () => {
      if (this.#tails.get(moveId) === step) this.#tails.delete(moveId);
    };
    step.then(forget, forget);
    return step;
  }

  #step(
    command: Exclude<
      MoveCommand,
      { type: "machine.move.describe" | "machine.move.describe-folder" | "machine.move.probe" }
    >,
  ): Promise<unknown> {
    switch (command.type) {
      case "machine.move.lock":
        return this.#lock(command);
      case "machine.move.pack":
        return this.#pack(command);
      case "machine.move.pack-folder":
        return this.#packFolder(command);
      case "machine.move.open-folder":
        return this.#openFolder(command.moveId);
      case "machine.move.ready":
        return this.#ready(command);
      case "machine.move.read":
        return this.#read(command.moveId, command.offset);
      case "machine.move.write":
        return this.#write(command);
      case "machine.move.prepare":
        return this.#prepare(command.moveId, command.projectId);
      case "machine.move.depart":
        return this.#depart(command.moveId);
      case "machine.move.activate":
        return this.#activate(command.moveId, command.agent);
      case "machine.move.undo":
        return this.#undo(command.moveId, command.destinationDropped);
      case "machine.move.status":
        return this.#status(command.moveId);
    }
  }

  async describe(threadId: string, moveId?: string): Promise<MoveSource> {
    const projection = await this.options.engine.projection();
    const { thread, cwd } = place(projection, threadId);
    const [folder, messages, session, account] = await Promise.all([
      this.#folder(projection, thread.worktreeId, cwd),
      this.#messages(projection, threadId),
      this.#sessionFile(projection, thread),
      this.options.login?.(thread.provider, thread.accountId).catch(() => undefined),
    ]);
    return {
      ...folder,
      ...(account ? { account } : {}),
      agent: {
        provider: thread.provider,
        permissionMode: thread.permissionMode ?? "supervised",
        ...(thread.model ? { model: thread.model } : {}),
        ...(thread.reasoningEffort ? { reasoningEffort: thread.reasoningEffort } : {}),
      },
      messages: messages.length,
      attachments: messages.reduce((sum, message) => sum + (message.attachments?.length ?? 0), 0),
      queued: (projection.queuedMessages ?? []).filter((message) => message.threadId === threadId).length,
      memory: session !== undefined,
      blockers: [...chatBlockers(projection, thread, moveId), ...folder.blockers].slice(0, 10),
    };
  }

  async describeFolder(
    worktreeId: string,
    provider?: ThreadProjection["provider"],
    accountId?: string,
  ): Promise<MoveFolderSource> {
    const projection = await this.options.engine.projection();
    const cwd = readyFolder(projection, worktreeId);
    const [folder, account] = await Promise.all([
      this.#folder(projection, worktreeId, cwd),
      provider ? this.options.login?.(provider, accountId).catch(() => undefined) : undefined,
    ]);
    return { ...folder, ...(account ? { account } : {}) };
  }

  async #folder(projection: RuntimeProjection, worktreeId: string, cwd: string): Promise<MoveFolderSource> {
    const { git } = this.options;
    const [root, remote, listed, dirty, ignoredList, links, work, tracked] = await Promise.all([
      optionalLine(git, ["rev-list", "--max-parents=0", "HEAD"], cwd),
      optionalLine(git, ["remote", "get-url", "origin"], cwd),
      git.run(["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { cwd }).catch(() => undefined),
      git.run(["status", "--porcelain=v2", "-z"], { cwd }).catch(() => undefined),
      git
        .run(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], { cwd })
        .catch(() => undefined),
      optionalLine(git, ["ls-files", "--stage", "--", ":(glob)**/.gitmodules"], cwd),
      readWork(git, cwd).catch((error: unknown) => unreadable(error)),
      envFiles(git, cwd, "--cached").catch(() => []),
    ]);
    const blockers: string[] = [];
    const rootCommit = root?.split(/\r?\n/u).at(-1);
    if (!rootCommit)
      throw new MoveError("This folder needs Git and at least one commit before its work can go to another machine.");
    if (typeof work === "string") blockers.push(work);
    const changes = entries(dirty?.stdout).filter((entry) => /^[12u?] /u.test(entry));
    // Field three describes a submodule: S, then whether its commit, its files or its untracked files changed.
    if (links && changes.some((entry) => /^[12u] \S+ S\S*[MU]/u.test(entry)))
      blockers.push("A submodule has changes of its own. Commit and push them first.");
    const leftOut = typeof work === "string" ? [] : work.leftOut;
    // What stays here cannot be in the way there.
    const paths = entries(listed?.stdout).filter(
      (path) => !leftOut.some((left) => path === left || path.startsWith(`${left}/`)),
    );
    const ignored: MoveSource["ignored"] = [];
    // An .env file left out of the work can still be picked, as one Git ignores can.
    for (const path of [...leftOut.filter(isEnvFile), ...entries(ignoredList?.stdout)]) {
      if (ignored.length >= MAX_MOVE_FILES) break;
      if (path.endsWith("/") || path.split("/").length > 4) continue;
      const bytes = await plainFileSize(join(cwd, path));
      if (bytes !== undefined && bytes <= MAX_IGNORED_FILE_BYTES) ignored.push({ path, bytes });
    }
    const plain = remote ? plainRemote(remote) : undefined;
    const project = projection.projects.find(
      (entry) => entry.projectId === projection.worktrees.find((tree) => tree.worktreeId === worktreeId)?.projectId,
    );
    return {
      project: { name: project?.name.slice(0, 200) || basename(cwd), rootCommit, ...(plain ? { remote: plain } : {}) },
      platform: this.#platform,
      branch: typeof work === "string" ? "HEAD" : work.branch,
      changedFiles: changes.length,
      ignored,
      leftOut,
      ...(tracked.length > 0 ? { envFiles: tracked.slice(0, 20) } : {}),
      commits: await sampleCommits(git, cwd),
      ...pathProblems(paths),
      blockers,
    };
  }

  async probe(
    wanted: MoveProjectIdentity,
    commits: readonly string[],
    provider?: ThreadProjection["provider"],
  ): Promise<MoveTarget> {
    const projection = await this.options.engine.projection();
    const { git } = this.options;
    const projects: MoveTarget["projects"] = [];
    const have: MoveTarget["have"] = {};
    await Promise.all(
      projection.projects.map(async (project) => {
        if (project.git === false) return;
        const known = await optionalLine(git, ["cat-file", "-t", wanted.rootCommit], project.path);
        if (known !== "commit") return;
        const url = await optionalLine(git, ["remote", "get-url", "origin"], project.path);
        const remote = url ? plainRemote(url) : undefined;
        // A fork shares the first commit; its address tells it apart. A copy without an address still counts.
        if (wanted.remote && remote && wanted.remote !== remote) return;
        projects.push({ projectId: project.projectId, name: project.name, path: project.path });
        const found = await optionalLine(git, ["rev-list", "--no-walk", "--ignore-missing", ...commits], project.path);
        const here = new Set((found ?? "").split(/\r?\n/u));
        // In the order asked, newest of the branch first. Git sorts by date, and dates can be out of order.
        have[project.projectId] = commits.filter((commit) => here.has(commit));
      }),
    );
    const [disk, accounts] = await Promise.all([
      statfs(homedir()).catch(() => undefined),
      provider ? this.options.logins?.(provider).catch(() => undefined) : undefined,
    ]);
    return {
      platform: this.#platform,
      projects,
      have,
      folders: true,
      ...(accounts ? { accounts } : {}),
      ...(disk ? { freeBytes: disk.bavail * disk.bsize } : {}),
    };
  }

  async #lock(command: Extract<MoveCommand, { type: "machine.move.lock" }>): Promise<MoveStatus> {
    const projection = await this.options.engine.projection();
    const { thread, cwd } = place(projection, command.threadId);
    const { moveId, machineId, machineLabel } = command;
    if (thread.move?.moveId === moveId && thread.move.state !== "waiting") return this.#status(moveId);
    const [blocker] = chatBlockers(projection, thread, moveId);
    if (blocker) throw new MoveError(blocker);
    const { threadId } = thread;
    if (!thread.move) {
      await this.#save({
        role: "source",
        moveId,
        threadId,
        worktreeId: thread.worktreeId,
        cwd,
        machineId,
        machineLabel,
      });
      // From here no new turn starts, so an agent found idle below stays idle.
      await this.#dispatch({
        type: "thread.move.set",
        threadId,
        move: { moveId, state: "waiting", machineId, machineLabel },
      });
    }
    const now = (await this.options.engine.projection()).threads.find((entry) => entry.threadId === threadId);
    if (now && !BUSY.has(now.status))
      await this.#dispatch({
        type: "thread.move.set",
        threadId,
        move: { moveId, state: "locked", machineId, machineLabel },
      });
    return this.#status(moveId);
  }

  /** The whole conversation, with the older messages the projection no longer keeps. */
  async #messages(projection: RuntimeProjection, threadId: string) {
    const threadIds = chatThreads(projection, threadId).map((thread) => thread.threadId);
    return (await this.options.engine.history({ threadIds, window: true })).messages;
  }

  /** Every step of the chat. The projection leaves out those of a chat that has been quiet for a while. */
  async #steps(projection: RuntimeProjection, threadId: string) {
    const threadIds = chatThreads(projection, threadId).map((thread) => thread.threadId);
    return (await this.options.engine.threadSteps(threadIds)).activities;
  }

  async #sessionFile(projection: RuntimeProjection, thread: ThreadProjection): Promise<string | undefined> {
    const { provider, accountId, providerSessionId, carries } = thread;
    if (!keepsSessionFiles(provider)) return undefined;
    const home = await this.options.agentHome?.(provider, accountId).catch(() => undefined);
    if (!home) return undefined;
    const own = providerSessionId ? await findSession(provider, home, providerSessionId) : undefined;
    if (own || !carries) return own;
    // An agent that has said nothing since it arrived may not have written its copy yet.
    const asked = projection.messages?.some((entry) => entry.threadId === thread.threadId && entry.role === "user");
    return asked ? undefined : findSession(provider, home, carries);
  }

  async #pack(command: Extract<MoveCommand, { type: "machine.move.pack" }>): Promise<MovePackageInfo> {
    const { moveId, have, files } = command;
    const state = await this.#source(moveId, "locked");
    if (state.package && (await exists(this.#file(moveId, "package")))) return state.package;
    const { git } = this.options;
    const { cwd } = state;
    const projection = await this.options.engine.projection();
    const { thread } = place(projection, state.threadId);
    const bundlePath = this.#file(moveId, "bundle");
    const sessionPath = this.#file(moveId, "session");
    await rm(bundlePath, { force: true });
    try {
      const [source, work, messages, steps, session] = await Promise.all([
        this.describe(state.threadId, moveId),
        packWork(git, cwd, { moveId, bundlePath, have }),
        this.#messages(projection, state.threadId),
        this.#steps(projection, state.threadId),
        command.memory ? this.#packSession(projection, thread, sessionPath) : undefined,
      ]);
      const attached = await collectFiles([...messages, ...(projection.queuedMessages ?? [])]);
      const offered = new Set(source.ignored.map((entry) => entry.path));
      const contents = await Promise.all(
        files.map(async (path) => {
          if (!offered.has(path)) throw new MoveError(`${path} is not one of the files that can be sent.`);
          return readFile(join(cwd, path));
        }),
      );
      const chat = Buffer.from(JSON.stringify(exportChat(projection, state.threadId, messages, steps, attached.names)));
      const info = await writePackage(
        this.#file(moveId, "package"),
        {
          project: source.project,
          work,
          base: await baseBranch(git, cwd, work),
          files,
          attachments: attached.files.map(({ sha256, mimeType }) => ({ sha256, mimeType })),
          ...(session ? { session } : {}),
        },
        [
          { bytes: chat.byteLength, source: chat },
          { bytes: (await stat(bundlePath)).size, source: bundlePath },
          ...contents.map((bytes) => ({ bytes: bytes.byteLength, source: bytes })),
          ...attached.files.map(({ bytes, path }) => ({ bytes, source: path })),
          ...(session ? [{ bytes: (await stat(sessionPath)).size, source: sessionPath }] : []),
        ],
      );
      await this.#save({ ...state, work, package: info });
      return info;
    } finally {
      await rm(bundlePath, { force: true });
      await rm(sessionPath, { force: true });
    }
  }

  async #packFolder(command: Extract<MoveCommand, { type: "machine.move.pack-folder" }>): Promise<MovePackageInfo> {
    const { moveId, have } = command;
    const saved = await this.#load(moveId);
    if (saved && saved.role !== "folder") throw new MoveError("This move is not known here.");
    if (saved && (await exists(this.#file(moveId, "package")))) return saved.package;
    const { git } = this.options;
    const projection = await this.options.engine.projection();
    const cwd = readyFolder(projection, command.worktreeId);
    const bundlePath = this.#file(moveId, "bundle");
    await mkdir(this.#dir(moveId), { recursive: true, mode: 0o700 });
    await rm(bundlePath, { force: true });
    try {
      const [{ project }, work] = await Promise.all([
        this.#folder(projection, command.worktreeId, cwd),
        packWork(git, cwd, { moveId, bundlePath, have }),
      ]);
      const chat = Buffer.from("{}");
      const info = await writePackage(
        this.#file(moveId, "package"),
        { project, work, base: await baseBranch(git, cwd, work), files: [], attachments: [], folder: true },
        [
          { bytes: chat.byteLength, source: chat },
          { bytes: (await stat(bundlePath)).size, source: bundlePath },
        ],
      );
      await this.#save({ role: "folder", moveId, package: info });
      return info;
    } finally {
      await rm(bundlePath, { force: true });
    }
  }

  /** Copies the agent's record without its account and settings. Without one, the agent there reads the chat. */
  async #packSession(projection: RuntimeProjection, thread: ThreadProjection, to: string): Promise<Header["session"]> {
    const { provider } = thread;
    const from = await this.#sessionFile(projection, thread);
    if (!from || !keepsSessionFiles(provider)) return undefined;
    return (await copySession(provider, from, to).catch(() => false)) ? { provider } : undefined;
  }

  async #read(moveId: string, offset: number): Promise<{ data: string }> {
    const saved = await this.#load(moveId);
    const state = saved?.role === "folder" ? saved : await this.#source(moveId, "locked");
    if (!state.package) throw new MoveError("The package is not ready.");
    const bytes = Math.min(MOVE_CHUNK_BYTES, Math.max(0, state.package.bytes - offset));
    return { data: (await readRange(this.#file(moveId, "package"), { start: offset, bytes })).toString("base64") };
  }

  async #ready(command: Extract<MoveCommand, { type: "machine.move.ready" }>): Promise<MoveStatus> {
    const { moveId, projectId, commit } = command;
    if (await this.#load(moveId)) return this.#status(moveId);
    const project = (await this.options.engine.projection()).projects.find((entry) => entry.projectId === projectId);
    if (!project) return this.#status(moveId);
    const repo = project.path;
    const worktreeId = WorktreeId.parse(randomUUID());
    const path = join(`${repo}-worktrees`, worktreeFolderName(command.branch, worktreeId));
    await this.#save({ role: "target", moveId, stage: "receiving", repo, worktreeId, path });
    const stop = new AbortController();
    const done = warmWork(this.options.git, repo, { path, commit, signal: stop.signal }).then(
      () => true,
      () => false,
    );
    this.#warming.set(moveId, { stop, done });
    return this.#status(moveId);
  }

  /** Stops the early start of a move's folder, so nothing writes to it any more. */
  async #stopWarming(moveId: string): Promise<void> {
    const warming = this.#warming.get(moveId);
    warming?.stop.abort();
    await warming?.done;
    this.#warming.delete(moveId);
  }

  async #write(command: Extract<MoveCommand, { type: "machine.move.write" }>): Promise<MoveStatus> {
    const { moveId } = command;
    const saved = await this.#load(moveId);
    if (saved && (saved.role !== "target" || saved.stage !== "receiving")) return this.#status(moveId);
    if (saved?.package && saved.package.sha256 !== command.package.sha256)
      throw new MoveError("The package changed while it was being sent.");
    if (!saved?.package)
      await this.#save({ role: "target", moveId, stage: "receiving", ...saved, package: command.package });
    const path = this.#file(moveId, "package");
    const size = (await stat(path).catch(() => undefined))?.size ?? 0;
    // A repeated or early chunk changes nothing; the answer says where to go on from.
    if (command.offset === size) {
      const data = Buffer.from(command.data, "base64");
      if (size + data.byteLength > command.package.bytes) throw new MoveError("The package is longer than it says.");
      const file = await open(path, "a", 0o600);
      try {
        await file.write(data);
      } finally {
        await file.close();
      }
    }
    return this.#status(moveId);
  }

  async #prepare(moveId: string, projectId: string | undefined): Promise<MoveStatus> {
    const state = await this.#target(moveId);
    if (state.stage !== "receiving") return this.#status(moveId);
    if (!state.package) throw new MoveError("The package has not arrived.");
    const path = this.#file(moveId, "package");
    if ((await stat(path)).size !== state.package.bytes || (await hashFile(path)) !== state.package.sha256) {
      await rm(path, { force: true });
      throw new MoveError("The package was damaged on the way. Try the move again.");
    }
    const { git } = this.options;
    const warming = state.branch === undefined ? this.#warming.get(moveId) : undefined;
    // An earlier try may have stopped halfway; what it made is removed before starting over.
    if (!warming) await this.#removePrepared(state);
    const { header, parts } = await this.#open(moveId);
    const projection = await this.options.engine.projection();
    // Everything is checked here, while the source can still keep the chat.
    const chat = header.folder
      ? undefined
      : this.#receive(await this.#chat(moveId, parts.chat), projection, randomUUID(), header).chat;
    for (const [index, file] of header.attachments.entries())
      checkFile(file, await this.#attachment(moveId, parts, index));
    const project = projectId ? projection.projects.find((entry) => entry.projectId === projectId) : undefined;
    if (projectId && !project) throw new MoveError("That project is no longer on this machine.");
    const repo = project?.path ?? (await this.#newRepoPath(header.project.name));
    const early = warming && state.repo === repo && state.worktreeId && state.path ? state.path : undefined;
    if (warming && !early) await this.#removePrepared(state);
    const { repo: _repo, worktreeId: _worktree, path: _path, branch: _branch, madeRepo: _made, ...bare } = state;
    const worktreeId = (early ? state.worktreeId : undefined) ?? WorktreeId.parse(randomUUID());
    const next: TargetState = {
      ...bare,
      repo,
      worktreeId,
      ...(early ? { path: early } : {}),
      ...(project ? {} : { madeRepo: true }),
      ...(header.folder ? { folder: true } : {}),
    };
    await this.#save(next);
    const bundlePath = this.#file(moveId, "bundle");
    try {
      if (!project) {
        await mkdir(repo, { recursive: true });
        await git.run(["init", "--quiet"], { cwd: repo });
      }
      await copySection(path, parts.bundle, bundlePath);
      await fetchWork(git, repo, { moveId, bundlePath, package: header.work });
      if (!project) await this.#firstCheckout(repo, header);
      const branch = await freeBranch(git, repo, header.work.branch, moveId);
      const worktreePath = early ?? join(`${repo}-worktrees`, worktreeFolderName(branch, worktreeId));
      next.path = worktreePath;
      next.branch = branch;
      const home = early || !chat ? undefined : await this.#home(projection, chat.threads);
      next.homeward =
        home !== undefined &&
        (await canReturnWork(git, home.cwd, { left: home.work, package: header.work })) &&
        (await this.#filesFit(moveId, home.cwd, header, parts));
      await this.#save(next);
      if (!next.homeward) {
        await checkoutWork(git, repo, {
          path: worktreePath,
          branch,
          package: header.work,
          ...(early && warming ? { warmed: warming.done } : {}),
        });
        await this.#writeFiles(moveId, worktreePath, header, parts);
      }
      await this.#save({ ...next, stage: "prepared" });
      this.#warming.delete(moveId);
    } catch (error) {
      await this.#removePrepared(next);
      await this.#save(bare);
      throw error;
    } finally {
      await rm(bundlePath, { force: true });
    }
    return this.#status(moveId);
  }

  /** Writes the ignored files the person ticked. */
  async #writeFiles(moveId: string, folder: string, header: Header, parts: Parts): Promise<void> {
    for (const [index, file] of header.files.entries()) {
      const range = parts.files[index];
      const to = join(folder, file);
      if (!range || range.bytes > MAX_IGNORED_FILE_BYTES || !(await isConfined(folder, file)))
        throw new MoveError("A file in the package points outside its folder.");
      if (await exists(to)) continue;
      await mkdir(dirname(to), { recursive: true });
      await writeFile(to, await readRange(this.#file(moveId, "package"), range), { mode: 0o600, flag: "wx" });
    }
  }

  /** Whether those files can go into a folder without replacing one that says something else. */
  async #filesFit(moveId: string, folder: string, header: Header, parts: Parts): Promise<boolean> {
    for (const [index, file] of header.files.entries()) {
      const range = parts.files[index];
      if (!range || range.bytes > MAX_IGNORED_FILE_BYTES || !(await isConfined(folder, file))) return false;
      const here = join(folder, file);
      if (!(await exists(here))) continue;
      const same = (await plainFileSize(here)) === range.bytes;
      if (!same || !(await readFile(here)).equals(await readRange(this.#file(moveId, "package"), range))) return false;
    }
    return true;
  }

  async #depart(moveId: string): Promise<MoveStatus> {
    const projection = await this.options.engine.projection();
    const state = await this.#load(moveId);
    if (state?.role !== "source") throw new MoveError("This move is not known here.");
    const thread = projection.threads.find((entry) => entry.threadId === state.threadId);
    if (thread?.move?.moveId !== moveId) throw new MoveError("This move was cancelled.");
    if (thread.move.state === "departed") return this.#status(moveId);
    if (!state.work || !sameWork(await readWork(this.options.git, state.cwd), state.work))
      throw new MoveError("Files changed here while the chat was moving. Try again.");
    await this.#dispatch({
      type: "thread.move.set",
      threadId: state.threadId,
      move: { ...thread.move, state: "departed" },
    });
    if (isLive(thread)) await this.#dispatch({ type: "thread.stop", threadId: state.threadId });
    await rm(this.#file(moveId, "package"), { force: true });
    return this.#status(moveId);
  }

  async #activate(moveId: string, agent: MoveAgentChoice): Promise<MoveStatus> {
    const arrived = await this.#target(moveId);
    if (arrived.stage === "live") return this.#status(moveId);
    const { repo, path, branch } = arrived;
    if (arrived.folder) throw new MoveError("This package holds a folder and no chat.");
    if (arrived.stage !== "prepared" || !repo || !arrived.worktreeId || !path || !branch)
      throw new MoveError("The chat has not arrived yet.");
    const nextThreadId = arrived.nextThreadId ?? ThreadId.parse(randomUUID());
    let state: TargetState = { ...arrived, nextThreadId };
    const { header, parts } = await this.#open(moveId);
    const { project, projection } = await this.#registered(repo);

    if (!arrived.nextThreadId && arrived.homeward) {
      // Until the choice is saved below, the source can still have the chat back when this fails.
      const returned = await this.#return(moveId, projection, header, parts);
      if (!returned) {
        await removeWork(this.options.git, repo, { path, branch });
        await checkoutWork(this.options.git, repo, { path, branch, package: header.work });
        await this.#writeFiles(moveId, path, header, parts);
      }
      state = { ...state, homeward: false, ...(returned ? { returned } : {}) };
    }
    const worktreeId = state.returned ?? arrived.worktreeId;
    const cwd = state.returned
      ? projection.worktrees.find((worktree) => worktree.worktreeId === state.returned)?.path
      : path;
    if (!cwd) throw new MoveError("The folder this chat came back to is gone.");
    const received = this.#receive(await this.#chat(moveId, parts.chat), projection, worktreeId, header, nextThreadId);
    const { chat } = received;
    const started = projection.threads.find((thread) => thread.threadId === nextThreadId);
    if (started) {
      await this.#queue(moveId, started, received, agent, projection);
      return this.#settle({ ...state, worktreeId: started.worktreeId });
    }
    await this.#save(state);
    for (const [to, index] of received.places)
      await storeFile(to, await this.#attachment(moveId, parts, index), this.#file(moveId, "attachment"));
    if (!projection.worktrees.some((worktree) => worktree.worktreeId === worktreeId)) {
      await this.#dispatch({ type: "worktree.import", worktreeId, projectId: project.projectId, path, branch });
    }
    await this.options.engine.archiveMessages(received.older);
    await this.#dispatch({ type: "thread.import", chat });
    for (const { threadId, move } of projection.threads) {
      if (!move || !chat.threads.some((entry) => entry.threadId === threadId)) continue;
      // What waited here when the chat left went along, and was answered or comes back with it.
      for (const waiting of projection.queuedMessages ?? [])
        if (waiting.threadId === threadId)
          await this.#dispatch({ type: "thread.queue.remove", threadId, queueId: waiting.queueId });
      await this.#dispatch({ type: "thread.move.set", threadId });
    }
    const head = chat.threads.at(-1);
    if (!head) throw new MoveError("The chat in this package cannot be read.");
    const before = projection.threads.filter((thread) =>
      chat.threads.some((entry) => entry.threadId === thread.threadId),
    );
    const carries =
      parts.session && header.session?.provider === agent.provider
        ? await this.#placeSession(header.session.provider, parts.session, { moveId, cwd, accountId: agent.accountId })
        : undefined;
    const setUp = state.returned ? undefined : this.options.setup;
    if (setUp) await this.#dispatch({ type: "worktree.status", worktreeId, status: "bootstrapping" });
    // The agent waits for the worktree when setup runs. Without its session, it reads the chat with its first message.
    await this.#dispatch({
      type: "thread.start",
      threadId: nextThreadId,
      worktreeId,
      cwd,
      provider: agent.provider,
      continues: head.threadId,
      ...(head.sessionId ? { sessionId: head.sessionId } : {}),
      ...(agent.model ? { model: agent.model } : {}),
      ...(agent.accountId ? { accountId: agent.accountId } : {}),
      ...(carries ? { carries } : {}),
      permissionMode: strictest(
        agent.permissionMode,
        head.permissionMode,
        ...before.map((entry) => entry.permissionMode),
      ),
    });
    await this.#queue(moveId, { threadId: nextThreadId, worktreeId }, received, agent);
    const status = await this.#settle({ ...state, worktreeId });
    if (setUp)
      void this.#runSetup(setUp, { worktreeId, projectId: project.projectId, repoPath: repo, worktreePath: path });
    return status;
  }

  async #registered(repo: string) {
    let projection = await this.options.engine.projection();
    if (!projection.projects.some((project) => samePath(project.path, repo))) {
      await this.#dispatch({ type: "project.register", path: repo });
      projection = await this.options.engine.projection();
    }
    const project = projection.projects.find((entry) => samePath(entry.path, repo));
    if (!project) throw new MoveError("The project could not be added on this machine.");
    return { project, projection };
  }

  async #openFolder(moveId: string): Promise<MoveStatus> {
    const state = await this.#target(moveId);
    if (state.stage === "live") return this.#status(moveId);
    const { repo, path, branch, worktreeId } = state;
    if (!state.folder || state.stage !== "prepared" || !repo || !path || !branch || !worktreeId)
      throw new MoveError("The folder has not arrived yet.");
    const { project, projection } = await this.#registered(repo);
    if (!projection.worktrees.some((worktree) => worktree.worktreeId === worktreeId))
      await this.#dispatch({ type: "worktree.import", worktreeId, projectId: project.projectId, path, branch });
    const setUp = this.options.setup;
    if (setUp) await this.#dispatch({ type: "worktree.status", worktreeId, status: "bootstrapping" });
    const status = await this.#settle(state);
    if (setUp)
      void this.#runSetup(setUp, { worktreeId, projectId: project.projectId, repoPath: repo, worktreePath: path });
    return status;
  }

  /** Puts the work back in the folder the chat left, and says which one that is. */
  async #return(
    moveId: string,
    projection: RuntimeProjection,
    header: Header,
    parts: Parts,
  ): Promise<WorktreeId | undefined> {
    const { chat } = this.#receive(await this.#chat(moveId, parts.chat), projection, randomUUID(), header);
    const home = await this.#home(projection, chat.threads);
    if (!home || !(await this.#filesFit(moveId, home.cwd, header, parts))) return undefined;
    if (!(await returnWork(this.options.git, home.cwd, { left: home.work, package: header.work }))) return undefined;
    await this.#writeFiles(moveId, home.cwd, header, parts);
    return home.worktreeId;
  }

  /** Gives the agent's session an id of this machine's choosing, so it can never stand in for one already here. */
  async #placeSession(
    provider: NonNullable<Header["session"]>["provider"],
    range: SectionRange,
    { moveId, cwd, accountId }: { moveId: string; cwd: string; accountId: string | undefined },
  ): Promise<string | undefined> {
    if (range.bytes > MAX_SESSION_BYTES) return undefined;
    const home = await this.options.agentHome?.(provider, accountId).catch(() => undefined);
    if (!home) return undefined;
    const id = randomUUID();
    const from = { path: this.#file(moveId, "package"), ...range };
    // The chat has left its source by now, so a full disk or a locked folder costs the memory and not the chat.
    return (await placeSession(provider, home, from, { id, cwd }).catch(() => false)) ? id : undefined;
  }

  /** Hands the agent what the person had already written. Its id makes a repeated step add nothing twice. */
  async #queue(
    moveId: string,
    to: { threadId: ThreadId; worktreeId: string },
    received: ReceivedChat,
    agent: MoveAgentChoice,
    known?: RuntimeProjection,
  ): Promise<void> {
    if (received.queued.length === 0) return;
    const projection = known ?? (await this.options.engine.projection());
    const branch = projection.worktrees.find((worktree) => worktree.worktreeId === to.worktreeId)?.branch;
    const same = received.chat.threads.at(-1)?.provider === agent.provider;
    for (const [index, message] of received.queued.entries()) {
      const { queueId, text, attachments, model, reasoningEffort, fast } = message;
      const context = [
        ...(index === 0 ? [movedNote(branch ?? "the current branch")] : []),
        ...(message.context ? [message.context] : []),
      ].join("\n\n");
      const recap = index === 0 ? conversationRecap(received.said, undefined, "", CHAT_SO_FAR) : undefined;
      await this.#dispatch(
        {
          type: "thread.queue",
          threadId: to.threadId,
          queueId,
          text,
          ...(attachments ? { attachments } : {}),
          // Another agent has other models and levels.
          ...(same && model && model === agent.model ? { model } : {}),
          ...(same && reasoningEffort ? { reasoningEffort } : {}),
          ...(same && fast ? { fast } : {}),
          ...(context ? { context: context.slice(0, 160_000) } : {}),
          ...(recap ? { forkContext: recap } : {}),
        },
        stableId(`${moveId}:${queueId}`),
      );
    }
  }

  async #runSetup(
    setUp: NonNullable<MoveServiceOptions["setup"]>,
    context: { worktreeId: WorktreeId; projectId: string; repoPath: string; worktreePath: string },
  ): Promise<void> {
    // The runner reports its own failures on the worktree. Only a setup that needs nothing more lets agents in.
    await setUp({ ...context, signal: new AbortController().signal }).catch(() => undefined);
    await this.#dispatch({ type: "worktree.status", worktreeId: context.worktreeId, status: "ready" }).catch(
      () => undefined,
    );
  }

  async #settle(state: TargetState): Promise<MoveStatus> {
    await this.#save({ ...state, stage: "live" });
    await rm(this.#file(state.moveId, "package"), { force: true });
    if (state.repo)
      await this.options.git
        .run(["update-ref", "-d", moveRef(state.moveId)], { cwd: state.repo })
        .catch(() => undefined);
    return this.#status(state.moveId);
  }

  async #undo(moveId: string, destinationDropped = false): Promise<MoveStatus> {
    const state = await this.#load(moveId);
    if (!state) return { stage: "none" };
    if (state.role === "source") {
      const projection = await this.options.engine.projection();
      const thread = projection.threads.find((entry) => entry.threadId === state.threadId);
      if (thread?.move?.moveId === moveId) {
        if (thread.move.state === "departed" && !destinationDropped)
          throw new MoveError(`This chat is on ${state.machineLabel} now.`);
        await this.#dispatch({ type: "thread.move.set", threadId: state.threadId });
      }
    } else if (state.role === "target") {
      // Once the chat has begun to arrive, dropping it could leave its source and this machine both live.
      if (state.stage === "live" || state.nextThreadId)
        throw new MoveError(state.folder ? "The folder is already in use here." : "The chat is already running here.");
      await this.#removePrepared(state);
    }
    await rm(this.#dir(moveId), { recursive: true, force: true });
    return { stage: "none" };
  }

  async #status(moveId: string): Promise<MoveStatus> {
    const state = await this.#load(moveId);
    if (!state) return { stage: "none" };
    if (state.role === "folder") return { stage: "locked" };
    if (state.role === "source") {
      const projection = await this.options.engine.projection();
      const move = projection.threads.find((thread) => thread.threadId === state.threadId)?.move;
      return move?.moveId === moveId ? { stage: move.state, threadId: state.threadId } : { stage: "none" };
    }
    const received = (await stat(this.#file(moveId, "package")).catch(() => undefined))?.size ?? 0;
    return {
      stage: state.stage,
      ...(state.stage === "receiving" ? { received } : {}),
      ...(state.stage === "live" && state.nextThreadId ? { threadId: state.nextThreadId } : {}),
      ...(state.worktreeId ? { worktreeId: state.worktreeId } : {}),
      ...(state.branch ? { branch: state.branch } : {}),
    };
  }

  /** Clears what finished or abandoned moves left on disk. Runs once as the runtime starts. */
  async sweep(now = Date.now()): Promise<void> {
    for (const moveId of await readdir(this.options.dir).catch(() => [] as string[])) {
      if (!MoveId.safeParse(moveId).success) continue;
      const state = await this.#load(moveId).catch(() => undefined);
      const { stage } = await this.#status(moveId).catch(() => ({ stage: "none" as const }));
      if (stage === "departed" || stage === "live") await rm(this.#file(moveId, "package"), { force: true });
      const touched = (await stat(this.#file(moveId, "state")).catch(() => undefined))?.mtimeMs ?? 0;
      const stale = now - touched > STALE_MS;
      // Nothing waits for a folder that was packed or prepared and then left, as a chat's journal does for a chat.
      const left = state?.role === "folder" || (state?.role === "target" && (stage === "receiving" || state.folder));
      if (left && stale && stage !== "live") await this.#undo(moveId).catch(() => undefined);
    }
  }

  /** The folder this chat left from, when it is coming home and nobody else works there. */
  async #home(projection: RuntimeProjection, chat: ReadonlyArray<{ threadId: string }>) {
    const threadIds = chat.map((thread) => thread.threadId);
    const moved = projection.threads.findLast(
      (thread) => thread.move?.state === "departed" && threadIds.includes(thread.threadId),
    );
    if (!moved?.move) return undefined;
    const state = await this.#load(moved.move.moveId);
    const worktree = projection.worktrees.find((entry) => entry.worktreeId === moved.worktreeId);
    if (state?.role !== "source" || !state.work || worktree?.status !== "ready") return undefined;
    if (projection.threads.some((thread) => thread.worktreeId === worktree.worktreeId && isLive(thread)))
      return undefined;
    return { cwd: worktree.path, worktreeId: worktree.worktreeId, work: state.work };
  }

  async #newRepoPath(name: string): Promise<string> {
    const root = this.options.projectsDir ?? join(homedir(), "zli-projects");
    const safe =
      name
        .replace(/[^A-Za-z0-9._-]+/gu, "-")
        .replace(/^[-.]+|[-.]+$/gu, "")
        .slice(0, 60) || "project";
    for (let count = 1; ; count += 1) {
      const path = join(root, count === 1 ? safe : `${safe}-${count}`);
      if (!(await exists(path)) && !(await exists(`${path}-worktrees`))) return path;
    }
  }

  async #firstCheckout(repo: string, header: Header): Promise<void> {
    const git = await guardedGit(this.options.git, repo);
    const { base, project, work } = header;
    await git.run(["check-ref-format", `refs/heads/${base.name}`], { cwd: repo });
    await git.run(["merge-base", "--is-ancestor", base.commit, work.head], { cwd: repo });
    await git.run(["update-ref", `refs/heads/${base.name}`, base.commit], { cwd: repo });
    await git.run(["symbolic-ref", "HEAD", `refs/heads/${base.name}`], { cwd: repo });
    await git.run(["read-tree", "--reset", "-u", "HEAD"], { cwd: repo, timeoutMs: 15 * 60_000 });
    const remote = project.remote ? plainRemote(project.remote) : undefined;
    if (remote) await git.run(["remote", "add", "origin", remote], { cwd: repo });
  }

  async #removePrepared(state: TargetState): Promise<void> {
    if (!state.repo) return;
    await this.#stopWarming(state.moveId);
    if (state.path) {
      await removeWork(this.options.git, state.repo, { path: state.path, branch: state.branch });
      // Git leaves a folder it had not finished adding. Its name holds an id made for this move, so it is ours.
      await rm(state.path, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
    }
    await this.options.git.run(["update-ref", "-d", moveRef(state.moveId)], { cwd: state.repo }).catch(() => undefined);
    if (!state.madeRepo) return;
    const projection = await this.options.engine.projection();
    if (projection.projects.some((project) => samePath(project.path, state.repo ?? ""))) return;
    await rm(state.repo, { recursive: true, force: true });
    await rm(`${state.repo}-worktrees`, { recursive: true, force: true });
  }

  async #open(moveId: string): Promise<{ header: Header; parts: Parts }> {
    const opened = await openPackage(this.#file(moveId, "package"));
    const parsed = Header.safeParse(opened.header);
    if (!parsed.success) throw new MoveError("The package cannot be read.");
    const header = parsed.data;
    const [chat, bundle, ...rest] = opened.sections;
    const files = rest.splice(0, header.files.length);
    const attachments = rest.splice(0, header.attachments.length);
    const session = header.session ? rest.shift() : undefined;
    if (
      !chat ||
      !bundle ||
      files.length !== header.files.length ||
      attachments.length !== header.attachments.length ||
      (header.session && !session) ||
      rest.length > 0
    )
      throw new MoveError("The package cannot be read.");
    return { header, parts: { chat, bundle, files, attachments, ...(session ? { session } : {}) } };
  }

  async #attachment(moveId: string, parts: Parts, index: number): Promise<Buffer> {
    const range = parts.attachments[index];
    if (!range || range.bytes > MAX_ATTACHMENT_BYTES) throw new MoveError("An attachment in the package is too large.");
    return readRange(this.#file(moveId, "package"), range);
  }

  /** `places` lists where each attachment that is used goes, with its number in the package. */
  #receive(
    raw: unknown,
    projection: RuntimeProjection,
    worktreeId: string,
    header: Header,
    nextThreadId?: ThreadId,
  ): ReceivedChat & { places: Map<string, number> } {
    const root = this.options.attachmentsDir;
    const places = new Map<string, number>();
    const placeOf = (threadId: string, { path: name, mimeType }: ThreadAttachment) => {
      const index = header.attachments.findIndex((file) => file.sha256 === name && file.mimeType === mimeType);
      const file = header.attachments[index];
      if (!root || !file || !/^[A-Za-z0-9-]+$/u.test(threadId)) return undefined;
      const to = storedFilePath(root, threadId, file);
      places.set(to, index);
      return to;
    };
    const received = receiveChat(raw, projection, worktreeId, placeOf);
    const queued = received.queued.map((message) =>
      renameFiles(message, (attachment) => placeOf(nextThreadId ?? message.threadId, attachment)),
    );
    return { ...received, queued, places };
  }

  async #chat(moveId: string, range: { start: number; bytes: number } | undefined): Promise<unknown> {
    if (!range || range.bytes > MAX_CHAT_BYTES) throw new MoveError("The chat in this package cannot be read.");
    try {
      return JSON.parse((await readRange(this.#file(moveId, "package"), range)).toString("utf8"));
    } catch {
      throw new MoveError("The chat in this package cannot be read.");
    }
  }

  async #source(moveId: string, stage: "locked"): Promise<SourceState> {
    const state = await this.#load(moveId);
    if (state?.role !== "source" || (await this.#status(moveId)).stage !== stage)
      throw new MoveError("This move was cancelled.");
    return state;
  }

  async #target(moveId: string): Promise<TargetState> {
    const state = await this.#load(moveId);
    if (state?.role !== "target") throw new MoveError("This move is not known here.");
    return state;
  }

  #dir(moveId: string): string {
    return join(this.options.dir, MoveId.parse(moveId));
  }

  #file(moveId: string, kind: keyof typeof FILE_NAMES): string {
    return join(this.#dir(moveId), FILE_NAMES[kind]);
  }

  async #load(moveId: string): Promise<MoveState | undefined> {
    let text: string;
    try {
      text = await readFile(this.#file(moveId, "state"), "utf8");
    } catch {
      return undefined;
    }
    return MoveState.parse(JSON.parse(text));
  }

  async #save(state: MoveState): Promise<void> {
    await mkdir(this.#dir(state.moveId), { recursive: true, mode: 0o700 });
    const path = this.#file(state.moveId, "state");
    const next = `${path}.${randomUUID()}.tmp`;
    await writeFile(next, JSON.stringify(state), { mode: 0o600, flush: true });
    await rename(next, path);
  }

  /** The runtime answers a refusal instead of throwing it, and no step may go on after one. */
  async #dispatch(command: RuntimeCommand, commandId: string = randomUUID()): Promise<void> {
    const receipt = await this.options.engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse(commandId),
      command,
    });
    if (receipt.status !== "accepted") throw new MoveError(receipt.error?.message ?? "ZLI refused a step of the move.");
  }
}

const FILE_NAMES = {
  state: "state.json",
  package: "chat.zlimove",
  bundle: "work.bundle",
  session: "agent-session.jsonl",
  attachment: "attachment.tmp",
};

const CHAT_SO_FAR =
  "You are taking over this chat. Here is the end of the conversation so far, oldest first. Files may have changed since, so check them before you rely on it.";

/** The same id for the same text, in the form command ids have. */
function stableId(text: string): string {
  const hex = createHash("sha256").update(text).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function place(projection: RuntimeProjection, threadId: string) {
  const thread = projection.threads.find((entry) => entry.threadId === threadId);
  if (!thread) throw new MoveError("This chat no longer exists.");
  const worktree = projection.worktrees.find((entry) => entry.worktreeId === thread.worktreeId);
  if (worktree?.status !== "ready") throw new MoveError("This chat's folder is not ready.");
  return { thread, cwd: worktree.path };
}

function readyFolder(projection: RuntimeProjection, worktreeId: string): string {
  const worktree = projection.worktrees.find((entry) => entry.worktreeId === worktreeId);
  if (worktree?.status !== "ready") throw new MoveError("This folder is not ready.");
  return worktree.path;
}

/** The remote's main branch where this work left it, or the work's own first parent line when there is none. */
async function baseBranch(git: GitProcess, cwd: string, work: WorkPackage): Promise<{ name: string; commit: string }> {
  const remote = await optionalLine(git, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], cwd);
  for (const ref of [remote, "main", "master"]) {
    if (!ref) continue;
    const commit = await optionalLine(git, ["merge-base", ref, work.head], cwd);
    if (commit) return { name: ref.replace(/^origin\//u, ""), commit };
  }
  return { name: "main", commit: work.head };
}

/** The branch's own name when nothing here uses it, else one that says it was moved. */
export async function freeBranch(git: GitProcess, repo: string, wanted: string, moveId: string): Promise<string> {
  await git.run(["check-ref-format", "--branch", wanted], { cwd: repo });
  const moved = `${wanted}-moved-${moveId.slice(0, 6)}`;
  for (let count = 0; ; count += 1) {
    const name = count === 0 ? wanted : count === 1 ? moved : `${moved}-${count}`;
    if (!(await optionalLine(git, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`], repo))) return name;
  }
}

const entries = (text: string | undefined) => (text ?? "").split("\0").filter(Boolean);
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** Why a folder's work cannot be read. A blocker holds 500 characters, and Git can put hundreds of warnings first. */
function unreadable(error: unknown): string {
  if (error instanceof MoveError) return error.message;
  const said = error instanceof GitProcessError ? error.stderr.split(/\r?\n/u) : [];
  const reason = said.filter((line) => line.trim() && !/^(?:warning|hint):/u.test(line)).join(" ");
  return `Git could not read this folder's files: ${(reason || messageOf(error)).slice(0, 400)}`;
}
const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

function samePath(left: string, right: string): boolean {
  const plain = (path: string) => resolve(path).replaceAll("\\", "/");
  return process.platform === "win32"
    ? plain(left).toLowerCase() === plain(right).toLowerCase()
    : plain(left) === plain(right);
}
