import { createHash } from "node:crypto";
import { type Dirent, promises as fs } from "node:fs";
import { basename, join, resolve } from "node:path";

import {
  DEFAULT_USAGE_SETTINGS,
  type UsageDay,
  type UsageModelRow,
  type UsagePrices,
  type UsageProviderRow,
  type UsageRange,
  type UsageReport,
  type UsageSettings,
  type UsageSourceRow,
  type UsageTokens,
} from "@zli-v2/contracts";

import { writeFileAtomic } from "../browser-tool/browserTool.js";
import type { LivePriceState } from "./LivePrices.js";
import { customPriceTable, normalizeModel, type PriceBook, priceRequest, resolvePrice } from "./pricing.js";
import {
  CLAUDE_MARKERS,
  CODEX_MARKERS,
  type CodexState,
  initialCodexState,
  parseClaudeLine,
  parseCodexLine,
  parseDevinTranscript,
  parseDroidSettings,
  parseVibeSession,
  type UsageEntry,
  type UsageProvider,
} from "./transcripts.js";

/**
 * A folder of one agent's session logs: Claude Code's `projects`, Codex's `sessions`, Devin's `transcripts`,
 * Droid's `sessions`, Mistral Vibe's `logs/session/unified`. `origin` says why it is read: the agent's usual home,
 * a saved account, or a folder the person added.
 */
export type UsageSource = { provider: UsageProvider; dir: string; origin?: UsageSourceRow["origin"] };

type FileState = {
  provider: UsageProvider;
  size: number;
  mtimeMs: number;
  /** Byte offset just past the last complete line read. */
  offset: number;
  /** A hash of the bytes just before `offset`; a file rewritten in place is read again from the start. */
  guard: string;
  entries: UsageEntry[];
  /** What the last line without a newline held at that read, shown with `entries` until the file changes. */
  tail: UsageEntry[];
  codex: CodexState | undefined;
  /** Set once the file is no longer on disk; its saved use keeps counting until the history limit drops it. */
  gone?: boolean;
};

const CHUNK_BYTES = 256 * 1024;
const GUARD_BYTES = 64;
const NEWLINE = 0x0a;
const READ_CONCURRENCY = 8;
const MAX_DAYS = 3_650;
const DAY_MS = 24 * 60 * 60 * 1000;
const SAVE_DELAY_MS = 3_000;
const HISTORY_VERSION = 1;

/** One saved request, as a tuple to keep the history file small. */
type SavedEntry = [
  at: number,
  model: string,
  input: number,
  output: number,
  cacheRead: number,
  cacheWrite: number,
  cacheWrite1h: number,
  reasoning: number,
  fast: 0 | 1,
  key: string | null,
  reportedUsd: number | null,
];

type SavedFile = Omit<FileState, "entries" | "tail"> & { entries: SavedEntry[] };
type SavedHistory = { version: number; files: Record<string, SavedFile> };

function saveEntry(entry: UsageEntry): SavedEntry {
  return [
    entry.at,
    entry.model,
    entry.input,
    entry.output,
    entry.cacheRead,
    entry.cacheWrite,
    entry.cacheWrite1h,
    entry.reasoning,
    entry.fast ? 1 : 0,
    entry.key ?? null,
    entry.reportedUsd ?? null,
  ];
}

function loadEntry(provider: UsageProvider, saved: SavedEntry): UsageEntry | undefined {
  if (!Array.isArray(saved) || saved.length < 11) return undefined;
  const [at, model, input, output, cacheRead, cacheWrite, cacheWrite1h, reasoning, fast, key, reportedUsd] = saved;
  if (typeof at !== "number" || typeof model !== "string") return undefined;
  const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
  return {
    provider,
    at,
    model,
    input: count(input),
    output: count(output),
    cacheRead: count(cacheRead),
    cacheWrite: count(cacheWrite),
    cacheWrite1h: count(cacheWrite1h),
    reasoning: count(reasoning),
    fast: fast === 1,
    ...(typeof key === "string" ? { key } : {}),
    ...(typeof reportedUsd === "number" && Number.isFinite(reportedUsd) ? { reportedUsd } : {}),
  };
}

type ScanResult = { entries: UsageEntry[]; files: number; savedFiles: number; sources: UsageSourceRow[] };

