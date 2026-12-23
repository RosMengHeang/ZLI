import { promises as fs } from "node:fs";
import { basename } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { isBilledModel } from "./pricing.js";
import { count, parse, type RunningTotal, record, text, timestamp, type UsageEntry } from "./transcripts.js";

/*
 * Token counts from agents that keep their sessions in SQLite: OpenCode, Goose, and Antigravity. Databases are opened
 * read-only, and only the columns that hold counts, models, ids, and times are read. The layouts were checked against
 * ccusage's readers (https://github.com/ccusage/ccusage).
 */

const BUSY_TIMEOUT_MS = 100;
/** Rows looked at before other work gets a turn, since SQLite reads block. */
const ROWS_PER_TURN = 1_000;

async function withDatabase<T>(path: string, work: (database: DatabaseSync) => Promise<T>): Promise<T> {
  const url = pathToFileURL(path);
  // SQLite takes no network share in a URL, so a database on one is opened the usual way.
  const before = url.host ? undefined : await closedState(path);
  url.searchParams.set("immutable", "1");
  const database = new DatabaseSync(before ? url : path, { readOnly: true });
  let result: T;
  try {
    database.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    result = await work(database);
  } finally {
    database.close();
  }
  // Nothing is locked while reading this way, so rows read as the agent started writing again are not trusted.
  if (before && before !== (await closedState(path))) throw new Error("The database changed while it was read.");
  return result;
}

/**
 * The size and time of a write-ahead database that no program has open, undefined for any other. Opening one normally,
 * even to read, leaves its -wal and -shm files behind in the agent's folder; opened as immutable, it does not.
 */
async function closedState(path: string): Promise<string | undefined> {
  if (await fs.stat(`${path}-wal`).catch(() => undefined)) return undefined;
  const handle = await fs.open(path, "r");
  try {
    const { size, mtimeMs } = await handle.stat();
    const { buffer } = await handle.read(Buffer.alloc(1), 0, 1, WAL_VERSION_AT);
    return buffer[0] === 2 ? `${size}:${mtimeMs}` : undefined;
  } finally {
    await handle.close();
  }
}
/** The byte of a SQLite header that is 2 when the database uses a write-ahead log. */
const WAL_VERSION_AT = 18;

function columnsOf(database: DatabaseSync, table: string): Set<string> {
  return new Set(
    database
      .prepare("SELECT name FROM pragma_table_info(?)")
      .all(table)
      .map((row) => String(row.name)),
  );
}

const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

type OpenCodeMessage = { data: string; created: number };

/**
 * A reply saved by OpenCode, in its database or, in older versions, a JSON file. `output` leaves out reasoning. A fork
 * copies its parent's replies under new ids but keeps their creation time, which with the model names the request.
 * Replies of the `claude-agent` provider are skipped: Claude Code logs the same requests itself.
 */
export function parseOpenCodeMessage(contents: string, createdAt?: number): UsageEntry[] {
  const message = parse(contents);
  const tokens = record(message?.tokens);
  if (!message || !tokens || message.role === "user") return [];
  const reference = record(message.model);
  const provider = text(reference?.providerID) ?? text(message.providerID);
  const model = text(reference?.id) ?? text(reference?.modelID) ?? text(message.modelID);
  const at = count(record(message.time)?.created) || createdAt;
  if (provider === "claude-agent" || !model || !isBilledModel(model) || !at) return [];
  const cache = record(tokens.cache);
  const input = count(tokens.input);
  const cacheRead = count(cache?.read);
  const cacheWrite = count(cache?.write);
  const reasoning = count(tokens.reasoning);
  const total = count(tokens.total);
  const visible = count(tokens.output);
  const output = total > 0 ? Math.max(visible, total - input - cacheRead - cacheWrite) : visible + reasoning;
  if (input + output + cacheRead + cacheWrite === 0) return [];
  const cost = typeof message.cost === "number" && Number.isFinite(message.cost) ? message.cost : 0;
  return [
    {
      provider: "opencode",
      at,
      model,
      input,
      output,
      cacheRead,
      cacheWrite,
      cacheWrite1h: 0,
      reasoning: Math.min(reasoning, output),
      fast: false,
      // Zero is what OpenCode writes when it has no price.
      ...(cost > 0 ? { reportedUsd: cost } : {}),
      key: `opencode:${at}:${model}`,
    },
  ];
}

/**
 * Replies in OpenCode's database created at or after `since`, and any added since the last read however old they say
 * they are, as imported ones do. `starts` keeps the first recent row of each table, so the next read of a page that
 * stays open begins there instead of looking through the whole history again, and `seen` the last row.
 */
