import type { PullRequestInfo, ThreadMessageProjection } from "@zli-v2/contracts";
import { useEffect } from "react";

import { shareUnchanged } from "../runtime/runtimeStore.js";
import { useExternalStore } from "../runtime/useExternalStore.js";
import { type Dispatch, lookupPullRequests } from "./pullRequestClient.js";
import { forgetShippedPullRequests } from "./shippedPullRequests.js";

/** A pull request link as an agent writes it in a reply. */
const PULL_REQUEST_LINK = /https:\/\/[^\s/]+\/[^\s/]+\/[^\s/]+\/pull\/\d+/gu;
const MOST = 30;
/** How long a lookup stays fresh; the views read it again after that while they show. */
const FRESH_MS = 90_000;

const linksInMessage = new WeakMap<ThreadMessageProjection, readonly string[]>();
const NO_LINKS: readonly string[] = [];

/** The pull request links in one reply. Kept per message: a message object never changes, and most have none. */
function messageLinks(message: ThreadMessageProjection): readonly string[] {
  if (message.role !== "assistant" && message.role !== "agent") return NO_LINKS;
  let links = linksInMessage.get(message);
  if (!links) {
    links = message.text.includes("/pull/")
      ? Array.from(message.text.matchAll(PULL_REQUEST_LINK), (match) => match[0])
      : NO_LINKS;
    linksInMessage.set(message, links);
  }
  return links;
}

/** Every thread's pull request links in the order its agents wrote them, read once for many chats. */
export function linksByThread(
  messages: readonly ThreadMessageProjection[] | undefined,
): ReadonlyMap<string, readonly string[]> {
  const byThread = new Map<string, string[]>();
  for (const message of messages ?? []) {
    const found = messageLinks(message);
    if (found.length === 0) continue;
    const links = byThread.get(message.threadId);
    if (links) links.push(...found);
    else byThread.set(message.threadId, [...found]);
  }
  return byThread;
}

const linksInThread = new WeakMap<readonly ThreadMessageProjection[], readonly string[]>();

/** One thread's links in the order its agents wrote them, for `messages` holding only that thread's messages. */
export function threadLinks(messages: readonly ThreadMessageProjection[]): readonly string[] {
  let links = linksInThread.get(messages);
  if (!links) {
    links = messages.flatMap(messageLinks);
    linksInThread.set(messages, links);
  }
  return links;
}

/**
 * The pull requests a chat's agents linked in their replies, newest first, each once, from its threads oldest first.
 * A chat that opened a stack of pull requests on several branches lists them all, not only the one on its own branch.
 */
export function chatLinksIn(
  linksOf: (threadId: string) => readonly string[] | undefined,
  threadIds: Iterable<string>,
): string[] {
  const links: string[] = [];
  for (const threadId of threadIds) links.push(...(linksOf(threadId) ?? []));
  const seen = new Set<string>();
  const newest: string[] = [];
  for (const link of links.reverse()) {
    if (seen.has(link)) continue;
    seen.add(link);
    newest.push(link);
    if (newest.length === MOST) break;
  }
  return newest;
}

type Entry = { pullRequests: readonly PullRequestInfo[]; checkedAt: number; checking: boolean };

const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
const EMPTY: readonly PullRequestInfo[] = [];
let version = 0;

function notify(): void {
  version += 1;
  for (const listener of listeners) listener();
}

const keyOf = (worktreeId: string | undefined, links: readonly string[]) =>
  worktreeId && links.length > 0 ? `${worktreeId}\n${links.join("\n")}` : "";

/** The linked pull requests last read for a chat, without reading them again; empty until a view has read them. */
export function cachedChatPullRequests(
  worktreeId: string | undefined,
  links: readonly string[],
): readonly PullRequestInfo[] {
  const key = keyOf(worktreeId, links);
  return key ? (entries.get(key)?.pullRequests ?? EMPTY) : EMPTY;
}

/** Changes whenever any chat's linked pull requests were read, so a list built from the cache can follow. */
export function useChatPullRequestsVersion(): number {
  return useExternalStore(
    subscribe,
    () => version,
    () => version,
  );
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function refresh(dispatch: Dispatch, worktreeId: string, links: readonly string[], key: string): void {
  const current = entries.get(key);
  if (current?.checking || (current && Date.now() - current.checkedAt < FRESH_MS)) return;
  const known = current?.pullRequests ?? EMPTY;
  const settle = (pullRequests: readonly PullRequestInfo[]) => {
    entries.set(key, { pullRequests, checkedAt: Date.now(), checking: false });
    // The same answer again changes nothing on screen, so the sidebar is not told to render.
    if (pullRequests !== known) notify();
  };
  entries.set(key, { pullRequests: known, checkedAt: current?.checkedAt ?? 0, checking: true });
  void lookupPullRequests(dispatch, worktreeId, links).then(
    (result) => {
      if (result.elsewhere?.length) forgetShippedPullRequests(result.elsewhere);
      settle(shareUnchanged(known, result.pullRequests));
    },
    () => settle(known),
  );
}

/** The chat's linked pull requests with their state and checks, read again every minute and a half while shown. */
export function useChatPullRequests(
  dispatch: Dispatch,
  worktreeId: string | undefined,
  links: readonly string[],
): readonly PullRequestInfo[] {
  const key = keyOf(worktreeId, links);
  const pullRequests = useExternalStore(
    subscribe,
    () => (key ? (entries.get(key)?.pullRequests ?? EMPTY) : EMPTY),
    () => EMPTY,
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key stands for the worktree and the links.
  useEffect(() => {
    if (!key || !worktreeId) return;
    refresh(dispatch, worktreeId, links, key);
    const timer = setInterval(() => refresh(dispatch, worktreeId, links, key), FRESH_MS);
    return () => clearInterval(timer);
  }, [key, dispatch]);
  return pullRequests;
}

/** The worst state across a stack: a failed check anywhere, then checks still running, then all passed. */
export function stackState(pullRequests: readonly PullRequestInfo[]): "failed" | "pending" | "passed" | "none" {
  let worst: "failed" | "pending" | "passed" | "none" = "none";
  for (const pullRequest of pullRequests) {
    if (pullRequest.state !== "OPEN") continue;
    const checks = (pullRequest.checks ?? []).filter((check) => check.state !== "skipped");
    if (checks.some((check) => check.state === "failed")) return "failed";
    if (checks.some((check) => check.state === "pending")) worst = "pending";
    else if (checks.length > 0 && worst === "none") worst = "passed";
  }
  return worst;
}

export function resetChatPullRequestsForTests(): void {
  entries.clear();
  version = 0;
}
