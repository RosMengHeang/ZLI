import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import type {
  FreeResets,
  PlanLimitProvider,
  PlanLimitReading,
  PlanLimitsResult,
  PlanLimitWindow,
  UseResetResult,
} from "@zli-v2/contracts";
import {
  FIVE_HOUR_WINDOW,
  MONTHLY_WINDOW,
  PlanLimitReading as PlanLimitReadingSchema,
  USUAL_LOGIN_ACCOUNT_ID,
  WEEKLY_WINDOW,
} from "@zli-v2/contracts";

import { writeFileAtomic } from "../browser-tool/browserTool.js";

/** What one reader learned. `retryAfterMs` asks the cache to wait longer than usual before the next try. */
export type LimitRead = {
  state: PlanLimitReading["state"];
  windows: PlanLimitWindow[];
  message?: string;
  plan?: string;
  freeResets?: FreeResets;
  retryAfterMs?: number;
  /** Distinguishes a local CLI timeout backoff from a provider HTTP 429 Retry-After backoff. */
  retryAfterKind?: "rate-limit" | "timeout";
};

/** One login to read: the usual one, or a saved sign-in account and the folder that holds its login. */
export type LimitTarget = { provider: PlanLimitProvider; accountId: string; configDir?: string };

export type LimitReader = (target: LimitTarget) => Promise<LimitRead>;

export type ResetOutcome = UseResetResult["outcome"];

/**
 * Spends one free reset, or resolves undefined when ZLI cannot use one for this provider. A throw means
 * it may or may not have been spent; the same key then finds out without spending another.
 */
export type ResetUser = (target: LimitTarget, idempotencyKey: string) => Promise<ResetOutcome | undefined>;

/** How long a reading is reused without asking the provider again. */
export const LIMITS_FRESH_MS = 5 * 60_000;
/** A manual refresh still waits this long after the last read, so clicks cannot flood the provider. */
export const LIMITS_MIN_REFRESH_MS = 60_000;
/** Transient errors retry quickly with exponential backoff up to LIMITS_FRESH_MS instead of sticking for 5 minutes. */
export const LIMITS_ERROR_RETRY_MS = 15_000;
/** How long a buddy waits for the first reading of a login before it is chosen without one. */
export const LIMITS_FIRST_READ_WAIT_MS = 4_000;
/** Providers take a few seconds to count a turn that just ended. */
const TURN_SETTLE_MS = 3_000;
/** Providers take a few seconds to report a window that just reset as empty. */
const RESET_GRACE_MS = 15_000;
/**
 * A local CLI timeout taking longer than this almost certainly spans a system sleep/wake cycle, so
 * its local timeout backoff is shortened rather than locking out the provider. Actual HTTP 429
 * rate-limit backoffs are never shortened.
 */
const SLEEP_INTERRUPTED_MS = 120_000;
/** Disk-cached readings older than this are discarded on startup instead of being shown as current. */
export const MAX_DISK_CACHE_AGE_MS = 24 * 3_600_000;

type Cached = {
  reading: PlanLimitReading;
  readAt: number;
  nextAt: number;
  backoffUntil: number;
  failures: number;
};

/**
 * Plan limits for every login ZLI knows, read in the background whether or not an agent runs. Readings
 * are cached per login; a failed read keeps the last windows and says why they may be old.
 */
export class PlanLimits {
  private readonly cache = new Map<string, Cached>();
  private readonly pending = new Map<string, Promise<PlanLimitReading>>();
  /** Logins whose turn ended while their limits were being read, too late to be sure that read counts it. */
  private readonly endedDuringRead = new Set<string>();
  private readonly resetsInFlight = new Map<string, Promise<UseResetResult | undefined>>();
  /** Keys of resets whose answer never came, kept so the next try cannot spend a second one. */
  private readonly unsettledResets = new Map<string, string>();
  private cacheLoad: Promise<void> | undefined;
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private targetsInFlight: { seq: number; promise: Promise<LimitTarget[]>; stash: boolean } | undefined;
  private targetsSeq = 0;
  private unconsumedTargets: LimitTarget[] | undefined;
  private activeTargetKeys: Set<string> | undefined;
  private pendingRefresh = false;

  constructor(
    private readonly options: {
      targets(): Promise<LimitTarget[]>;
      read: LimitReader;
      useReset?: ResetUser;
      now?: () => number;
      /**
       * Soft wait budget used only when a caller opts in with `partial: true`. Fast targets settle
       * and return within this window while slower ones keep running in the background and
       * `pending: true` tells polling callers to check again shortly.
       */
      waitMs?: number;
      /** Optional JSON file holding the last good readings so startup shows them immediately. */
      cachePath?: string;
    },
  ) {}

