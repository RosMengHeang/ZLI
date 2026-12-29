import {
  COMPACT_COMMAND,
  CommandId,
  conversationHeadThread,
  DEFAULT_COMPACT_FOCUS,
  type IdleCompactPlan,
  isCompactionRequest,
  LONG_CHAT_MIN_TOKENS,
  type RuntimeEventEnvelope,
  type RuntimeProjection,
  type ThreadProjection,
} from "@zli-v2/contracts";

import { stableId } from "../buddies/stableId.js";
import type { Engine } from "../orchestration/Engine.js";

/** How long before the cache expires a chat compacts: enough to start its agent again and still read from cache. */
const LEAD_MS = 3 * 60_000;
/** With less than this left, the agent would likely start too late and reread the chat at full price. */
const MIN_LEFT_MS = 45_000;
/** A shorter pause is not stepping away. This also leaves out caches that only last five minutes. */
const MIN_AWAY_MS = 15 * 60_000;
/** Long timers drift across sleep, so a far-off expiry is checked again on the way. */
const MAX_WAIT_MS = 5 * 60_000;
/** How soon a due chat is looked at again when something in it still runs or waits. */
const RETRY_MS = 15_000;

const BUSY: ReadonlySet<ThreadProjection["status"]> = new Set(["starting", "working", "waiting"]);

type Options = { now?: () => number; minAwayMs?: number };

/**
 * Compacts a long chat the person stepped away from, shortly before its prompt cache expires. The compaction then
 * reads the chat at the cache's price, and the next message starts from the short version. Does nothing until the
 * app sends its plan. Only for agents that compact their own session and say when their cache expires.
 */
export class IdleCompactor {
  private readonly unsubscribe: () => void;
  private readonly now: () => number;
  private readonly minAwayMs: number;
  private plan: { enabled: boolean; skip: ReadonlySet<string>; skipAt: number } = {
    enabled: false,
    skip: new Set(),
    skipAt: 0,
  };
  /** The usage reports already acted on, so a chat is asked once per break. */
  private readonly asked = new Map<string, string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;

  constructor(
    private readonly engine: Engine,
    options: Options = {},
  ) {
    this.now = options.now ?? Date.now;
    this.minAwayMs = options.minAwayMs ?? MIN_AWAY_MS;
    this.unsubscribe = engine.subscribe((envelope) => this.observe(envelope));
  }

  stop(): void {
    this.stopped = true;
    this.unsubscribe();
    if (this.timer) clearTimeout(this.timer);
  }

  setPlan(plan: IdleCompactPlan): void {
    this.plan = { enabled: plan.enabled, skip: new Set(plan.skip), skipAt: plan.skipAt ?? Number.POSITIVE_INFINITY };
    void this.check().catch(() => undefined);
  }

  /** Compacts every chat that is due and waits for the next one. Exposed for tests. */
  async check(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.stopped || !this.plan.enabled) return;
    let projection = await this.engine.projection();
    let next = Number.POSITIVE_INFINITY;
    for (const { threadId } of projection.threads) {
      // The app can switch this off, or close, while the runtime answers.
      if (this.stopped || !this.plan.enabled) return;
      const thread = projection.threads.find((entry) => entry.threadId === threadId);
      const due = thread && idleCompactDue(projection, thread, this.minAwayMs);
      if (!due || this.asked.get(threadId) === due.usageId) continue;
      if (this.plan.skip.has(threadId) && !(due.askedAt > this.plan.skipAt)) continue;
      const now = this.now();
      if (now > due.expiresAt - MIN_LEFT_MS) continue;
      if (due.at > now) {
        next = Math.min(next, due.at);
        continue;
      }
      // Asked only of a chat whose time has come: it reads every agent, and this runs each time any turn ends.
      if (blocked(projection, threadId)) {
        next = Math.min(next, now + RETRY_MS);
        continue;
      }
      this.asked.set(threadId, due.usageId);
      await this.compact(thread, due.usageId);
      // Compacting one chat takes time, so the next is judged on what is true by then.
      projection = await this.engine.projection();
    }
    // A check that started meanwhile set its own timer.
    if (this.stopped || !this.plan.enabled || !Number.isFinite(next)) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(
      () => void this.check().catch(() => undefined),
      Math.min(Math.max(next - this.now(), 1_000), MAX_WAIT_MS),
    );
    this.timer.unref?.();
  }

  private observe(envelope: RuntimeEventEnvelope): void {
    const { event } = envelope;
    if (event.type === "thread.status.changed" && event.status === "idle") void this.check().catch(() => undefined);
  }

  private async compact(thread: ThreadProjection, usageId: string): Promise<void> {
    const id = stableId(`idle-compact:${usageId}`);
    try {
      await this.engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(id),
        command: {
          type: "thread.queue",
          queueId: id,
          threadId: thread.threadId,
          text: thread.capabilities.compactionInstructions
            ? `${COMPACT_COMMAND} ${DEFAULT_COMPACT_FOCUS}`
            : COMPACT_COMMAND,
          ifIdleSince: usageId,
        },
      });
    } catch {
      // The chat may be gone. Otherwise the next message compacts it first, as the chip beside Send says.
    }
  }
}

