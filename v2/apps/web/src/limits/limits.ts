import {
  DAILY_WINDOW,
  MONTHLY_WINDOW,
  PLAN_LIMIT_PROVIDERS,
  type PlanLimitProvider,
  type PlanLimitReading,
  PlanLimitsResult,
  type PlanLimitWindow,
  type RpcResponse,
  type RuntimeProjection,
  USUAL_LOGIN_ACCOUNT_ID,
  UseResetResult,
  WEEKLY_WINDOW,
} from "@zli-v2/contracts";
import { useEffect, useRef } from "react";

import { makeCommandId } from "../runtime/commandId.js";
import { useRuntime, useRuntimeSelector } from "../runtime/RuntimeProvider.js";
import { useExternalStore } from "../runtime/useExternalStore.js";

type Dispatch = (request: unknown) => Promise<RpcResponse | undefined>;

/** The runtime caches readings for 5 minutes, so polling faster would only repeat them. */
export const LIMITS_POLL_MS = 5 * 60_000;
/** Used at or above this share, a window shows as nearly spent. */
export const LIMIT_WARN_PERCENT = 80;
/** Most windows a row shows; the tightest model limits come after the whole-plan ones. */
const MAX_WINDOWS = 3;

async function readPlanLimitsResult(
  dispatch: Dispatch,
  refresh = false,
  partial = false,
): Promise<{ readings: PlanLimitReading[]; pending: boolean }> {
  const response = await dispatch({
    protocolVersion: 1,
    commandId: makeCommandId(),
    command: {
      type: "limits.read",
      ...(refresh ? { refresh: true } : {}),
      ...(partial ? { partial: true } : {}),
    },
  });
  if (!response) throw new Error("ZLI is not connected to its runtime.");
  if (!response.accepted) {
    if (response.error.code === "unavailable") return { readings: [], pending: false };
    throw new Error(response.error.message);
  }
  const parsed = PlanLimitsResult.safeParse(response.result);
  if (!parsed.success) throw new Error("The runtime sent an unexpected reply.");
  return { readings: parsed.data.readings, pending: parsed.data.pending === true };
}

export async function readPlanLimits(dispatch: Dispatch, refresh = false): Promise<PlanLimitReading[]> {
  return (await readPlanLimitsResult(dispatch, refresh, false)).readings;
}

/** Past two polls and a minute, a reading no longer says how much is used now. */
const LIMITS_OLD_MS = 2 * LIMITS_POLL_MS + 60_000;

/** Whether a reading's numbers are from an earlier time: its last read failed, or it was not read for a while. */
export function isOldReading(reading: PlanLimitReading, now: number): boolean {
  if (reading.state !== "ok") return true;
  const checkedAt = reading.checkedAt ? Date.parse(reading.checkedAt) : Number.NaN;
  return Number.isFinite(checkedAt) && now - checkedAt > LIMITS_OLD_MS;
}

/** The key that matches a reading to the agent using that login. */
export function limitKey(provider: string, accountId: string | undefined): string {
  return `${provider}:${accountId ?? USUAL_LOGIN_ACCOUNT_ID}`;
}

/**
 * Whether a login belongs on the card. A login with no plan limits (an API key, say) never does, and
 * neither does one that is signed out or whose sign-in went stale: it cannot run, so Settings is where it
 * shows. The usual login shows only once its windows were read. A saved, signed-in account says why it
 * has no numbers.
 */
export function showsReading(reading: PlanLimitReading): boolean {
  if (reading.state === "unavailable" || reading.state === "signed-out" || reading.state === "expired") return false;
  if (reading.accountId === USUAL_LOGIN_ACCOUNT_ID) return reading.windows.length > 0;
  return reading.state !== "ok" || reading.windows.length > 0;
}

/** The agents with at least one login on the card, in a fixed order so a list of them stays put. */
export function limitProviders(readings: readonly PlanLimitReading[]): PlanLimitProvider[] {
  const shown = new Set<string>(readings.filter(showsReading).map((reading) => reading.provider));
  return PLAN_LIMIT_PROVIDERS.filter((provider) => shown.has(provider));
}