/**
 * Token use and list cost from the agents' own session logs on this computer. Log files are only read, never
 * written. Each file is remembered by size and modified time, and a file that only grew is read from where the last
 * read stopped, so asking again is cheap. What was read is saved in ZLI's data folder, so use stays counted after an
 * agent deletes its old logs (Claude Code removes them after 30 days by default) and a restart does not read
 * everything again.
 */
export class UsageLog {
  private readonly files = new Map<string, FileState>();
  private scanning: Promise<ScanResult> | undefined;
  private loaded = false;
  private dirty = false;
  private saveTimer: NodeJS.Timeout | undefined;
  private saving: Promise<void> = Promise.resolve();

  constructor(
    private readonly options: {
      sources: () => readonly UsageSource[] | Promise<readonly UsageSource[]>;
      now?: () => number;
      /** Where read use is saved. Without it, history lives only as long as the process. */
      historyPath?: string;
      settings?: () => UsageSettings | Promise<UsageSettings>;
      prices?: () => Promise<LivePriceState>;
      /** Expands a leading "~" in folders the person added. */
      home?: string;
    },
  ) {}

  async read(range: UsageRange, timeZone?: string): Promise<UsageReport> {
    const zone = validZone(timeZone);
    const now = this.options.now?.() ?? Date.now();
    const settings = (await this.options.settings?.()) ?? DEFAULT_USAGE_SETTINGS;
    // Scans running together share one pass over the disk.
    this.scanning ??= this.scan(settings, now).finally(() => {
      this.scanning = undefined;
    });
    const [scan, live] = await Promise.all([
      this.scanning,
      this.options.prices?.().catch(() => undefined) ?? Promise.resolve(undefined),
    ]);
    const excluded = new Set(settings.excludedProviders);
    return aggregate(
      scan.entries.filter((entry) => !excluded.has(entry.provider)),
      {
        range,
        timeZone: zone,
        now,
        files: scan.files,
        savedFiles: scan.savedFiles,
        sources: scan.sources,
        book: {
          custom: customPriceTable(settings.prices),
          ...(live?.table ? { live: live.table } : {}),
        },
        aliases: settings.aliases,
        prices: live ? { source: live.source, ...(live.fetchedAt ? { fetchedAt: live.fetchedAt } : {}) } : undefined,
      },
    );
  }

  /** Writes any unsaved history now, for shutdown and tests. */
  async flush(): Promise<void> {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    await this.save();
  }

  private async sourcesFor(settings: UsageSettings): Promise<UsageSource[]> {
    const excluded = new Set(settings.excludedProviders);
    const home = this.options.home;
    const custom: UsageSource[] = settings.extraDirs.map((extra) => ({
      provider: extra.provider,
      dir: home && /^~(?=$|[\\/])/u.test(extra.dir) ? join(home, extra.dir.slice(1)) : extra.dir,
      origin: "custom",
    }));
    return dedupeSources([...(await this.options.sources()), ...custom]).filter(
      (source) => !excluded.has(source.provider),
    );
  }

