import { createHash } from "node:crypto";
import { type Dirent, promises as fs } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import * as zlib from "node:zlib";

import {
  DEFAULT_USAGE_SETTINGS,
  USAGE_LOG_PROVIDERS,
  type UsageAccountRow,
  type UsageDay,
  type UsageFolder,
  type UsageGlance,
  type UsageModelRow,
  type UsagePrices,
  type UsageProviderRow,
  type UsageRange,
  type UsageReport,
  type UsageSettings,
  type UsageSourceRow,
  type UsageTokens,
  usageFolderKey,
} from "@zli-v2/contracts";

import { writeFileAtomic } from "../browser-tool/browserTool.js";
import { parseOpenCodeMessage, readAntigravity, readGoose, readOpenCode } from "./agentDatabases.js";
import type { LivePriceState } from "./LivePrices.js";
import {
  COPILOT_MARKERS,
  GEMINI_MARKERS,
  GROK_MARKERS,
  KIMI_MARKERS,
  parseCopilotLine,
  parseGeminiChat,
  parseGeminiLine,
  parseGrokLine,
  parseKimiLine,
  parseQwenLine,
  QWEN_MARKERS,
} from "./moreLogs.js";
import {
  customPriceTable,
  type ModelPrice,
  normalizeModel,
  type PriceBook,
  type PriceSource,
  priceRequest,
  resolvePrice,
} from "./pricing.js";
import { isUsageLog, type UsageSource } from "./sources.js";
import {
  type Billing,
  CLAUDE_MARKERS,
  CODEX_MARKERS,
  type CodexState,
  codexRequestKey,
  codexSnapshotKey,
  initialCodexState,
  parse,
  parseClaudeLine,
  parseClaudeRoute,
  parseCodexLine,
  parseDevinTranscript,
  parseDroidSettings,
  parseVibeSession,
  recordGrowth,
  type UsageEntry,
  type UsageProvider,
} from "./transcripts.js";

export type { UsageSource } from "./sources.js";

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
  /** The PARSER that read it. A log still on disk that an older one read is read again. */
  parser?: number;
  /** What later lines of the file depend on, for formats other than Codex's. */
  lines?: object | undefined;
  billing?: Billing | undefined;
  /** The log says its own counts are incomplete. */
  partial?: boolean;
  /** Where the next read of an OpenCode database begins. Not saved: rows can be renumbered while ZLI is closed. */
  starts?: Map<string, number>;
  /** The last row read of each table of an OpenCode database. */
  seen?: Record<string, number>;
};

/** Raised when reading a log finds more or other use than before, so saved reads are not trusted over the log. */
const PARSER = 2;

const CHUNK_BYTES = 256 * 1024;
const GUARD_BYTES = 64;
const NEWLINE = 0x0a;
const READ_CONCURRENCY = 4;
const STAT_CONCURRENCY = 32;
const MAX_DAYS = 3_650;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Use only ZLI still holds is saved soon; use that is still in a log can be read again, so it can wait. */
const SAVE_SOON_MS = 3_000;
const SAVE_DELAY_MS = 60_000;
/** With no report asked for in this long, nothing shows usage and what was read is let go from memory. */
const IDLE_MS = 2 * 60_000;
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
  calls?: number,
];

type SavedFile = Omit<FileState, "entries" | "tail" | "starts"> & { entries: SavedEntry[] };
type SavedHistory = { version: number; files: Record<string, SavedFile> };

