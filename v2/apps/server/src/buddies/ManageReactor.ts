import { conversationThreads, handoffTranscript } from "@zli-v2/client-runtime";
import {
  type BuddyProjection,
  CommandId,
  conversationHeadThread,
  MANAGE,
  type Managed,
  managedStep,
  mutedAs,
  ownChat,
  type ReportItem,
  type RuntimeCommand,
  type RuntimeProjection,
  redactSecrets,
  reportText,
  stoppedSince,
  type ThreadActivityProjection,
  type ThreadProjection,
} from "@zli-v2/contracts";

import { classifyRunError } from "../accounts/runProblems.js";
import type { Engine } from "../orchestration/Engine.js";
import {
  chatMessages,
  type Decision,
  fromPerson,
  fromPrimary,
  isBigStep,
  MANAGE_PREFIX,
  manageBrief,
  parseDecision,
} from "./manageBrief.js";
import { stableId } from "./stableId.js";
import { chatNames, finishedCaseId, plain } from "./watchEvents.js";
import { proofLine, type WorkRecord, workRecord } from "./workRecord.js";

export type ManageReactorOptions = {
  /** The Primary's words on what is next. "limit" says it was asked often enough today, nothing that it gave none. */
  decide: (
    state: RuntimeProjection,
    primary: BuddyProjection,
    ask: { key: string; text: string },
    signal: AbortSignal,
  ) => Promise<string | undefined>;
  /** Whether what the chat's last turn changed is still being saved. */
  saving?: (threadId: string) => boolean;
  tickMs?: number;
  onError?: (error: unknown) => void;
};

/** Room for the conversation when a chat moved to another agent. */
const CONTEXT_CHARS = 40_000;
const CHECK = "Run the tests or checks for this change and show the result.";
/** Saving that takes longer than this is stuck, and no reason to leave the chat standing. */
const SAVE_LIMIT_MS = 60_000;
const LIVE: ReadonlySet<string> = new Set(["starting", "working", "waiting"]);

/** A chat the Primary runs, at the step it has to decide on. */
type Turn = { managed: Managed; thread: ThreadProjection; step: string; heard: string | undefined };

/**
 * Runs the chats the person gave to the Primary. Each time such a chat ends a turn, the Primary reads it without any
 * tools and says what is next: a message, done, or a question for the person. ZLI checks that against its own records
 * and limits before it does it. What was done is kept with the chat, so a restart does nothing twice.
 */
export class ManageReactor {
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly closing = new AbortController();
  private readonly busy = new Map<string, Promise<void>>();
  /** The day each chat was told to wait for tomorrow. */
  private readonly limited = new Map<string, string>();
  /** The step of each chat that could not be noted. Reading it again would only cost more. */
  private readonly stuck = new Map<string, string>();

  constructor(
    private readonly engine: Engine,
    private readonly options: ManageReactorOptions,
  ) {
    this.timer = setInterval(() => void this.tick(), options.tickMs ?? 3_000);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
    this.closing.abort();
  }

  async waitForIdle(): Promise<void> {
    while (this.busy.size > 0) await Promise.all(this.busy.values());
  }

  /** Looks over the chats. Each one is seen to on its own, so a slow decision holds up no other. */
  async tick(): Promise<void> {
    if (this.closing.signal.aborted) return;
    try {
      const state = await this.engine.projection();
      for (const managed of state.managed ?? []) {
        const { chat } = managed;
        if (this.busy.has(chat)) continue;
        const job = this.see(managed)
          .catch((error) => this.options.onError?.(error))
          .finally(() => this.busy.delete(chat));
        this.busy.set(chat, job);
      }
    } catch (error) {
      this.options.onError?.(error);
    }
    await Promise.all(this.busy.values());
  }

