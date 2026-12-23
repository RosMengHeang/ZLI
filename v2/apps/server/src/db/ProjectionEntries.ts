import type { RuntimeProjection } from "@zli-v2/contracts";

import type { Database } from "./Database.js";
import { type StepRange, type StoredStep, toRanges } from "./ParkedSteps.js";
import { packJson, type StoredJson, unpackJson } from "./storedJson.js";

/**
 * The per-thread lists that make up most of the projection. Each entry is its own row, so a snapshot
 * writes only the entries that changed since the last one instead of the whole projection.
 */
const LISTS = {
  messages: (entry: { messageId: string }) => entry.messageId,
  activities: (entry: { activityId: string }) => entry.activityId,
  usage: (entry: { usageId: string }) => entry.usageId,
  checkpoints: (entry: { checkpointId: string }) => entry.checkpointId,
} as const;

type ListName = keyof typeof LISTS;
const LIST_NAMES = Object.keys(LISTS) as ListName[];

/** Names the lists a stored snapshot left to the entry rows. Removed again when the snapshot is read. */
const ENTRY_LISTS_KEY = "storedEntryLists";

type Dropped = { entry: object; ordinal: number };
/** A list as last saved: its entries in order, and the ordinal each is stored under. */
type ListState = { entries: readonly object[]; ordinals: Map<string, number>; nextOrdinal: number };
type Write = { list: ListName; id: string; entry: object; ordinal: number };
type Staged = {
  list: ListName;
  state: ListState;
  entries: readonly object[];
  writes: Write[];
  deletes: string[];
  renumber: boolean;
};

/**
 * Keeps the projection's per-thread lists as rows of `projection_entries`. The projector never changes a list
 * or an entry in place, so a list that is the one last saved is skipped whole, and in a changed list every entry
 * whose object is the one last saved is skipped.
 *
 * `ordinal` keeps each list's order. An entry replaced where it stands keeps its ordinal; one that is new, or
 * that moved, is numbered after every saved one.
 */
export class ProjectionEntries {
  readonly #lists = new Map<ListName, ListState>();
  #staged: Staged[] = [];

  constructor(private readonly database: Database) {}

