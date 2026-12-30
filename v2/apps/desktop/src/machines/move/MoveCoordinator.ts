import { randomUUID } from "node:crypto";

import {
  CommandId,
  canCancelMove,
  conversationHeadThread,
  FolderCheck,
  type FolderProgress,
  type FolderRoute,
  type FolderSend,
  LOCAL_MACHINE_ID,
  type MachineId,
  MOVE_CHUNK_BYTES,
  MoveCheck,
  type MoveCommand,
  MoveFolderSource,
  MoveId,
  MovePackageInfo,
  type MoveProgress,
  type MoveRoute,
  MoveSource,
  type MoveStart,
  MoveStatus,
  MoveTarget,
  moveEnded,
  ProviderDiscovery,
  type RemoteFolderOption,
  type RpcResponse,
  type RuntimeCommand,
  type RuntimeProjection,
  type ThreadId,
  WorktreeId,
} from "@zli-v2/contracts";
import * as z from "zod";

import type { JournalEntry, MoveJournal } from "./MoveJournal.js";

/** One machine's runtime, as a move uses it. */
export type MoveMachine = {
  label: string;
  /** Who runs it, for the first move there. Absent for this computer. */
  owner?: { title: string; message: string };
  /** What the person does when the ZLI running there is too old. */
  howToUpdate?: string;
  command(request: { protocolVersion: 1; commandId: CommandId; command: RuntimeCommand }): Promise<RpcResponse>;
  projection(): RuntimeProjection | undefined;
};

export type MoveCoordinatorOptions = {
  journal: MoveJournal;
  /** Throws, in words for the person, when chats cannot move to or from this machine. */
  machine(machineId: MachineId): MoveMachine;
  connected(machineId: MachineId): boolean;
  changed(moves: MoveProgress[]): void;
  /** How far a folder for a new chat has come. */
  folderChanged?(progress: FolderProgress): void;
  /** How long a dropped link may take to come back before the move is called off. */
  retryDelaysMs?: readonly number[];
  checkTimeoutMs?: number;
  pollMs?: number;
};

const RETRY_DELAYS_MS = [500, 1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000, 30_000];
const CHECK_TIMEOUT_MS = 45_000;
/** Stands for a project no machine has. */
const NO_PROJECT = { name: "none", rootCommit: "0".repeat(40) };
/**
 * A package goes in pieces with several on the way, so a slow round trip does not leave the line idle. Together they
 * are one chunk at most, so a terminal on the same connection waits no longer than for that.
 */
const PIECES_ON_THE_WAY = 4;
const PIECE_BYTES = MOVE_CHUNK_BYTES / PIECES_ON_THE_WAY;
const SPARE_BYTES = 200 * 1024 * 1024;
const BUSY = new Set(["starting", "working", "waiting"]);

/** The machine answered and said no. Asking again gives the same answer. */
class MoveRefused extends Error {}
class MoveCancelled extends Error {
  constructor() {
    super("The move was cancelled.");
  }
}

type Run = { progress: MoveProgress; cancelled: boolean };
/** Work that can be called off, a chat's move or a folder's. */
type Stoppable = { progress: Pick<MoveProgress, "step">; cancelled: boolean };
type Way = { moveId: MoveId; from: MachineId; to: MachineId };

/**
 * Drives a move between two runtimes. Neither runtime knows the other: this passes the package along and decides
 * the order. The source lets go before the destination goes live, so there are never two live copies. The journal is
 * written before each step that could leave something behind, and `recover` settles what a crash left.
 */
export class MoveCoordinator {
  readonly #runs = new Map<string, Run>();
  readonly #recovering = new Set<string>();
  readonly #folders = new Map<string, { cancelled: boolean }>();
  /** What the last check found, by route. It is only used to start early; the move itself asks again. */
  #checked: { route: string; source: MoveSource; target: MoveTarget } | undefined;