export async function readOpenCode(
  path: string,
  since: number,
  starts: Map<string, number> = new Map(),
  seen: Record<string, number> = {},
): Promise<UsageEntry[]> {
  return withDatabase(path, async (database) => {
    const entries: UsageEntry[] = [];
    for (const table of ["message", "session_message"]) {
      const columns = columnsOf(database, table);
      if (!columns.has("data") || !columns.has("time_created")) continue;
      // Old and new versions name the assistant's rows differently; anything else has no token counts.
      const kind = columns.has("type") ? "AND type IN ('assistant', 'compaction')" : "";
      const ahead = database.prepare(
        `SELECT MAX(id) AS id FROM (SELECT rowid AS id FROM ${table} WHERE rowid >= ? ORDER BY rowid LIMIT ${ROWS_PER_TURN})`,
      );
      const between = database.prepare(
        `SELECT rowid AS id, data, time_created AS created FROM ${table}
         WHERE rowid BETWEEN ? AND ? AND (time_created >= ? OR rowid > ?) ${kind} ORDER BY rowid`,
      );
      const newest = Number(database.prepare(`SELECT MAX(rowid) AS id FROM ${table}`).get()?.id ?? 0);
      // Rows were deleted, and compacting may have renumbered the rest, so row numbers kept from before mean nothing.
      const renumbered = newest < (seen[table] ?? 0);
      const last = renumbered ? 0 : (seen[table] ?? 0);
      let from = renumbered ? 0 : (starts.get(table) ?? 0);
      let first: number | undefined;
      for (;;) {
        const to = ahead.get(from)?.id;
        if (typeof to !== "number") break;
        for (const row of between.all(from, to, since, last) as unknown as Array<OpenCodeMessage & { id: number }>) {
          if (Number(row.created) >= since) first ??= row.id;
          if (typeof row.data === "string") entries.push(...parseOpenCodeMessage(row.data, Number(row.created)));
        }
        from = to + 1;
        seen[table] = to;
        await breathe();
      }
      if (from === 0) seen[table] = 0;
      // With no recent row in this table, the next one will come after the last.
      starts.set(table, first ?? seen[table] ?? 0);
    }
    return entries;
  });
}

export type GooseSession = { id: string; total: RunningTotal; at: number };

/**
 * Goose keeps only running totals per session. Whatever a provider reports, Goose stores input with cache reads and
 * writes included; newer versions also say how much of it they were.
 */
export async function readGoose(path: string): Promise<GooseSession[]> {
  return withDatabase(path, async (database) => {
    const columns = columnsOf(database, "sessions");
    if (!columns.has("model_config_json")) return [];
    const either = (name: string) => {
      const known = [`accumulated_${name}`, name].filter((column) => columns.has(column));
      return known.length > 0 ? `COALESCE(${known.join(", ")}, 0)` : "0";
    };
    const updated = columns.has("updated_at") ? "updated_at" : "created_at";
    // Goose numbers each day's sessions from 1 in every database, so the id alone can name two sessions.
    const rows = database
      .prepare(
        `SELECT id, model_config_json AS config, created_at AS created, ${updated} AS at, ${either("input_tokens")} AS input,
                ${either("output_tokens")} AS output, ${either("cache_read_tokens")} AS cacheRead,
                ${either("cache_write_tokens")} AS cacheWrite FROM sessions WHERE model_config_json IS NOT NULL`,
      )
      .all();
    return rows.flatMap((row): GooseSession[] => {
      const model = text(parse(String(row.config))?.model_name);
      const at = gooseTime(row.at);
      const cacheRead = count(row.cacheRead);
      const cacheWrite = count(row.cacheWrite);
      const input = Math.max(0, count(row.input) - cacheRead - cacheWrite);
      const output = count(row.output);
      if (!model || !isBilledModel(model) || at === undefined) return [];
      if (input + output + cacheRead + cacheWrite === 0) return [];
      const counts = { input, output, cacheRead, cacheWrite, cacheWrite1h: 0, reasoning: 0 };
      return [{ id: `${row.id}@${row.created}`, at, total: { provider: "goose", model, ...counts, fast: false } }];
    });
  });
}

/** SQLite's "YYYY-MM-DD HH:MM:SS" is UTC, but Date would read it as local time. */
function gooseTime(value: unknown): number | undefined {
  if (typeof value === "number") return value > 1e11 ? value : value * 1_000;
  const written = text(value);
  if (!written) return undefined;
  return timestamp(
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/u.test(written) ? `${written.replace(" ", "T")}Z` : written,
  );
}

/** A protobuf message's fields by number: numbers for varints, bytes for everything with a length. */
type ProtoFields = Map<number, Array<number | Uint8Array>>;

function protoFields(bytes: Uint8Array): ProtoFields {
  const fields: ProtoFields = new Map();
  let at = 0;
  const varint = () => {
    let value = 0;
    for (let scale = 1; ; scale *= 128) {
      const byte = bytes[at++];
      if (byte === undefined) throw new Error("The message ends inside a number.");
      value += (byte & 0x7f) * scale;
      if (byte < 0x80) return value;
    }
  };
  while (at < bytes.length) {
    const tag = varint();
    const wire = tag % 8;
    const number = Math.floor(tag / 8);
    if (wire === 1) at += 8;
    else if (wire === 5) at += 4;
    else if (wire === 0 || wire === 2) {
      let value: number | Uint8Array = varint();
      if (wire === 2) {
        const end = at + value;
        if (end > bytes.length) throw new Error("The message ends inside a field.");
        value = bytes.subarray(at, end);
        at = end;
      }
      const held = fields.get(number);
      if (held) held.push(value);
      else fields.set(number, [value]);
    } else throw new Error("The message has a field of an unknown kind.");
  }
  return fields;
}

