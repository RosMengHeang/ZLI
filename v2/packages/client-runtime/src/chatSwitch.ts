import {
  agentNameTaken,
  ChatSwitch,
  type ChatSwitchAction,
  type ChatSwitchAnswer,
  type ChatSwitchSummary,
  type HeldFile,
  type HeldMessage,
  type RuntimeProjection,
  savedPermission,
  startingPermission,
  type ThreadMove,
  type ThreadProjection,
  type ThreadQueuedMessage,
  worktreeHasLiveThread,
} from "@zli-v2/contracts";

export const CONTINUE_TEXT = "Continue from where the last agent stopped.";

const isEnded = (thread: Pick<ThreadProjection, "status">) => thread.status === "stopped" || thread.status === "failed";

/** The thread that carried this one on, when another agent took the chat over. One that failed to start does not count. */
function successor(threads: readonly ThreadProjection[], threadId: string): ThreadProjection | undefined {
  return threads.findLast((thread) => thread.continues === threadId && !thread.joins && thread.status !== "failed");
}

/** The thread a chat is on now, from any thread it went through. */
export function latestThread(threads: readonly ThreadProjection[], threadId: string): ThreadProjection | undefined {
  let current = threads.find((thread) => thread.threadId === threadId);
  const seen = new Set<string>();
  while (current && !seen.has(current.threadId)) {
    seen.add(current.threadId);
    const next = successor(threads, current.threadId);
    if (!next) break;
    current = next;
  }
  return current;
}

/**
 * The threads of one chat, oldest first: the thread itself and the ones it carries on, from each time the
 * person moved the chat to another agent or model.
 */
export function conversationThreads(
  thread: ThreadProjection,
  threads: readonly ThreadProjection[] | undefined,
): ThreadProjection[] {
  const chain = [thread];
  const seen = new Set([thread.threadId]);
  let current = thread;
  while (current.continues && !seen.has(current.continues)) {
    const earlier = threads?.find((candidate) => candidate.threadId === current.continues);
    if (!earlier) break;
    chain.unshift(earlier);
    seen.add(earlier.threadId);
    current = earlier;
  }
  return chain;
}

const SUMMARY_CHARS = 500;

/** The line that shows a switch, the same on the desktop and the phone. `queued` says messages wait ahead of it. */
export function switchText(
  change: Pick<ChatSwitch, "label" | "failed">,
  { running, queued }: { running: boolean; queued: boolean },
): string {
  if (running) return `Switching to ${change.label}`;
  if (change.failed) return `Could not switch to ${change.label}. ${change.failed}`;
  return `Switches to ${change.label} when ${queued ? "this reply and the queue are" : "this reply is"} done`;
}

/** The messages a switch holds, in one line. */
export function heldText(
  held: readonly { text: string; files?: number | readonly unknown[] | undefined }[] | undefined,
  failed: boolean,
): string | undefined {
  if (!held?.length) return undefined;
  const messages = held.map(({ text, files }) => {
    const count = typeof files === "number" ? files : (files?.length ?? 0);
    return count > 0 ? `${text} (${count} ${count === 1 ? "file" : "files"})` : text;
  });
  return `${failed ? "Not sent yet" : "Then sends"}: ${messages.join(" · ")}`;
}

/**
 * The switches waiting to be made, kept across restarts through `save`. A switch is found by the thread it leaves and
 * by the thread it started, so both show it.
 */
export class ChatSwitches {
  #waiting = new Map<string, ChatSwitch>();
  #running = new Set<string>();
  #levels = new Map<string, string>();
  #listeners = new Set<() => void>();

  constructor(private readonly save: (json: string) => void = () => {}) {}

