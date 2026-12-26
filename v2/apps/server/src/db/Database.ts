import { DatabaseSync, type StatementSync } from "node:sqlite";

/** The WAL file is cut back to this size after a checkpoint. */
const WAL_SIZE_LIMIT_BYTES = 1024 * 1024;

export type SqliteValue = string | number | bigint | Uint8Array | null;

type Migration = {
  id: string;
  sql: string;
};

const migrations: Migration[] = [
  {
    id: "0001-runtime",
    sql: `
      CREATE TABLE IF NOT EXISTS commands (
        command_id TEXT PRIMARY KEY,
        intent_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('accepted', 'rejected')),
        receipt_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        sequence INTEGER PRIMARY KEY,
        event_id TEXT NOT NULL UNIQUE,
        command_id TEXT,
        event_type TEXT NOT NULL,
        event_version INTEGER NOT NULL,
        event_json TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        FOREIGN KEY (command_id) REFERENCES commands(command_id)
      );
      CREATE INDEX IF NOT EXISTS events_command_id_idx ON events(command_id);
      CREATE TABLE IF NOT EXISTS projection_state (
        projection_id INTEGER PRIMARY KEY CHECK (projection_id = 1),
        revision INTEGER NOT NULL,
        projection_json TEXT NOT NULL
      );
    `,
  },
  {
    // Asks the engine for one replay of the whole event log, so history trimmed by the old shared caps returns.
    id: "0002-projection-rebuilds",
    sql: `
      CREATE TABLE IF NOT EXISTS projection_rebuilds (
        reason TEXT PRIMARY KEY,
        requested_at TEXT NOT NULL
      );
      INSERT OR IGNORE INTO projection_rebuilds (reason, requested_at) VALUES ('per-thread-history-caps', datetime('now'));
    `,
  },
  {
    // Reactors look up their start intents by type after a restart instead of reading the whole log.
    id: "0003-events-by-type",
    sql: "CREATE INDEX IF NOT EXISTS events_type_idx ON events(event_type);",
  },
  {
    // Messages, activities, usage, and checkpoints are stored one row per entry, so a snapshot writes only
    // what changed instead of the whole projection.
    id: "0004-projection-entries",
    sql: `
      CREATE TABLE IF NOT EXISTS projection_entries (
        list TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        entry_json NOT NULL,
        PRIMARY KEY (list, entry_id)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS projection_entries_order_idx ON projection_entries(list, ordinal);
    `,
  },
  {
    // The projection without the entry lists, written often. projection_state keeps the whole projection in the
    // format earlier versions read, written every few minutes and when the runtime stops.
    id: "0005-projection-snapshot",
    sql: `
      CREATE TABLE IF NOT EXISTS projection_snapshot (
        snapshot_id INTEGER PRIMARY KEY CHECK (snapshot_id = 1),
        revision INTEGER NOT NULL,
        snapshot_json TEXT NOT NULL
      );
    `,
  },
  {
    // Messages past a chat's kept count move here instead of being dropped, so a long chat can be read back in
    // pages. `ordinal` is the message's place in the projection's message list, the order it was said in.
    // A chat already past the count when this ran is listed in message_history_gaps until its older
    // messages are rebuilt from the event log, or found lost.
    id: "0006-message-archive",
    sql: `
      CREATE TABLE IF NOT EXISTS message_archive (
        thread_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        message_json NOT NULL,
        PRIMARY KEY (thread_id, message_id)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS message_archive_order_idx ON message_archive(thread_id, ordinal);
      CREATE TABLE IF NOT EXISTS message_history_gaps (
        thread_id TEXT PRIMARY KEY,
        state TEXT NOT NULL CHECK (state IN ('unknown', 'lost'))
      );
    `,
  },
  {
    // Which rows of projection_entries hold the tool steps of chats kept out of memory, and those steps again as
    // one value, which reads many times faster than its rows. See ParkedSteps.
    id: "0007-parked-steps",
    sql: `
      CREATE TABLE IF NOT EXISTS parked_steps (
        thread_id TEXT PRIMARY KEY,
        ranges_json TEXT NOT NULL,
        steps_json NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS parked_steps_state (
        state_id INTEGER PRIMARY KEY CHECK (state_id = 1),
        revision INTEGER NOT NULL
      );
    `,
  },
];

export const MESSAGE_ARCHIVE_MIGRATION = "0006-message-archive";

export class Database {
  readonly raw: DatabaseSync;
  /** Migrations this open applied, as opposed to ones an earlier start already had. */
  readonly appliedNow = new Set<string>();
  readonly #statements = new Map<string, StatementSync>();

  constructor(options: { path: string }) {
    this.raw = new DatabaseSync(options.path);
    try {
      // journal_size_limit shrinks the WAL file back after each checkpoint instead of keeping its largest size.
      // synchronous = NORMAL is crash-safe in WAL mode and avoids an fsync per event; busy_timeout prevents transient lock errors.
      this.raw.exec(
        `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -16000; PRAGMA foreign_keys = ON; PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES};`,
      );
      this.raw.exec("CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
      this.applyMigrations();
    } catch (error) {
      this.raw.close();
      throw error;
    }
  }

  /**
   * The compiled statement for `sql`, kept for the next call. For fixed SQL that runs per event, where compiling
   * costs more than running. It keeps the values it last ran with, so SQL that writes a large one, and SQL built
   * from a variable number of values, goes through `raw.prepare`.
   */
  prepare(sql: string): StatementSync {
    let statement = this.#statements.get(sql);
    if (!statement) {
      statement = this.raw.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }

  execute(sql: string, parameters: SqliteValue[] = []): void {
    this.prepare(sql).run(...parameters);
  }

  transaction<T>(callback: () => T): T {
    this.prepare("BEGIN IMMEDIATE").run();
    try {
      const result = callback();
      this.prepare("COMMIT").run();
      return result;
    } catch (error) {
      this.raw.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Gives space freed inside the file back to the disk once at least half the file is free. It rewrites the file,
   * which holds up every chat and terminal for as long as the used part takes to copy, so smaller gaps stay for new
   * rows. The copy goes to a file: in memory it would be as large as the database.
   */
  reclaimSpace(): void {
    const page = (name: string) => {
      const [value] = Object.values(this.raw.prepare(`PRAGMA ${name}`).get() ?? {});
      return Number(value);
    };
    if (page("freelist_count") * 2 < page("page_count")) return;
    this.raw.exec("PRAGMA temp_store = FILE");
    try {
      this.raw.exec("VACUUM");
    } finally {
      this.raw.exec("PRAGMA temp_store = MEMORY");
    }
  }

  close(): void {
    try {
      // Folds the WAL into the database and empties it, so a closed database is one file at its real size.
      this.raw.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // Another connection still reading keeps the WAL; SQLite checkpoints it on the next open.
    }
    this.raw.close();
  }

  private applyMigrations(): void {
    for (const migration of migrations) {
      const applied = this.raw.prepare("SELECT 1 AS applied FROM schema_migrations WHERE id = ?").get(migration.id) as
        | { applied?: number }
        | undefined;
      if (applied?.applied === 1) {
        continue;
      }
      this.transaction(() => {
        this.raw.exec(migration.sql);
        this.raw
          .prepare("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)")
          .run(migration.id, new Date().toISOString());
      });
      this.appliedNow.add(migration.id);
    }
  }
}
