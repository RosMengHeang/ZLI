import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, realpath, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { pipeline } from "node:stream/promises";

/**
 * The files Claude Code and Codex keep their conversations in. Checked with Claude Code 2.1.355 and Codex 0.180.0:
 * both start a copy of a session whose file was put in their folder under a new id, in another working folder.
 */
export type SessionProvider = "claude-code" | "codex";

export const MAX_SESSION_BYTES = 512 * 1024 * 1024;

/** The ids both agents use. Anything else could name a path. */
const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

type Json = Record<string, unknown>;

export function keepsSessionFiles(provider: string): provider is SessionProvider {
  return provider === "claude-code" || provider === "codex";
}

/** Finds a session's file in the agent's own folder. */
export async function findSession(
  provider: SessionProvider,
  home: string,
  sessionId: string,
): Promise<string | undefined> {
  if (!SESSION_ID.test(sessionId)) return undefined;
  if (provider === "claude-code") {
    const root = join(home, "projects");
    for (const folder of await list(root)) {
      const path = join(root, folder, `${sessionId}.jsonl`);
      if (await usable(path)) return path;
    }
    return undefined;
  }
  const ending = `-${sessionId}.jsonl`;
  const isRollout = (name: string) => name.startsWith("rollout-") && name.endsWith(ending);
  const archive = join(home, "archived_sessions");
  const archived = (await list(archive)).find(isRollout);
  if (archived && (await usable(join(archive, archived)))) return join(archive, archived);
  const root = join(home, "sessions");
  for (const year of (await list(root)).sort().reverse())
    for (const month of (await list(join(root, year))).sort().reverse())
      for (const day of (await list(join(root, year, month))).sort().reverse()) {
        const name = (await list(join(root, year, month, day))).find(isRollout);
        const path = name ? join(root, year, month, day, name) : undefined;
        if (path && (await usable(path))) return path;
      }
  return undefined;
}

/**
 * Copies a session line by line, keeping only the conversation. Account ids, request logs, permissions and settings
 * stay out, so a session from another machine cannot bring any of them in. `place` gives the copy a new id and
 * folder. Returns false, with no file left, when there is no conversation in it.
 */
export async function copySession(
  provider: SessionProvider,
  from: string | { path: string; start: number; bytes: number },
  to: string,
  place?: { id: string; cwd: string },
): Promise<boolean> {
  const source =
    typeof from === "string"
      ? createReadStream(from)
      : createReadStream(from.path, { start: from.start, end: from.start + from.bytes - 1 });
  const clean = provider === "claude-code" ? claudeRecords(place) : codexRecords(place);
  const next = `${to}.${randomUUID()}.tmp`;
  let said = 0;
  try {
    await mkdir(dirname(to), { recursive: true, mode: 0o700 });
    await pipeline(
      async function* () {
        for await (const line of createInterface({ input: source, crlfDelay: Number.POSITIVE_INFINITY })) {
          const record = clean(parse(line));
          if (!record) continue;
          if (isSaid(record)) said += 1;
          yield `${JSON.stringify(record)}\n`;
        }
      },
      createWriteStream(next, { mode: 0o600, flags: "wx" }),
    );
    if (said === 0) return false;
    await rename(next, to);
    return true;
  } catch (error) {
    if (error instanceof UnknownFormat) return false;
    throw error;
  } finally {
    source.destroy();
    await rm(next, { force: true });
  }
}

/** Puts a session that arrived where its agent looks for it, under an id this machine chose. */
export async function placeSession(
  provider: SessionProvider,
  home: string,
  from: { path: string; start: number; bytes: number },
  place: { id: string; cwd: string },
): Promise<boolean> {
  // Claude Code names the folder after the real path, which differs from the given one behind a link.
  const cwd = await realpath(place.cwd).catch(() => place.cwd);
  return copySession(provider, from, sessionPath(provider, home, { id: place.id, cwd }), { id: place.id, cwd });
}