/**
 * The windows a row shows, shortest first. Every whole-plan window the provider reports shows, and
 * only those: a weekly-only plan gets one circle, not an empty 5-hour one. A model limit shows when
 * it is the one that will stop the agent, or always when the plan is limited only per model, as
 * Gemini is. A paid monthly cap shows only when the plan has no windows. A fallback pool, such as
 * Droid Core, shows its fullest window once a plan window is used up, next to the one that ran out,
 * since the agent now runs on it; before then only when it is nearly full itself.
 */
export function visibleWindows(reading: Pick<PlanLimitReading, "windows">): PlanLimitWindow[] {
  const plan = reading.windows
    .filter((window) => window.kind !== "spend" && window.kind !== "fallback" && !window.scope)
    .sort((left, right) => (left.durationMinutes ?? 0) - (right.durationMinutes ?? 0));
  const fallback = reading.windows
    .filter((window) => window.kind === "fallback")
    .sort((left, right) => right.usedPercent - left.usedPercent)[0];
  const usedUp = plan.find((window) => window.usedPercent >= 100);
  if (usedUp && fallback) return [usedUp, fallback];
  const weekly = Math.max(
    0,
    ...plan.filter((window) => (window.durationMinutes ?? 0) >= WEEKLY_WINDOW).map((window) => window.usedPercent),
  );
  const scoped = reading.windows
    .filter(
      (window) =>
        window.kind !== "spend" &&
        window.kind !== "fallback" &&
        window.scope &&
        (plan.length === 0 || window.usedPercent >= LIMIT_WARN_PERCENT || window.usedPercent > weekly),
    )
    .sort((left, right) => right.usedPercent - left.usedPercent);
  const nearlyFull = fallback && fallback.usedPercent >= LIMIT_WARN_PERCENT ? [fallback] : [];
  const spend = plan.length === 0 ? reading.windows.filter((window) => window.kind === "spend") : [];
  // A nearly full fallback pool takes the last circle, so it is not cut behind the plan's windows.
  const shown = [...plan, ...scoped].slice(0, MAX_WINDOWS - nearlyFull.length);
  return [...shown, ...nearlyFull, ...spend].slice(0, MAX_WINDOWS);
}

/**
 * The windows a login's card and its Settings block list: what the row shows, plus every window of a
 * fallback pool such as Droid Core, after the plan's own, so all of that pool is in view.
 */
export function detailWindows(reading: Pick<PlanLimitReading, "windows">): PlanLimitWindow[] {
  const fallback = reading.windows
    .filter((window) => window.kind === "fallback")
    .sort((left, right) => (left.durationMinutes ?? 0) - (right.durationMinutes ?? 0));
  if (fallback.length === 0) return visibleWindows(reading);
  return [...visibleWindows({ windows: reading.windows.filter((window) => window.kind !== "fallback") }), ...fallback];
}

/**
 * A list's windows split for display: the plan's own and other limits first, then one group per fallback
 * pool, which a list shows under the pool's name with plain "5h", "Week", "Month" labels.
 */
export function windowGroups(windows: readonly PlanLimitWindow[]): {
  own: PlanLimitWindow[];
  pools: Array<{ scope: string; windows: PlanLimitWindow[] }>;
} {
  const own: PlanLimitWindow[] = [];
  const pools: Array<{ scope: string; windows: PlanLimitWindow[] }> = [];
  for (const window of windows) {
    if (window.kind !== "fallback" || !window.scope) {
      own.push(window);
      continue;
    }
    const pool = pools.find((entry) => entry.scope === window.scope);
    if (pool) pool.windows.push(window);
    else pools.push({ scope: window.scope, windows: [window] });
  }
  return { own, pools };
}

/** "5h", "Week", "Month": a window named by its length alone, for a list that already names its pool. */
export function windowLengthLabel(window: PlanLimitWindow): string {
  return lengthLabel(window.durationMinutes);
}

/**
 * A short name for a circle: "5h", "Day", "Week", "Month", a model name, or "Extra" for a paid cap. A
 * fallback pool has one window per length, so its name carries the length: "Droid Core 5h".
 */
export function windowLabel(window: PlanLimitWindow): string {
  if (window.kind === "spend") return "Extra";
  if (window.kind === "fallback" && window.scope) return `${window.scope} ${lengthLabel(window.durationMinutes)}`;
  return window.scope ?? lengthLabel(window.durationMinutes);
}