function saveEntry(entry: UsageEntry): SavedEntry {
  const saved: SavedEntry = [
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
  if (entry.calls !== undefined) saved.push(entry.calls);
  return saved;
}

function loadEntry(provider: UsageProvider, saved: SavedEntry, codexSession: string): UsageEntry | undefined {
  if (!Array.isArray(saved) || saved.length < 11) return undefined;
  const [at, model, input, output, cacheRead, cacheWrite, cacheWrite1h, reasoning, fast, key, reportedUsd, calls] =
    saved;
  if (typeof at !== "number" || typeof model !== "string") return undefined;
  const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
  const entry: UsageEntry = {
    provider,
    at,
    model: intern(model),
    input: count(input),
    output: count(output),
    cacheRead: count(cacheRead),
    cacheWrite: count(cacheWrite),
    cacheWrite1h: count(cacheWrite1h),
    reasoning: count(reasoning),
    fast: fast === 1,
    ...(typeof key === "string" ? { key } : {}),
    ...(typeof reportedUsd === "number" && Number.isFinite(reportedUsd) ? { reportedUsd } : {}),
    ...(typeof calls === "number" ? { calls: count(calls) } : {}),
  };
  if (provider !== "codex") return entry;
  // Earlier versions keyed Codex requests by session, or not at all, which counted an archived rollout twice.
  const named = /^codex:([^:]*):([^:@]+)$/u.exec(entry.key ?? "");
  const canonical = named
    ? codexRequestKey(named[1] ?? "", named[2] ?? "")
    : (entry.key ?? codexSnapshotKey(codexSession, entry));
  return canonical ? { ...entry, key: canonical } : entry;
}

const names = new Map<string, string>();
/** One copy of each model name, since every logged line parses to a new one. */
function intern(name: string): string {
  const held = names.get(name);
  if (held !== undefined) return held;
  names.set(name, name);
  return name;
}

type LineFormat = {
  wants(line: Buffer): boolean;
  start(path: string): object;
  parse(line: string, state: object): UsageEntry[];
};

function lineFormat<State extends object>(
  markers: readonly string[],
  start: (path: string) => State,
  parse: (line: string, state: State) => UsageEntry[],
  alsoWants?: (line: Buffer) => boolean,
): LineFormat {
  const wanted = markers.map((marker) => Buffer.from(marker));
  return {
    wants: (line) => wanted.some((marker) => line.includes(marker)) || (alsoWants?.(line) ?? false),
    start,
    // A file's state is only ever the one its own format started.
    parse: (line, state) => parse(line, state as State),
  };
}

/** The session folder's name, which the file inside repeats for every session. */
const folderSession = (path: string) => ({ sessionId: basename(dirname(path)) });

type ClaudeState = { billing?: Billing };
const CLAUDE_ROUTE = Buffer.from('"api-request-route"');

const LINE_FORMATS: Partial<Record<UsageProvider, LineFormat>> = {
  "claude-code": lineFormat(
    CLAUDE_MARKERS,
    (): ClaudeState => ({}),
    (line, state) => {
      const billing = parseClaudeRoute(line);
      if (billing) state.billing = billing;
      return parseClaudeLine(line);
    },
    // These lines are short, so the long ones, which are most of a log, are not searched a second time.
    (line) => line.length < 1_024 && line.includes(CLAUDE_ROUTE),
  ),
  codex: lineFormat(CODEX_MARKERS, initialCodexState, parseCodexLine),
  gemini: lineFormat(
    GEMINI_MARKERS,
    (path) => ({ sessionId: basename(path).replace(/\.jsonl$/u, ""), model: "" }),
    parseGeminiLine,
  ),
  qwen: lineFormat(QWEN_MARKERS, () => ({}), parseQwenLine),
  // Kimi Code keeps each helper's log in the session's `agents` folder, under names other sessions repeat.
  kimi: lineFormat(
    KIMI_MARKERS,
    (path) => {
      const agents = dirname(dirname(path));
      const session = folderSession(path);
      if (basename(agents) !== "agents") return session;
      return { sessionId: `${basename(dirname(agents))}/${session.sessionId}` };
    },
    parseKimiLine,
  ),
  grok: lineFormat(GROK_MARKERS, folderSession, parseGrokLine),
  copilot: lineFormat(
    COPILOT_MARKERS,
    (path) => ({ ...folderSession(path), perCall: false, totals: {} }),
    parseCopilotLine,
  ),
};

/** Folders below a source that can hold logs. Agents keep other things beside them, some of it large. */
const DEPTH: Partial<Record<UsageProvider, number>> = { goose: 0, antigravity: 0, copilot: 1, opencode: 0 };
const MAX_DEPTH = 8;

/** A folder's logs and subfolders, reused until the folder's modified time moves. */
type Listing = { mtimeMs: number; readAt: number; dirs: string[]; files: string[] };
/** A folder changed this recently may change again without its modified time moving on coarse file systems. */
const SETTLED_MS = 2_000;

type Folder = UsageFolder & { paths: string[] };

/** The counted requests of every log, copies merged, with the folder each one came from. */
type View = {
  signature: string;
  entries: UsageEntry[];
  owners: Array<number | undefined>;
  folders: Folder[];
  billing: Array<Billing | undefined>;
  sources: UsageSourceRow[];
  files: number;
  savedFiles: number;
};

/**
 * Token use and list cost from the agents' own session logs on this computer. Log files are only read, never
 * written. Each file is remembered by size and modified time, and a file that only grew is read from where the last
 * read stopped, so a page can ask every couple of seconds. What was read is saved in ZLI's data folder, so use stays
 * counted after an agent deletes its old logs (Claude Code removes them after 30 days by default) and a restart does
 * not read everything again. Once nothing asks any more, it is let go from memory.
 */
export class UsageLog {
  private readonly files = new Map<string, FileState>();
  private readonly listings = new Map<string, Listing>();
  private readonly reports = new Map<string, { inputs: readonly unknown[]; report: UsageReport }>();
  private view: View | undefined;
  private scanning: Promise<View> | undefined;
  private loaded = false;
  private dirty = false;
  /** Something read since the last scan changed what counts. */
  private changed = false;
  /** Some unsaved use is no longer in any log. */
  private urgent = false;
  private saveTimer: NodeJS.Timeout | undefined;
  private saveAt = 0;
  private idleTimer: NodeJS.Timeout | undefined;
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
      /** How long after the last report memory is let go. */
      idleMs?: number;
      onIdle?: () => void;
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
    const [view, live] = await Promise.all([
      this.scanning,
      this.options.prices?.().catch(() => undefined) ?? Promise.resolve(undefined),
    ]);
    this.releaseWhenIdle();

    // Most reads of an open page find nothing new. Ranges move with the clock, so a report is reused for a minute.
    const inputs = [view, live?.table, live?.fetchedAt, settings, Math.floor(now / 60_000)];
    const cacheKey = `${range} ${zone}`;
    const held = this.reports.get(cacheKey);
    const generatedAt = new Date(now).toISOString();
    if (held?.inputs.every((input, index) => input === inputs[index])) return { ...held.report, generatedAt };

    const report = await inTurns(
      addUp(view.entries, {
        range,
        timeZone: zone,
        now,
        files: view.files,
        savedFiles: view.savedFiles,
        sources: view.sources,
        book: {
          custom: customPriceTable(settings.prices),
          ...(live?.table ? { live: live.table } : {}),
        },
        aliases: settings.aliases,
        prices: live ? { source: live.source, ...(live.fetchedAt ? { fetchedAt: live.fetchedAt } : {}) } : undefined,
        owners: view.owners,
        folders: view.folders,
        billing: view.billing,
      }),
    );
    if (this.reports.size >= 4) this.reports.clear();
    this.reports.set(cacheKey, { inputs, report });
    return report;
  }

  /** Writes any unsaved history now, for shutdown and tests. */
  async flush(): Promise<void> {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    await this.save();
  }

  private releaseWhenIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.release(), this.options.idleMs ?? IDLE_MS);
    this.idleTimer.unref?.();
  }

  private async release(): Promise<void> {
    if (this.scanning) return this.releaseWhenIdle();
    // Without a saved history this memory is the only record of deleted logs.
    if (this.options.historyPath) await this.flush();
    if (this.scanning || this.dirty) return this.releaseWhenIdle();
    if (this.options.historyPath) {
      this.files.clear();
      this.loaded = false;
      this.view = undefined;
    }
    this.listings.clear();
    this.reports.clear();
    this.options.onIdle?.();
  }

  /** The folders to read, each once, and a row for every folder ZLI knows. */
  private async sourcesFor(settings: UsageSettings, excluded: ReadonlySet<UsageProvider>) {
    const home = this.options.home;
    const off = new Set(settings.offFolders ?? []);
    const custom: UsageSource[] = settings.extraDirs.map((extra) => ({
      provider: extra.provider,
      dir: home && /^~(?=$|[\\/])/u.test(extra.dir) ? join(home, extra.dir.slice(1)) : extra.dir,
      origin: "custom",
    }));
    const candidates = [...(await this.options.sources()), ...custom].filter(
      (source) => !excluded.has(source.provider),
    );
    // A home reached twice, by a link or as a saved account's folder, is one home.
    const real = await Promise.all(candidates.map((source) => fs.realpath(source.dir).catch(() => undefined)));
    const seen = new Set<string>();
    const sources: Array<UsageSource & { folder: Folder }> = [];
    const folders = new Map<string, Folder>();
    candidates.forEach((source, index) => {
      const path = real[index] ?? resolve(source.dir);
      const identity = `${source.provider}:${process.platform === "win32" ? path.toLowerCase() : path}`;
      if (seen.has(identity)) return;
      seen.add(identity);
      const dir = source.home ?? source.dir;
      const key = usageFolderKey({ provider: source.provider, dir });
      const folder = folders.get(key) ?? {
        provider: source.provider,
        dir,
        origin: source.origin ?? "default",
        ...(source.accountId ? { accountId: source.accountId } : {}),
        files: 0,
        on: !off.has(key),
        paths: [],
      };
      folder.paths.push(source.dir);
      folders.set(key, folder);
      sources.push({ ...source, folder });
    });
    return { sources, folders: [...folders.values()] };
  }

  private async scan(settings: UsageSettings, now: number): Promise<View> {
    if (!this.loaded) await this.load();
    const excluded = new Set<UsageProvider>([...settings.excludedProviders, ...(settings.excludedAgents ?? [])]);
    const { sources, folders } = await this.sourcesFor(settings, excluded);
    const listed = new Map<string, { provider: UsageProvider; folder: Folder }>();
    const lists = await Promise.all(
      sources.map((source) => (source.folder.on ? this.list(source.provider, source.dir) : [])),
    );
    const legacy: UsageSourceRow[] = [];
    sources.forEach((source, index) => {
      const paths = lists[index] ?? [];
      let files = 0;
      for (const path of paths) {
        // A folder inside another one lists the same files again.
        if (listed.has(path)) continue;
        listed.set(path, { provider: source.provider, folder: source.folder });
        files += 1;
      }
      source.folder.files += files;
      const origin = source.origin ?? "default";
      const provider = USAGE_LOG_PROVIDERS.find((known) => known === source.provider);
      if (provider && origin !== "detected" && source.folder.on)
        legacy.push({ provider, dir: source.dir, origin, files });
    });

    const off = folders.filter((folder) => !folder.on);
    const left = (path: string, state: FileState) =>
      excluded.has(state.provider) || (!listed.has(path) && folderOf(off, path, state) !== undefined);
    this.retire(listed, left, settings, now);
    await this.readAll([...listed]);
    this.scheduleSave();

    const signature = JSON.stringify([folders, legacy, [...excluded]]);
    if (!this.view || this.changed || this.view.signature !== signature) {
      this.changed = false;
      this.view = await this.buildView(signature, listed, left, folders, legacy);
    }
    return this.view;
  }

  private async buildView(
    signature: string,
    listed: ReadonlyMap<string, { folder: Folder }>,
    left: (path: string, state: FileState) => boolean,
    folders: Folder[],
    sources: UsageSourceRow[],
  ): Promise<View> {
    const indexes = new Map(folders.map((folder, index) => [folder, index]));
    const counted: Array<{ state: FileState; entries: UsageEntry[]; owner: number | undefined }> = [];
    /** Copies of a session that holds only a running total are not added up; the fullest one counts. */
    const totals = new Map<string, number>();
    let savedFiles = 0;
    const add = (path: string, state: FileState, folder: Folder | undefined) => {
      const owner = folder && indexes.get(folder);
      const sessions = totalSessions(path, state);
      if (!sessions) counted.push({ state, entries: withTail(state.entries, state.tail), owner });
      for (const [session, entries] of sessions ?? []) {
        const item = { state, entries, owner };
        const held = totals.get(session);
        const other = held === undefined ? undefined : counted[held];
        if (held === undefined || !other) {
          totals.set(session, counted.length);
          counted.push(item);
        } else if (sessionSize(entries) > sessionSize(other.entries)) counted[held] = item;
      }
    };
    for (const [path, { folder }] of listed) {
      const state = this.files.get(path);
      if (!state) continue;
      add(path, state, folder);
      if (state.partial) folder.partialFiles = (folder.partialFiles ?? 0) + 1;
    }
    for (const [path, state] of this.files) {
      if (!state.gone || left(path, state)) continue;
      savedFiles += 1;
      add(path, state, folderOf(folders, path, state));
    }

    const billing: Array<Billing | undefined> = [];
    const billedAt: number[] = [];
    for (const { state, owner } of counted) {
      if (owner === undefined || !state.billing || state.mtimeMs <= (billedAt[owner] ?? 0)) continue;
      billing[owner] = state.billing;
      billedAt[owner] = state.mtimeMs;
    }
    const { entries, owners } = await inTurns(mergeOwned(counted));
    return { signature, entries, owners, folders, billing, sources, files: listed.size, savedFiles };
  }

  /**
   * Files not found this time keep their saved use, marked gone. Use older than the history limit is dropped
   * from them, and a gone file left with nothing is forgotten. Files of agents and folders turned off are left alone.
   */
  private retire(
    seen: ReadonlyMap<string, unknown>,
    left: (path: string, state: FileState) => boolean,
    settings: UsageSettings,
    now: number,
  ): void {
    const cutoff = settings.historyDays === "unlimited" ? undefined : now - settings.historyDays * DAY_MS;
    const mark = () => {
      this.dirty = true;
      this.changed = true;
    };
    for (const [path, state] of this.files) {
      if (seen.has(path)) {
        if (state.gone) {
          delete state.gone;
          if (merges(state.provider, path)) {
            // It can come back with less in it than ZLI knows of, so what is read next only adds to the saved use.
            Object.assign(state, { parser: PARSER, size: -1, guard: "" });
          } else {
            // Read as new, so a changed file is not mistaken for the saved one, which stands in until that succeeds.
            state.parser = 0;
          }
          mark();
        }
        continue;
      }
      if (left(path, state)) continue;
      if (!state.gone) {
        state.gone = true;
        state.entries = mergeCopies([...state.entries, ...state.tail]);
        state.tail = [];
        this.urgent = true;
        mark();
      }
      if (cutoff !== undefined) {
        const kept = keptSince(state, path, cutoff);
        if (kept.length !== state.entries.length) {
          state.entries = kept;
          mark();
        }
      }
      if (state.entries.length === 0) {
        this.files.delete(path);
        mark();
      }
    }
  }

  private async load(): Promise<void> {
    const path = this.options.historyPath;
    if (!path) {
      this.loaded = true;
      return;
    }
    let contents: string;
    try {
      contents = await fs.readFile(path, "utf8");
    } catch (error) {
      // Only a missing file means there is no history. Any other failure must not end in saving over it.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      this.loaded = true;
      return;
    }
    let saved: Partial<SavedHistory> = {};
    try {
      saved = (JSON.parse(contents) as Partial<SavedHistory> | null) ?? {};
    } catch {
      // Handled below, like any file this version cannot read.
    }
    if (saved.version !== HISTORY_VERSION || typeof saved.files !== "object" || saved.files === null) {
      await fs.copyFile(path, `${path}.unreadable`);
      this.loaded = true;
      return;
    }
    let older = false;
    for (const [file, raw] of Object.entries(saved.files)) {
      if (typeof raw !== "object" || raw === null || !Array.isArray(raw.entries)) continue;
      const session = typeof raw.codex?.sessionId === "string" ? raw.codex.sessionId : "";
      const entries = raw.entries
        .map((entry) => loadEntry(raw.provider, entry, session))
        .filter((entry): entry is UsageEntry => entry !== undefined);
      if (raw.parser === undefined) older = true;
      this.files.set(file, {
        provider: raw.provider,
        size: Number(raw.size) || 0,
        mtimeMs: Number(raw.mtimeMs) || 0,
        offset: Number(raw.offset) || 0,
        guard: typeof raw.guard === "string" ? raw.guard : "",
        entries: mergeCopies(entries),
        tail: [],
        codex: raw.codex ?? undefined,
        ...(raw.gone ? { gone: true } : {}),
        ...(typeof raw.parser === "number" ? { parser: raw.parser } : {}),
        ...(raw.lines ? { lines: raw.lines } : {}),
        ...(raw.billing ? { billing: raw.billing } : {}),
        ...(raw.partial ? { partial: true } : {}),
        ...(raw.seen ? { seen: raw.seen } : {}),
      });
    }
    // The first save after an update replaces reads by an older version, so that file is kept once, as it was.
    if (older) {
      await fs.copyFile(path, `${path}.bak`, fs.constants.COPYFILE_EXCL).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
    }
    this.changed = true;
    this.loaded = true;
  }

  private scheduleSave(): void {
    if (!this.options.historyPath || !this.dirty) return;
    const now = Date.now();
    const at = now + (this.urgent || this.view === undefined ? SAVE_SOON_MS : SAVE_DELAY_MS);
    if (this.saveTimer && this.saveAt <= at) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveAt = at;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.save();
    }, at - now);
    this.saveTimer.unref?.();
  }

  private save(): Promise<void> {
    const path = this.options.historyPath;
    if (!path || !this.dirty) return this.saving;
    this.dirty = false;
    this.urgent = false;
    const files: Record<string, SavedFile> = {};
    for (const [file, state] of this.files) {
      const { entries, tail: _tail, starts: _starts, ...rest } = state;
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

  private async list(provider: UsageProvider, root: string): Promise<string[]> {
    if (provider === "vibe") return listVibeSessions(root);
    if (provider !== "opencode") return this.walk(provider, root, DEPTH[provider] ?? MAX_DEPTH);
    const databases = await this.walk(provider, root, 0);
    // Older OpenCode kept a file per reply, and brought them into the database when it moved to one.
    return databases.length > 0 ? databases : this.walk(provider, join(root, "storage", "message"), 1);
  }

  private async walk(provider: UsageProvider, dir: string, depth: number): Promise<string[]> {
    let listing = this.listings.get(dir);
    try {
      const { mtimeMs } = await fs.stat(dir);
      if (listing?.mtimeMs !== mtimeMs || listing.readAt - mtimeMs < SETTLED_MS) {
        const readAt = Date.now();
        const entries = await fs.readdir(dir, { withFileTypes: true });
        listing = { mtimeMs, readAt, dirs: [], files: [] };
        for (const entry of entries) {
          const path = join(dir, entry.name);
          if (entry.isDirectory()) listing.dirs.push(path);
          else if (entry.isFile() && isUsageLog(provider, path)) listing.files.push(path);
        }
        this.listings.set(dir, listing);
      }
    } catch {
      this.listings.delete(dir);
      return [];
    }
    if (depth === 0 || listing.dirs.length === 0) return listing.files;
    const below = await Promise.all(listing.dirs.map((child) => this.walk(provider, child, depth - 1)));
    return [...listing.files, ...below.flat()];
  }

  private async readAll(listed: ReadonlyArray<[path: string, file: { provider: UsageProvider }]>): Promise<void> {
    const stale: Array<{ path: string; provider: UsageProvider }> = [];
    await each(listed, STAT_CONCURRENCY, async ([path, { provider }]) => {
      const known = this.files.get(path);
      if (known?.parser === PARSER && (await this.isCurrent(path, provider, known))) return;
      stale.push({ path, provider });
    });
    await each(stale, READ_CONCURRENCY, async ({ path, provider }) => {
      const known = this.files.get(path);
      // Reads by an older version only stand in until the log itself is read again.
      const state = await this.readFile(path, provider, known?.parser === PARSER ? known : undefined).catch(
        () => undefined,
      );
      if (!state) return;
      // A file caught half-written holds nothing. Saving that would lose known use, or date it all to the next read.
      if (known?.entries.length && state.entries.length === 0 && (merges(provider, path) || path.endsWith(".json")))
        return;
      for (const entry of state.entries) entry.model = intern(entry.model);
      this.files.set(path, { ...state, parser: PARSER });
      this.dirty = true;
      this.changed = true;
    });
  }

  private async isCurrent(path: string, provider: UsageProvider, known: FileState): Promise<boolean> {
    if (provider === "vibe") return known.guard === (await vibeFiles(path)).guard;
    if (DATABASES.has(provider) && path.endsWith(".db")) return known.guard === (await databaseGuard(path));
    const stat = await fs.stat(path).catch(() => undefined);
    return stat !== undefined && known.size === stat.size && known.mtimeMs === stat.mtimeMs;
  }

  /** Reads what is new in a log, given what is known of it. Undefined or a failure leaves what is known in place. */
  private async readFile(
    path: string,
    provider: UsageProvider,
    known: FileState | undefined,
  ): Promise<FileState | undefined> {
    if (provider === "vibe") return readVibeSession(path, known);
    if (DATABASES.has(provider) && path.endsWith(".db")) return readDatabase(path, provider, known);
    const handle = await fs.open(path, "r");
    try {
      const stat = await handle.stat();
      const base = { provider, size: stat.size, mtimeMs: stat.mtimeMs, tail: [], codex: undefined };
      if (path.endsWith(".json")) {
        const contents = await handle.readFile({ encoding: "utf8" });
        if (!parse(contents)) return undefined;
        const whole = { ...base, offset: stat.size, guard: "" };
        if (provider !== "droid") return { ...whole, entries: mergeCopies(parseDocument(provider, contents)) };
        const { totals, partial } = parseDroidSettings(contents);
        if (totals.length === 0 && known?.entries.length) return undefined;
        const session = basename(path, ".settings.json");
        const replies = await droidReplies(join(dirname(path), `${session}.jsonl`));
        const since = known?.entries.length ? known.mtimeMs : 0;
        const entries = recordGrowth(known?.entries ?? [], totals, `droid:${session}`, stat.mtimeMs, {
          all: replies,
          since,
        });
        return { ...whole, entries, ...(partial ? { partial } : {}) };
      }
      const format = LINE_FORMATS[provider];
      if (!format) return undefined;
      const packed = path.endsWith(".zst");
      const resume =
        !packed && known && stat.size >= known.offset && (await guardOf(handle, known.offset)) === known.guard;
      const state = structuredClone((resume ? (known.codex ?? known.lines) : undefined) ?? format.start(path));
      const read = (line: Buffer, into: UsageEntry[], from: object) => {
        if (format.wants(line)) into.push(...format.parse(line.toString("utf8"), from));
      };
      const fresh: UsageEntry[] = [];
      const splitter = new LineSplitter((line) => read(line, fresh, state));
      const start = resume ? known.offset : 0;
      if (packed) await unpack(handle, splitter);
      else await readFrom(handle, start, splitter);
      // A last line still being written is read for now but not remembered, so the next read sees it whole.
      const tail: UsageEntry[] = [];
      const rest = splitter.rest();
      if (rest.length > 0) read(rest, tail, structuredClone(state));
      const offset = packed ? stat.size : start + splitter.consumed;
      const billing = (state as ClaudeState).billing;
      return {
        ...base,
        offset,
        guard: packed ? "" : await guardOf(handle, offset),
        entries: resume ? addFresh(known.entries, fresh) : mergeCopies(fresh),
        tail,
        ...(provider === "codex" ? { codex: state as CodexState } : { lines: state }),
        ...(provider === "claude-code" && billing ? { billing } : {}),
      };
    } finally {
      await handle.close().catch(() => undefined);
    }
  }
}

/** Requests worked through before other work on this process gets a turn, a few milliseconds' worth. */
const SLICE = 10_000;

/** Runs sliced work to its end at once. */
function atOnce<Result>(work: Generator<undefined, Result>): Result {
  for (;;) {
    const step = work.next();
    if (step.done) return step.value;
  }
}

/** Runs sliced work with a pause after each slice, so chats keep streaming while a long history is added up. */
async function inTurns<Result>(work: Generator<undefined, Result>): Promise<Result> {
  for (;;) {
    const step = work.next();
    if (step.done) return step.value;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function each<Item>(
  items: readonly Item[],
  concurrency: number,
  work: (item: Item) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await work(items[next++] as Item);
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
}

function isInside(path: string, dir: string): boolean {
  return path.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);
}

function folderOf(folders: readonly Folder[], path: string, state: FileState): Folder | undefined {
  return folders.find(
    (folder) => folder.provider === state.provider && folder.paths.some((dir) => isInside(path, dir)),
  );
}

/** Whether reading a file adds to what is known of it: databases, and sessions that log only a running total. */
function merges(provider: UsageProvider, path: string): boolean {
  return provider === "droid" || provider === "vibe" || (DATABASES.has(provider) && path.endsWith(".db"));
}

/**
 * The entries a deleted log keeps under the history limit. A session known by its running total is kept until all of
 * it is too old, since a part left out would look like new use if its file came back.
 */
function keptSince(state: FileState, path: string, cutoff: number): UsageEntry[] {
  const recent = state.entries.filter((entry) => entry.at >= cutoff);
  if (!merges(state.provider, path) || recent.length === state.entries.length) return recent;
  if (state.provider === "droid" || state.provider === "vibe") return recent.length > 0 ? state.entries : [];
  if (state.provider !== "goose") return recent;
  const sessions = new Set(recent.map(gooseSession));
  return state.entries.filter((entry) => sessions.has(gooseSession(entry)));
}

/** Goose entries start their key with the session's and a space. */
function gooseSession(entry: UsageEntry): string {
  return entry.key?.split(" ")[0] ?? "";
}

function gooseSessions(entries: readonly UsageEntry[]): Map<string, UsageEntry[]> {
  const sessions = new Map<string, UsageEntry[]>();
  for (const entry of entries) {
    const session = gooseSession(entry);
    const own = sessions.get(session);
    if (own) own.push(entry);
    else sessions.set(session, [entry]);
  }
  return sessions;
}

/** The entries of each session that holds only a running total, or undefined for logs of single requests. */
function totalSessions(path: string, state: FileState): Map<string, UsageEntry[]> | undefined {
  if (state.provider === "goose") return gooseSessions(state.entries);
  if (state.provider !== "droid" && state.provider !== "vibe") return undefined;
  return new Map([[`${state.provider}:${basename(path)}`, state.entries]]);
}

function sessionSize(entries: readonly UsageEntry[]): number {
  return entries.reduce((sum, entry) => sum + entry.input + entry.output + entry.cacheRead + entry.cacheWrite, 0);
}

function withTail(entries: UsageEntry[], tail: UsageEntry[]): UsageEntry[] {
  return tail.length > 0 ? [...entries, ...tail] : entries;
}

function parseDocument(provider: UsageProvider, contents: string): UsageEntry[] {
  if (provider === "devin") return parseDevinTranscript(contents);
  if (provider === "gemini") return parseGeminiChat(contents);
  if (provider === "opencode") return parseOpenCodeMessage(contents);
  return [];
}

const DATABASES = new Set<UsageProvider>(["opencode", "goose", "antigravity"]);

/** SQLite adds to a write-ahead log beside the database first, so either file changing means new rows. */
async function databaseGuard(path: string): Promise<string> {
  const stats = await Promise.all([path, `${path}-wal`].map((file) => fs.stat(file).catch(() => undefined)));
  return stats.map((stat) => `${stat?.size ?? 0}:${stat?.mtimeMs ?? 0}`).join(" ");
}

async function readDatabase(path: string, provider: UsageProvider, known: FileState | undefined): Promise<FileState> {
  // Taken before the read, so rows written during it are read next time.
  const guard = await databaseGuard(path);
  const { mtimeMs } = await fs.stat(path);
  const held = known?.entries ?? [];
  const starts = new Map(known?.guard ? known.starts : undefined);
  const seen = { ...(known?.guard ? known.seen : {}) };
  let entries: UsageEntry[];
  if (provider === "antigravity") entries = addFresh(held, await readAntigravity(path));
  else if (provider === "opencode") {
    // A reply's row is written when it starts and filled in as it goes, so the last day is read again. A database
    // that was away can hold older rows ZLI does not know, so that one is read whole.
    const newest = known?.guard ? held.reduce((latest, entry) => Math.max(latest, entry.at), 0) : 0;
    entries = addFresh(held, await readOpenCode(path, Math.max(0, newest - DAY_MS), starts, seen));
  } else {
    const sessions = gooseSessions(held);
    for (const { id, total, at } of await readGoose(path)) {
      const key = `goose:${encodeURIComponent(id)}`;
      sessions.set(key, recordGrowth(sessions.get(key) ?? [], [total], `${key} `, at, { all: [], since: 0 }));
    }
    entries = [...sessions.values()].flat();
  }
  return { provider, size: 0, mtimeMs, offset: 0, guard, entries, tail: [], codex: undefined, starts, seen };
}

/** The files a Vibe session's counts come from, and a hash that changes whenever any of them does. */
async function vibeFiles(dir: string): Promise<{ guard: string; journals: string[] }> {
  const journalDir = join(dir, "journal");
  const journals = (await fs.readdir(journalDir).catch(() => [] as string[]))
    .filter((name) => name.endsWith(".jsonl"))
    .sort()
    .map((name) => join(journalDir, name));
  const watched = [join(dir, "CURRENT"), join(dir, "meta.json"), ...journals];
  const stats = await Promise.all(watched.map((path) => fs.stat(path).catch(() => undefined)));
  const signature = stats.map((stat, index) => `${watched[index]}:${stat?.size ?? -1}:${stat?.mtimeMs ?? -1}`);
  return { guard: createHash("sha1").update(signature.join("\n")).digest("hex"), journals };
}

/** A Vibe session is a folder whose files Vibe rewrites, so it is read whole whenever any of them changed. */
async function readVibeSession(dir: string, known: FileState | undefined): Promise<FileState | undefined> {
  const { guard, journals } = await vibeFiles(dir);
  const pointer = JSON.parse(await fs.readFile(join(dir, "CURRENT"), "utf8")) as { generation?: unknown };
  const generation =
    typeof pointer.generation === "string" && /^\d+$/u.test(pointer.generation) ? pointer.generation : undefined;
  const read = (path: string) => fs.readFile(path, "utf8").catch(() => undefined);
  const generationDir = generation ? join(dir, "generations", generation) : undefined;
  const [meta, checkpoint, projection, lines] = await Promise.all([
    read(join(dir, "meta.json")),
    generationDir ? read(join(generationDir, "checkpoint.json")) : undefined,
    generationDir ? read(join(generationDir, "projection-state.json")) : undefined,
    Promise.all(journals.map(read)),
  ]);
  // Vibe is between generations, or still writing this one; its files change without CURRENT saying so.
  const written = [checkpoint, projection].filter((contents) => contents !== undefined);
  if (generation && (written.length === 0 || written.some((contents) => !parse(contents)))) return undefined;
  const session = parseVibeSession({
    sessionId: basename(dir),
    ...(meta ? { meta } : {}),
    ...(checkpoint ? { checkpoint } : {}),
    ...(projection ? { projection } : {}),
    journals: lines.filter((journal): journal is string => journal !== undefined),
  });
  const entries = session
    ? recordGrowth(known?.entries ?? [], [session.total], `vibe:${basename(dir)}`, session.at, { all: [], since: 0 })
    : [];
  return {
    provider: "vibe",
    size: 0,
    mtimeMs: session?.at ?? 0,
    offset: 0,
    guard,
    entries,
    tail: [],
    codex: undefined,
  };
}

const ASSISTANT = Buffer.from('"role":"assistant"');
const TIMESTAMP = Buffer.from('"timestamp":"');
const MESSAGE = Buffer.from('"message":');

/** When each reply of a Droid session was logged. Only the times are taken from the chat. */
async function droidReplies(path: string): Promise<number[]> {
  const times: number[] = [];
  const handle = await fs.open(path, "r").catch(() => undefined);
  if (!handle) return times;
  try {
    const splitter = new LineSplitter((line) => {
      const message = line.indexOf(MESSAGE);
      const start = line.indexOf(TIMESTAMP);
      // The line's own time comes before its message; a time after that could be part of what was said.
      if (message === -1 || start === -1 || start > message || line.indexOf(ASSISTANT, message) === -1) return;
      const from = start + TIMESTAMP.length;
      const at = Date.parse(line.toString("latin1", from, line.indexOf('"', from)));
      if (!Number.isNaN(at)) times.push(at);
    });
    await readFrom(handle, 0, splitter);
  } finally {
    await handle.close().catch(() => undefined);
  }
  return times;
}

/** Cuts chunks into lines. `consumed` counts the bytes up to the end of the last whole line. */
class LineSplitter {
  consumed = 0;
  private pending: Buffer[] = [];
  private pendingBytes = 0;

  constructor(private readonly onLine: (line: Buffer) => void) {}

  /** The chunk may be reused after this returns. */
  push(chunk: Buffer): void {
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf(NEWLINE, start);
      if (newline === -1) break;
      const piece = chunk.subarray(start, newline);
      this.consumed += this.pendingBytes + piece.length + 1;
      this.onLine(this.pending.length > 0 ? Buffer.concat([...this.pending, piece]) : piece);
      this.pending = [];
      this.pendingBytes = 0;
      start = newline + 1;
    }
    if (start < chunk.length) {
      this.pending.push(Buffer.from(chunk.subarray(start)));
      this.pendingBytes += chunk.length - start;
    }
  }

  rest(): Buffer {
    return Buffer.concat(this.pending);
  }
}

async function readFrom(handle: fs.FileHandle, start: number, splitter: LineSplitter): Promise<void> {
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  let position = start;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, CHUNK_BYTES, position);
    if (bytesRead === 0) return;
    splitter.push(buffer.subarray(0, bytesRead));
    position += bytesRead;
  }
}