  /** Reads what `save` was given. Anything unreadable is skipped; a switch made since stays. */
  load(json: string | null | undefined): void {
    try {
      const saved = JSON.parse(json || "[]") as unknown;
      for (const entry of Array.isArray(saved) ? saved : []) {
        const change = ChatSwitch.safeParse(entry);
        if (change.success && !this.get(change.data.threadId)) this.#waiting.set(change.data.threadId, change.data);
      }
    } catch {
      return;
    }
    this.#changed(false);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  all(): ChatSwitch[] {
    return [...this.#waiting.values()];
  }

  get(threadId: string): ChatSwitch | undefined {
    return this.#waiting.get(threadId) ?? this.all().find((change) => change.startedThreadId === threadId);
  }

  isRunning(threadId: string): boolean {
    const change = this.get(threadId);
    return change !== undefined && this.#running.has(change.threadId);
  }

  /** Waits for a switch, or replaces the one that waits and keeps the messages it holds. */
  set(change: ChatSwitch): void {
    if (this.isRunning(change.threadId)) return;
    const previous = this.get(change.threadId);
    const held = change.held ?? previous?.held;
    if (previous) this.#waiting.delete(previous.threadId);
    this.#waiting.set(change.threadId, { ...change, ...(held ? { held } : {}) });
    this.#changed();
  }

  update(threadId: string, change: Partial<ChatSwitch>): void {
    const current = this.get(threadId);
    if (!current) return;
    const next = { ...current, ...change };
    this.#waiting.delete(current.threadId);
    this.#waiting.set(next.threadId, next);
    this.#changed();
  }

  /** Keeps a message for the new agent. False when no switch waits, so the message goes out as usual. */
  hold(threadId: string, message: HeldMessage): boolean {
    const current = this.get(threadId);
    if (!current || current.failed) return false;
    this.update(threadId, { held: [...(current.held ?? []), message] });
    return true;
  }

  retry(threadId: string): void {
    if (this.get(threadId)?.failed) this.update(threadId, { failed: undefined });
  }

  /** Drops the switch and gives back the messages it held. One already under way goes on. */
  cancel(threadId: string): HeldMessage[] {
    const change = this.get(threadId);
    if (!change || this.#running.has(change.threadId)) return [];
    this.#waiting.delete(change.threadId);
    this.#changed();
    return change.held ?? [];
  }

  start(threadId: string): void {
    this.#running.add(threadId);
    this.#changed(false);
  }

  finish(threadId: string): void {
    const change = this.#waiting.get(threadId);
    if (change?.startedThreadId && change.reasoningEffort)
      this.#levels.set(change.startedThreadId, change.reasoningEffort);
    this.#running.delete(threadId);
    this.#waiting.delete(threadId);
    this.#changed();
  }

  /** The reasoning level picked with a switch, for the message box of the thread it made. */
  levelFor(threadId: string): string | undefined {
    const change = this.get(threadId);
    return this.#levels.get(threadId) ?? (change?.startedThreadId === threadId ? change.reasoningEffort : undefined);
  }

  /** Keeps the switch as failed. `next` changes it first, for a chat that is on another thread now. */
  fail(threadId: string, message: string, next: Partial<ChatSwitch> = {}): void {
    const change = this.#waiting.get(threadId);
    if (!change) return;
    this.#running.delete(threadId);
    this.#waiting.delete(threadId);
    const failed = { ...change, ...next, failed: message.slice(0, 2_000) || "The switch did not work." };
    this.#waiting.set(failed.threadId, failed);
    this.#changed();
  }

  /** What the phones are shown. */
  summary(): ChatSwitchSummary[] {
    return this.all().map(({ held, ...change }) => ({
      ...change,
      held: (held ?? []).map(({ text, files }) => ({
        text: text.length > SUMMARY_CHARS ? `${text.slice(0, SUMMARY_CHARS)}…` : text,
        files: files?.length ?? 0,
      })),
      running: this.#running.has(change.threadId),
    }));
  }

  /** Does what a phone asked for. The rest is not about a waiting switch, so whoever has the chats answers it. */
  act(action: Exclude<ChatSwitchAction, { action: "context" | "prompts" }>): ChatSwitchAnswer {
    if (action.action === "set") {
      if (this.isRunning(action.change.threadId)) return { error: "The chat is switching already." };
      this.set(action.change);
      return {};
    }
    if (action.action === "hold")
      return this.hold(action.threadId, action.message)
        ? {}
        : { error: "The chat is done switching. Send the message again." };
    if (!this.get(action.threadId)) return { error: "This switch is not waiting anymore." };
    if (action.action === "cancel") {
      if (this.isRunning(action.threadId)) return { error: "The chat is switching already." };
      return { held: this.cancel(action.threadId) };
    }
    if (action.action === "now") this.update(action.threadId, { now: true });
    else this.retry(action.threadId);
    return {};
  }

  #changed(saved = true): void {
    if (saved) this.save(JSON.stringify(this.all()));
    for (const listener of [...this.#listeners]) listener();
  }
}

/** Why a chat that leaves for another machine, or lives there now, does not change here. */
export function movedText(move: ThreadMove): string {
  return move.state === "departed"
    ? `This chat is on ${move.machineLabel} now.`
    : `This chat is moving to ${move.machineLabel}.`;
}

export type ChatSwitchHost = {
  /** The latest projection, or undefined while the runtime cannot be reached. */
  projection(): RuntimeProjection | undefined;
  subscribe(listener: () => void): () => void;
  /** Sends a command. Resolves with why it was refused, or undefined once it was accepted. */
  send(command: Record<string, unknown> & { type: string }): Promise<string | undefined>;
  newId(): string;
  /** The bytes of a queued message's file, as base64. Undefined when it cannot be read. */
  readFile(threadId: string, file: { name: string; path: string }): Promise<string | undefined>;
  /** What the agent that takes the chat over from `threadId` reads first. */
  context(threadId: string): Promise<string | undefined>;
  onSwitched?(change: ChatSwitch, from: ThreadProjection, threadId: string): void;
  /** The new agent failed after it was asked to start, so the chat goes back to `from`. */
  onFailed?(change: ChatSwitch, from: ThreadProjection): void;
};

/** How long an idle chat has to stay idle: between two queued messages it is idle for an instant. */
export const SETTLE_MS = 400;
const STOP_MS = 15_000;
const START_MS = 60_000;

/** Carries out the waiting switches once each chat's reply and queue are done, or at once when asked to. */
export class ChatSwitchRunner {
  #timers = new Map<string, ReturnType<typeof setTimeout>>();
  #stops: (() => void)[] = [];

  constructor(
    private readonly switches: ChatSwitches,
    private readonly host: ChatSwitchHost,
  ) {}

  start(): () => void {
    this.#stops = [this.host.subscribe(this.#check), this.switches.subscribe(this.#check)];
    this.#check();
    return () => {
      for (const stop of this.#stops.splice(0)) stop();
      for (const timer of this.#timers.values()) clearTimeout(timer);
      this.#timers.clear();
    };
  }

  #check = (): void => {
    const waiting = this.switches.all();
    if (waiting.length === 0) return;
    const projection = this.host.projection();
    if (!projection) return;
    for (const change of waiting) {
      const { threadId } = change;
      if (this.switches.isRunning(threadId)) continue;
      if (change.failed) {
        // It stays with the chat when that moves some other way, so the messages it holds are never out of sight.
        const now = latestThread(projection.threads, threadId);
        if (!now || (now.move?.state === "departed" && !change.held?.length)) this.switches.cancel(threadId);
        else if (now.threadId !== threadId && now.threadId !== change.startedThreadId)
          this.switches.update(threadId, { threadId: now.threadId, startedThreadId: undefined });
        continue;
      }
      // A chat on its way to another machine goes there with the agent it has.
      const move = projection.threads.find((thread) => thread.threadId === threadId)?.move;
      if (move && !change.startedThreadId) {
        this.#unschedule(threadId);
        this.switches.fail(threadId, movedText(move));
        continue;
      }
      const state = switchState(projection, change);
      if (state === "wait") {
        this.#unschedule(threadId);
      } else if (state === "gone") {
        const now = latestThread(projection.threads, threadId);
        if (change.held?.length && now)
          this.switches.fail(threadId, "This chat already moved to another agent. Your message was not sent.", {
            threadId: now.threadId,
            startedThreadId: undefined,
          });
        else this.switches.cancel(threadId);
      } else if (state === "run") {
        this.#unschedule(threadId);
        void this.#run(threadId);
      } else if (!this.#timers.has(threadId)) {
        this.#timers.set(
          threadId,
          setTimeout(() => {
            this.#timers.delete(threadId);
            const latest = this.host.projection();
            const still = this.switches.get(threadId);
            if (
              latest &&
              still &&
              !still.failed &&
              !this.switches.isRunning(threadId) &&
              switchState(latest, still) === "settle"
            )
              void this.#run(threadId);
          }, SETTLE_MS),
        );
      }
    }
  };

  #unschedule(threadId: string): void {
    clearTimeout(this.#timers.get(threadId));
    this.#timers.delete(threadId);
  }

  async #run(threadId: string): Promise<void> {
    this.switches.start(threadId);
    const from = this.#thread(threadId);
    let failure: string | undefined;
    try {
      failure = await this.#move(threadId);
    } catch (cause) {
      failure = cause instanceof Error && cause.message ? cause.message : "The switch did not work.";
    }
    const change = this.switches.get(threadId);
    if (!change) return;
    const started = change.startedThreadId ? this.#thread(change.startedThreadId) : undefined;
    if (failure === undefined) {
      this.switches.finish(threadId);
      if (started && from) this.host.onSwitched?.(change, from, started.threadId);
      return;
    }
    // A new agent that runs keeps the chat, and trying again sends it the rest. One that ended leaves the chat where
    // it was, and trying again starts another.
    const ended = started !== undefined && isEnded(started);
    this.switches.fail(threadId, failure, ended ? { startedThreadId: undefined } : {});
    if (ended && from) this.host.onFailed?.(change, from);
  }

  /** Resolves with why the chat could not move, or undefined once the new agent has what it needs. */
  async #move(threadId: string): Promise<string | undefined> {
    const change = this.switches.get(threadId);
    const projection = this.host.projection();
    const from = this.#thread(threadId);
    if (!change || !projection || !from) return "This chat is gone.";

    let newThreadId = change.startedThreadId;
    if (!newThreadId || !this.#thread(newThreadId)) {
      const worktree = projection.worktrees.find((entry) => entry.worktreeId === from.worktreeId);
      if (worktree?.status !== "ready") return "The folder for this chat is not ready.";
      const target = projection.providers?.find((entry) => entry.provider === change.provider);
      const signedOut =
        target?.status === "found" && target.login?.status === "signed-out" && change.accountId === undefined;
      if (target?.status !== "found" || signedOut)
        return `${target?.displayName ?? change.provider} is not installed or signed in on the computer.`;
      if (!isEnded(from)) {
        const refused = await this.host.send({ type: "thread.stop", threadId });
        if (refused) return refused;
        // Two agents must not edit the same files, so the new one waits until this one has stopped.
        const stopped = await this.#until(() => {
          const thread = this.#thread(threadId);
          return !thread || isEnded(thread);
        }, STOP_MS);
        if (!stopped) return "The current agent did not stop. Stop it, then try again.";
      }
      newThreadId = this.host.newId();
      // Known before the thread shows up, so whoever shows it finds the switch it belongs to.
      this.switches.update(threadId, { startedThreadId: newThreadId });
      const latest = this.host.projection() ?? projection;
      // The name the person gave stays with the chat. A stopped agent gives it up, so another may hold it by now.
      const { name } = from;
      const mode = change.permissionMode ?? savedPermission(from.provider, from.permissionMode);
      // A sub-agent that moves to another agent stays its parent's sub-agent.
      const startedBy = conversationThreads(from, latest.threads).find((entry) => entry.startedBy)?.startedBy;
      const keepsName = name && !agentNameTaken(latest, { projectId: worktree.projectId, name });
      const refused = await this.host.send({
        type: "thread.start",
        threadId: newThreadId,
        worktreeId: from.worktreeId,
        provider: change.provider,
        cwd: worktree.path,
        sessionId: from.sessionId ?? from.threadId,
        // The same agent keeps the level it had, even one it lacks, and says so. Another agent starts on one it has.
        permissionMode: change.provider === from.provider ? mode : startingPermission(change.provider, mode),
        continues: from.threadId,
        ...(keepsName ? { name } : {}),
        ...(startedBy ? { startedBy } : {}),
        ...(change.model ? { model: change.model } : {}),
        ...(change.accountId ? { accountId: change.accountId } : {}),
        ...(worktreeHasLiveThread(latest.threads, from.worktreeId) ? { shareWorktree: true } : {}),
      });
      if (refused) return refused;
    }