function lengthLabel(minutes: number | undefined): string {
  if (minutes === undefined) return "Limit";
  if (minutes === DAILY_WINDOW) return "Day";
  if (minutes === WEEKLY_WINDOW) return "Week";
  if (Math.abs(minutes - MONTHLY_WINDOW) <= 3 * DAILY_WINDOW) return "Month";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < DAILY_WINDOW) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes / DAILY_WINDOW)}d`;
}

/** The spoken name of a window, as in "5-hour" or "Fable weekly", for "the … limit". */
export function windowName(window: PlanLimitWindow): string {
  if (window.kind === "spend") return "extra usage";
  const label = lengthLabel(window.durationMinutes);
  const length = { "5h": "5-hour", Day: "daily", Week: "weekly", Month: "monthly", Limit: "" }[label] ?? label;
  return [window.scope, length].filter(Boolean).join(" ");
}

export function formatPercent(value: number): string {
  // 99.6% used is not 100%: rounding up would claim the window is spent while it still has room.
  return `${value >= 100 ? 100 : Math.min(99, Math.round(value))}%`;
}

/** "47m", "3h 12m", or "2d 4h" until the reset. Undefined without a reset time, so none is ever made up. */
export function formatResetIn(resetsAt: string | undefined, now: number): string | undefined {
  if (!resetsAt) return undefined;
  const at = Date.parse(resetsAt);
  if (Number.isNaN(at)) return undefined;
  const minutes = Math.max(0, Math.ceil((at - now) / 60_000));
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days}d ${hours % 24}h` : `${days}d`;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/**
 * Formatters are kept and reused. Each one holds native memory the garbage collector cannot see, and the sidebar
 * asks for these times on every update, so making them anew grew the window by hundreds of MB while an agent
 * streamed. The offset is in the key so a change of the computer's time zone is picked up.
 */
function dateFormat(locale: string | undefined, options: Intl.DateTimeFormatOptions, at: number): Intl.DateTimeFormat {
  const zone = options.timeZone ?? new Date(at).getTimezoneOffset();
  const key = `${locale ?? ""} ${zone} ${JSON.stringify(options)}`;
  let formatter = formatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, options);
    formatters.set(key, formatter);
  }
  return formatter;
}

/**
 * The local time of a reset: "3:40 PM" within a day, "Tue 9:00 AM" this week, "Nov 3" later. It is
 * always read with the countdown, which already says whether a time within a day is today or tomorrow.
 */
export function formatResetClock(resetsAt: string, now: number, timeZone?: string): string | undefined {
  const at = Date.parse(resetsAt);
  if (Number.isNaN(at)) return undefined;
  const zone = timeZone ? { timeZone } : {};
  const day = (value: number) => dateFormat("en-CA", { ...zone, dateStyle: "short" }, value).format(value);
  // Always with minutes, "9:00 AM" and never "9 AM", so every reset reads the same way.
  const time = dateFormat(undefined, { ...zone, hour: "numeric", minute: "2-digit" }, at).format(at);
  if (day(at) === day(now) || at - now < 86_400_000) return time;
  if (at - now < 6 * 86_400_000) {
    return `${dateFormat(undefined, { ...zone, weekday: "short" }, at).format(at)} ${time}`;
  }
  return dateFormat(undefined, { ...zone, month: "short", day: "numeric" }, at).format(at);
}

/**
 * What a circle says about its reset, always: "Resets in 2h 10m" when the provider gave a time, with
 * the local time kept aside as `clock`, otherwise why there is none. A window whose reset has passed
 * shows no share until the next read.
 */
export function resetText(
  window: PlanLimitWindow,
  now: number,
  timeZone?: string,
): { text: string; passed: boolean; clock?: string } {
  if (window.resetsAt && Date.parse(window.resetsAt) <= now) return { text: "Reset, checking", passed: true };
  const countdown = formatResetIn(window.resetsAt, now);
  const clock = window.resetsAt ? formatResetClock(window.resetsAt, now, timeZone) : undefined;
  if (countdown && clock) return { text: `Resets in ${countdown}`, passed: false, clock };
  if (window.kind === "spend") return { text: "Resets monthly", passed: false };
  // Claude leaves the 5-hour reset empty until the first message opens the window.
  if (window.usedPercent === 0) return { text: "Starts when used", passed: false };
  return { text: "Reset time unknown", passed: false };
}
export type PlanLimitsState =
  | { status: "loading" }
  | { status: "ready"; readings: readonly PlanLimitReading[] }
  | { status: "error"; message: string; readings: readonly PlanLimitReading[] };