/** Codex packs older rollouts with zstd. */
async function unpack(handle: fs.FileHandle, splitter: LineSplitter): Promise<void> {
  await pipeline(
    handle.createReadStream({ start: 0, autoClose: false }),
    zlib.createZstdDecompress(),
    async (unpacked: AsyncIterable<Buffer>) => {
      for await (const chunk of unpacked) splitter.push(chunk);
    },
  );
}

async function guardOf(handle: fs.FileHandle, offset: number): Promise<string> {
  const length = Math.min(GUARD_BYTES, offset);
  if (length === 0) return "";
  const window = Buffer.alloc(length);
  const { bytesRead } = await handle.read(window, 0, length, offset - length);
  return createHash("sha1").update(window.subarray(0, bytesRead)).digest("hex");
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

/** Every zone's days and hours start on a quarter hour, so one lookup serves all requests in it. */
function perQuarterHour(format: (at: number) => string): (at: number) => string {
  const known = new Map<number, string>();
  return (at) => {
    const quarter = Math.floor(at / (15 * 60 * 1000));
    let label = known.get(quarter);
    if (label === undefined) {
      label = format(at);
      known.set(quarter, label);
    }
    return label;
  };
}

/** The Monday of a YYYY-MM-DD day's week. */
function weekStart(day: string): string {
  return shiftDay(day, (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7);
}

function glanceOf([today, week, month]: Array<UsageGlance["today"]>): { glance?: UsageGlance } {
  return today && week && month ? { glance: { today, week, month } } : {};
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
  if (entry.cacheWrite1h > 0) into.tokens.cacheWrite1h = (into.tokens.cacheWrite1h ?? 0) + entry.cacheWrite1h;
  into.requests += entry.calls ?? 1;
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
  return priceWith(entry, resolvePrice(entry.model, book));
}

/** Agents whose entries add up several requests, so no single prompt's length is known. */
const SUMMED = new Set<UsageProvider>(["droid", "vibe", "goose", "grok"]);

function priceWith(
  entry: UsageEntry,
  found: { price: ModelPrice; source: PriceSource } | undefined,
): EntryPrice | undefined {
  const listed = found ? priceRequest(found.price, entry, SUMMED.has(entry.provider)) : undefined;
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
  return atOnce(mergeOwned([{ entries, owner: undefined }])).entries;
}

/**
 * Adds what a read found to a log's known entries, whose copies are merged already. Only the new entries are indexed:
 * a live log gains a few at a time, however long its history.
 */
function addFresh(known: readonly UsageEntry[], fresh: readonly UsageEntry[]): UsageEntry[] {
  const added = new Map(mergeCopies(fresh).map((entry, index) => [entry.key ?? index, entry]));
  if (added.size === 0) return [...known];
  const entries = known.map((held) => {
    const copy = held.key === undefined ? undefined : added.get(held.key);
    if (!copy || held.key === undefined) return held;
    added.delete(held.key);
    return mergeCopy(held, copy);
  });
  return entries.concat([...added.values()]);
}

/** Merges copies across groups of entries. A request belongs to the first group that has it. */
function* mergeOwned<Owner>(
  groups: ReadonlyArray<{ entries: readonly UsageEntry[]; owner: Owner }>,
): Generator<undefined, { entries: UsageEntry[]; owners: Owner[] }> {
  const merged: UsageEntry[] = [];
  const owners: Owner[] = [];
  const byKey = new Map<string, number>();
  let done = 0;
  for (const { entries, owner } of groups) {
    for (const entry of entries) {
      if (++done % SLICE === 0) yield;
      const index = entry.key ? byKey.get(entry.key) : undefined;
      const held = index === undefined ? undefined : merged[index];
      if (index === undefined || !held) {
        if (entry.key) byKey.set(entry.key, merged.length);
        merged.push(entry);
        owners.push(owner);
      } else merged[index] = mergeCopy(held, entry);
    }
  }
  return { entries: merged, owners };
}

function mergeCopy(held: UsageEntry, entry: UsageEntry): UsageEntry {
  const reportedUsd =
    held.reportedUsd === undefined || entry.reportedUsd === undefined
      ? (held.reportedUsd ?? entry.reportedUsd)
      : Math.max(held.reportedUsd, entry.reportedUsd);
  return {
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

/** The model a logged name counts as: the person's mapping when one matches, else the name itself. */
function aliasFor(model: string, aliases: Readonly<Record<string, string>>): string {
  const exact = aliases[model.trim()];
  if (exact) return exact;
  const name = normalizeModel(model);
  for (const [from, to] of Object.entries(aliases)) if (normalizeModel(from) === name) return to;
  return model;
}

const SPAN_DAYS: Partial<Record<UsageRange, number>> = { "7d": 7, "30d": 30, "90d": 90 };

type ReportOptions = {
  range: UsageRange;
  timeZone: string;
  now: number;
  files: number;
  savedFiles?: number;
  sources?: UsageSourceRow[];
  book?: PriceBook;
  aliases?: Readonly<Record<string, string>>;
  prices?: UsagePrices | undefined;
  /** The index in `folders` each entry came from, and how that folder's latest session signed in. */
  owners?: ReadonlyArray<number | undefined>;
  folders?: ReadonlyArray<UsageFolder>;
  billing?: ReadonlyArray<Billing | undefined>;
};

export function aggregate(entries: readonly UsageEntry[], options: ReportOptions): UsageReport {
  return atOnce(addUp(entries, options));
}

function* addUp(entries: readonly UsageEntry[], options: ReportOptions): Generator<undefined, UsageReport> {
  const toDay = perQuarterHour(dayFormatter(options.timeZone));
  const toHour = perQuarterHour(hourFormatter(options.timeZone));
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
  let lastAt = 0;
  const accounts = new Map<string, Omit<UsageAccountRow, keyof Spend> & Spend>();
  const periods = [today, weekStart(today), `${today.slice(0, 7)}-01`].map((from) => ({ from, ...emptySpend() }));
  /** Each logged name's counted name and price, worked out once. */
  const priced = new Map<string, { model: string; found: ReturnType<typeof resolvePrice> }>();

  // Callers with owners have merged copies already.
  const requests = options.owners ? entries : mergeCopies(entries);
  for (const [position, raw] of requests.entries()) {
    if (position % SLICE === SLICE - 1) yield;
    const day = toDay(raw.at);
    if (day > today) continue;
    if (historyFrom === undefined || day < historyFrom) historyFrom = day;
    if (raw.at > lastAt && raw.at <= options.now) lastAt = raw.at;
    let pricing = priced.get(raw.model);
    if (!pricing) {
      const counted = aliasFor(raw.model, aliases);
      pricing = { model: counted, found: resolvePrice(counted, options.book) };
      priced.set(raw.model, pricing);
    }
    const { model } = pricing;
    const entry = model === raw.model ? raw : { ...raw, model };
    const price = priceWith(entry, pricing.found);
    for (const period of periods) if (day >= period.from) addSpend(period, entry, price);
    if (
      sinceMs !== undefined
        ? raw.at < sinceMs || raw.at > options.now
        : firstAllowed !== undefined && day < firstAllowed
    )
      continue;
    addSpend(totals, entry, price);

    const owner = options.owners?.[position];
    const folder = owner === undefined ? undefined : options.folders?.[owner];
    const accountKey = `${entry.provider}\u0000${folder?.dir ?? ""}`;
    let account = accounts.get(accountKey);
    if (!account) {
      const billing = owner === undefined ? undefined : options.billing?.[owner];
      account = {
        provider: entry.provider,
        ...(folder ? { dir: folder.dir, origin: folder.origin } : {}),
        ...(folder?.accountId ? { accountId: folder.accountId } : {}),
        ...(billing ? { billing } : {}),
        ...emptySpend(),
      };
      accounts.set(accountKey, account);
    }
    addSpend(account, entry, price);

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
    ...glanceOf(periods),
    accounts: [...accounts.values()].sort(byWeight).slice(0, 300),
    ...(options.folders
      ? {
          folders: options.folders
            // A usual folder of an agent that is not used here says nothing.
            .filter((folder) => folder.files > 0 || !folder.on || folder.origin === "custom")
            .slice(0, 300)
            .map(({ provider, dir, origin, accountId, files, on, partialFiles }) => ({
              provider,
              dir,
              origin,
              files,
              on,
              ...(accountId ? { accountId } : {}),
              ...(partialFiles ? { partialFiles } : {}),
            })),
        }
      : {}),
    ...(lastAt > 0 ? { lastRequestAt: new Date(lastAt).toISOString() } : {}),
  };
}