    const id = newThreadId;
    await this.#until(() => {
      const status = this.#thread(id)?.status;
      return status !== undefined && status !== "starting";
    }, START_MS);
    const started = this.#thread(id);
    if (!started) return "The new agent did not start.";
    if (isEnded(started)) return started.errorMessage ?? "The new agent did not start.";
    return this.#handOver(threadId, id);
  }

  /** Sends the messages that waited, the first one with the conversation and the work so far. */
  async #handOver(threadId: string, newThreadId: string): Promise<string | undefined> {
    const projection = this.host.projection();
    const change = this.switches.get(threadId);
    if (!projection || !change) return "This chat is gone.";
    let context: string | undefined;
    const send = async (text: string, files: readonly HeldFile[] = [], own?: string) => {
      const together = [own, context].filter(Boolean).join("\n\n");
      const refused = await this.host.send({
        type: "thread.queue",
        threadId: newThreadId,
        queueId: this.host.newId(),
        text,
        ...(change.reasoningEffort ? { reasoningEffort: change.reasoningEffort } : {}),
        ...(files.length > 0 ? { attachments: files } : {}),
        ...(together ? { context: together } : {}),
      });
      if (!refused) context = undefined;
      return refused;
    };
    const queued = (projection.queuedMessages ?? []).filter((message) => message.threadId === threadId);
    const held = () => this.switches.get(threadId)?.held ?? [];
    // With nothing to send, the person's next message brings the conversation along instead.
    if (queued.length === 0 && held().length === 0 && !change.now) return undefined;
    context = await this.host.context(threadId);
    for (const message of queued) {
      const files = await this.#files(message);
      if (typeof files === "string") return files;
      const refused = await send(message.text, files, message.context);
      if (refused) return refused;
      await this.host.send({ type: "thread.queue.remove", threadId, queueId: message.queueId });
    }
    if (held().length === 0 && change.now && queued.length === 0) {
      const refused = await send(CONTINUE_TEXT);
      if (refused) return refused;
    }
    // Read each time: the person may send more while the new agent starts or takes these.
    for (let [message] = held(); message; [message] = held()) {
      const refused = await send(message.text, message.files);
      if (refused) return refused;
      this.switches.update(threadId, { held: held().slice(1) });
    }
    return undefined;
  }

  /** The files of a queued message, or why they cannot go along. The runtime keeps them for the old thread only. */
  async #files(message: ThreadQueuedMessage): Promise<HeldFile[] | string> {
    const files: HeldFile[] = [];
    for (const { name, mimeType, path } of message.attachments ?? []) {
      const dataBase64 = await this.host.readFile(message.threadId, { name, path });
      if (!dataBase64) return `${name}, from a queued message, could not be read. Remove that message, then try again.`;
      files.push({ name, mimeType, dataBase64 });
    }
    return files;
  }

  #thread(threadId: string): ThreadProjection | undefined {
    return this.host.projection()?.threads.find((thread) => thread.threadId === threadId);
  }

  #until(done: () => boolean, ms: number): Promise<boolean> {
    return new Promise((resolve) => {
      if (done()) return resolve(true);
      const finish = (result: boolean) => {
        clearTimeout(timer);
        stop();
        resolve(result);
      };
      const timer = setTimeout(() => finish(done()), ms);
      const stop = this.host.subscribe(() => {
        if (done()) finish(true);
      });
    });
  }
}

/** settle: ready, once it stays that way for a moment. */
function switchState(projection: RuntimeProjection, change: ChatSwitch): "wait" | "settle" | "run" | "gone" {
  const { threads } = projection;
  if (change.startedThreadId && threads.some((thread) => thread.threadId === change.startedThreadId)) return "run";
  const thread = threads.find((candidate) => candidate.threadId === change.threadId);
  if (!thread || successor(threads, change.threadId)) return "gone";
  if (change.now || isEnded(thread)) return "run";
  const queued = (projection.queuedMessages ?? []).some((message) => message.threadId === change.threadId);
  // An idle agent can still have tasks of its own running, which end with it.
  const tasks = (projection.activities ?? []).some(
    (step) => step.threadId === change.threadId && step.subAgent && step.status === "running",
  );
  return thread.status === "idle" && !queued && !tasks ? "settle" : "wait";
}