  constructor(private readonly options: MoveCoordinatorOptions) {
    for (const entry of options.journal.list()) {
      if (entry.phase === "undoing") continue;
      this.#runs.set(entry.moveId, {
        cancelled: false,
        progress: {
          ...shown(entry),
          moveId: entry.moveId,
          toLabel: entry.toLabel,
          step: entry.phase === "moving" ? "preparing" : "handing-over",
          message: "ZLI closed during this move. It is settled once both machines are connected.",
        },
      });
    }
  }

  list(): MoveProgress[] {
    return [...this.#runs.values()].map((run) => run.progress);
  }

  /** Compares both machines. Changes nothing on either. */
  async check({ threadId, from, to }: MoveRoute): Promise<MoveCheck> {
    if (from === to) throw new Error("The chat is already on this machine.");
    const target = this.options.machine(to);
    const [source, discovered] = await Promise.all([
      this.#describe(from, { type: "machine.move.describe", threadId }, MoveSource),
      this.#ask(to, { type: "providers.discover" }, z.object({ providers: z.array(ProviderDiscovery) })),
    ]);
    const found = await this.#ask(
      to,
      {
        type: "machine.move.probe",
        project: source.project,
        commits: source.commits,
        provider: source.agent.provider,
      },
      MoveTarget,
    );
    this.#checked = { route: routeOf({ threadId, from, to }), source, target: found };
    const notice = this.#notice(to, target);
    return MoveCheck.parse({
      source,
      target: found,
      providers: discovered.providers,
      problems: moveProblems(source, found, target.label),
      ...(notice ? { notice } : {}),
    });
  }

  /** Begins a move and returns at once. */
  async start(input: MoveStart): Promise<MoveProgress | undefined> {
    const running = this.list().find((move) => move.threadId === input.threadId && !moveEnded(move.step));
    if (running) throw new Error(`This chat is already moving to ${running.toLabel}.`);
    this.options.machine(input.from);
    const target = this.options.machine(input.to);
    await this.#rememberAgreed(input.to, target);
    const moveId = MoveId.parse(randomUUID());
    const run: Run = {
      cancelled: false,
      progress: { ...shown(input), moveId, toLabel: target.label, step: "waiting" },
    };
    const entry: JournalEntry = { ...input, moveId, toLabel: target.label, phase: "moving", undo: [] };
    await this.options.journal.put(entry);
    this.#runs.set(moveId, run);
    this.#emit();
    void this.#move(run, entry);
    return run.progress;
  }

  /** Compares both machines for a new chat's folder. Changes nothing on either. */
  async checkFolder({ worktreeId, from, to, provider, accountId }: FolderRoute): Promise<FolderCheck> {
    if (from === to) throw new Error("This folder is already on that machine.");
    const machine = this.options.machine(to);
    const agent = { ...(provider ? { provider } : {}), ...(accountId ? { accountId } : {}) };
    const [source, discovered] = await Promise.all([
      this.#describe(from, { type: "machine.move.describe-folder", worktreeId, ...agent }, MoveFolderSource),
      this.#ask(to, { type: "providers.discover" }, z.object({ providers: z.array(ProviderDiscovery) })),
    ]);
    const { project, commits } = source;
    const target = await this.#ask(
      to,
      { type: "machine.move.probe", project, commits, ...(provider ? { provider } : {}) },
      MoveTarget,
    );
    const notice = this.#notice(to, machine);
    const remoteFolders = remoteFoldersOf(machine.projection());
    return FolderCheck.parse({
      source,
      target,
      providers: discovered.providers,
      problems: folderProblems(source, target, machine),
      ...(notice ? { notice } : {}),
      ...(remoteFolders.length > 0 ? { remoteFolders } : {}),
    });
  }

  /**
   * Copies a folder's work into a new worktree there and says which one it is.
   * The folder here stays as it is, so a send that stops halfway only has its copy to clean up.
   */
  async sendFolder(input: FolderSend): Promise<{ worktreeId: WorktreeId } | undefined> {
    const { moveId, worktreeId, from, to, projectId } = input;
    const target = this.options.machine(to);
    await this.#rememberAgreed(to, target);
    const run = { cancelled: false, progress: { step: "packing" as const } };
    this.#folders.set(moveId, run);
    const report = (progress: Omit<FolderProgress, "moveId">) => this.options.folderChanged?.({ moveId, ...progress });
    const call = <T>(on: MachineId, command: MoveCommand, shape: z.ZodType<T>) => this.#call(run, on, command, shape);
    try {
      report({ step: "packing" });
      const source = await call(from, { type: "machine.move.describe-folder", worktreeId }, MoveFolderSource);
      const { project, commits } = source;
      const found = await call(to, { type: "machine.move.probe", project, commits }, MoveTarget);
      const [problem] = folderProblems(source, found, target);
      if (problem) throw new MoveRefused(problem);
      const have = projectId ? (found.have[projectId] ?? []) : [];
      const info = await call(from, { type: "machine.move.pack-folder", moveId, worktreeId, have }, MovePackageInfo);
      this.#checkSpace(found, info, target.label);
      await this.#send(run, { moveId, from, to }, info, (sentBytes) =>
        report({ step: "sending", sentBytes, totalBytes: info.bytes }),
      );
      report({ step: "preparing" });
      await call(to, { type: "machine.move.prepare", moveId, ...(projectId ? { projectId } : {}) }, MoveStatus);
      const opened = await call(
        to,
        { type: "machine.move.open-folder", moveId },
        MoveStatus.extend({ stage: z.literal("live"), worktreeId: WorktreeId }),
      );
      void this.#dropFolder(moveId, [from]);
      return { worktreeId: opened.worktreeId };
    } catch (error) {
      await this.#dropFolder(moveId, [from, to]);
      throw error instanceof MoveCancelled ? new Error("Sending was cancelled.") : error;
    } finally {
      this.#folders.delete(moveId);
    }
  }

  cancelFolder(moveId: string): void {
    const run = this.#folders.get(moveId);
    if (run) run.cancelled = true;
  }

  /** A machine that is away keeps its copy until its own sweep. */
  async #dropFolder(moveId: MoveId, on: MachineId[]): Promise<void> {
    await Promise.all(
      on.map((id) => this.#ask(id, { type: "machine.move.undo", moveId }, MoveStatus).catch(() => undefined)),
    );
  }

  /** One-time ownership notice shown inline in the confirmation dialog before the first transfer. */
  #notice(to: MachineId, target: MoveMachine): string | undefined {
    if (!target.owner || this.options.journal.agreed(to)) return undefined;
    return target.owner.message;
  }

  /** Records that the person confirmed sending to this machine from the in-app dialog. */
  async #rememberAgreed(to: MachineId, target: MoveMachine): Promise<void> {
    if (!target.owner || this.options.journal.agreed(to)) return;
    await this.options.journal.agree(to);
  }

  cancel(moveId: string): void {
    const run = this.#runs.get(moveId);
    if (!run || moveEnded(run.progress.step)) return;
    if (!canCancelMove(run.progress.step))
      throw new Error(`${run.progress.toLabel} is taking over the chat. Bring it back once it is there.`);
    run.cancelled = true;
  }

  /** Forgets a move that has ended, so the window stops showing it. */
  dismiss(moveId: string): void {
    const run = this.#runs.get(moveId);
    if (!run || !moveEnded(run.progress.step)) return;
    this.#runs.delete(moveId);
    this.#emit();
  }

  /** Called before a machine is removed: the other side of its open moves is cleaned up while ZLI still knows them. */
  async forget(machineId: MachineId): Promise<void> {
    for (const entry of this.options.journal.list()) {
      if (entry.from !== machineId && entry.to !== machineId) continue;
      const run = this.#runs.get(entry.moveId);
      if (run) run.cancelled = true;
      const other = entry.from === machineId ? entry.to : entry.from;
      if (entry.phase !== "handing-over") await this.#undo({ ...entry, phase: "undoing", undo: [other] });
      if (run && !moveEnded(run.progress.step))
        this.#set(run, { step: "failed", message: "One of the two machines was removed from ZLI." });
    }
    await this.options.journal.forget(machineId);
  }

  /** The agent that carries a moved chat on where it went, so the window can open it or bring it back. */
  async find(moveId: string, on: MachineId): Promise<ThreadId> {
    const machine = this.options.machine(on);
    const status = await this.#ask(on, { type: "machine.move.status", moveId: MoveId.parse(moveId) }, MoveStatus);
    if (status.stage !== "live" || !status.threadId)
      throw new Error(`${machine.label} does not have this chat. It may have been deleted there.`);
    const head = conversationHeadThread(machine.projection()?.threads ?? [], status.threadId);
    if (!head) throw new Error(`This chat was deleted on ${machine.label}.`);
    if (head.move?.state === "departed") throw new Error(`From there this chat went on to ${head.move.machineLabel}.`);
    return head.threadId;
  }

  /** Settles moves that a crash or a lost link left open, as far as the connected machines allow. */
  async recover(): Promise<void> {
    await Promise.all(
      this.options.journal.list().map(async (entry) => {
        const run = this.#runs.get(entry.moveId);
        const active = run && !run.progress.message && !moveEnded(run.progress.step);
        if (active || this.#recovering.has(entry.moveId)) return;
        this.#recovering.add(entry.moveId);
        try {
          if (entry.phase === "undoing") await this.#undo(entry);
          else if (entry.phase === "moving") {
            await this.#undo({ ...entry, phase: "undoing", undo: [entry.from, entry.to] });
            if (run) this.#set(run, { step: "failed", message: "The move was interrupted. The chat is still here." });
          } else if (run) await this.#handOver(run, entry);
        } catch {
          // A machine went away again. The journal keeps the move for its next connection.
        } finally {
          this.#recovering.delete(entry.moveId);
        }
      }),
    );
  }

  async #move(run: Run, entry: JournalEntry): Promise<void> {
    const { moveId, from, to } = entry;
    const call = <T>(on: MachineId, command: MoveCommand, shape: z.ZodType<T>) => this.#call(run, on, command, shape);
    try {
      const early = this.#startEarly(entry);
      await this.#claim(run, entry);
      this.#set(run, { step: "packing" });
      const source = await call(from, { type: "machine.move.describe", threadId: entry.threadId, moveId }, MoveSource);
      const target = await call(
        to,
        { type: "machine.move.probe", project: source.project, commits: source.commits },
        MoveTarget,
      );
      const [problem] = moveProblems(source, target, entry.toLabel);
      if (problem) throw new MoveRefused(problem);

      await early;
      const have = entry.projectId ? (target.have[entry.projectId] ?? []) : [];
      const info = await call(
        from,
        { type: "machine.move.pack", moveId, have, files: entry.files, memory: entry.memory },
        MovePackageInfo,
      );
      this.#checkSpace(target, info, entry.toLabel);

      await this.#send(run, entry, info, (sentBytes) =>
        this.#set(run, { step: "sending", sentBytes, totalBytes: info.bytes }),
      );
      this.#set(run, { step: "preparing" });
      const prepared = await call(
        to,
        { type: "machine.move.prepare", moveId, ...(entry.projectId ? { projectId: entry.projectId } : {}) },
        MoveStatus,
      );
      if (prepared.stage !== "prepared") throw new MoveRefused(`${entry.toLabel} could not set up the chat.`);
      if (run.cancelled) throw new MoveCancelled();
      const next: JournalEntry = { ...entry, phase: "handing-over" };
      this.#set(run, { step: "handing-over" });
      await this.options.journal.put(next);
      await this.#handOver(run, next);
    } catch (error) {
      if (run.progress.step === "handing-over") {
        this.#set(run, { message: `Waiting for both machines: ${messageOf(error)}` });
        return;
      }
      await this.#undo({ ...entry, phase: "undoing", undo: [from, to] }).catch(() => undefined);
      this.#set(
        run,
        error instanceof MoveCancelled ? { step: "cancelled" } : { step: "failed", message: messageOf(error) },
      );
    }
  }

  /** The package, its unpacked history and the checked out files are all on the disk at once. */
  #checkSpace(target: MoveTarget, info: MovePackageInfo, label: string): void {
    if (target.freeBytes !== undefined && target.freeBytes < info.bytes * 3 + SPARE_BYTES)
      throw new MoveRefused(`${label} does not have enough free disk space for this.`);
  }

  /** Lets the destination fill the folder with files it already has while the source still works and packs. */
  async #startEarly({ moveId, threadId, from, to, projectId, returnsTo }: JournalEntry): Promise<void> {
    const checked = this.#checked;
    this.#checked = undefined;
    // A chat that comes home goes back to its old folder, which is filled already.
    if (!projectId || returnsTo || checked?.route !== routeOf({ threadId, from, to })) return;
    const { source, target } = checked;
    const [commit] = target.have[projectId] ?? [];
    if (!commit || (target.freeBytes !== undefined && target.freeBytes < SPARE_BYTES)) return;
    const { branch } = source;
    // Without it the folder is made when the package is there, so a refusal changes nothing.
    await this.#ask(to, { type: "machine.move.ready", moveId, projectId, commit, branch }, MoveStatus).catch(
      () => undefined,
    );
  }

  /** Takes hold of the chat, so no new turn starts, and waits for the one that runs to end. */
  async #claim(run: Run, { moveId, from, to, threadId, toLabel }: JournalEntry): Promise<void> {
    const lock: MoveCommand = { type: "machine.move.lock", moveId, threadId, machineId: to, machineLabel: toLabel };
    if ((await this.#call(run, from, lock, MoveStatus)).stage === "locked") return;
    for (;;) {
      if (run.cancelled) throw new MoveCancelled();
      const projection = this.options.machine(from).projection();
      const thread = projection?.threads.find((candidate) => candidate.threadId === threadId);
      if (projection && !thread) throw new MoveRefused("This chat no longer exists.");
      if (thread && !BUSY.has(thread.status) && (await this.#call(run, from, lock, MoveStatus)).stage === "locked")
        return;
      await sleep(this.options.pollMs ?? 500);
    }
  }

  async #send(
    run: Stoppable,
    { moveId, from, to }: Way,
    info: MovePackageInfo,
    report: (sentBytes: number) => void,
  ): Promise<void> {
    const Chunk = z.object({ data: z.string() });
    const read = (offset: number) => {
      const chunk = this.#call(run, from, { type: "machine.move.read", moveId, offset }, Chunk);
      // Reading ahead may fail while nobody waits for it yet; the await below still sees the failure.
      chunk.catch(() => undefined);
      return chunk;
    };
    let stopped = false;
    const writing: Stoppable = {
      get progress() {
        return run.progress;
      },
      get cancelled() {
        return stopped || run.cancelled;
      },
    };
    const write = (offset: number, piece: Buffer) => {
      const data = piece.toString("base64");
      const status = this.#call(
        writing,
        to,
        { type: "machine.move.write", moveId, offset, data, package: info },
        MoveStatus,
      );
      status.catch(() => undefined);
      return { end: offset + piece.byteLength, status };
    };
    let received = 0;
    report(0);
    while (received < info.bytes) {
      let offset = received;
      let chunk = Buffer.alloc(0);
      let next = read(offset);
      const sent: ReturnType<typeof write>[] = [];
      try {
        while (sent.length > 0 || offset < info.bytes) {
          if (offset < info.bytes && sent.length < PIECES_ON_THE_WAY) {
            if (chunk.byteLength === 0) {
              chunk = Buffer.from((await next).data, "base64");
              if (chunk.byteLength === 0) throw new Error("The package could not be read.");
              const after = offset + chunk.byteLength;
              if (after < info.bytes) next = read(after);
            }
            const piece = chunk.subarray(0, PIECE_BYTES);
            chunk = chunk.subarray(PIECE_BYTES);
            sent.push(write(offset, piece));
            offset += piece.byteLength;
            continue;
          }
          const first = sent.shift();
          if (!first) break;
          const status = await first.status;
          if (status.stage !== "receiving") return;
          received = status.received ?? 0;
          report(Math.min(received, info.bytes));
          // A piece that overtook a lost one changes nothing there, so sending starts again from what did arrive.
          if (received < first.end) {
            for (const { status: later } of sent) received = Math.max(received, (await later).received ?? 0);
            break;
          }
        }
      } catch (error) {
        // A piece that is tried again after the clean-up would bring the package back.
        stopped = true;
        await Promise.allSettled(sent.map(({ status }) => status));
        throw error;
      }
    }
  }

  /** From here the machines decide: a chat that left its source goes live on the destination and nowhere else. */
  async #handOver(run: Run, entry: JournalEntry): Promise<void> {
    const { moveId, from, to } = entry;
    const call = (on: MachineId, command: MoveCommand) => this.#call(run, on, command, MoveStatus);
    const target = await call(to, { type: "machine.move.status", moveId });
    if (target.stage !== "live") {
      if (target.stage !== "prepared") {
        await this.#giveBack(run, entry, `${entry.toLabel} no longer has the package.`);
        return;
      }
      try {
        await call(from, { type: "machine.move.depart", moveId });
      } catch (error) {
        if (!(error instanceof MoveRefused)) throw error;
        // The source said no, so it still has the chat.
        await this.#undo({ ...entry, phase: "undoing", undo: [from, to] }).catch(() => undefined);
        this.#set(run, { step: "failed", message: error.message });
        return;
      }
    }
    let live: MoveStatus;
    try {
      live = await call(to, { type: "machine.move.activate", moveId, agent: entry.agent });
    } catch (error) {
      if (!(error instanceof MoveRefused)) throw error;
      await this.#giveBack(run, entry, error.message);
      return;
    }
    await this.options.journal.drop(moveId);
    this.#set(run, {
      step: "done",
      message: undefined,
      ...(live.threadId ? { nextThreadId: live.threadId } : {}),
    });
  }

  /** The destination cannot take the chat. Only after it confirms that does the source get the chat back. */
  async #giveBack(run: Run, entry: JournalEntry, reason: string): Promise<void> {
    const { moveId, from, to } = entry;
    const dropped = await this.#call(run, to, { type: "machine.move.undo", moveId }, MoveStatus);
    if (dropped.stage !== "none") throw new Error(reason);
    await this.#call(run, from, { type: "machine.move.undo", moveId, destinationDropped: true }, MoveStatus);
    await this.options.journal.drop(moveId);
    this.#set(run, { step: "failed", message: `${reason} The chat stayed where it was.` });
  }

  /** Cleans up both machines before a handover. One that is away keeps its place in the journal. */
  async #undo(entry: JournalEntry): Promise<void> {
    await this.options.journal.put(entry);
    const left: MachineId[] = [];
    for (const on of entry.undo) {
      try {
        await this.#ask(on, { type: "machine.move.undo", moveId: entry.moveId }, MoveStatus);
      } catch {
        left.push(on);
      }
    }
    if (left.length === 0) await this.options.journal.drop(entry.moveId);
    else await this.options.journal.put({ ...entry, undo: left });
  }

  /** Every step can be repeated, so a lost link is answered by asking again until it is back. */
  async #call<T>(run: Stoppable, on: MachineId, command: MoveCommand, shape: z.ZodType<T>): Promise<T> {
    const delays = this.options.retryDelaysMs ?? RETRY_DELAYS_MS;
    for (let attempt = 0; ; attempt += 1) {
      if (run.cancelled && canCancelMove(run.progress.step)) throw new MoveCancelled();
      try {
        return await this.#request(on, command, shape);
      } catch (error) {
        const delay = delays[attempt];
        if (error instanceof MoveRefused || delay === undefined) throw error;
        await sleep(delay);
      }
    }
  }

  /**
   * Reading a big folder for the first time can take minutes, so that has no limit. An older ZLI would never answer,
   * so another machine is asked for something quick first. This computer's runtime is never older.
   */
  async #describe<T>(
    on: MachineId,
    command: Extract<MoveCommand, { type: "machine.move.describe" | "machine.move.describe-folder" }>,
    shape: z.ZodType<T>,
  ): Promise<T> {
    if (on !== LOCAL_MACHINE_ID) {
      const { folders } = await this.#ask(
        on,
        { type: "machine.move.probe", project: NO_PROJECT, commits: [] },
        MoveTarget,
      );
      if (command.type === "machine.move.describe-folder" && !folders)
        throw new Error(tooOld(this.options.machine(on), "send"));
    }
    return this.#request(on, command, shape);
  }

  /** One try with a limit. An older ZLI does not answer a command it does not know. */
  async #ask<T>(on: MachineId, command: RuntimeCommand, shape: z.ZodType<T>): Promise<T> {
    const { label, howToUpdate = "Stop it and start it, then try again." } = this.options.machine(on);
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${label} did not answer. Its ZLI may be older than this one. ${howToUpdate}`)),
        this.options.checkTimeoutMs ?? CHECK_TIMEOUT_MS,
      );
    });
    try {
      return await Promise.race([this.#request(on, command, shape), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #request<T>(on: MachineId, command: RuntimeCommand, shape: z.ZodType<T>): Promise<T> {
    const machine = this.options.machine(on);
    if (!this.options.connected(on)) throw new Error(`Not connected to ${machine.label}.`);
    const response = await machine.command({
      protocolVersion: 1,
      commandId: CommandId.parse(randomUUID()),
      command,
    });
    if (!response.accepted) {
      if (response.error.retryable) throw new Error(response.error.message);
      throw new MoveRefused(response.error.message);
    }
    const parsed = shape.safeParse(response.result);
    if (!parsed.success) throw new MoveRefused(`${machine.label} answered with something ZLI does not understand.`);
    return parsed.data;
  }

  #set(run: Run, next: Partial<Omit<MoveProgress, "message">> & { message?: string | undefined }): void {
    const { message: before, ...rest } = run.progress;
    const { message = "message" in next ? undefined : before, ...others } = next;
    run.progress = { ...rest, ...others, ...(message ? { message } : {}) };
    this.#emit();
  }

  #emit(): void {
    this.options.changed(this.list());
  }
}

/** What stops a chat on its way to one machine, in words for the person. */
export function moveProblems(
  source: Pick<MoveSource, "blockers" | "windowsUnsafe" | "caseClashes">,
  target: MoveTarget,
  label: string,
): string[] {
  const problems = [...source.blockers];
  if (target.platform === "win32" && source.windowsUnsafe.length > 0)
    problems.push(`${label} runs Windows, which cannot store ${named(source.windowsUnsafe)}.`);
  if (["win32", "darwin"].includes(target.platform) && source.caseClashes.length > 0)
    problems.push(`${label} cannot keep files apart whose names differ only by case: ${named(source.caseClashes)}.`);
  return problems;
}

function folderProblems(source: MoveFolderSource, target: MoveTarget, machine: MoveMachine): string[] {
  return target.folders ? moveProblems(source, target, machine.label) : [tooOld(machine, "take")];
}

function tooOld({ label, howToUpdate }: MoveMachine, verb: "send" | "take"): string {
  return `The ZLI on ${label} is older and cannot ${verb} a folder for a new chat. ${howToUpdate ?? "Update it there, then try again."}`;
}

function remoteFoldersOf(projection: RuntimeProjection | undefined): RemoteFolderOption[] {
  if (!projection) return [];
  const folders: RemoteFolderOption[] = [];
  for (const project of projection.projects) {
    const worktree =
      projection.worktrees.find(
        (candidate) =>
          candidate.projectId === project.projectId && candidate.kind === "checkout" && candidate.status === "ready",
      ) ??
      projection.worktrees.find(
        (candidate) => candidate.projectId === project.projectId && candidate.status === "ready",
      );
    if (!worktree) continue;
    folders.push({
      projectId: project.projectId,
      worktreeId: worktree.worktreeId,
      name: project.name,
      path: worktree.path,
      branch: worktree.branch,
    });
  }
  return folders;
}

function named(paths: readonly string[]): string {
  const shown = paths.slice(0, 3).join(", ");
  return paths.length > 3 ? `${shown} and ${paths.length - 3} more` : shown;
}

const routeOf = ({ threadId, from, to }: MoveRoute) => JSON.stringify([threadId, from, to]);
const shown = ({ threadId, from, to, returnsTo }: MoveStart) => ({
  threadId,
  from,
  to,
  ...(returnsTo ? { returnsTo } : {}),
});
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
