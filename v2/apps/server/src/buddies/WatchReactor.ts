import {
  type BuddyProjection,
  CommandId,
  type ReportItem,
  type RuntimeCommand,
  type RuntimeEventEnvelope,
  type RuntimeProjection,
  reportText,
  WATCH,
} from "@zli-v2/contracts";
import { classifyRunError } from "../accounts/runProblems.js";
import type { Engine } from "../orchestration/Engine.js";
import { stableId } from "./stableId.js";
import type { JudgeItem, Verdict } from "./watchBrief.js";
import {
  asksSecret,
  caseId,
  chatNames,
  findCases,
  plain,
  reportItem,
  soleQuestion,
  type WatchCase,
} from "./watchEvents.js";

/** Asks the Primary about these lines. "limit" says it was asked often enough today. */
export type Judge = (
  state: RuntimeProjection,
  primary: BuddyProjection,
  items: readonly JudgeItem[],
  signal: AbortSignal,
) => Promise<Verdict | "limit" | undefined>;

export type WatchReactorOptions = {
  now?: () => Date;
  /** How often the chats are looked over. */
  tickMs?: number;
  /** Without it every line stays as ZLI wrote it. */
  judge?: Judge;
  onError?: (error: unknown) => void;
};

const CARRY_ON = "Carry on where you stopped.";
const LIMIT_NOTE = `I've looked into ${WATCH.wakesPerDay} things today, so I'll only list the rest until tomorrow.`;

/**
 * Questions the person answers themselves, whatever the Primary thinks: deleting, money, secrets, and anything that
 * reaches other people. The Primary is told so too, but what it read in the chat may have talked it round.
 */
const BIG_QUESTION =
  /\b(?:(?:delet|remov|eras|purg|discard|overwrit|purchas|subscri|pric|bill|credential|deploy|publish|releas|migrat|merg)\w*|drop|drops|wipe|reset|revert|undo|force|money|pay|pays|paid|payment|buy|costs?|passwords?|secrets?|tokens?|keys?|push|prs?|pull requests?|prod|production)\b/iu;

/**
 * Looks after the person's chats for the Primary: when one finishes, fails, asks something or goes quiet, the
 * Primary's chat gets a report. ZLI writes the lines itself. It restarts a failed chat once, and asks the Primary
 * only about questions and second failures. What was reported is read back from the reports themselves, so a restart
 * neither loses an event nor tells it twice.
 */
export class WatchReactor {
  private readonly unsubscribe: () => void;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly now: () => Date;
  private running: Promise<void> | undefined;
  private readonly closing = new AbortController();

  constructor(
    private readonly engine: Engine,
    private readonly options: WatchReactorOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.unsubscribe = engine.subscribe((envelope: RuntimeEventEnvelope) => {
      const { type } = envelope.event;
      if (type === "thread.request.resolved" || type === "session.deleted") void this.tick();
    });
    this.timer = setInterval(() => void this.tick(), options.tickMs ?? 15_000);
    this.timer.unref?.();
  }

  stop(): void {
    this.unsubscribe();
    clearInterval(this.timer);
    this.closing.abort();
  }

  async waitForIdle(): Promise<void> {
    while (this.running) await this.running;
  }

  tick(): Promise<void> {
    const previous = this.running ?? Promise.resolve();
    const next = previous
      .then(() => this.look())
      .catch((error) => this.options.onError?.(error))
      .finally(() => {
        if (this.running === next) this.running = undefined;
      });
    this.running = next;
    return next;
  }

  private async look(): Promise<void> {
    const state = await this.engine.projection();
    await this.settle(state);
    if (state.buddySettings?.paused) return;
    const primary = (state.buddies ?? []).find((buddy) => buddy.role === "primary" && !buddy.archived);
    if (!primary) return;
    const now = this.now().getTime();
    const cases = findCases(state, reported(state), now);
    // The first one waits a minute for company. By then the person may have seen to it, and it is gone from here.
    if (!cases[0] || now - cases[0].at < WATCH.groupMs) return;
    const name = chatNames(state);
    const shown = cases.slice(0, WATCH.items).map((found) => {
      const again = found.kind === "failed" && failedAgain(state, found.threadId);
      return { found, again, item: reportItem(state, found, name(found.threadId)) };
    });
    for (const line of shown) if (line.again) line.item.text = line.item.text.replace(/^failed/u, "failed again");
    const more = cases.slice(WATCH.items).map(caseId);
    const asked = shown.filter(({ found, again }) =>
      found.kind === "question" ? !asksSecret(state, found.requestId) : again,
    );
    const verdict = await this.ask(state, primary, asked);
    // ZLI is closing: the next start finds the same cases and says them.
    if (this.closing.signal.aborted) return;

    // The person may have gone on with a chat meanwhile. A question they answered stays, and says so.
    const fresh = await this.engine.projection();
    const still = new Set(findCases(fresh, reported(fresh), now).map(caseId));
    const kept = shown.filter(({ found, item }) => found.kind === "question" || still.has(item.itemId));
    if (kept.length === 0) return;
    for (const line of kept)
      if (line.found.kind === "failed" && !line.again) await this.restart(fresh, line.item);
      else if (verdict && verdict !== "limit" && asked.includes(line))
        await this.apply(fresh, primary, line.item, line.found, verdict, String(asked.indexOf(line) + 1));
    const items = kept.map(({ item }) => item);
    const note = verdict === "limit" && !this.notedToday(fresh) ? LIMIT_NOTE : undefined;
    const key = `report:${stableId(cases.map(caseId).join())}`;
    await this.dispatch(
      {
        type: "buddy.report.post",
        buddyId: primary.buddyId,
        messageId: stableId(key),
        text: reportText(items, more.length, note),
        report: { items, ...(more.length > 0 ? { more } : {}), ...(note ? { note } : {}) },
      },
      key,
    );
    await this.settle(await this.engine.projection());
  }

