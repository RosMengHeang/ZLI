import {
  MAX_MESSAGES_PER_THREAD,
  type RuntimeProjection,
  type ThreadHistoryResult,
  type ThreadMessageProjection,
} from "@zli-v2/contracts";

import type { Database } from "../db/Database.js";
import { packJson, type StoredJson, unpackJson } from "../db/storedJson.js";

export type HistoryRequest = {
  threadIds: readonly string[];
  before?: string | undefined;
  limit?: number | undefined;
  window?: boolean | undefined;
};

/** Event log rows read per step while rebuilding a chat's older messages, with a yield between steps. */
const RECOVER_BATCH_ROWS = 2_000;
const MESSAGE_EVENT_TYPES = ["thread.message.appended", "thread.a2a.delivered"] as const;

type Logger = (message: string, detail: Record<string, unknown>) => void;

/**
 * A chat's messages beyond what the projection keeps. The newest messages of each chat live in the projection;
 * older ones are rows of `message_archive`, read back here a page at a time, oldest first.
 */
export class MessageHistory {
  readonly #recovering = new Map<string, Promise<void>>();

  constructor(
    private readonly database: Database,
    /** Where a kept message sits in the stored message list, the same order archived messages use. */
    private readonly ordinalOf: (messageId: string) => number | undefined,
    private readonly log: Logger = () => undefined,
  ) {}

  /**
   * Chats already at the kept count when the archive table was created may have dropped messages before it
   * existed. They are listed so a read past their oldest message first looks for those in the event log.
   */
  noteGaps(projection: RuntimeProjection): void {
    const counts = new Map<string, number>();
    for (const message of projection.messages ?? [])
      counts.set(message.threadId, (counts.get(message.threadId) ?? 0) + 1);
    const insert = this.database.raw.prepare(
      "INSERT OR IGNORE INTO message_history_gaps (thread_id, state) VALUES (?, 'unknown')",
    );
    for (const [threadId, count] of counts) if (count >= MAX_MESSAGES_PER_THREAD) insert.run(threadId);
  }

  read(projection: RuntimeProjection, request: HistoryRequest): ThreadHistoryResult {
    const ids = [...new Set(request.threadIds)];
    const marks = ids.map(() => "?").join(", ");
    const before = request.before === undefined ? undefined : this.#ordinal(request.before, ids, marks);
    const limit = request.limit;
    const rows = this.database.raw
      .prepare(
        `SELECT ordinal, message_json FROM message_archive WHERE thread_id IN (${marks})${before === undefined ? "" : " AND ordinal < ?"} ORDER BY ordinal DESC${limit === undefined ? "" : " LIMIT ?"}`,
      )
      .all(...ids, ...(before === undefined ? [] : [before]), ...(limit === undefined ? [] : [limit + 1])) as Array<{
      ordinal: number;
      message_json: StoredJson;
    }>;
    const more = limit !== undefined && rows.length > limit;
    const page = (more ? rows.slice(0, limit) : rows).reverse();
    const archived = page.map((row) => ({
      ordinal: row.ordinal,
      message: JSON.parse(unpackJson(row.message_json)) as ThreadMessageProjection,
    }));
    let messages = archived.map((entry) => entry.message);
    if (request.window) {
      const wanted = new Set(ids);
      const seen = new Set(messages.map((message) => message.messageId));
      const kept = (projection.messages ?? []).flatMap((message, index) =>
        wanted.has(message.threadId) && !seen.has(message.messageId)
          ? [{ ordinal: this.ordinalOf(message.messageId) ?? Number.MAX_SAFE_INTEGER, index, message }]
          : [],
      );
      // Ordinals order both lists the way the conversation went; a message not yet stored is the newest.
      messages = [...archived.map((entry, index) => ({ ...entry, index: -archived.length + index })), ...kept]
        .sort((left, right) => left.ordinal - right.ordinal || left.index - right.index)
        .map((entry) => entry.message);
    }
    const lost =
      !more &&
      (
        this.database.raw
          .prepare(`SELECT COUNT(*) AS n FROM message_history_gaps WHERE state = 'lost' AND thread_id IN (${marks})`)
          .get(...ids) as { n: number }
      ).n > 0;
    return { messages, more, lost };
  }

  /**
   * For a chat that may have dropped messages before the archive existed, rebuilds them from the event log
   * once. Whatever the log no longer holds is marked lost, so the chat can say so instead of looking complete.
   */
  recover(threadId: string, projection: () => RuntimeProjection | undefined): Promise<void> {
    const gap = this.database.raw.prepare("SELECT state FROM message_history_gaps WHERE thread_id = ?").get(threadId) as
      | { state: string }
      | undefined;
    if (gap?.state !== "unknown") return Promise.resolve();
    const running = this.#recovering.get(threadId);
    if (running) return running;
    const work = this.#recover(threadId, projection).finally(() => this.#recovering.delete(threadId));
    this.#recovering.set(threadId, work);
    return work;
  }