  private async scan(settings: UsageSettings, now: number): Promise<ScanResult> {
    if (!this.loaded) await this.load();
    const sources = await this.sourcesFor(settings);
    const listed: Array<{ path: string; provider: UsageProvider }> = [];
    const sourceRows: UsageSourceRow[] = [];
    for (const source of sources) {
      const before = listed.length;
      if (source.provider === "vibe") {
        for (const path of await listVibeSessions(source.dir)) listed.push({ path, provider: "vibe" });
      } else {
        const ext = source.provider === "devin" ? ".json" : source.provider === "droid" ? ".settings.json" : ".jsonl";
        for (const path of await listLogs(source.dir, ext)) listed.push({ path, provider: source.provider });
      }
      sourceRows.push({
        provider: source.provider,
        dir: source.dir,
        origin: source.origin ?? "default",
        files: listed.length - before,
      });
    }
    const seen = new Set(listed.map((file) => file.path));
    this.retire(seen, settings, now);

    const results: UsageEntry[][] = new Array(listed.length);
    let next = 0;
    const worker = async () => {
      while (next < listed.length) {
        const index = next++;
        const file = listed[index];
        if (file) results[index] = await this.readFile(file.path, file.provider);
      }
    };
    await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, listed.length) }, worker));
    const saved: UsageEntry[][] = [];
    for (const state of this.files.values()) if (state.gone) saved.push(state.entries);
    this.scheduleSave();
    return {
      entries: [...results.flat(), ...saved.flat()],
      files: listed.length,
      savedFiles: saved.length,
      sources: sourceRows,
    };
  }

  /**
   * Files not found this time keep their saved use, marked gone. Use older than the history limit is dropped
   * from them, and a gone file left with nothing is forgotten.
   */
  private retire(seen: ReadonlySet<string>, settings: UsageSettings, now: number): void {
    const cutoff = settings.historyDays === "unlimited" ? undefined : now - settings.historyDays * DAY_MS;
    for (const [path, state] of this.files) {
      if (seen.has(path)) {
        if (state.gone) {
          // Back on disk: read it as new, so a changed file is not mistaken for the saved one.
          this.files.delete(path);
          this.dirty = true;
        }
        continue;
      }
      if (!state.gone) {
        state.gone = true;
        state.entries = [...state.entries, ...state.tail];
        state.tail = [];
        this.dirty = true;
      }
      if (cutoff !== undefined) {
        const kept = state.entries.filter((entry) => entry.at >= cutoff);
        if (kept.length !== state.entries.length) {
          state.entries = kept;
          this.dirty = true;
        }
      }
      if (state.entries.length === 0) {
        this.files.delete(path);
        this.dirty = true;
      }
    }
  }

  private async load(): Promise<void> {
    this.loaded = true;
    const path = this.options.historyPath;
    if (!path) return;
    let saved: Partial<SavedHistory>;
    try {
      saved = JSON.parse(await fs.readFile(path, "utf8")) as Partial<SavedHistory>;
    } catch {
      return;
    }
    if (saved.version !== HISTORY_VERSION || typeof saved.files !== "object" || saved.files === null) return;
    for (const [file, raw] of Object.entries(saved.files)) {
      if (typeof raw !== "object" || raw === null || !Array.isArray(raw.entries)) continue;
      const entries = raw.entries
        .map((entry) => loadEntry(raw.provider, entry))
        .filter((entry): entry is UsageEntry => entry !== undefined);
      this.files.set(file, {
        provider: raw.provider,
        size: Number(raw.size) || 0,
        mtimeMs: Number(raw.mtimeMs) || 0,
        offset: Number(raw.offset) || 0,
        guard: typeof raw.guard === "string" ? raw.guard : "",
        entries,
        tail: [],
        codex: raw.codex ?? undefined,
        ...(raw.gone ? { gone: true } : {}),
      });
    }
  }

  private scheduleSave(): void {
    if (!this.options.historyPath || !this.dirty || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.save();
    }, SAVE_DELAY_MS);
    this.saveTimer.unref?.();
  }

  private save(): Promise<void> {
    const path = this.options.historyPath;
    if (!path || !this.dirty) return this.saving;
    this.dirty = false;
    const files: Record<string, SavedFile> = {};
    for (const [file, state] of this.files) {
      const { entries, tail: _tail, ...rest } = state;
      // A last line still being written is not saved; the next read picks it up whole.
      files[file] = { ...rest, entries: entries.map(saveEntry) };
    }
    const body = JSON.stringify({ version: HISTORY_VERSION, files } satisfies SavedHistory);
    this.saving = this.saving
      .then(() => writeFileAtomic(path, body))
      .catch(() => {
        this.dirty = true;
      });
    return this.saving;
  }

  /** A Vibe session is a folder whose files Vibe rewrites, so it is read whole whenever any of them changed. */
  private async readVibeSession(dir: string): Promise<UsageEntry[]> {
    try {
      const pointer = JSON.parse(await fs.readFile(join(dir, "CURRENT"), "utf8")) as { generation?: unknown };
      const generation =
        typeof pointer.generation === "string" && /^\d+$/u.test(pointer.generation) ? pointer.generation : undefined;
      const journalDir = join(dir, "journal");
      const journalNames = (await fs.readdir(journalDir).catch(() => [] as string[]))
        .filter((name) => name.endsWith(".jsonl"))
        .sort();
      const watched = [
        join(dir, "CURRENT"),
        join(dir, "meta.json"),
        ...journalNames.map((name) => join(journalDir, name)),
      ];
      const stats = await Promise.all(watched.map((path) => fs.stat(path).catch(() => undefined)));
      const signature = stats.map((stat, index) => `${watched[index]}:${stat?.size ?? -1}:${stat?.mtimeMs ?? -1}`);
      const guard = createHash("sha1").update(signature.join("\n")).digest("hex");
      const known = this.files.get(dir);
      if (known && known.guard === guard) return known.entries;
      const read = (path: string) => fs.readFile(path, "utf8").catch(() => undefined);
      const generationDir = generation ? join(dir, "generations", generation) : undefined;
      const [meta, checkpoint, projection, journals] = await Promise.all([
        read(join(dir, "meta.json")),
        generationDir ? read(join(generationDir, "checkpoint.json")) : undefined,
        generationDir ? read(join(generationDir, "projection-state.json")) : undefined,
        Promise.all(journalNames.map((name) => read(join(journalDir, name)))),
      ]);
      const entries = parseVibeSession({
        sessionId: basename(dir),
        ...(meta ? { meta } : {}),
        ...(checkpoint ? { checkpoint } : {}),
        ...(projection ? { projection } : {}),
        journals: journals.filter((journal): journal is string => journal !== undefined),
      });
      this.files.set(dir, {
        provider: "vibe",
        size: 0,
        mtimeMs: 0,
        offset: 0,
        guard,
        entries,
        tail: [],
        codex: undefined,
      });
      this.dirty = true;
      return entries;
    } catch {
      return this.files.get(dir)?.entries ?? [];
    }
  }

  private async readFile(path: string, provider: UsageProvider): Promise<UsageEntry[]> {
    if (provider === "vibe") return this.readVibeSession(path);
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(path, "r");
    } catch {
      return this.files.get(path)?.entries ?? [];
    }
    try {
      const stat = await handle.stat();
      const known = this.files.get(path);
      if (known && known.size === stat.size && known.mtimeMs === stat.mtimeMs)
        return withTail(known.entries, known.tail);
      if (provider === "devin" || provider === "droid") {
        const contents = await handle.readFile({ encoding: "utf8" });
        const entries =
          provider === "devin"
            ? parseDevinTranscript(contents)
            : parseDroidSettings(contents, basename(path, ".settings.json"), stat.mtimeMs);
        this.dirty = true;
        this.files.set(path, {
          provider,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          offset: stat.size,
          guard: "",
          entries,
          tail: [],
          codex: undefined,
        });
        return entries;
      }
      const resume = known && stat.size >= known.offset && (await guardOf(handle, known.offset)) === known.guard;
      const start = resume ? known.offset : 0;
      const entries = resume ? [...known.entries] : [];
      const codex =
        provider === "codex" ? (structuredClone(resume ? known.codex : undefined) ?? initialCodexState()) : undefined;
      const markers = (provider === "codex" ? CODEX_MARKERS : CLAUDE_MARKERS).map((marker) => Buffer.from(marker));
      const parseLine = (line: Buffer, state: CodexState | undefined, into: UsageEntry[]) => {
        if (!markers.some((marker) => line.includes(marker))) return;
        const textLine = line.toString("utf8");
        into.push(...(state ? parseCodexLine(textLine, state) : parseClaudeLine(textLine)));
      };
      const { offset, tail } = await readLines(handle, start, (line) => parseLine(line, codex, entries));
      // A last line still being written is read for now but not remembered, so the next read sees it whole.
      const tailEntries: UsageEntry[] = [];
      if (tail.length > 0) parseLine(tail, structuredClone(codex), tailEntries);
      this.dirty = true;
      this.files.set(path, {
        provider,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        offset,
        guard: await guardOf(handle, offset),
        entries,
        tail: tailEntries,
        codex,
      });
      return withTail(entries, tailEntries);
    } catch {
      return this.files.get(path)?.entries ?? [];
    } finally {
      await handle.close().catch(() => undefined);
    }
  }
}