  /**
   * Fills the lists a stored snapshot left to the entry rows, and remembers them as saved. A snapshot
   * written before entries were stored keeps its lists inline; they are written as rows on the next save.
   * Steps in `parked`, in ascending order, are left on disk.
   */
  load(stored: RuntimeProjection, parked: readonly StepRange[] = []): RuntimeProjection {
    this.#lists.clear();
    this.#staged = [];
    const record = stored as RuntimeProjection & { [ENTRY_LISTS_KEY]?: unknown };
    const names = Array.isArray(record[ENTRY_LISTS_KEY])
      ? (record[ENTRY_LISTS_KEY] as unknown[]).filter((name): name is ListName => LIST_NAMES.includes(name as ListName))
      : [];
    const { [ENTRY_LISTS_KEY]: _marker, ...projection } = record;
    const filled: Record<string, unknown> = { ...projection };
    const read = this.database.raw.prepare(
      "SELECT entry_id, ordinal, entry_json FROM projection_entries WHERE list = ? AND ordinal BETWEEN ? AND ? ORDER BY ordinal ASC",
    );
    for (const name of names) {
      const entries: object[] = [];
      const state: ListState = { entries, ordinals: new Map(), nextOrdinal: 0 };
      for (const [first, last] of name === "activities" ? gaps(parked) : gaps([])) {
        // One row at a time: all of them at once would hold the stored and the parsed history together.
        const rows = read.iterate(name, first, last) as Iterable<{
          entry_id: string;
          ordinal: number;
          entry_json: StoredJson;
        }>;
        for (const row of rows) {
          const entry = JSON.parse(unpackJson(row.entry_json)) as object;
          entries.push(entry);
          state.ordinals.set(row.entry_id, row.ordinal);
        }
      }
      state.nextOrdinal = this.#afterLast(name);
      // The archive may hold newer numbers than any kept message, as when ZLI closed while a chat was arriving.
      if (name === "messages") state.nextOrdinal = Math.max(state.nextOrdinal, this.#archivedAfter());
      this.#lists.set(name, state);
      filled[name] = entries;
    }
    return filled as RuntimeProjection;
  }

  /**
   * Writes the entries that changed and returns the rest of the projection to store as JSON. Runs inside the
   * caller's transaction; `commit` or `discard` follows once it ends.
   */
  save(projection: RuntimeProjection): Record<string, unknown> {
    const rest: Record<string, unknown> = { ...projection };
    const stored: ListName[] = [];
    for (const name of LIST_NAMES) {
      const entries = projection[name] as readonly object[] | undefined;
      if (entries === undefined) {
        this.#stageClear(name);
        continue;
      }
      const dropped = name === "messages" ? (removed: Dropped[]) => this.#archive(projection, removed) : undefined;
      if (!this.#stageList(name, entries, dropped)) continue;
      delete rest[name];
      stored.push(name);
    }
    rest[ENTRY_LISTS_KEY] = stored;
    return rest;
  }

  /** The transaction committed: what was written is now the saved state. */
  commit(): void {
    for (const staged of this.#staged) {
      if (staged.renumber) staged.state.ordinals.clear();
      for (const id of staged.deletes) staged.state.ordinals.delete(id);
      for (const write of staged.writes) {
        staged.state.ordinals.set(write.id, write.ordinal);
        staged.state.nextOrdinal = Math.max(staged.state.nextOrdinal, write.ordinal + 1);
      }
      staged.state.entries = staged.entries;
      this.#lists.set(staged.list, staged.state);
    }
    this.#staged = [];
  }

  /** The transaction rolled back, so the rows are as they were. */
  discard(): void {
    this.#staged = [];
  }

  /**
   * Moves messages that left the list to `message_archive` while their chat still exists: the projection
   * keeps only each chat's newest messages. A deleted chat's messages, and its archive, are dropped.
   */
  #archive(projection: RuntimeProjection, removed: readonly Dropped[]): void {
    if (removed.length === 0) return;
    const threads = new Set<string>(projection.threads.map((thread) => thread.threadId));
    const gone = new Set<string>();
    const kept: Dropped[] = [];
    for (const saved of removed) {
      const { threadId } = saved.entry as { threadId: string };
      if (threads.has(threadId)) kept.push(saved);
      else gone.add(threadId);
    }
    this.#insertArchived(kept);
    for (const threadId of gone) {
      this.database.execute("DELETE FROM message_archive WHERE thread_id = ?", [threadId]);
      this.database.execute("DELETE FROM message_history_gaps WHERE thread_id = ?", [threadId]);
    }
  }

  #insertArchived(messages: readonly Dropped[]): void {
    const insert = this.database.raw.prepare(
      "INSERT INTO message_archive (thread_id, message_id, ordinal, message_json) VALUES (?, ?, ?, ?) ON CONFLICT(thread_id, message_id) DO UPDATE SET ordinal = excluded.ordinal, message_json = excluded.message_json",
    );
    for (const { entry, ordinal } of messages) {
      const { threadId, messageId } = entry as { threadId: string; messageId: string };
      insert.run(threadId, messageId, ordinal, packJson(JSON.stringify(entry)));
    }
  }

  /** Returns false, leaving the list inline in the snapshot, when its entries do not have distinct ids. */
  #stageList(name: ListName, entries: readonly object[], dropped?: (removed: Dropped[]) => void): boolean {
    const state = this.#lists.get(name);
    if (state?.entries === entries) return true;
    const idOf = LISTS[name] as (entry: object) => string;
    if (!state) return this.#stageAll(name, entries, idOf);