let shared: PlanLimitsState = { status: "loading" };
const listeners = new Set<() => void>();

function publish(next: PlanLimitsState): void {
  shared = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Re-poll interval while slower providers (such as Antigravity or Codex) are still reading on startup. */
const LIMITS_PENDING_POLL_MS = 2_000;
/** Initial retry delay after a transient read failure, backing off up to a minute. */
const LIMITS_ERROR_POLL_MS = 15_000;
const LIMITS_MAX_ERROR_POLL_MS = 60_000;
/** Matches the server's 60 s minimum refresh cadence for expired tokens and recently checked readings. */
const LIMITS_MIN_SERVER_REFRESH_MS = 60_000;
/** Wait briefly after the network comes back or the machine wakes so DNS and sockets settle. */
const ONLINE_SETTLE_MS = 1_500;
const WAKE_SETTLE_MS = 3_000;
/** Wall-clock jump detector: a 15 s tick that takes over 45 s indicates system sleep/wake. */
const WAKE_CHECK_MS = 15_000;
const WAKE_JUMP_MS = 45_000;
const RESET_POLL_GRACE_MS = 15_000;

type LoadOutcome = { ok: boolean; pending: boolean; readings: readonly PlanLimitReading[] };

let inFlight: Promise<LoadOutcome> | undefined;
let inFlightRefresh = false;
let queuedRefresh: { dispatch: Dispatch; explicit: boolean } | undefined;
let explicitPendingDispatch: Dispatch | undefined;
let explicitLoopRunning = false;
let headlessPollTimer: ReturnType<typeof setTimeout> | undefined;
const outcomeListeners = new Set<(outcome: LoadOutcome) => void>();

function clearHeadlessPoll(): void {
  if (headlessPollTimer !== undefined) {
    clearTimeout(headlessPollTimer);
    headlessPollTimer = undefined;
  }
}

function scheduleHeadlessPoll(dispatch: Dispatch): void {
  if (explicitLoopRunning || outcomeListeners.size > 0 || headlessPollTimer !== undefined) return;
  headlessPollTimer = setTimeout(() => {
    headlessPollTimer = undefined;
    if (outcomeListeners.size > 0 || explicitPendingDispatch !== dispatch) return;
    void load(dispatch, false, true);
  }, LIMITS_PENDING_POLL_MS);
}

async function load(dispatch: Dispatch, refresh = false, explicit = false): Promise<LoadOutcome> {
  if (inFlight) {
    if (refresh && (explicit || !inFlightRefresh)) {
      queuedRefresh = { dispatch, explicit: explicit || queuedRefresh?.explicit === true };
    }
    return inFlight;
  }
  inFlightRefresh = refresh;
  const run = (async (): Promise<LoadOutcome> => {
    try {
      const { readings, pending } = await readPlanLimitsResult(dispatch, refresh, true);
      if (!(shared.status === "loading" && pending && readings.length === 0)) {
        publish({ status: "ready", readings });
      }
      return { ok: true, pending, readings };
    } catch (error) {
      const readings = shared.status === "loading" ? [] : shared.readings;
      publish({ status: "error", message: error instanceof Error ? error.message : String(error), readings });
      return { ok: false, pending: false, readings };
    } finally {
      inFlight = undefined;
      inFlightRefresh = false;
    }
  })();
  inFlight = run;
  const outcome = await run;
  for (const listener of outcomeListeners) listener(outcome);
  const queued = queuedRefresh;
  queuedRefresh = undefined;
  if (queued && (queued.explicit || outcomeListeners.size > 0)) {
    return load(queued.dispatch, true, queued.explicit);
  }
  if (!outcome.pending) {
    explicitPendingDispatch = undefined;
    clearHeadlessPoll();
  } else if (outcomeListeners.size === 0 && explicitPendingDispatch) {
    scheduleHeadlessPoll(explicitPendingDispatch);
  }
  return outcome;
}

/**
 * Reads every login again now, as after a sign-in, for the card and Settings alike. A mounted
 * scheduler follows up on `pending: true`; with none mounted (sidebar collapsed, Settings closed)
 * this loop does it instead, so an explicit reload always finishes and a new sign-in shows up.
 */
export async function reloadPlanLimits(dispatch: Dispatch): Promise<void> {
  explicitPendingDispatch = dispatch;
  clearHeadlessPoll();
  explicitLoopRunning = true;
  try {
    let outcome = await load(dispatch, true, true);
    while (outcome.pending && outcomeListeners.size === 0) {
      await new Promise((resolve) => setTimeout(resolve, LIMITS_PENDING_POLL_MS));
      if (explicitPendingDispatch !== dispatch || outcomeListeners.size > 0) return;
      outcome = await load(dispatch, false, true);
    }
  } finally {
    explicitLoopRunning = false;
  }
  if (explicitPendingDispatch === dispatch && outcomeListeners.size === 0 && !inFlight) {
    scheduleHeadlessPoll(dispatch);
  }
}

/** Spends one of the login's free resets and shows its new limits at once. Throws with what to tell the person. */
export async function spendFreeReset(
  dispatch: Dispatch,
  login: Pick<PlanLimitReading, "provider" | "accountId">,
): Promise<UseResetResult["outcome"]> {
  const response = await dispatch({
    protocolVersion: 1,
    commandId: makeCommandId(),
    command: { type: "limits.useReset", provider: login.provider, accountId: login.accountId },
  });
  if (!response) throw new Error("ZLI is not connected to its runtime.");
  if (!response.accepted) throw new Error(response.error.message);
  const parsed = UseResetResult.safeParse(response.result);
  if (!parsed.success) throw new Error("The runtime sent an unexpected reply.");
  // A read sent before the reset would put the old numbers back.
  await inFlight;
  const { outcome, reading } = parsed.data;
  const key = limitKey(reading.provider, reading.accountId);
  if (shared.status !== "loading") {
    publish({
      ...shared,
      readings: shared.readings.map((known) => (limitKey(known.provider, known.accountId) === key ? reading : known)),
    });
  }
  return outcome;
}

type RuntimeBridge = ReturnType<typeof useRuntime>["bridge"];
type Consumer = { bridge: RuntimeBridge; dispatch: Dispatch };
type SharedScheduler = { bridge: RuntimeBridge; dispatch: Dispatch; stop: () => void };

const activeConsumers = new Set<Consumer>();
let activeScheduler: SharedScheduler | undefined;

function startScheduler(bridge: RuntimeBridge, dispatch: Dispatch): SharedScheduler {
  let active = true;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let pollDueAt = 0;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let errorStreak = 0;

  const clearPoll = () => {
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
  };

  const scheduleNext = (outcome: LoadOutcome) => {
    if (!active) return;
    if (!outcome.pending) {
      const failed = !outcome.ok || outcome.readings.some((reading) => reading.state === "error");
      errorStreak = failed ? errorStreak + 1 : 0;
    }
    const now = Date.now();
    const delay = nextPollDelay(outcome, errorStreak, now);
    const dueAt = now + delay;
    // A read the scheduler did not start itself (a focus event) must not push an already
    // scheduled poll further out, unless that timer's wall-clock deadline has already passed
    // (for example, while timers were suspended during system sleep).
    if (pollTimer !== undefined && pollDueAt > now && dueAt >= pollDueAt) return;
    clearPoll();
    pollDueAt = dueAt;
    pollTimer = setTimeout(() => {
      pollTimer = undefined;
      if (active) void load(dispatch, false);
    }, delay);
  };

  clearHeadlessPoll();
  outcomeListeners.add(scheduleNext);

  const scheduleRefresh = (delayMs: number) => {
    if (!active) return;
    if (settleTimer !== undefined) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settleTimer = undefined;
      if (active) void load(dispatch, true);
    }, delayMs);
  };

  const onFocus = () => {
    if (active) void load(dispatch, hasStaleReading(shared));
  };
  const onVisibility = () => {
    if (active && document.visibilityState === "visible") void load(dispatch, hasStaleReading(shared));
  };
  const onOnline = () => scheduleRefresh(ONLINE_SETTLE_MS);

  // Start from the real state, so a runtime that was already down when this mounted still
  // refreshes when it comes back. An event heard while the first reading was on its way is newer.
  let wasConnected = true;
  let heardState = false;
  const offConnection = bridge?.runtime.onConnection?.((connected) => {
    heardState = true;
    if (connected && !wasConnected) scheduleRefresh(500);
    wasConnected = connected;
  });
  void bridge?.runtime.connected?.().then(
    (value) => {
      if (!heardState) wasConnected = value;
    },
    () => undefined,
  );

  let lastTick = Date.now();
  const wakeTimer = setInterval(() => {
    const now = Date.now();
    const elapsed = now - lastTick;
    lastTick = now;
    if (elapsed > WAKE_JUMP_MS) {
      clearPoll();
      scheduleRefresh(WAKE_SETTLE_MS);
    }
  }, WAKE_CHECK_MS);

  window.addEventListener("focus", onFocus);
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("online", onOnline);

  return {
    bridge,
    dispatch,
    stop: () => {
      active = false;
      outcomeListeners.delete(scheduleNext);
      clearPoll();
      if (settleTimer !== undefined) clearTimeout(settleTimer);
      clearInterval(wakeTimer);
      offConnection?.();
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
    },
  };
}