function withTail(entries: UsageEntry[], tail: UsageEntry[]): UsageEntry[] {
  return tail.length > 0 ? [...entries, ...tail] : entries;
}

async function readLines(
  handle: fs.FileHandle,
  start: number,
  onLine: (line: Buffer) => void,
): Promise<{ offset: number; tail: Buffer }> {
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  let position = start;
  let offset = start;
  let pending: Buffer[] = [];
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, CHUNK_BYTES, position);
    if (bytesRead === 0) break;
    const chunk = buffer.subarray(0, bytesRead);
    let lineStart = 0;
    for (;;) {
      const newline = chunk.indexOf(NEWLINE, lineStart);
      if (newline === -1) break;
      const piece = chunk.subarray(lineStart, newline);
      onLine(pending.length > 0 ? Buffer.concat([...pending, piece]) : piece);
      pending = [];
      lineStart = newline + 1;
      offset = position + lineStart;
    }
    // Copied, since the next read reuses the buffer.
    if (lineStart < chunk.length) pending.push(Buffer.from(chunk.subarray(lineStart)));
    position += bytesRead;
  }
  return { offset, tail: Buffer.concat(pending) };
}

async function guardOf(handle: fs.FileHandle, offset: number): Promise<string> {
  const length = Math.min(GUARD_BYTES, offset);
  if (length === 0) return "";
  const window = Buffer.alloc(length);
  const { bytesRead } = await handle.read(window, 0, length, offset - length);
  return createHash("sha1").update(window.subarray(0, bytesRead)).digest("hex");
}