  private async see(managed: Managed): Promise<void> {
    const state = await this.engine.projection();
    const thread = headOf(state, managed);
    if (!thread || !ownChat(thread)) {
      await this.dispatch({ type: "buddies.manage.remove", threadId: managed.chat }, `manage-gone:${idOf(managed)}`);
      return;
    }
    const primary = primaryOf(state);
    if (!primary || state.buddySettings?.paused) return;
    await this.greet(state, primary, managed, thread);
    const turn = this.due(state, managed);
    if (!turn || this.limited.get(managed.chat) === today() || this.stuck.get(idOf(managed)) === turn.step) return;

    const problem = classifyRunError(thread.errorMessage);
    if (problem) {
      const need =
        problem === "signed-out" ? "has to sign in again. Open it to sign in." : "has no plan that covers this.";
      return this.wait(state, primary, turn, `needs you: its agent ${need}`);
    }
    const sent = ownMessages(state, turn);
    if (sent.length >= MANAGE.messages)
      return this.wait(
        state,
        primary,
        turn,
        `has had ${sent.length} messages from me without you. Look at where it is, then write there to go on.`,
      );
    const record = await this.record(state, thread);
    const decision = await this.ask(state, primary, turn, record);
    if (this.closing.signal.aborted) return;

    // The person comes first: whatever they did meanwhile makes this decision an old one.
    const fresh = await this.engine.projection();
    const now = primaryOf(fresh)?.buddyId === primary.buddyId ? this.due(fresh, managed) : undefined;
    if (fresh.buddySettings?.paused || now?.step !== turn.step || now.heard !== turn.heard) return;
    if (decision === "limit") {
      this.limited.set(managed.chat, today());
      const text = `waits until tomorrow. I've decided ${MANAGE.readsPerDay} steps today, which is my limit for a day.`;
      return this.report(fresh, primary, thread, `manage-limit:${idOf(managed)}:${today()}`, { text });
    }
    if (!decision)
      return this.wait(
        fresh,
        primary,
        turn,
        "needs you: I couldn't decide what is next. Write in the chat, or take it back.",
      );
    if (decision.kind === "ask") return this.wait(fresh, primary, turn, `needs you: ${plain(decision.text)}`);
    if (decision.kind === "done") return this.finish(fresh, primary, turn, record, plain(decision.text));
    return this.next(fresh, primary, turn, decision.text);
  }

  /** The chat's step, when it is the Primary's move. */
  private due(state: RuntimeProjection, { chat, at }: Managed): Turn | undefined {
    const managed = state.managed?.find((entry) => entry.chat === chat && entry.at === at);
    const thread = managed && headOf(state, managed);
    if (!managed || !thread || !ownChat(thread)) return undefined;
    const { threadId, status } = thread;
    if (LIVE.has(status) || thread.usageLimit) return undefined;
    // It failed since: the watch restarts it once, and tells the person when that does not help.
    if (thread.failedAt && Date.parse(thread.failedAt) > Date.parse(at)) return undefined;
    if (state.queuedMessages?.some((message) => message.threadId === threadId)) return undefined;
    if (state.requests?.some((request) => request.threadId === threadId) && status === "idle") return undefined;
    const own = threadIds(state, thread);
    if (state.threads.some((entry) => entry.startedBy && own.has(entry.startedBy) && LIVE.has(entry.status)))
      return undefined;
    const last = state.turns?.findLast((entry) => entry.threadId === threadId);
    if (last && !last.completedAt) return undefined;
    if (stoppedSince(managed, thread, last)) return undefined;
    const ended = Date.parse(last?.completedAt ?? "");
    if (this.options.saving?.(threadId) && Date.now() - ended < SAVE_LIMIT_MS) return undefined;
    const step = managedStep(managed, threadId, last);
    if (step === managed.step) return undefined;
    const heard = chatMessages(state, thread).findLast(fromPerson);
    return { managed, thread, step, heard: heard?.messageId };
  }

  /** What ZLI recorded of the chat's work, its helpers' included. */
  private async record(state: RuntimeProjection, thread: ThreadProjection): Promise<WorkRecord> {
    const own = threadIds(state, thread);
    for (const entry of state.threads) if (entry.startedBy && own.has(entry.startedBy)) own.add(entry.threadId);
    // Asked for, not read from the state: it leaves out the steps of chats that went quiet.
    const { activities }: { activities: ThreadActivityProjection[] } = await this.engine.threadSteps([...own]);
    return workRecord(
      activities,
      (state.checkpoints ?? []).filter((checkpoint) => own.has(checkpoint.threadId)),
    );
  }