function syncScheduler(): boolean {
  const latest = [...activeConsumers].at(-1);
  if (!latest) {
    activeScheduler?.stop();
    activeScheduler = undefined;
    if (explicitPendingDispatch && !inFlight) scheduleHeadlessPoll(explicitPendingDispatch);
    return false;
  }
  if (activeScheduler && activeScheduler.bridge === latest.bridge && activeScheduler.dispatch === latest.dispatch) {
    return false;
  }
  activeScheduler?.stop();
  activeScheduler = startScheduler(latest.bridge, latest.dispatch);
  return true;
}

/** The provider takes a moment to count a finished turn; the runtime waits this long too, and a little less. */
const TURN_SETTLE_MS = 4_000;
const turnTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * Asks for a login's limits once its turn has ended, or as soon after as the runtime's minimum between reads allows,
 * and `again` a minute later: the first answer can come from a read that began before the turn ended, and nothing in
 * it says so. The runtime decides which logins to read; this only makes sure it is asked in time.
 */
function readAfterTurn(dispatch: Dispatch, key: string, again = true): void {
  const reading =
    shared.status === "loading"
      ? undefined
      : shared.readings.find((candidate) => limitKey(candidate.provider, candidate.accountId) === key);
  if (!reading) return;
  const now = Date.now();
  const checkedAt = reading.checkedAt ? Date.parse(reading.checkedAt) : Number.NaN;
  const allowedAt = Number.isFinite(checkedAt) ? checkedAt + LIMITS_MIN_SERVER_REFRESH_MS + 1_000 : now;
  clearTimeout(turnTimers.get(key));
  turnTimers.set(
    key,
    setTimeout(
      () => {
        turnTimers.delete(key);
        if (activeConsumers.size === 0) return;
        void load(dispatch, false).then((outcome) => {
          // While a slow provider is still answering, these are the readings from before it was asked.
          if (again || outcome.pending) readAfterTurn(dispatch, key, again && outcome.pending);
        });
      },
      Math.max(TURN_SETTLE_MS, allowedAt - now),
    ),
  );
}