  async read(refresh = false, options?: { partial?: boolean }): Promise<PlanLimitsResult> {
    const startedAt = this.now();
    if (refresh) this.pendingRefresh = true;
    await this.loadDiskCache();
    const waitMs = options?.partial ? this.options.waitMs : undefined;
    // The partial budget covers discovery too: on a cold start targets() awaits a full provider
    // discovery, and holding disk-cached readings hostage to it is what the budget exists to stop.
    const targets =
      waitMs === undefined
        ? await this.getTargets(refresh).promise
        : await this.raceTargets(waitMs - (this.now() - startedAt), refresh);
    if (!targets) {
      // Discovery is still running, so the cache cannot be pruned yet; show it as it stands and
      // tell polling callers to ask again, which they do every couple of seconds.
      return { readings: [...this.cache.values()].map((entry) => entry.reading), pending: true };
    }
    const effectiveRefresh = refresh || this.pendingRefresh;
    this.pendingRefresh = false;
    const keys = new Set(targets.map(targetKey));
    this.activeTargetKeys = keys;
    let pruned = false;
    for (const key of this.cache.keys()) {
      if (!keys.has(key)) {
        this.cache.delete(key);
        pruned = true;
      }
    }
    if (pruned) this.scheduleDiskSave();

    const promises = targets.map((target) => this.readOne(target, effectiveRefresh));
    if (waitMs === undefined || targets.every((target) => !this.pending.has(targetKey(target)))) {
      return { readings: await Promise.all(promises) };
    }

    const settled = new Map<string, PlanLimitReading>();
    const tracked = targets.map((target, index) => {
      const key = targetKey(target);
      const promise = promises[index] as Promise<PlanLimitReading>;
      return promise.then((reading) => {
        settled.set(key, reading);
      });
    });

    const remainingMs = Math.max(0, waitMs - (this.now() - startedAt));
    if (remainingMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all(tracked),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, remainingMs);
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
    } else {
      await Promise.resolve();
    }