  /** Asks once more when nothing usable came, since the chat stands still without an answer. */
  private async ask(
    state: RuntimeProjection,
    primary: BuddyProjection,
    { managed, thread, step }: Turn,
    record: WorkRecord,
  ): Promise<Decision | "limit" | undefined> {
    const text = manageBrief(state, primary, {
      thread,
      title: chatNames(state)(thread.threadId),
      ...(managed.goal ? { goal: managed.goal } : {}),
      record,
    });
    for (const attempt of [1, 2]) {
      // Each start of ZLI asks anew: the chat it asked in before may have ended without an answer.
      const key = `manage-read:${idOf(managed)}:${step}:${attempt}:${Date.now()}`;
      const said = await this.options
        .decide(state, primary, { key, text }, this.closing.signal)
        .catch((error) => this.options.onError?.(error));
      if (said === "limit" || this.closing.signal.aborted) return said === "limit" ? said : undefined;
      const decision = said ? parseDecision(said) : undefined;
      if (decision) return decision;
    }
    return undefined;
  }

  private async greet(state: RuntimeProjection, primary: BuddyProjection, managed: Managed, thread: ThreadProjection) {
    const key = `manage-given:${idOf(managed)}`;
    if (state.buddyMessages?.some((message) => message.messageId === stableId(key))) return;
    const goal = managed.goal
      ? `I'll run it until this is done: ${plain(managed.goal)}`
      : "I'll run it until what you asked there is done.";
    await this.report(state, primary, thread, key, { text: `is with me now. ${goal}`, kind: "finished", given: true });
  }

  private async next(state: RuntimeProjection, primary: BuddyProjection, turn: Turn, said: string): Promise<void> {
    const { thread } = turn;
    const text = redactSecrets(said).text;
    if (ownMessages(state, turn).some((message) => same(message.text, signed(primary, text))))
      return this.wait(state, primary, turn, `goes in circles. I would tell it again: "${plain(text)}"`);
    if (isBigStep(text))
      return this.wait(state, primary, turn, "needs your yes before I send it a message.", {
        pass: { to: thread.threadId, text: signed(primary, text) },
      });
    const { threadId } = thread;
    const queueId = `${MANAGE_PREFIX}${stableId(`${idOf(turn.managed)}:${turn.step}`)}`;
    // Noted after it is sent. A crash in between sends it again under the same id, which ZLI takes only once.
    const context = soFar(state, thread);
    const sent = await this.dispatch(
      { type: "thread.queue", threadId, queueId, text: signed(primary, text), ...(context ? { context } : {}) },
      queueId,
    );
    if (!sent) return this.wait(state, primary, turn, "needs you: I couldn't reach it. Open it to start it again.");
    await this.note(turn);
  }

  /** Takes its word for it only when ZLI saw a check pass after the last edit. */
  private async finish(
    state: RuntimeProjection,
    primary: BuddyProjection,
    turn: Turn,
    record: WorkRecord,
    text: string,
  ): Promise<void> {
    const failed = record.checks.findLast((check) => !check.passed)?.command;
    if (record.proof === "missing" || record.proof === "failed") {
      const order = failed ? `The last check failed: ${failed}. Fix that and run it again.` : CHECK;
      const asked = ownMessages(state, turn).some((message) => same(message.text, signed(primary, order)));
      if (!asked) return this.next(state, primary, turn, order);
      const why = failed ? `its last check failed: ${plain(failed)}` : "no check ran since its last edit";
      return this.wait(state, primary, turn, `says it is finished, but ${why}. ${text}`);
    }
    const { managed, thread } = turn;
    const key = `manage-done:${idOf(managed)}:${turn.step}`;
    // The watch knows this turn by the same id, so it does not tell of it again. A follow-up still has to see it.
    const followed = state.follows?.some(
      (follow) => conversationHeadThread(state.threads, follow.watch)?.threadId === thread.threadId,
    );
    const turnId = turn.step.startsWith("turn:") ? turn.step.slice("turn:".length) : undefined;
    const itemId = turnId && !followed ? finishedCaseId(thread.threadId, turnId) : undefined;
    const proof = proofLine(record);
    const line = `is done. ${sentence(text)}${proof ? ` ${proof}` : ""}`;
    await this.report(state, primary, thread, key, { text: line, ...(itemId ? { itemId } : {}) });
    await this.dispatch({ type: "buddies.manage.remove", threadId: managed.chat }, `manage-end:${key}`);
  }