/** Something in an idle chat still runs or waits, which can end without the chat itself changing status. */
function blocked(projection: RuntimeProjection, threadId: string): boolean {
  return (
    !!projection.queuedMessages?.some((entry) => entry.threadId === threadId) ||
    !!projection.requests?.some((entry) => entry.threadId === threadId) ||
    agentsBusy(projection, threadId)
  );
}

/** When an idle chat should compact, or undefined when it should be left as it is. */
function idleCompactDue(
  projection: RuntimeProjection,
  thread: ThreadProjection,
  minAwayMs: number,
): { at: number; expiresAt: number; usageId: string; askedAt: number } | undefined {
  const { threadId } = thread;
  if (thread.status !== "idle" || thread.capabilities.compaction !== "native") return undefined;
  // Only chats the person talks to: a sub-agent's or a buddy's is rarely opened again.
  if (thread.startedBy || thread.joins || thread.forkOf || thread.unattended || thread.forBuddy) return undefined;
  if (thread.move || thread.usageLimit || thread.stopRequested) return undefined;
  const record = projection.usage?.findLast((entry) => entry.threadId === threadId);
  const expiresAt = record?.usage.promptCacheExpiresAt;
  const reportedAt = Date.parse(record?.recordedAt ?? "");
  if (!record || !expiresAt || Number.isNaN(reportedAt)) return undefined;
  if ((record.usage.contextTokens ?? 0) < LONG_CHAT_MIN_TOKENS) return undefined;
  if (conversationHeadThread(projection.threads, threadId) !== thread) return undefined;
  const lastAsk = projection.messages?.findLast(
    (message) => message.threadId === threadId && (message.role === "user" || message.role === "agent"),
  );
  if (!lastAsk || isCompactionRequest(lastAsk)) return undefined;
  return {
    at: Math.max(expiresAt - LEAD_MS, reportedAt + minAwayMs),
    expiresAt,
    usageId: record.usageId,
    askedAt: Date.parse(lastAsk.createdAt ?? ""),
  };
}

/**
 * Whether an agent this chat started, or one of theirs, is still at work. It reports back when it is done, and that
 * starts the chat's next turn.
 */
function agentsBusy(projection: RuntimeProjection, threadId: string): boolean {
  const headOf = (id: string): string => conversationHeadThread(projection.threads, id)?.threadId ?? id;
  const started = [
    ...projection.threads.map((entry) => ({
      id: headOf(entry.threadId),
      startedBy: entry.startedBy,
      busy: BUSY.has(entry.status),
    })),
    ...projection.terminals.map((entry) => ({
      id: entry.terminalId as string,
      startedBy: entry.startedBy,
      busy: entry.status === "starting" || (entry.status === "running" && entry.activity === "working"),
    })),
  ];
  const tree = new Set<string>([threadId]);
  // A set walks what is added to it on the way, so this reaches every level.
  for (const id of tree) {
    for (const entry of started) if (entry.startedBy && headOf(entry.startedBy) === id) tree.add(entry.id);
  }
  return (
    started.some((entry) => entry.busy && tree.has(entry.id)) ||
    !!projection.activities?.some(
      (step) => step.subAgent && step.status === "running" && tree.has(headOf(step.threadId)),
    )
  );
}