    const readings: PlanLimitReading[] = [];
    let hasPending = false;
    for (const target of targets) {
      const key = targetKey(target);
      const fresh = settled.get(key);
      if (fresh) {
        readings.push(fresh);
        continue;
      }
      hasPending = true;
      const cached = this.cache.get(key);
      if (cached) readings.push(cached.reading);
    }
    return hasPending ? { readings, pending: true } : { readings };
  }

  /**
   * The readings to choose a login by: the ones at hand, however long a slow reader takes. Only a login that was
   * never read is waited for, a few seconds at most, since not knowing it would look the same as nothing used.
   */
  async readKnown(waitMs = LIMITS_FIRST_READ_WAIT_MS): Promise<PlanLimitsResult> {
    const quick = await this.read(false, { partial: true });
    const keys = this.activeTargetKeys;
    if (!quick.pending || (keys && [...keys].every((key) => this.cache.has(key)))) return quick;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<PlanLimitsResult>((resolve) => {
      timer = setTimeout(
        () => resolve({ readings: [...this.cache.values()].map((entry) => entry.reading), pending: true }),
        waitMs,
      );
    });
    return Promise.race([this.read(), late]).finally(() => clearTimeout(timer));
  }

  /**
   * A turn ended on this login, so its reading is out of date: the next read asks the provider again, but never
   * within a minute of the last time, nor before a wait the provider or a failure asked for is over.
   */
  noteTurnEnded(login: Pick<LimitTarget, "provider" | "accountId">): void {
    const key = targetKey(login);
    if (this.pending.has(key)) this.endedDuringRead.add(key);
    const cached = this.cache.get(key);
    if (cached?.reading.state !== "ok") return;
    const due = Math.max(this.now() + TURN_SETTLE_MS, cached.readAt + LIMITS_MIN_REFRESH_MS, cached.backoffUntil);
    cached.nextAt = Math.min(cached.nextAt, due);
  }

  /**
   * Spends one of a login's free resets, then reads its limits again. Resolves undefined when the login is
   * gone or its provider has no way to do it. Two requests at once, as from two windows, spend one reset.
   */
  useReset(login: { provider: string; accountId: string }): Promise<UseResetResult | undefined> {
    const key = `${login.provider}:${login.accountId}`;
    const running = this.resetsInFlight.get(key);
    if (running) return running;
    const work = this.spendReset(key).finally(() => this.resetsInFlight.delete(key));
    this.resetsInFlight.set(key, work);
    return work;
  }

  private async spendReset(key: string): Promise<UseResetResult | undefined> {
    const target = (await this.options.targets()).find((candidate) => targetKey(candidate) === key);
    if (!target || !this.options.useReset) return undefined;
    const idempotencyKey = this.unsettledResets.get(key) ?? randomUUID();
    this.unsettledResets.set(key, idempotencyKey);
    const outcome = await this.options.useReset(target, idempotencyKey);
    this.unsettledResets.delete(key);
    if (!outcome) return undefined;
    // A read that began before the reset may still carry the old numbers.
    await this.pending.get(key);
    const cached = this.cache.get(key);
    if (cached) cached.nextAt = 0;
    return { outcome, reading: await this.readOne(target, false) };
  }

  private getTargets(fresh = false): { seq: number; promise: Promise<LimitTarget[]>; stash: boolean } {
    if (fresh) {
      this.unconsumedTargets = undefined;
    } else if (this.unconsumedTargets) {
      const targets = this.unconsumedTargets;
      this.unconsumedTargets = undefined;
      return { seq: this.targetsSeq, promise: Promise.resolve(targets), stash: false };
    }
    if (!this.targetsInFlight || fresh) {
      const seq = ++this.targetsSeq;
      const entry = {
        seq,
        stash: false,
        promise: this.options.targets().then(
          (targets) => {
            if (entry.stash && this.targetsSeq === seq) this.unconsumedTargets = targets;
            if (this.targetsInFlight?.seq === seq) this.targetsInFlight = undefined;
            return targets;
          },
          (error) => {
            if (this.targetsInFlight?.seq === seq) this.targetsInFlight = undefined;
            throw error;
          },
        ),
      };
      this.targetsInFlight = entry;
    }
    return this.targetsInFlight;
  }

  /** Waits for targets() within the budget left after the disk cache loaded; undefined while discovery runs. */
  private async raceTargets(budgetMs: number, fresh: boolean): Promise<LimitTarget[] | undefined> {
    if (!fresh && this.unconsumedTargets) {
      const targets = this.unconsumedTargets;
      this.unconsumedTargets = undefined;
      return targets;
    }
    const entry = this.getTargets(fresh);
    if (budgetMs <= 0) {
      entry.stash = true;
      return undefined;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      return await Promise.race([
        entry.promise,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve(undefined);
          }, budgetMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      entry.stash = timedOut;
    }
  }

  private readOne(target: LimitTarget, refresh: boolean): Promise<PlanLimitReading> {
    const key = targetKey(target);
    const running = this.pending.get(key);
    if (running) return running;
    const now = this.now();
    const cached = this.cache.get(key);
    const refreshAllowed =
      refresh &&
      now >= (cached?.backoffUntil ?? 0) &&
      (cached?.reading.state !== "ok" || now - cached.readAt >= LIMITS_MIN_REFRESH_MS);
    const due = !cached || now >= cached.nextAt || refreshAllowed;
    if (cached && !due) return Promise.resolve(cached.reading);
    const work = this.fetch(target, cached).finally(() => this.pending.delete(key));
    this.pending.set(key, work);
    return work;
  }

  private async fetch(target: LimitTarget, previousCached: Cached | undefined): Promise<PlanLimitReading> {
    const previous = previousCached?.reading;
    const startedAt = this.now();
    let read: LimitRead;
    try {
      read = await this.options.read(target);
    } catch {
      read = { state: "error", message: "The limits could not be read. ZLI will try again.", windows: [] };
    }
    const now = this.now();
    const sleepInterruptedTimeout =
      read.state === "error" && read.retryAfterKind === "timeout" && now - startedAt > SLEEP_INTERRUPTED_MS;
    const retryAfterMs = sleepInterruptedTimeout ? undefined : read.retryAfterMs;
    const plan = read.plan ?? previous?.plan;
    const freeResets = read.state === "ok" ? read.freeResets : previous?.freeResets;
    const base = {
      provider: target.provider,
      accountId: target.accountId,
      ...(plan ? { plan } : {}),
      ...(freeResets ? { freeResets } : {}),
    };
    const reading: PlanLimitReading =
      read.state === "ok"
        ? { ...base, state: "ok", windows: read.windows, checkedAt: new Date(now).toISOString() }
        : {
            ...base,
            state: read.state,
            ...(read.message ? { message: read.message } : {}),
            windows: previous?.windows ?? [],
            ...(previous?.checkedAt ? { checkedAt: previous.checkedAt } : {}),
          };
    const failures = read.state === "error" ? (previousCached?.failures ?? 0) + 1 : 0;
    const nextAt = retryAfterMs
      ? now + retryAfterMs
      : read.state === "error"
        ? now + errorRetryDelay(failures, sleepInterruptedTimeout ? read.retryAfterMs : undefined)
        : read.state === "expired"
          ? now + LIMITS_MIN_REFRESH_MS
          : nextReadAt(reading, now);
    const key = targetKey(target);
    if (this.activeTargetKeys && !this.activeTargetKeys.has(key)) return reading;
    this.cache.set(key, {
      reading,
      readAt: now,
      nextAt,
      backoffUntil: retryAfterMs ? now + retryAfterMs : 0,
      failures,
    });
    if (this.endedDuringRead.delete(key)) {
      const settled = this.cache.get(key);
      if (settled?.reading.state === "ok") settled.nextAt = Math.min(settled.nextAt, now + LIMITS_MIN_REFRESH_MS);
    }
    if (
      read.state === "ok" ||
      read.state === "signed-out" ||
      read.state === "unavailable" ||
      read.state === "expired"
    ) {
      this.scheduleDiskSave();
    }
    return reading;
  }

  /** Loads the disk cache once, sharing the in-flight read so concurrent readers all see the seed. */
  private loadDiskCache(): Promise<void> {
    this.cacheLoad ??= this.readDiskCache().catch(() => undefined);
    return this.cacheLoad;
  }

  private async readDiskCache(): Promise<void> {
    const cachePath = this.options.cachePath;
    if (!cachePath) return;
    try {
      const raw = await readFile(cachePath, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return;
      const now = this.now();
      for (const entry of parsed) {
        const result = PlanLimitReadingSchema.safeParse(entry);
        if (!result.success) continue;
        const checkedAtMs = result.data.checkedAt ? Date.parse(result.data.checkedAt) : Number.NaN;
        if (!Number.isFinite(checkedAtMs) || now - checkedAtMs > MAX_DISK_CACHE_AGE_MS) continue;
        const freshWindows = result.data.windows.filter((window) => {
          if (!window.resetsAt) return true;
          const resetsAtMs = Date.parse(window.resetsAt);
          return !Number.isFinite(resetsAtMs) || resetsAtMs > now;
        });
        if (freshWindows.length === 0) continue;
        const key = targetKey({
          provider: result.data.provider as PlanLimitProvider,
          accountId: result.data.accountId,
        });
        if (!this.cache.has(key)) {
          this.cache.set(key, {
            reading: { ...result.data, state: "ok", windows: freshWindows },
            readAt: 0,
            nextAt: 0,
            backoffUntil: 0,
            failures: 0,
          });
        }
      }
    } catch {
      // Missing or corrupt cache is harmless; live reads repopulate it.
    }
  }

  private scheduleDiskSave(): void {
    const cachePath = this.options.cachePath;
    if (!cachePath || this.saveTimer !== undefined) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.persistDiskCache(cachePath);
    }, 500);
    this.saveTimer.unref?.();
  }

  private async persistDiskCache(cachePath: string): Promise<void> {
    const readings: PlanLimitReading[] = [];
    for (const entry of this.cache.values()) {
      const { reading } = entry;
      // An expired sign-in keeps its windows in memory for the session, but persisting them would
      // restore stale numbers as current on the next start when the login needs a refresh.
      if (reading.state === "signed-out" || reading.state === "unavailable" || reading.state === "expired") continue;
      if (reading.windows.length === 0 || !reading.checkedAt) continue;
      // Preserve last-good windows even when a transient error occurs while another provider succeeds.
      readings.push({
        provider: reading.provider,
        accountId: reading.accountId,
        state: "ok",
        ...(reading.plan ? { plan: reading.plan } : {}),
        windows: reading.windows,
        checkedAt: reading.checkedAt,
      });
    }
    try {
      await writeFileAtomic(cachePath, JSON.stringify(readings));
    } catch {
      // Disk cache is best-effort.
    }
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}

