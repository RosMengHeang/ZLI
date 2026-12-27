import type {
  PullRequestInfo,
  PullRequestStatusResult,
  RuntimeProjection,
  ThreadActivityProjection,
  ThreadMessageProjection,
} from "@zli-v2/contracts";
import { useEffect, useRef } from "react";

import { useRuntimeSelector } from "../runtime/RuntimeProvider.js";
import { entriesForThread, shareUnchanged } from "../runtime/runtimeStore.js";
import { useExternalStore } from "../runtime/useExternalStore.js";
import { type Dispatch, pullRequestStatus } from "./pullRequestClient.js";

export type PullRequestEntry = {
  status?: PullRequestStatusResult;
  error?: string;
  checking: boolean;
  checkedAt?: number;
};

const SAVED_KEY = "zli.pullRequests.lastKnown";

/**
 * The last answer for each worktree from the previous run. It shows at once on start, with no checkedAt, so the
 * first poll looks it up again; the Pull requests page no longer waits on GitHub before it lists anything.
 */
function readSaved(): Map<string, PullRequestEntry> {
  try {
    const raw = typeof window === "undefined" ? null : window.localStorage.getItem(SAVED_KEY);
    if (!raw) return new Map();
    const saved = JSON.parse(raw) as Record<string, PullRequestStatusResult>;
    return new Map(Object.entries(saved).map(([id, status]) => [id, { status, checking: false }]));
  } catch {
    return new Map();
  }
}

function writeSaved(): void {
  try {
    const saved: Record<string, PullRequestStatusResult> = {};
    for (const [id, entry] of entries) if (entry.status?.pullRequest) saved[id] = entry.status;
    window.localStorage.setItem(SAVED_KEY, JSON.stringify(saved));
  } catch {
    // Without storage the list fills in from GitHub as before.
  }
}

// Shared by the sidebar and the Changes panel so both show the same answer from one GitHub lookup.
let entries: ReadonlyMap<string, PullRequestEntry> = readSaved();
/**
 * The entries as lists read them. It keeps its identity while a lookup only starts, or ends with the answer already
 * known, so the shell and the sidebar do not render twice for every worktree on every poll.
 */
let listed = entries;
const listeners = new Set<() => void>();
const inFlight = new Map<string, Promise<void>>();
const latestRequest = new Map<string, number>();
let requestCount = 0;