    // Entries keep their order, so one pass over both lists finds what was replaced, dropped, and added.
    const writes: Write[] = [];
    const gone = new Map<string, Dropped>();
    let at = 0;
    let kept = 0;
    for (; kept < entries.length; kept += 1) {
      const entry = entries[kept] as object;
      if (state.entries[at] === entry) {
        at += 1;
        continue;
      }
      const id = idOf(entry);
      for (; at < state.entries.length; at += 1) {
        const saved = state.entries[at] as object;
        const savedId = idOf(saved);
        if (savedId === id) break;
        gone.set(savedId, { entry: saved, ordinal: state.ordinals.get(savedId) as number });
      }
      if (at === state.entries.length) break;
      if (state.entries[at] !== entry)
        writes.push({ list: name, id, entry, ordinal: state.ordinals.get(id) as number });
      at += 1;
    }
    for (; at < state.entries.length; at += 1) {
      const saved = state.entries[at] as object;
      const id = idOf(saved);
      gone.set(id, { entry: saved, ordinal: state.ordinals.get(id) as number });
    }
    const added = new Set<string>();
    let ordinal = state.nextOrdinal;
    for (const entry of entries.slice(kept)) {
      const id = idOf(entry);
      if (added.has(id) || (state.ordinals.has(id) && !gone.has(id))) {
        this.#stageClear(name);
        return false;
      }
      added.add(id);
      writes.push({ list: name, id, entry, ordinal });
      ordinal += 1;
    }
    for (const id of added) gone.delete(id);