  async #recover(threadId: string, projection: () => RuntimeProjection | undefined): Promise<void> {
    const started = Date.now();
    const said: Array<ThreadMessageProjection | undefined> = [];
    const at = new Map<string, number>();
    const read = this.database.raw.prepare(
      `SELECT sequence, event_type, event_json FROM events WHERE event_type IN (${MESSAGE_EVENT_TYPES.map(() => "?").join(", ")}) AND sequence > ? ORDER BY sequence ASC LIMIT ?`,
    );
    let after = 0;
    for (;;) {
      const rows = read.all(...MESSAGE_EVENT_TYPES, after, RECOVER_BATCH_ROWS) as Array<{
        sequence: number;
        event_type: string;
        event_json: StoredJson;
      }>;
      for (const row of rows) {
        const json = unpackJson(row.event_json);
        if (!json.includes(threadId)) continue;
        let message: ThreadMessageProjection | undefined;
        try {
          message = (JSON.parse(json) as { event?: { message?: ThreadMessageProjection } }).event?.message;
        } catch {
          continue;
        }
        if (!message || message.threadId !== threadId) continue;
        foldMessage(said, at, message, row.event_type === "thread.message.appended");
      }
      if (rows.length < RECOVER_BATCH_ROWS) break;
      after = (rows.at(-1) as { sequence: number }).sequence;
      await new Promise((resolve) => setImmediate(resolve));
    }

    // From here on nothing else runs, so the oldest stored message cannot move while the rest is written.
    const rebuilt = said.filter((message): message is ThreadMessageProjection => message !== undefined);
    const oldest = this.#oldestStored(threadId, projection());
    const index = oldest ? rebuilt.findIndex((message) => message.messageId === oldest.messageId) : -1;
    const firstEvent = (
      this.database.raw.prepare("SELECT MIN(sequence) AS first FROM events").get() as { first: number | null }
    ).first;
    const logTrimmed = firstEvent !== null && firstEvent > 1;
    const lost = index === -1 || logTrimmed;
    this.database.transaction(() => {
      if (oldest && index > 0) {
        const insert = this.database.raw.prepare(
          "INSERT OR IGNORE INTO message_archive (thread_id, message_id, ordinal, message_json) VALUES (?, ?, ?, ?)",
        );
        rebuilt.slice(0, index).forEach((message, position) => {
          insert.run(threadId, message.messageId, oldest.ordinal - index + position, packJson(JSON.stringify(message)));
        });
      }
      if (lost) this.database.execute("UPDATE message_history_gaps SET state = 'lost' WHERE thread_id = ?", [threadId]);
      else this.database.execute("DELETE FROM message_history_gaps WHERE thread_id = ?", [threadId]);
    });
    this.log("older messages rebuilt", {
      threadId,
      recovered: Math.max(0, index),
      lost,
      ms: Date.now() - started,
    });
  }

  /** The archived or kept message a page was asked to end before, as an ordinal. */
  #ordinal(messageId: string, ids: readonly string[], marks: string): number | undefined {
    const row = this.database.raw
      .prepare(`SELECT ordinal FROM message_archive WHERE message_id = ? AND thread_id IN (${marks})`)
      .get(messageId, ...ids) as { ordinal: number } | undefined;
    return row?.ordinal ?? this.ordinalOf(messageId);
  }

  #oldestStored(
    threadId: string,
    projection: RuntimeProjection | undefined,
  ): { messageId: string; ordinal: number } | undefined {
    const archived = this.database.raw
      .prepare("SELECT message_id, ordinal FROM message_archive WHERE thread_id = ? ORDER BY ordinal ASC LIMIT 1")
      .get(threadId) as { message_id: string; ordinal: number } | undefined;
    if (archived) return { messageId: archived.message_id, ordinal: archived.ordinal };
    const kept = projection?.messages?.find((message) => message.threadId === threadId);
    const ordinal = kept ? this.ordinalOf(kept.messageId) : undefined;
    return kept && ordinal !== undefined ? { messageId: kept.messageId, ordinal } : undefined;
  }
}

/**
 * One chat's messages folded the way the projection folds them (see appendThreadMessage), without its cap:
 * streamed text joins the turn's reply, and a message delivered again moves to the end.
 */
function foldMessage(
  said: Array<ThreadMessageProjection | undefined>,
  at: Map<string, number>,
  message: ThreadMessageProjection,
  appended: boolean,
): void {
  if (appended && message.role === "assistant" && message.turnId && !message.visual) {
    const lastIndex = said.length - 1;
    const last = said[lastIndex];
    if (last && last.role === "assistant" && last.turnId === message.turnId && !last.visual) {
      said[lastIndex] = { ...last, text: last.text + message.text };
      return;
    }
  }
  const earlier = at.get(message.messageId);
  if (earlier !== undefined) said[earlier] = undefined;
  at.set(message.messageId, said.length);
  said.push(message);
}