const protoNumber = (fields: ProtoFields | undefined, field: number): number => {
  const value = fields?.get(field)?.at(-1);
  return typeof value === "number" && Number.isSafeInteger(value) ? value : 0;
};
const protoText = (fields: ProtoFields | undefined, field: number): string | undefined => {
  const value = fields?.get(field)?.at(-1);
  return value instanceof Uint8Array ? text(Buffer.from(value).toString("utf8").trim()) : undefined;
};
const protoMessages = (fields: ProtoFields | undefined, field: number): ProtoFields[] =>
  (fields?.get(field) ?? []).flatMap((value) => (value instanceof Uint8Array ? [protoFields(value)] : []));
const protoTime = (fields: ProtoFields | undefined): number | undefined => {
  const seconds = protoNumber(fields, 1);
  return seconds > 0 ? seconds * 1_000 + Math.floor(protoNumber(fields, 2) / 1_000_000) : undefined;
};

/**
 * One Antigravity conversation: a `gen_metadata` row per model request, holding a protobuf message with its token
 * counts, and a `steps` row with the time of each step those requests made. The counts are fresh input (2), all output
 * (3), cache writes (4) and reads (5), and thinking (9). A retry list repeats the attempt that worked.
 */
export async function readAntigravity(path: string): Promise<UsageEntry[]> {
  return withDatabase(path, async (database) => {
    if (!columnsOf(database, "gen_metadata").has("data")) return [];
    const stepTimes = new Map<number, number>();
    if (columnsOf(database, "steps").has("metadata")) {
      let read = 0;
      for (const row of database.prepare("SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL").iterate()) {
        if (!(row.metadata instanceof Uint8Array)) continue;
        const step = protoFields(row.metadata);
        const at = protoTime(protoMessages(step, 8)[0]) ?? protoTime(protoMessages(step, 1)[0]);
        if (at !== undefined) stepTimes.set(Number(row.idx), at);
        if (++read > 100_000) break;
      }
    }
    let fallback: number | undefined;
    if (columnsOf(database, "trajectory_metadata_blob").has("data")) {
      const row = database.prepare("SELECT data FROM trajectory_metadata_blob LIMIT 1").get();
      if (row?.data instanceof Uint8Array) fallback = protoTime(protoMessages(protoFields(row.data), 2)[0]);
    }
    const entries: UsageEntry[] = [];
    for (const row of database.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx").all()) {
      if (!(row.data instanceof Uint8Array)) continue;
      const root = protoFields(row.data);
      const chat = protoMessages(root, 1)[0];
      const model = protoText(chat, 19) ?? protoText(chat, 21);
      const steps = (root.get(2) ?? []).flatMap((value) => (typeof value === "number" ? [value] : packed(value)));
      const at =
        protoTime(protoMessages(protoMessages(chat, 9)[0], 4)[0]) ??
        steps.map((step) => stepTimes.get(step)).find((time) => time !== undefined) ??
        fallback;
      if (!model || !isBilledModel(model) || at === undefined) continue;
      const attempts = [
        ...protoMessages(chat, 4),
        ...protoMessages(chat, 17).flatMap((retry) => protoMessages(retry, 2)),
      ];
      const seen = new Set<string>();
      for (const usage of attempts) {
        const id =
          protoText(usage, 11) ?? protoText(usage, 12) ?? protoText(usage, 7) ?? `${basename(path)}:${row.idx}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const reasoning = protoNumber(usage, 9);
        const output = Math.max(protoNumber(usage, 3), protoNumber(usage, 10) + reasoning);
        const input = protoNumber(usage, 2);
        const cacheWrite = protoNumber(usage, 4);
        const cacheRead = protoNumber(usage, 5);
        if (input + output + cacheRead + cacheWrite === 0) continue;
        entries.push({
          provider: "antigravity",
          at,
          model,
          input,
          output,
          cacheRead,
          cacheWrite,
          cacheWrite1h: 0,
          reasoning: Math.min(reasoning, output),
          fast: false,
          key: `antigravity:${id}`,
        });
      }
    }
    return entries;
  });
}

/** The step numbers of a packed list. */
function packed(bytes: Uint8Array): number[] {
  const numbers: number[] = [];
  let value = 0;
  let scale = 1;
  for (const byte of bytes) {
    value += (byte & 0x7f) * scale;
    scale *= 128;
    if (byte >= 0x80) continue;
    numbers.push(value);
    value = 0;
    scale = 1;
  }
  return numbers;
}