function setEntry(worktreeId: string, entry: PullRequestEntry): void {
  const previous = entries.get(worktreeId);
  const status = previous?.status && entry.status ? shareUnchanged(previous.status, entry.status) : entry.status;
  const next = new Map(entries);
  next.set(worktreeId, status ? { ...entry, status } : entry);
  entries = next;
  if (status === undefined || status !== previous?.status || entry.error !== previous.error) {
    listed = entries;
    if (status) writeSaved();
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function usePullRequestEntry(worktreeId: string | undefined): PullRequestEntry | undefined {
  return useExternalStore(subscribe, () => (worktreeId ? entries.get(worktreeId) : undefined));
}

/**
 * Every known entry, for lists like the sidebar that read many worktrees at once. `checking` and `checkedAt` are only
 * current for a worktree without an answer yet; read one worktree with usePullRequestEntry for those.
 */
export function usePullRequestEntries(): ReadonlyMap<string, PullRequestEntry> {
  return useExternalStore(subscribe, pullRequestList);
}

export function pullRequestList(): ReadonlyMap<string, PullRequestEntry> {
  return listed;
}

export function pullRequestEntry(worktreeId: string): PullRequestEntry | undefined {
  return entries.get(worktreeId);
}

/**
 * Asks the runtime for the branch's pull request. A lookup already running is reused unless `force`
 * is set, which starts a new one whose answer wins, for example after a commit.
 */
export function refreshPullRequest(dispatch: Dispatch, worktreeId: string, force = false): Promise<void> {
  const running = inFlight.get(worktreeId);
  if (running && !force) return running;
  const request = ++requestCount;
  latestRequest.set(worktreeId, request);
  const current = entries.get(worktreeId);
  setEntry(worktreeId, { ...current, checking: true });
  const isLatest = () => latestRequest.get(worktreeId) === request;
  const task = pullRequestStatus(dispatch, worktreeId)
    .then(
      (status) => {
        if (isLatest())
          setEntry(worktreeId, { status: keepKnown(status, current?.status), checking: false, checkedAt: Date.now() });
      },
      (cause: unknown) => {
        if (!isLatest()) return;
        const previous = entries.get(worktreeId);
        setEntry(worktreeId, {
          ...(previous?.status ? { status: previous.status } : {}),
          error: cause instanceof Error ? cause.message : "Checking failed.",
          checking: false,
          checkedAt: Date.now(),
        });
      },
    )
    .finally(() => {
      if (inFlight.get(worktreeId) === task) inFlight.delete(worktreeId);
    });
  inFlight.set(worktreeId, task);
  return task;
}

/**
 * A lookup that could not reach the forge (gh signed out for a moment, offline, a timeout) says nothing about the
 * pull request, so the one already known for the same branch stays. Without it, merged chats leave Settled.
 */
export function keepKnown(
  status: PullRequestStatusResult,
  previous: PullRequestStatusResult | undefined,
): PullRequestStatusResult {
  if (status.pullRequest || !status.problem || !previous?.pullRequest || previous.branch !== status.branch) {
    return status;
  }
  return { ...status, pullRequest: previous.pullRequest };
}

/** Records a pull request the person just created, so every view shows it before the next lookup. */
export function recordPullRequest(worktreeId: string, pullRequest: PullRequestInfo): void {
  const current = entries.get(worktreeId);
  if (!current?.status) return;
  setEntry(worktreeId, { ...current, status: { ...current.status, pullRequest } });
}

const PENDING_CHECKS_MS = 30_000;
const OPEN_MS = 2 * 60_000;
const PUSHED_MS = 60_000;
const QUIET_MS = 5 * 60_000;
const TICK_MS = 15_000;

/** How long an answer stays fresh: checks still running are looked at again soon, quiet branches rarely. */
export function staleAfter(entry: PullRequestEntry): number {
  const status = entry.status;
  const pullRequest = status?.pullRequest;
  if (entry.error || status?.problem) return QUIET_MS;
  if (!pullRequest) {
    // A pushed branch with its own commits is the one most likely to get a pull request opened on GitHub.
    const pushed = status?.upstream && !status.upstream.gone && (status.commitsAhead ?? 0) > 0;
    return pushed ? PUSHED_MS : QUIET_MS;
  }
  if (pullRequest.state !== "OPEN") return QUIET_MS;
  const checks = pullRequest.checks ?? [];
  // A new pull request has no checks until CI picks it up, so it is looked at again soon too.
  return checks.length === 0 || checks.some((check) => check.state === "pending") ? PENDING_CHECKS_MS : OPEN_MS;
}

/** A command after which the branch's pull request or its checks likely changed. */
const PULL_REQUEST_COMMAND = /\bgh\s+pr\s+(?:create|merge|close|reopen|ready|edit)\b|\bgit\s+push\b/u;
const PULL_REQUEST_LINK = /https:\/\/[^\s/]+\/[^\s/]+\/[^\s/]+\/pull\/\d+/u;
/** A second look after a push or a new pull request, once CI has had time to register its checks. */
const FOLLOW_UP_MS = 15_000;

const triggersInThread = new WeakMap<readonly object[], readonly string[]>();

/** The ids of one thread's entries that are triggers, kept while the thread's list is the same array. */
function triggerIds<T extends object>(entries: readonly T[], idOf: (entry: T) => string | undefined) {
  let ids = triggersInThread.get(entries);
  if (!ids) {
    ids = entries.flatMap((entry) => idOf(entry) ?? []);
    triggersInThread.set(entries, ids);
  }
  return ids;
}

/**
 * Old chats' steps can load long after the first snapshot, and what they pushed was checked back then. The hour leaves
 * room for steps that finished while the page was starting, and for a remote machine's clock.
 */
const OLDEST_TRIGGER = Date.now() - 60 * 60_000;

function activityTrigger(activity: ThreadActivityProjection): string | undefined {
  if (activity.kind !== "command" || activity.status !== "completed") return undefined;
  if (activity.completedAt && Date.parse(activity.completedAt) < OLDEST_TRIGGER) return undefined;
  return PULL_REQUEST_COMMAND.test(activity.command ?? activity.title) ? activity.activityId : undefined;
}

function messageTrigger(message: ThreadMessageProjection): string | undefined {
  if (message.role !== "assistant" || !message.text.includes("/pull/")) return undefined;
  return PULL_REQUEST_LINK.test(message.text) ? message.messageId : undefined;
}

/**
 * One line per agent step that should refresh a worktree's pull request: a finished `gh pr create`, `gh pr merge`,
 * or `git push`, or a reply that links a pull request. Each line is "worktreeId id". Runs on every runtime update,
 * so it reads each thread's steps again only when that thread changed.
 */
export function pullRequestTriggers(
  projection: Pick<RuntimeProjection, "threads" | "activities" | "messages"> | undefined,
): string {
  if (!projection) return "";
  const lines: string[] = [];
  for (const { threadId, worktreeId } of projection.threads) {
    const steps = triggerIds(entriesForThread(projection.activities, threadId), activityTrigger);
    const replies = triggerIds(entriesForThread(projection.messages, threadId), messageTrigger);
    for (const id of steps) lines.push(`${worktreeId} ${id}`);
    for (const id of replies) lines.push(`${worktreeId} ${id}`);
  }
  return lines.join("\n");
}

/** Undefined until the first snapshot, which is what tells steps from before this window opened from new ones. */
const loadedTriggers = (projection: RuntimeProjection | undefined) => projection && pullRequestTriggers(projection);

/**
 * Re-checks a worktree's pull request as soon as one of its agents opens, merges, or pushes to it, so a pull
 * request an agent opened shows at once instead of on the next poll. Steps in the first snapshot do nothing.
 */
export function usePullRequestTriggers(dispatch: Dispatch): void {
  const key = useRuntimeSelector(loadedTriggers);
  const seen = useRef<Set<string> | undefined>(undefined);
  useEffect(() => {
    if (key === undefined) return;
    const lines = key ? key.split("\n") : [];
    if (!seen.current) {
      seen.current = new Set(lines);
      return;
    }
    const worktrees = new Set<string>();
    for (const line of lines) {
      if (seen.current.has(line)) continue;
      seen.current.add(line);
      const worktreeId = line.slice(0, line.indexOf(" "));
      if (worktreeId) worktrees.add(worktreeId);
    }
    for (const worktreeId of worktrees) {
      void refreshPullRequest(dispatch, worktreeId, true);
      setTimeout(() => void refreshPullRequest(dispatch, worktreeId, true), FOLLOW_UP_MS);
    }
  }, [dispatch, key]);
}

/** Keeps pull request and check status current for the given worktrees while the window is visible. */
export function usePullRequestPolling(dispatch: Dispatch, worktreeIds: readonly string[]): void {
  const key = worktreeIds.join("\n");
  useEffect(() => {
    const ids = key ? key.split("\n") : [];
    if (ids.length === 0) return;
    const tick = () => {
      // No document once the page is gone (a test's teardown); nothing is shown, so nothing is checked.
      if (typeof document === "undefined" || document.visibilityState === "hidden") return;
      const now = Date.now();
      for (const id of ids) {
        const entry = entries.get(id);
        if (entry?.checking) continue;
        if (!entry?.checkedAt || now - entry.checkedAt >= staleAfter(entry)) void refreshPullRequest(dispatch, id);
      }
    };
    tick();
    const timer = setInterval(tick, TICK_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [dispatch, key]);
}

export function resetPullRequestStoreForTests(): void {
  entries = new Map();
  listed = entries;
  try {
    window.localStorage.removeItem(SAVED_KEY);
  } catch {
    // No storage in this test environment.
  }
  inFlight.clear();
  latestRequest.clear();
}
