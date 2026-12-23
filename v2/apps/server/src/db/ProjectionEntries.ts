import type { RuntimeProjection } from "@zli-v2/contracts";

import type { Database } from "./Database.js";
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

type Saved = { entry: object; ordinal: number };
type ListState = { saved: Map<string, Saved>; nextOrdinal: number };
type Write = { list: ListName; id: string; entry: object; ordinal: number };
type Staged = { list: ListName; state: ListState; writes: Write[]; deletes: string[]; renumber: boolean };

/**
 * Keeps the projection's per-thread lists as rows of `projection_entries`. The projector never changes an
 * entry in place, so an entry whose object is the one last saved is unchanged and is skipped.
 *
 * `ordinal` keeps each list's order. Entries are only ever appended or replaced where they stand; when a
 * list changed some other way, that list is written again from the start.
 */
export class ProjectionEntries {
  readonly #lists = new Map<ListName, ListState>();
  #staged: Staged[] = [];

  constructor(private readonly database: Database) {}

  /**
   * Fills the lists a stored snapshot left to the entry rows, and remembers them as saved. A snapshot
   * written before entries were stored keeps its lists inline; they are written as rows on the next save.
   */
  load(stored: RuntimeProjection): RuntimeProjection {
    this.#lists.clear();
    this.#staged = [];
    const record = stored as RuntimeProjection & { [ENTRY_LISTS_KEY]?: unknown };
    const names = Array.isArray(record[ENTRY_LISTS_KEY])
      ? (record[ENTRY_LISTS_KEY] as unknown[]).filter((name): name is ListName => LIST_NAMES.includes(name as ListName))
      : [];
    const { [ENTRY_LISTS_KEY]: _marker, ...projection } = record;
    const filled: Record<string, unknown> = { ...projection };
    const read = this.database.raw.prepare(
      "SELECT entry_id, ordinal, entry_json FROM projection_entries WHERE list = ? ORDER BY ordinal ASC",
    );
    for (const name of names) {
      const rows = read.all(name) as Array<{ entry_id: string; ordinal: number; entry_json: StoredJson }>;
      const state: ListState = { saved: new Map(), nextOrdinal: 0 };
      const entries: object[] = [];
      for (const row of rows) {
        const entry = JSON.parse(unpackJson(row.entry_json)) as object;
        entries.push(entry);
        state.saved.set(row.entry_id, { entry, ordinal: row.ordinal });
        state.nextOrdinal = row.ordinal + 1;
      }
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
      const dropped = name === "messages" ? (removed: Saved[]) => this.#archive(projection, removed) : undefined;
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
      if (staged.renumber) staged.state.saved.clear();
      for (const id of staged.deletes) staged.state.saved.delete(id);
      for (const write of staged.writes) {
        staged.state.saved.set(write.id, { entry: write.entry, ordinal: write.ordinal });
        staged.state.nextOrdinal = Math.max(staged.state.nextOrdinal, write.ordinal + 1);
      }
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
  #archive(projection: RuntimeProjection, removed: readonly Saved[]): void {
    if (removed.length === 0) return;
    const threads = new Set<string>(projection.threads.map((thread) => thread.threadId));
    const gone = new Set<string>();
    const kept: Saved[] = [];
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

  #insertArchived(messages: readonly Saved[]): void {
    const insert = this.database.raw.prepare(
      "INSERT INTO message_archive (thread_id, message_id, ordinal, message_json) VALUES (?, ?, ?, ?) ON CONFLICT(thread_id, message_id) DO UPDATE SET ordinal = excluded.ordinal, message_json = excluded.message_json",
    );
    for (const { entry, ordinal } of messages) {
      const { threadId, messageId } = entry as { threadId: string; messageId: string };
      insert.run(threadId, messageId, ordinal, packJson(JSON.stringify(entry)));
    }
  }

  /** Returns false, leaving the list inline in the snapshot, when its entries do not have distinct ids. */
  #stageList(name: ListName, entries: readonly object[], dropped?: (removed: Saved[]) => void): boolean {
    const idOf = LISTS[name] as (entry: object) => string;
    const ids = entries.map(idOf);
    const present = new Set(ids);
    if (present.size !== ids.length) {
      this.#stageClear(name);
      return false;
    }
    const known = this.#lists.get(name);
    const state = known ?? { saved: new Map<string, Saved>(), nextOrdinal: 0 };

    // Entries from `suffix` on are new or replaced at the end, and are numbered after every saved one.
    let suffix = entries.length;
    while (suffix > 0 && state.saved.get(ids[suffix - 1] as string)?.entry !== entries[suffix - 1]) suffix -= 1;

    const writes: Write[] = [];
    let next = state.nextOrdinal;
    let last = -1;
    // Rows this engine did not load, such as ones left by an older snapshot, are replaced as a whole.
    let inOrder = known !== undefined;
    for (let index = 0; inOrder && index < entries.length; index += 1) {
      const id = ids[index] as string;
      const entry = entries[index] as object;
      const saved = state.saved.get(id);
      const ordinal = index >= suffix ? next++ : saved?.ordinal;
      if (ordinal === undefined || ordinal <= last) {
        inOrder = false;
        break;
      }
      last = ordinal;
      if (saved?.entry !== entry || saved.ordinal !== ordinal) writes.push({ list: name, id, entry, ordinal });
    }

    if (!inOrder) {
      dropped?.([...state.saved].flatMap(([id, saved]) => (present.has(id) ? [] : [saved])));
      this.database.execute("DELETE FROM projection_entries WHERE list = ?", [name]);
      // Numbered after every earlier one, archived messages included, so the order across both holds.
      const base = name === "messages" ? Math.max(state.nextOrdinal, this.#archivedAfter()) : 0;
      const all = entries.map((entry, index) => ({
        list: name,
        id: ids[index] as string,
        entry,
        ordinal: base + index,
      }));
      this.#insert(all);
      this.#staged.push({ list: name, state, writes: all, deletes: [], renumber: true });
      return true;
    }

    const deletes = [...state.saved.keys()].filter((id) => !present.has(id));
    dropped?.(deletes.map((id) => state.saved.get(id) as Saved));
    const remove = this.database.raw.prepare("DELETE FROM projection_entries WHERE list = ? AND entry_id = ?");
    for (const id of deletes) remove.run(name, id);
    this.#insert(writes);
    this.#staged.push({ list: name, state, writes, deletes, renumber: false });
    return true;
  }

  /**
   * Adds messages of chats that are not here yet to the archive, oldest first. Their numbers come after every
   * stored message, and what is saved next comes after them. Runs inside the caller's transaction.
   */
  archive(messages: readonly { threadId: string; messageId: string }[]): void {
    const state = this.#lists.get("messages") ?? { saved: new Map<string, Saved>(), nextOrdinal: 0 };
    const base = Math.max(state.nextOrdinal, this.#archivedAfter());
    this.#insertArchived(messages.map((entry, index) => ({ entry, ordinal: base + index })));
    // Numbers may be skipped, so a rolled back transaction needs nothing undone here.
    state.nextOrdinal = base + messages.length;
    this.#lists.set("messages", state);
  }

  /** The ordinal after the newest archived message, or 0 with none. */
  #archivedAfter(): number {
    const row = this.database.raw.prepare("SELECT MAX(ordinal) AS last FROM message_archive").get() as
      | { last: number | null }
      | undefined;
    return row?.last == null ? 0 : row.last + 1;
  }

  /** The ordinal each kept message is stored under, for reading the whole conversation back in order. */
  messageOrdinal(messageId: string): number | undefined {
    return this.#lists.get("messages")?.saved.get(messageId)?.ordinal;
  }

  #stageClear(name: ListName): void {
    const state = this.#lists.get(name);
    if (state && state.saved.size === 0) return;
    this.database.execute("DELETE FROM projection_entries WHERE list = ?", [name]);
    this.#staged.push({
      list: name,
      state: state ?? { saved: new Map(), nextOrdinal: 0 },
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