    dropped?.([...gone.values()]);
    const remove = this.database.raw.prepare("DELETE FROM projection_entries WHERE list = ? AND entry_id = ?");
    for (const id of gone.keys()) remove.run(name, id);
    this.#insert(writes);
    this.#staged.push({ list: name, state, entries, writes, deletes: [...gone.keys()], renumber: false });
    return true;
  }

  /** Writes a whole list, replacing rows this engine did not load, such as ones left by an older snapshot. */
  #stageAll(name: ListName, entries: readonly object[], idOf: (entry: object) => string): boolean {
    const ids = entries.map(idOf);
    if (new Set(ids).size !== ids.length) {
      this.#stageClear(name);
      return false;
    }
    this.database.execute("DELETE FROM projection_entries WHERE list = ?", [name]);
    // Numbered after every archived message, so the order across both holds.
    const base = name === "messages" ? this.#archivedAfter() : 0;
    const writes = entries.map((entry, index) => ({
      list: name,
      id: ids[index] as string,
      entry,
      ordinal: base + index,
    }));
    this.#insert(writes);
    const state: ListState = { entries: [], ordinals: new Map(), nextOrdinal: 0 };
    this.#staged.push({ list: name, state, entries, writes, deletes: [], renumber: true });
    return true;
  }

  /**
   * Adds messages of chats that are not here yet to the archive, oldest first. Their numbers come after every
   * stored message, and what is saved next comes after them. Runs inside the caller's transaction.
   */
  archive(messages: readonly { threadId: string; messageId: string }[]): void {
    // With no saved list, the next save writes a whole one, numbered after the archive.
    const state = this.#lists.get("messages");
    const base = Math.max(state?.nextOrdinal ?? 0, this.#archivedAfter());
    this.#insertArchived(messages.map((entry, index) => ({ entry, ordinal: base + index })));
    // Numbers may be skipped, so a rolled back transaction needs nothing undone here.
    if (state) state.nextOrdinal = base + messages.length;
  }

  /** The ordinal after the newest archived message, or 0 with none. */
  #archivedAfter(): number {
    const row = this.database.raw.prepare("SELECT MAX(ordinal) AS last FROM message_archive").get() as
      | { last: number | null }
      | undefined;
    return row?.last == null ? 0 : row.last + 1;
  }

  #afterLast(name: ListName): number {
    const row = this.database.raw
      .prepare("SELECT MAX(ordinal) AS last FROM projection_entries WHERE list = ?")
      .get(name) as { last: number | null };
    return row.last === null ? 0 : row.last + 1;
  }

  /** Whether the projection's steps are the ones last saved, so their rows can stand in for them. */
  stepsSaved(projection: RuntimeProjection): boolean {
    return projection.activities !== undefined && this.#lists.get("activities")?.entries === projection.activities;
  }

  /** Where the saved steps of these chats are stored. */
  stepRanges(threadIds: ReadonlySet<string>): Map<string, StepRange[]> {
    const state = this.#lists.get("activities");
    const ordinals = new Map<string, number[]>();
    for (const entry of (state?.entries ?? []) as ReadonlyArray<{ threadId: string; activityId: string }>) {
      if (!threadIds.has(entry.threadId)) continue;
      const list = ordinals.get(entry.threadId) ?? [];
      list.push(state?.ordinals.get(entry.activityId) as number);
      ordinals.set(entry.threadId, list);
    }
    return new Map([...ordinals].map(([id, list]) => [id, toRanges(list.sort((left, right) => left - right))]));
  }

  /** Drops these chats' saved steps from memory and leaves their rows. Returns the projection without them. */
  forgetSteps(projection: RuntimeProjection, threadIds: ReadonlySet<string>): RuntimeProjection {
    const state = this.#lists.get("activities");
    if (!state) return projection;
    const kept: object[] = [];
    for (const entry of state.entries as ReadonlyArray<{ threadId: string; activityId: string }>) {
      if (threadIds.has(entry.threadId)) state.ordinals.delete(entry.activityId);
      else kept.push(entry);
    }
    state.entries = kept;
    return { ...projection, activities: kept } as RuntimeProjection;
  }

  /** Puts steps read back from their rows where they stood, both as saved and in the projection. */
  restoreSteps(projection: RuntimeProjection, steps: readonly StoredStep[]): RuntimeProjection {
    const state = this.#lists.get("activities");
    if (!state || steps.length === 0) return projection;
    const saved = state.entries === projection.activities;
    const back = steps.map((step) => {
      state.ordinals.set(step.id, step.ordinal);
      return { ordinal: step.ordinal, entry: JSON.parse(step.json) as { activityId: string } };
    });
    back.sort((left, right) => left.ordinal - right.ordinal);
    const merge = (entries: readonly object[]) => {
      const merged: object[] = [];
      let at = 0;
      for (const entry of entries) {
        // A step not saved yet has no ordinal: it is newer than every saved one.
        const ordinal = state.ordinals.get((entry as { activityId: string }).activityId) ?? Number.POSITIVE_INFINITY;
        for (; at < back.length && (back[at] as (typeof back)[number]).ordinal < ordinal; at += 1)
          merged.push((back[at] as (typeof back)[number]).entry);
        merged.push(entry);
      }
      for (; at < back.length; at += 1) merged.push((back[at] as (typeof back)[number]).entry);
      return merged;
    };
    state.entries = merge(state.entries);
    const activities = saved ? state.entries : merge(projection.activities ?? []);
    return { ...projection, activities } as RuntimeProjection;
  }

  /** The ordinal each kept message is stored under, for reading the whole conversation back in order. */
  messageOrdinal(messageId: string): number | undefined {
    return this.#lists.get("messages")?.ordinals.get(messageId);
  }

  #stageClear(name: ListName): void {
    const state = this.#lists.get(name);
    if (state && state.ordinals.size === 0) return;
    if (state) {
      // Only the rows this list wrote: a parked chat's steps are rows of the same list.
      for (const id of state.ordinals.keys())
        this.database.execute("DELETE FROM projection_entries WHERE list = ? AND entry_id = ?", [name, id]);
    } else this.database.execute("DELETE FROM projection_entries WHERE list = ?", [name]);
    this.#staged.push({
      list: name,
      state: state ?? { entries: [], ordinals: new Map(), nextOrdinal: 0 },
      entries: [],
      writes: [],
      deletes: [],
      renumber: true,
    });
  }

  #insert(writes: readonly Write[]): void {
    if (writes.length === 0) return;
    const upsert = this.database.raw.prepare(
      "INSERT INTO projection_entries (list, entry_id, ordinal, entry_json) VALUES (?, ?, ?, ?) ON CONFLICT(list, entry_id) DO UPDATE SET ordinal = excluded.ordinal, entry_json = excluded.entry_json",
    );
    for (const write of writes) upsert.run(write.list, write.id, write.ordinal, packJson(JSON.stringify(write.entry)));
  }
}

/** The ordinals between the given ranges, before the first and after the last. */
function gaps(ranges: readonly StepRange[]): StepRange[] {
  const between: StepRange[] = [];
  let from = Number.MIN_SAFE_INTEGER;
  for (const [first, last] of ranges) {
    if (first > from) between.push([from, first - 1]);
    from = last + 1;
  }
  between.push([from, Number.MAX_SAFE_INTEGER]);
  return between;
}
