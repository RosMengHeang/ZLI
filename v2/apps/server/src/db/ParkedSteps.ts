import type { Database } from "./Database.js";
import { packJson, type StoredJson, unpackJson } from "./storedJson.js";

/** First and last ordinal of steps stored next to each other. */
export type StepRange = [first: number, last: number];

export type StoredStep = { id: string; ordinal: number; json: string };

/**
 * The chats whose tool steps are left on disk instead of being held in memory. Their steps stay rows of
 * `projection_entries`, where every version reads them; `parked_steps` names which rows are whose and keeps a copy of
 * them as one value, since nothing changes them while they are parked.
 *
 * A version without parking keeps `projection_entries` up to date and knows nothing of this table, so the table
 * counts only while `parked_steps_state` holds the same revision as the stored snapshot. Otherwise it is
 * ignored, every step is loaded as before, and the next save empties it.
 */
export class ParkedSteps {
  readonly #parked = new Map<string, StepRange[]>();
  /** Chats back in memory whose row the next save removes. Until then the row is still right about the disk. */
  readonly #released = new Set<string>();
  #stale = true;

  constructor(private readonly database: Database) {}

  /** Takes up the stored table when it matches the snapshot being loaded. */
  load(revision: number): void {
    this.reset();
    const state = this.database.raw.prepare("SELECT revision FROM parked_steps_state WHERE state_id = 1").get() as
      | { revision: number }
      | undefined;
    if (state?.revision !== revision) return;
    this.#stale = false;
    const rows = this.database.raw.prepare("SELECT thread_id, ranges_json FROM parked_steps").all() as Array<{
      thread_id: string;
      ranges_json: string;
    }>;
    for (const row of rows) this.#parked.set(row.thread_id, JSON.parse(row.ranges_json) as StepRange[]);
  }

  /** Forgets every parked chat, for a projection built with all steps in memory. */
  reset(): void {
    this.#parked.clear();
    this.#released.clear();
    this.#stale = true;
  }

  has(threadId: string): boolean {
    return this.#parked.has(threadId);
  }

  /** Every parked row, in order, so loading can read only what lies between. */
  ranges(): StepRange[] {
    return [...this.#parked.values()].flat().sort((left, right) => left[0] - right[0]);
  }

  /** One parked chat's steps in the order they happened. */
  read(threadId: string): StoredStep[] {
    return (this.#parked.get(threadId) ?? []).flatMap((range) => this.#rows(range));
  }

  /** One parked chat's steps in the order they happened, as JSON without the brackets of a list. */
  json(threadId: string): string {
    const row = this.database.prepare("SELECT steps_json FROM parked_steps WHERE thread_id = ?").get(threadId) as {
      steps_json: StoredJson;
    };
    return unpackJson(row.steps_json);
  }

  /** Records chats whose saved steps leave memory. Runs in the caller's transaction; `parked` follows once it commits. */
  storeParked(revision: number, threads: ReadonlyMap<string, StepRange[]>): void {
    if (this.#stale) this.database.execute("DELETE FROM parked_steps");
    // Not `execute`: a kept statement would hold on to the last chat's steps.
    const insert = this.database.raw.prepare(
      "INSERT OR REPLACE INTO parked_steps (thread_id, ranges_json, steps_json) VALUES (?, ?, ?)",
    );
    for (const [threadId, ranges] of threads) {
      const steps = ranges.flatMap((range) => this.#rows(range)).map((step) => step.json);
      insert.run(threadId, JSON.stringify(ranges), packJson(steps.join(",")));
    }
    this.#storeRevision(revision);
  }

  parked(threads: ReadonlyMap<string, StepRange[]>): void {
    this.#stale = false;
    for (const [threadId, ranges] of threads) {
      this.#parked.set(threadId, ranges);
      this.#released.delete(threadId);
    }
  }

  /** The chat's steps are back in memory; its row goes with the next save. */
  release(threadId: string): void {
    if (this.#parked.delete(threadId)) this.#released.add(threadId);
  }

  /**
   * Brings the table in step with the snapshot saved in the same transaction. A parked chat that was deleted
   * takes its steps with it. `commit` follows once the transaction ends well.
   */
  save(revision: number, threads: ReadonlySet<string>): void {
    if (this.#stale) this.database.execute("DELETE FROM parked_steps");
    for (const threadId of this.#released)
      this.database.execute("DELETE FROM parked_steps WHERE thread_id = ?", [threadId]);
    for (const [threadId, ranges] of this.#parked) {
      if (threads.has(threadId)) continue;
      for (const [first, last] of ranges)
        this.database.execute("DELETE FROM projection_entries WHERE list = 'activities' AND ordinal BETWEEN ? AND ?", [
          first,
          last,
        ]);
      this.database.execute("DELETE FROM parked_steps WHERE thread_id = ?", [threadId]);
    }
    this.#storeRevision(revision);
  }

  commit(threads: ReadonlySet<string>): void {
    this.#stale = false;
    this.#released.clear();
    for (const threadId of this.#parked.keys()) if (!threads.has(threadId)) this.#parked.delete(threadId);
  }

  #storeRevision(revision: number): void {
    this.database.execute(
      "INSERT INTO parked_steps_state (state_id, revision) VALUES (1, ?) ON CONFLICT(state_id) DO UPDATE SET revision = excluded.revision",
      [revision],
    );
  }

  #rows([first, last]: StepRange): StoredStep[] {
    const rows = this.database
      .prepare(
        "SELECT entry_id, ordinal, entry_json FROM projection_entries WHERE list = 'activities' AND ordinal BETWEEN ? AND ? ORDER BY ordinal ASC",
      )
      .all(first, last) as Array<{ entry_id: string; ordinal: number; entry_json: StoredJson }>;
    return rows.map((row) => ({ id: row.entry_id, ordinal: row.ordinal, json: unpackJson(row.entry_json) }));
  }
}

/** Ascending ordinals as ranges of neighbors. */
export function toRanges(ordinals: readonly number[]): StepRange[] {
  const ranges: StepRange[] = [];
  for (const ordinal of ordinals) {
    const last = ranges.at(-1);
    if (last && last[1] === ordinal - 1) last[1] = ordinal;
    else ranges.push([ordinal, ordinal]);
  }
  return ranges;
}
