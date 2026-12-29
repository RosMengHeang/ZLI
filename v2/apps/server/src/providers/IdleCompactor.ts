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
  private plan: { enabled: boolean; skip: ReadonlySet<string> } = { enabled: false, skip: new Set() };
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
    this.plan = { enabled: plan.enabled, skip: new Set(plan.skip) };
    void this.check().catch(() => undefined);
  }

  /** Compacts every chat that is due and waits for the next one. Exposed for tests. */
  async check(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.stopped || !this.plan.enabled) return;
    const projection = await this.engine.projection();
    const now = this.now();
    let next = Number.POSITIVE_INFINITY;
    for (const thread of projection.threads) {
      if (this.plan.skip.has(thread.threadId)) continue;
      const due = idleCompactDue(projection, thread, this.minAwayMs);
      if (!due || this.asked.get(thread.threadId) === due.usageId || now > due.expiresAt - MIN_LEFT_MS) continue;
      if (due.at > now) {
        next = Math.min(next, due.at);
        continue;
      }
      this.asked.set(thread.threadId, due.usageId);
      await this.compact(thread, due.usageId);
    }
    // A check that started meanwhile set its own timer.
    if (this.stopped || !Number.isFinite(next)) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(
      () => void this.check().catch(() => undefined),
      Math.min(Math.max(next - now, 1_000), MAX_WAIT_MS),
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
        },
      });
    } catch {
      // The chat may be gone. Otherwise the next message compacts it first, as the chip beside Send says.
    }
  }
}

/** When an idle chat should compact, or undefined when it should be left as it is. */
function idleCompactDue(
  projection: RuntimeProjection,
  thread: ThreadProjection,
  minAwayMs: number,
): { at: number; expiresAt: number; usageId: string } | undefined {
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
  if (projection.queuedMessages?.some((entry) => entry.threadId === threadId)) return undefined;
  if (projection.requests?.some((entry) => entry.threadId === threadId)) return undefined;
  if (projection.activities?.some((step) => step.threadId === threadId && step.subAgent && step.status === "running"))
    return undefined;
  const lastAsk = projection.messages?.findLast(
    (message) => message.threadId === threadId && (message.role === "user" || message.role === "agent"),
  );
  if (!lastAsk || isCompactionRequest(lastAsk)) return undefined;
  return { at: Math.max(expiresAt - LEAD_MS, reportedAt + minAwayMs), expiresAt, usageId: record.usageId };
}