  private async ask(
    state: RuntimeProjection,
    primary: BuddyProjection,
    lines: ReadonlyArray<{ found: WatchCase; item: ReportItem }>,
  ): Promise<Verdict | "limit" | undefined> {
    if (!this.options.judge || lines.length === 0) return undefined;
    const items = lines.map(({ found, item }) => ({ item, mayAnswer: mayAnswer(state, found) }));
    try {
      return await this.options.judge(state, primary, items, this.closing.signal);
    } catch (error) {
      this.options.onError?.(error);
      return undefined;
    }
  }

  /** Starts a failed chat again, once: a second failure before a turn went through is for the person. */
  private async restart(state: RuntimeProjection, item: ReportItem): Promise<void> {
    const thread = state.threads.find((entry) => entry.threadId === item.threadId);
    // Signing in is the person's to do, and the error says how.
    if (!thread || classifyRunError(thread.errorMessage)) return;
    const { threadId } = thread;
    const queueId = `watch-restart:${item.itemId}`;
    const sent =
      thread.providerSessionId !== undefined &&
      // A message to a chat that ended starts its agent again.
      (await this.dispatch({ type: "thread.queue", threadId, queueId, text: CARRY_ON }, queueId));
    if (sent) item.restarted = true;
    item.text = `${sentence(item.text)} ${sent ? "I restarted it." : "Open it to start it again."}`;
  }

  /** Does what the Primary decided about one line, as far as it may. */
  private async apply(
    state: RuntimeProjection,
    primary: BuddyProjection,
    item: ReportItem,
    found: WatchCase,
    verdict: Verdict,
    number: string,
  ): Promise<void> {
    const advice = verdict.asks.find((entry) => entry.item === number);
    const answer = verdict.answers.find((entry) => entry.item === number);
    // Unsure enough to ask is not sure enough to answer.
    if (advice) item.text = `${sentence(item.text)} ${plain(advice.text)}`;
    else if (answer && mayAnswer(state, found)) await this.answer(state, primary, item, answer.text);
  }

  private async answer(state: RuntimeProjection, primary: BuddyProjection, item: ReportItem, text: string) {
    const question = soleQuestion(state, item.requestId);
    const [said = "", ...why] = text.split("\n").map((line) => line.trim());
    if (!question || !item.requestId || !said || BIG_QUESTION.test(said)) return;
    const option = question.options.find(({ label }) => label.trim().toLowerCase() === said.toLowerCase());
    if (!option && !question.allowOther) return;
    const sent = await this.dispatch(
      {
        type: "thread.user-input",
        threadId: item.threadId,
        requestId: item.requestId,
        // One of the chat's own options goes back as it is. Other words say whose they are.
        answers: { [question.id]: option?.label ?? `${said}\n\n(From ${primary.name}, not from the person.)` },
      } as RuntimeCommand,
      `watch-answer:${item.itemId}`,
    );
    if (!sent) return;
    const reason = plain(why.join(" "));
    item.settled = clip(`I answered "${plain(option?.label ?? said)}"${reason ? `: ${reason}` : "."}`, 300);
  }

  private notedToday(state: RuntimeProjection): boolean {
    const today = this.now().toDateString();
    return (state.buddyMessages ?? []).some(
      (message) => message.report?.note && new Date(message.at).toDateString() === today,
    );
  }

  /** Lines about a question or approval that no longer waits say so, whoever answered it and wherever. */
  private async settle(state: RuntimeProjection): Promise<void> {
    const open = new Set((state.requests ?? []).map((request) => request.requestId));
    const threads = new Map(state.threads.map((thread) => [thread.threadId as string, thread]));
    for (const message of state.buddyMessages ?? [])
      for (const item of message.report?.items ?? []) {
        if (item.settled || !item.requestId || open.has(item.requestId)) continue;
        const status = threads.get(item.threadId)?.status;
        const gone = status === undefined || status === "failed" || status === "stopped";
        await this.settleItem(message.messageId, item, gone ? "No longer waiting" : "You answered");
      }
  }

  private async settleItem(messageId: string, item: ReportItem, settled: string): Promise<void> {
    await this.dispatch(
      { type: "buddy.report.settle", messageId, itemId: item.itemId, settled },
      `settle:${messageId}:${item.itemId}`,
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

/** Whether ZLI restarted this chat and no turn of it has gone through since. */
function failedAgain(state: RuntimeProjection, threadId: string): boolean {
  const restarted = (state.buddyMessages ?? []).findLast((message) =>
    message.report?.items.some((item) => item.threadId === threadId && item.restarted),
  );
  if (!restarted) return false;
  return !(state.turns ?? []).some(
    (turn) =>
      turn.threadId === threadId &&
      turn.status === "completed" &&
      turn.completedAt &&
      Date.parse(turn.completedAt) > Date.parse(restarted.at),
  );
}

function mayAnswer(state: RuntimeProjection, found: WatchCase): boolean {
  const question = found.kind === "question" ? soleQuestion(state, found.requestId) : undefined;
  if (!question) return false;
  return ![question.question, ...question.options.flatMap((option) => [option.label, option.description ?? ""])].some(
    (words) => BIG_QUESTION.test(words),
  );
}

function sentence(text: string): string {
  return /[.!?…:]$/u.test(text) ? text : `${text}.`;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** Every event a report already has, or counted as one that did not fit. */
function reported(state: RuntimeProjection): Set<string> {
  return new Set(
    (state.buddyMessages ?? []).flatMap(({ report }) =>
      report ? [...report.items.map((item) => item.itemId), ...(report.more ?? [])] : [],
    ),
  );
}