  /** Leaves the step to the person. The chat stays the Primary's, and goes on once they write in it. */
  private async wait(
    state: RuntimeProjection,
    primary: BuddyProjection,
    turn: Turn,
    text: string,
    extra: Partial<ReportItem> = {},
  ): Promise<void> {
    const key = `manage-wait:${idOf(turn.managed)}:${turn.step}`;
    await this.report(state, primary, turn.thread, key, { text, ...extra });
    await this.note(turn, text.charAt(0).toUpperCase() + text.slice(1));
  }

  private async note({ managed, step }: Turn, waiting?: string): Promise<void> {
    const noted = await this.dispatch(
      {
        type: "buddies.manage.step",
        chat: managed.chat,
        step,
        ...(waiting ? { waiting: waiting.slice(0, 1_000) } : {}),
      },
      `manage-step:${idOf(managed)}:${step}`,
    );
    if (!noted) this.stuck.set(idOf(managed), step);
  }

  /** One line in the Primary's chat. It rings like a follow-up: the person asked to hear how this chat ends. */
  private async report(
    state: RuntimeProjection,
    primary: BuddyProjection,
    thread: ThreadProjection,
    key: string,
    line: Partial<ReportItem> & { text: string },
  ): Promise<void> {
    const item: ReportItem = {
      itemId: stableId(`${key}:item`),
      threadId: thread.threadId,
      title: chatNames(state)(thread.threadId).slice(0, 200),
      kind: "follow",
      ...line,
      text: line.text.slice(0, 1_000),
    };
    await this.dispatch(
      {
        type: "buddy.report.post",
        buddyId: primary.buddyId,
        messageId: stableId(key),
        text: reportText([item]),
        report: { items: [item] },
      },
      key,
    );
  }

  /** Whether ZLI took the command. */
  private async dispatch(command: RuntimeCommand, key: string): Promise<boolean> {
    try {
      const commandId = CommandId.parse(stableId(key));
      const receipt = await this.engine.dispatchPromise({ protocolVersion: 1, commandId, command });
      return receipt.status !== "rejected";
    } catch (error) {
      this.options.onError?.(error);
      return false;
    }
  }
}

/** One hand-over. Giving the same chat again is another one. */
function idOf({ chat, at }: Managed): string {
  return `${chat}:${at}`;
}

function headOf(state: RuntimeProjection, managed: Managed): ThreadProjection | undefined {
  const thread = state.threads.find((entry) => mutedAs(entry) === managed.chat);
  return thread && conversationHeadThread(state.threads, thread.threadId);
}

function threadIds(state: RuntimeProjection, thread: ThreadProjection): Set<string> {
  return new Set(conversationThreads(thread, state.threads).map(({ threadId }) => threadId as string));
}

function primaryOf(state: RuntimeProjection): BuddyProjection | undefined {
  return state.buddies?.find((buddy) => buddy.role === "primary" && !buddy.archived);
}

/** What the Primary sent the chat in this hand-over since the person last wrote there. */
function ownMessages(state: RuntimeProjection, { managed, thread }: Turn) {
  const messages = chatMessages(state, thread);
  const heard = messages.findLastIndex(fromPerson);
  return messages
    .slice(heard + 1)
    .filter((message) => fromPrimary(message) && Date.parse(message.createdAt ?? managed.at) >= Date.parse(managed.at));
}

/** The conversation for an agent that took the chat over and has heard nothing yet, as the person's message brings it. */
function soFar(state: RuntimeProjection, thread: ThreadProjection): string | undefined {
  const messages = chatMessages(state, thread);
  if (messages.some((message) => message.threadId === thread.threadId && message.role === "user")) return undefined;
  const { text, included } = handoffTranscript(messages, "Earlier agent", CONTEXT_CHARS);
  if (included === 0) return undefined;
  return [
    "You are taking over this chat from another agent. The conversation so far is below, oldest first. Files may have changed since, so check them before you rely on it. Then see to the new message, which follows.",
    `<earlier-conversation>\n${text}\n</earlier-conversation>`,
    "The new message:",
  ].join("\n\n");
}

function signed(primary: BuddyProjection, text: string): string {
  return `From ${primary.name}, not from the person:\n\n${text}`;
}

function same(left: string, right: string): boolean {
  const flat = (text: string) =>
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  return flat(left) === flat(right);
}

function sentence(text: string): string {
  return /[.!?…:]$/u.test(text) ? text : `${text}.`;
}

function today(): string {
  return new Date().toDateString();
}