/** The chats in the middle of a turn and the login each runs on, as one string so it compares by value. */
function chatsInTurn(projection: RuntimeProjection | undefined): string {
  return (projection?.threads ?? [])
    .filter((thread) => thread.status === "working" || thread.status === "waiting")
    .map((thread) => `${thread.threadId} ${limitKey(thread.provider, thread.accountId)}`)
    .join("\n");
}

/** Forgets the shared readings, for tests that start a new runtime. */
export function resetPlanLimitsStore(): void {
  for (const timer of turnTimers.values()) clearTimeout(timer);
  turnTimers.clear();
  activeScheduler?.stop();
  activeScheduler = undefined;
  activeConsumers.clear();
  inFlight = undefined;
  inFlightRefresh = false;
  queuedRefresh = undefined;
  explicitPendingDispatch = undefined;
  explicitLoopRunning = false;
  clearHeadlessPoll();
  outcomeListeners.clear();
  publish({ status: "loading" });
}

/** The readings already loaded, without asking for new ones. Empty until the sidebar card reads them. */
export function useKnownPlanLimits(): readonly PlanLimitReading[] {
  const state = useExternalStore(subscribe, () => shared);
  return state.status === "loading" ? NO_READINGS : state.readings;
}
const NO_READINGS: readonly PlanLimitReading[] = [];

