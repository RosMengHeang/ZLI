import type { PullRequestInfo } from "@zli-v2/contracts";
import { useExternalStore } from "../runtime/useExternalStore.js";

const SAVED_KEY = "zli.chats.shippedPullRequests";

/**
 * The pull request each chat merged or closed, kept by chat. A worktree's lookup only sees the branch it is on now,
 * so once the folder moves to another branch, or one lookup fails, the chat would lose it and leave Settled.
 */
type Shipped = ReadonlyMap<string, PullRequestInfo>;

function readSaved(): Shipped {
  try {
    const raw = typeof window === "undefined" ? null : window.localStorage.getItem(SAVED_KEY);
    if (!raw) return new Map();
    const saved = JSON.parse(raw) as unknown;
    if (typeof saved !== "object" || saved === null) return new Map();
    return new Map(
      Object.entries(saved as Record<string, PullRequestInfo>).filter(
        ([, pullRequest]) => typeof pullRequest?.number === "number" && typeof pullRequest.url === "string",
      ),
    );
  } catch {
    return new Map();
  }
}

let shipped: Shipped = readSaved();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Records that a chat's pull request merged or closed. Only what the sidebar shows is kept, not the body or checks. */
export function recordShippedPullRequest(sessionId: string, pullRequest: PullRequestInfo): void {
  if (pullRequest.state === "OPEN") return;
  const current = shipped.get(sessionId);
  if (current?.number === pullRequest.number && current.state === pullRequest.state) return;
  const next = new Map(shipped);
  next.set(sessionId, {
    number: pullRequest.number,
    url: pullRequest.url,
    state: pullRequest.state,
    isDraft: false,
    ...(pullRequest.title ? { title: pullRequest.title } : {}),
    ...(pullRequest.createdAt ? { createdAt: pullRequest.createdAt } : {}),
    ...(pullRequest.closedAt ? { closedAt: pullRequest.closedAt } : {}),
  });
  save(next);
}

/** Drops pull requests that turned out to be another project's, which a chat only linked, by their links. */
export function forgetShippedPullRequests(urls: readonly string[]): void {
  const wrong = new Set(urls.map((url) => url.toLowerCase()));
  const kept = [...shipped].filter(([, pullRequest]) => !wrong.has(pullRequest.url.toLowerCase()));
  if (kept.length < shipped.size) save(new Map(kept));
}

function save(next: Shipped): void {
  shipped = next;
  try {
    window.localStorage.setItem(SAVED_KEY, JSON.stringify(Object.fromEntries(shipped)));
  } catch {
    // Without storage it is kept until the app closes.
  }
  for (const listener of listeners) listener();
}

export function shippedPullRequestOf(sessionId: string): PullRequestInfo | undefined {
  return shipped.get(sessionId);
}

export function useShippedPullRequests(): Shipped {
  return useExternalStore(subscribe, () => shipped);
}

export function resetShippedPullRequestsForTests(): void {
  shipped = new Map();
  try {
    window.localStorage.removeItem(SAVED_KEY);
  } catch {
    // No storage in this test environment.
  }
}
