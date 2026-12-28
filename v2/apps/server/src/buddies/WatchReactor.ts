import {
  CommandId,
  type ReportItem,
  type RuntimeCommand,
  type RuntimeEventEnvelope,
  type RuntimeProjection,
  reportText,
  WATCH,
} from "@zli-v2/contracts";

import type { Engine } from "../orchestration/Engine.js";
import { stableId } from "./stableId.js";
import { caseId, chatNames, findCases, reportItem } from "./watchEvents.js";

export type WatchReactorOptions = {
  now?: () => Date;
  /** How often the chats are looked over. */
  tickMs?: number;
  onError?: (error: unknown) => void;
};

/**
 * Looks after the person's chats for the Primary, with no model: when one finishes, fails, asks something or goes
 * quiet, the Primary's chat gets a report. What was reported is read back from the reports themselves, so a restart
 * neither loses an event nor tells it twice.
 */
export class WatchReactor {
  private readonly unsubscribe: () => void;
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly now: () => Date;
  private running: Promise<void> | undefined;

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
    const items = cases.slice(0, WATCH.items).map((found) => reportItem(state, found, name(found.threadId)));
    const more = cases.slice(WATCH.items).map(caseId);
    const key = `report:${stableId(cases.map(caseId).join())}`;
    await this.dispatch(
      {
        type: "buddy.report.post",
        buddyId: primary.buddyId,
        messageId: stableId(key),
        text: reportText(items, more.length),
        report: { items, ...(more.length > 0 ? { more } : {}) },
      },
      key,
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

  private async dispatch(command: RuntimeCommand, key: string): Promise<void> {
    try {
      await this.engine.dispatchPromise({ protocolVersion: 1, commandId: CommandId.parse(stableId(key)), command });
    } catch (error) {
      this.options.onError?.(error);
    }
  }
}

/** Every event a report already has, or counted as one that did not fit. */
function reported(state: RuntimeProjection): Set<string> {
  return new Set(
    (state.buddyMessages ?? []).flatMap(({ report }) =>
      report ? [...report.items.map((item) => item.itemId), ...(report.more ?? [])] : [],
    ),
  );
}