function hasStaleReading(state: PlanLimitsState): boolean {
  if (state.status === "error") return true;
  if (state.status === "loading") return false;
  return state.readings.some((reading) => reading.state === "error" || reading.state === "expired");
}

export function nextPollDelay(outcome: LoadOutcome, errorStreak: number, now: number): number {
  if (outcome.pending) return LIMITS_PENDING_POLL_MS;
  const hasError = !outcome.ok || outcome.readings.some((reading) => reading.state === "error");
  if (hasError) return Math.min(LIMITS_MAX_ERROR_POLL_MS, LIMITS_ERROR_POLL_MS * 2 ** Math.max(0, errorStreak - 1));
  let soonest = LIMITS_POLL_MS;
  if (outcome.readings.some((reading) => reading.state === "expired")) {
    soonest = Math.min(soonest, LIMITS_MIN_SERVER_REFRESH_MS);
  }
  for (const reading of outcome.readings) {
    const checkedAtMs = reading.checkedAt ? Date.parse(reading.checkedAt) : Number.NaN;
    const serverMinAt = Number.isFinite(checkedAtMs) ? checkedAtMs + LIMITS_MIN_SERVER_REFRESH_MS : 0;
    for (const window of reading.windows) {
      if (!window.resetsAt) continue;
      const at = Date.parse(window.resetsAt);
      if (!Number.isFinite(at)) continue;
      // Align with the server's 60 s floor so a window resetting soon doesn't poll early and then wait 5 min.
      const targetAt = Math.max(at + RESET_POLL_GRACE_MS, serverMinAt);
      const until = targetAt - now;
      if (until <= 0) {
        // The reset has passed and the server's own floor with it; wait out that floor instead of
        // pinning the client at the 15 s error retry.
        soonest = Math.min(soonest, LIMITS_MIN_SERVER_REFRESH_MS);
        continue;
      }
      if (until < soonest) soonest = Math.max(LIMITS_ERROR_POLL_MS, until);
    }
  }
  return soonest;
}

/**
 * Plan limits for every login, read when the window opens, every few minutes, just after a turn ends or a window
 * resets, when ZLI comes back to the front, after system sleep/wake or network reconnect, and when `reloadKey`
 * changes.
 */
export function usePlanLimits(reloadKey?: string): PlanLimitsState {
  const { bridge, dispatch } = useRuntime();
  const state = useExternalStore(subscribe, () => shared);
  const lastReloadKey = useRef(reloadKey);
  const inTurn = useRuntimeSelector(chatsInTurn);
  const lastInTurn = useRef(inTurn);

  useEffect(() => {
    const current = new Set(inTurn.split("\n"));
    const ended = lastInTurn.current.split("\n").filter((chat) => chat && !current.has(chat));
    lastInTurn.current = inTurn;
    for (const chat of ended) readAfterTurn(dispatch, chat.slice(chat.indexOf(" ") + 1));
  }, [dispatch, inTurn]);

  useEffect(() => {
    const consumer: Consumer = { bridge, dispatch };
    activeConsumers.add(consumer);
    const started = syncScheduler();
    if (started || shared.status === "loading") void load(dispatch, false);
    return () => {
      activeConsumers.delete(consumer);
      syncScheduler();
    };
  }, [bridge, dispatch]);

  useEffect(() => {
    if (lastReloadKey.current === reloadKey) return;
    lastReloadKey.current = reloadKey;
    void load(dispatch, false);
  }, [dispatch, reloadKey]);

  return state;
}