function sessionPath(provider: SessionProvider, home: string, { id, cwd }: { id: string; cwd: string }): string {
  if (!SESSION_ID.test(id)) throw new Error("Not a session id.");
  // Claude Code looks a session up by its id in every folder, so one cut short is still found.
  if (provider === "claude-code")
    return join(home, "projects", cwd.replace(/[^A-Za-z0-9]/gu, "-").slice(0, 200), `${id}.jsonl`);
  const at = new Date().toISOString();
  const [year, month, day] = at.slice(0, 10).split("-") as [string, string, string];
  return join(home, "sessions", year, month, day, `rollout-${at.slice(0, 19).replaceAll(":", "-")}-${id}.jsonl`);
}

/** The file is in a form this ZLI does not know how to copy whole. */
class UnknownFormat extends Error {}

const CLAUDE_TYPES = new Set(["user", "assistant", "system", "attachment", "summary"]);
const PRIVATE_FIELD = /account|organi[sz]ation|credential|permission|dataflow/iu;

function claudeRecords(place: { id: string; cwd: string } | undefined) {
  // Each record names the one before it. When one in between is left out, the next has to point past it.
  const skipped = new Map<string, unknown>();
  return (record: Json | undefined): Json | undefined => {
    if (!record) return undefined;
    let parent = record.parentUuid;
    while (typeof parent === "string" && skipped.has(parent)) parent = skipped.get(parent);
    if (!CLAUDE_TYPES.has(String(record.type))) {
      if (typeof record.uuid === "string") skipped.set(record.uuid, parent ?? null);
      return undefined;
    }
    const kept: Json = {};
    for (const [key, value] of Object.entries(record)) if (!PRIVATE_FIELD.test(key)) kept[key] = value;
    if ("parentUuid" in record) kept.parentUuid = parent;
    if (place) {
      if ("sessionId" in kept) kept.sessionId = place.id;
      if ("cwd" in kept) kept.cwd = place.cwd;
    }
    return kept;
  };
}

/** `turn_context` holds each turn's approval and sandbox policy, which this machine decides for itself. */
const CODEX_TYPES = new Set(["session_meta", "response_item", "event_msg", "compacted"]);

function codexRecords(place: { id: string; cwd: string } | undefined) {
  let first = true;
  return (record: Json | undefined): Json | undefined => {
    if (!record || !CODEX_TYPES.has(String(record.type)) || !isObject(record.payload)) return undefined;
    const { payload } = record;
    if (record.type === "event_msg" && payload.type === "thread_settings_applied") return undefined;
    if (record.type !== "session_meta") return record;
    // Other modes keep part of the conversation in other files.
    if (payload.history_mode !== undefined && payload.history_mode !== "legacy") throw new UnknownFormat();
    const kept: Json = {};
    for (const [key, value] of Object.entries(payload))
      if (!PRIVATE_FIELD.test(key) && key !== "runtime_workspace_roots" && key !== "git") kept[key] = value;
    if (place) {
      kept.cwd = place.cwd;
      // A forked session also lists the sessions it came from; only the first entry is this one.
      if (first) {
        kept.id = place.id;
        if ("session_id" in kept) kept.session_id = place.id;
      }
    }
    first = false;
    return { ...record, payload: kept };
  };
}

function isSaid(record: Json): boolean {
  if (record.type === "user" || record.type === "assistant") return true;
  return record.type === "response_item" || record.type === "compacted";
}

function parse(line: string): Json | undefined {
  if (!line.trim()) return undefined;
  try {
    const record: unknown = JSON.parse(line);
    return isObject(record) ? record : undefined;
  } catch {
    // The agent may have been cut off while it wrote its last line.
    return undefined;
  }
}

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const list = (path: string) => readdir(path).catch(() => [] as string[]);
const usable = async (path: string) => {
  const info = await stat(path).catch(() => undefined);
  return info?.isFile() === true && info.size > 0 && info.size <= MAX_SESSION_BYTES;
};