/** Exponential backoff, never longer than a local timeout backoff dropped because the read spanned a sleep. */
function errorRetryDelay(failures: number, cappedAt?: number): number {
  const delay = Math.min(LIMITS_FRESH_MS, LIMITS_ERROR_RETRY_MS * 2 ** Math.max(0, failures - 1));
  return cappedAt === undefined ? delay : Math.min(delay, cappedAt);
}

/**
 * Usually a reading is reused for LIMITS_FRESH_MS. When a window resets sooner, its old share is
 * wrong from then on, so the next read comes just after the reset, but never within a minute.
 */
function nextReadAt(reading: PlanLimitReading, now: number): number {
  const resets = reading.windows
    .map((window) => (window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN))
    .filter((at) => Number.isFinite(at) && at > now);
  const soonest = Math.min(now + LIMITS_FRESH_MS, ...resets.map((at) => at + RESET_GRACE_MS));
  return Math.max(now + LIMITS_MIN_REFRESH_MS, soonest);
}

function targetKey(target: Pick<LimitTarget, "provider" | "accountId">): string {
  return `${target.provider}:${target.accountId}`;
}

/**
 * Fixed readings for the Electron integration harness, which runs no real agent CLI. Each login gets
 * the same numbers on every run, with reset times counted from now, in the shape each provider
 * reports: Claude with a model limit near full, Gemini per model only, Cursor by the month with its
 * pools. Saved accounts are weekly-only, like some Codex plans.
 */