async function listLogs(root: string, extension: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string, depth: number) => {
    if (depth > 8) return;
    let entries: Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path, depth + 1);
      else if (entry.isFile() && entry.name.endsWith(extension)) found.push(path);
    }
  };
  await walk(root, 0);
  return found;
}

/** Mistral Vibe's session folders: each one directly under `root` that has a CURRENT pointer. */
async function listVibeSessions(root: string): Promise<string[]> {
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => [] as Dirent[]);
  const dirs = entries.filter((entry) => entry.isDirectory()).map((entry) => join(root, entry.name));
  const marked = await Promise.all(
    dirs.map((dir) =>
      fs.stat(join(dir, "CURRENT")).then(
        (stat) => stat.isFile(),
        () => false,
      ),
    ),
  );
  return dirs.filter((_, index) => marked[index]);
}

function dedupeSources(sources: readonly UsageSource[]): UsageSource[] {
  const seen = new Set<string>();
  return sources.filter((source) => {
    const key = `${source.provider}:${resolve(source.dir).toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function validZone(timeZone: string | undefined): string {
  const fallback = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  if (!timeZone) return fallback;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone });
    return timeZone;
  } catch {
    return fallback;
  }
}

function dayFormatter(timeZone: string): (at: number) => string {
  const format = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  return (at) => format.format(at);
}

/** The day `days` before a YYYY-MM-DD day, counted on the calendar. */
function shiftDay(day: string, days: number): string {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(Date.UTC(year ?? 1970, (month ?? 1) - 1, (date ?? 1) - days)).toISOString().slice(0, 10);
}

/** "YYYY-MM-DDTHH" for the local hour an instant falls in. */
function hourFormatter(timeZone: string): (at: number) => string {
  const format = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  });
  return (at) => {
    const parts = Object.fromEntries(format.formatToParts(at).map((part) => [part.type, part.value]));
    return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}`;
  };
}

function emptyTokens(): UsageTokens {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
}

export function tokenSum(tokens: UsageTokens): number {
  return tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
}

type Spend = {
  tokens: UsageTokens;
  costUsd: number;
  unpricedTokens: number;
  requests: number;
  premiumUsd: number;
  cacheSavingsUsd: number;
  reportedUsd: number;
};

function emptySpend(): Spend {
  return {
    tokens: emptyTokens(),
    costUsd: 0,
    unpricedTokens: 0,
    requests: 0,
    premiumUsd: 0,
    cacheSavingsUsd: 0,
    reportedUsd: 0,
  };
}

/** One request's price, or undefined when neither a price row nor the agent's own figure is known. */
type EntryPrice = {
  costUsd: number;
  premiumUsd: number;
  cacheSavingsUsd: number;
  reportedUsd: number;
  custom: boolean;
};

function addSpend(into: Spend, entry: UsageEntry, price: EntryPrice | undefined): void {
  into.tokens.input += entry.input;
  into.tokens.output += entry.output;
  into.tokens.cacheRead += entry.cacheRead;
  into.tokens.cacheWrite += entry.cacheWrite;
  into.tokens.reasoning += entry.reasoning;
  into.requests += 1;
  if (!price) {
    into.unpricedTokens += entry.input + entry.output + entry.cacheRead + entry.cacheWrite;
    return;
  }
  into.costUsd += price.costUsd;
  into.premiumUsd += price.premiumUsd;
  into.cacheSavingsUsd += price.cacheSavingsUsd;
  into.reportedUsd += price.reportedUsd;
}

/**
 * Prices one request. A price the person set always wins. Otherwise a cost the agent wrote in its log is used as
 * is, split like the list price when the model has one; failing both, the listed price from the tokens.
 */
export function priceEntry(entry: UsageEntry, book: PriceBook = {}): EntryPrice | undefined {
  const found = resolvePrice(entry.model, book);
  const listed = found ? priceRequest(found.price, entry) : undefined;
  const custom = found?.source === "custom";
  const reported = custom ? undefined : entry.reportedUsd;
  if (reported === undefined) return listed ? { ...listed, reportedUsd: 0, custom } : undefined;
  const scale = listed && listed.costUsd > 0 ? reported / listed.costUsd : 0;
  return {
    costUsd: reported,
    premiumUsd: listed ? listed.premiumUsd * scale : 0,
    cacheSavingsUsd: listed?.cacheSavingsUsd ?? 0,
    reportedUsd: reported,
    custom: false,
  };
}

/** Copies of one request keep each count's largest value; a reply's lines can grow as it streams. */
export function mergeCopies(entries: readonly UsageEntry[]): UsageEntry[] {
  const merged: UsageEntry[] = [];
  const byKey = new Map<string, number>();
  for (const entry of entries) {
    if (!entry.key) {
      merged.push(entry);
      continue;
    }
    const index = byKey.get(entry.key);
    const held = index === undefined ? undefined : merged[index];
    if (index === undefined || !held) {
      byKey.set(entry.key, merged.length);
      merged.push(entry);
      continue;
    }
    const reportedUsd =
      held.reportedUsd === undefined || entry.reportedUsd === undefined
        ? (held.reportedUsd ?? entry.reportedUsd)
        : Math.max(held.reportedUsd, entry.reportedUsd);
    merged[index] = {
      ...held,
      input: Math.max(held.input, entry.input),
      output: Math.max(held.output, entry.output),
      cacheRead: Math.max(held.cacheRead, entry.cacheRead),
      cacheWrite: Math.max(held.cacheWrite, entry.cacheWrite),
      cacheWrite1h: Math.max(held.cacheWrite1h, entry.cacheWrite1h),
      reasoning: Math.max(held.reasoning, entry.reasoning),
      at: Math.min(held.at, entry.at),
      ...(reportedUsd !== undefined ? { reportedUsd } : {}),
    };
  }
  return merged;
}

/** The model a logged name counts as: the person's mapping when one matches, else the name itself. */
function aliasFor(model: string, aliases: Readonly<Record<string, string>>): string {
  const exact = aliases[model.trim()];
  if (exact) return exact;
  const name = normalizeModel(model);
  for (const [from, to] of Object.entries(aliases)) if (normalizeModel(from) === name) return to;
  return model;
}

const SPAN_DAYS: Partial<Record<UsageRange, number>> = { "7d": 7, "30d": 30, "90d": 90 };

export function aggregate(
  entries: readonly UsageEntry[],
  options: {
    range: UsageRange;
    timeZone: string;
    now: number;
    files: number;
    savedFiles?: number;
    sources?: UsageSourceRow[];
    book?: PriceBook;
    aliases?: Readonly<Record<string, string>>;
    prices?: UsagePrices | undefined;
  },
): UsageReport {
  const toDay = dayFormatter(options.timeZone);
  const toHour = hourFormatter(options.timeZone);
  const today = toDay(options.now);
  const hourly = options.range === "24h";
  const span = SPAN_DAYS[options.range];
  const firstAllowed = span === undefined ? undefined : shiftDay(today, span - 1);
  const sinceMs = hourly ? options.now - DAY_MS : undefined;
  const aliases = options.aliases ?? {};

  const totals = emptySpend();
  const providers = new Map<UsageProvider, Spend>();
  const models = new Map<
    string,
    Spend & { provider: UsageProvider; model: string; priced: boolean; customPrice: boolean; mappedFrom: Set<string> }
  >();
  const buckets = new Map<
    string,
    { tokens: number; costUsd: number; providers: Map<UsageProvider, { tokens: number; costUsd: number }> }
  >();
  let historyFrom: string | undefined;

  for (const raw of mergeCopies(entries)) {
    const day = toDay(raw.at);
    if (day > today) continue;
    if (historyFrom === undefined || day < historyFrom) historyFrom = day;
    if (
      sinceMs !== undefined
        ? raw.at < sinceMs || raw.at > options.now
        : firstAllowed !== undefined && day < firstAllowed
    )
      continue;
    const model = aliasFor(raw.model, aliases);
    const entry = model === raw.model ? raw : { ...raw, model };
    const price = priceEntry(entry, options.book);
    addSpend(totals, entry, price);

    const provider = providers.get(entry.provider) ?? emptySpend();
    addSpend(provider, entry, price);
    providers.set(entry.provider, provider);

    const modelKey = `${entry.provider}\u0000${model}`;
    const row = models.get(modelKey) ?? {
      ...emptySpend(),
      provider: entry.provider,
      model,
      priced: true,
      customPrice: false,
      mappedFrom: new Set<string>(),
    };
    addSpend(row, entry, price);
    if (!price) row.priced = false;
    if (price?.custom) row.customPrice = true;
    if (model !== raw.model) row.mappedFrom.add(raw.model);
    models.set(modelKey, row);

    const tokens = entry.input + entry.output + entry.cacheRead + entry.cacheWrite;
    const key = hourly ? toHour(entry.at) : day;
    const bucket = buckets.get(key) ?? { tokens: 0, costUsd: 0, providers: new Map() };
    bucket.tokens += tokens;
    bucket.costUsd += price?.costUsd ?? 0;
    const slice = bucket.providers.get(entry.provider) ?? { tokens: 0, costUsd: 0 };
    slice.tokens += tokens;
    slice.costUsd += price?.costUsd ?? 0;
    bucket.providers.set(entry.provider, slice);
    buckets.set(key, bucket);
  }

  const row = (key: string): UsageDay => {
    const bucket = buckets.get(key);
    return {
      date: key,
      tokens: bucket?.tokens ?? 0,
      costUsd: bucket?.costUsd ?? 0,
      providers: bucket
        ? [...bucket.providers].map(([provider, slice]) => ({ provider, tokens: slice.tokens, costUsd: slice.costUsd }))
        : [],
    };
  };

  const dayRows: UsageDay[] = [];
  let from: string | undefined;
  if (hourly) {
    // The 24 hours ending with the current one, so the chart shows quiet hours as gaps.
    const hourMs = 60 * 60 * 1000;
    const seenHours = new Set<string>();
    for (let index = 23; index >= 0; index--) {
      const key = toHour(options.now - index * hourMs);
      if (seenHours.has(key)) continue;
      seenHours.add(key);
      dayRows.push(row(key));
    }
    from = toDay(options.now - DAY_MS);
  } else {
    const earliest = [...buckets.keys()].sort()[0];
    from = firstAllowed ?? earliest;
    if (from !== undefined) {
      // Every day in the range gets a row, so the chart shows quiet days as gaps.
      let start = from;
      if (shiftDay(today, MAX_DAYS - 1) > start) start = shiftDay(today, MAX_DAYS - 1);
      for (let day = start, guard = 0; day <= today && guard < MAX_DAYS; day = shiftDay(day, -1), guard++) {
        dayRows.push(row(day));
      }
    }
  }

  const byWeight = (left: Spend, right: Spend) =>
    right.costUsd - left.costUsd || tokenSum(right.tokens) - tokenSum(left.tokens);
  const providerRows: UsageProviderRow[] = [...providers]
    .map(([provider, spend]) => ({ provider, ...spend }))
    .sort(byWeight);
  const modelRows: UsageModelRow[] = [...models.values()]
    .sort(byWeight)
    .slice(0, 300)
    .map(({ mappedFrom, ...rest }) => ({ ...rest, mappedFrom: [...mappedFrom].sort().slice(0, 50) }));

  return {
    range: options.range,
    timeZone: options.timeZone,
    resolution: hourly ? "hour" : "day",
    ...(from !== undefined ? { from } : {}),
    to: today,
    ...(historyFrom !== undefined ? { historyFrom } : {}),
    days: dayRows,
    providers: providerRows,
    models: modelRows,
    totals,
    files: options.files,
    savedFiles: options.savedFiles ?? 0,
    sources: options.sources ?? [],
    prices: options.prices ?? { source: "builtin" },
    generatedAt: new Date(options.now).toISOString(),
  };
}