export function mockLimitRead(target: LimitTarget, now = Date.now()): LimitRead {
  const window = (
    durationMinutes: number | undefined,
    usedPercent: number,
    resetMinutes: number,
    scope?: string,
  ): PlanLimitWindow => ({
    ...(scope ? { scope } : {}),
    ...(durationMinutes ? { durationMinutes } : {}),
    usedPercent,
    resetsAt: new Date(now + resetMinutes * 60_000).toISOString(),
  });
  if (target.accountId !== USUAL_LOGIN_ACCOUNT_ID) {
    return { state: "ok", plan: "plus", windows: [window(WEEKLY_WINDOW, 63, 2 * 1_440)] };
  }
  switch (target.provider) {
    case "claude-code":
      return {
        state: "ok",
        plan: "max",
        windows: [
          window(FIVE_HOUR_WINDOW, 86, 47),
          window(WEEKLY_WINDOW, 41, 3 * 1_440),
          window(WEEKLY_WINDOW, 92, 3 * 1_440, "Fable"),
        ],
      };
    case "codex":
      return {
        state: "ok",
        plan: "plus",
        windows: [window(FIVE_HOUR_WINDOW, 34, 130), window(WEEKLY_WINDOW, 12, 4 * 1_440)],
        freeResets: { available: 2, expiresAt: new Date(now + 9 * 1_440 * 60_000).toISOString() },
      };
    case "gemini":
    case "antigravity":
      return { state: "ok", windows: [window(undefined, 58, 540, "2.5 Pro"), window(undefined, 12, 540, "2.5 Flash")] };
    case "cursor-agent":
      return {
        state: "ok",
        windows: [window(MONTHLY_WINDOW, 44, 12 * 1_440), window(MONTHLY_WINDOW, 71, 12 * 1_440, "API models")],
      };
    case "droid":
      return {
        state: "ok",
        windows: [
          window(FIVE_HOUR_WINDOW, 22, 17),
          window(WEEKLY_WINDOW, 41, 3 * 1_440),
          window(MONTHLY_WINDOW, 70, 5 * 1_440),
        ],
      };
    case "kimi":
      return { state: "ok", windows: [window(FIVE_HOUR_WINDOW, 22, 190), window(WEEKLY_WINDOW, 35, 5 * 1_440)] };
    case "opencode":
      return {
        state: "ok",
        windows: [
          window(FIVE_HOUR_WINDOW, 8, 260),
          window(WEEKLY_WINDOW, 27, 6 * 1_440),
          window(MONTHLY_WINDOW, 51, 20 * 1_440),
        ],
      };
    case "devin":
      return { state: "ok", plan: "Max", windows: [window(WEEKLY_WINDOW, 19, 5 * 1_440)] };
  }
}

/** The harness's plans with their free resets, so using one there empties the windows and lowers the count. */
export function mockLimits(): { read: LimitReader; useReset: ResetUser } {
  const used = new Map<string, number>();
  return {
    read: async (target) => {
      const read = mockLimitRead(target);
      const spent = used.get(targetKey(target)) ?? 0;
      if (!read.freeResets || spent === 0) return read;
      return {
        ...read,
        windows: read.windows.map((window) => ({ ...window, usedPercent: 0 })),
        freeResets: { ...read.freeResets, available: Math.max(0, read.freeResets.available - spent) },
      };
    },
    useReset: async (target) => {
      const total = mockLimitRead(target).freeResets?.available;
      if (total === undefined) return undefined;
      const spent = used.get(targetKey(target)) ?? 0;
      if (spent >= total) return "none-left";
      used.set(targetKey(target), spent + 1);
      return "reset";
    },
  };
}
