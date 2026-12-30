import { describeQuestions, machineChats } from "@zli-v2/client-runtime";
import {
  conversationHeadThread,
  type Follow,
  firstSentence,
  isSecretCard,
  managedOf,
  type ReportItem,
  type ReportKind,
  type RuntimeProjection,
  redactSecrets,
  type ThreadProjection,
  type ThreadRequestProjection,
  WATCH,
  watchedSince,
  watches,
} from "@zli-v2/contracts";

import { stableId } from "./stableId.js";

/** Something a chat did that the person may want to hear about. */
export type WatchCase = {
  /** The same event always has the same key, so it is reported once. */
  key: string;
  kind: ReportKind;
  threadId: string;
  /** When it became worth a report. */
  at: number;
  turnId?: string;
  requestId?: string;
  choices?: string[];
  /** What the person asked for once this chat is done. */
  follow?: Follow;
  /** The follow-up can never run: its chat is gone, or is no longer watched. */
  lost?: "deleted" | "unwatched";
};

/** The id a finished turn is reported under. */
export function finishedCaseId(threadId: string, turnId: string): string {
  return caseId({ key: `watch:${threadId}:finished:${turnId}` });
}

/** Older than this is no news. It also covers reports that fell out of the Primary's kept messages. */
const NEWS_MS = 24 * 60 * 60_000;
const LINE_CHARS = 300;

export function caseId(found: Pick<WatchCase, "key">): string {
  return stableId(found.key);
}

/**
 * What the watched chats did that no report in `seen` has yet, oldest first. `answered` is when each chat last got an
 * answer: a turn that only waited for one is not a long turn.
 */
export function findCases(
  state: RuntimeProjection,
  seen: ReadonlySet<string>,
  now: number,
  answered: ReadonlyMap<string, number> = new Map(),
): WatchCase[] {
  const requests = new Map((state.requests ?? []).map((request) => [request.threadId, request]));
  const queued = new Set((state.queuedMessages ?? []).map((message) => message.threadId));
  const lastTurn = new Map((state.turns ?? []).map((turn) => [turn.threadId, turn]));
  const cases: WatchCase[] = [];
  const follows = new Map<string, Follow[]>();
  for (const follow of state.follows ?? []) {
    const thread = conversationHeadThread(state.threads, follow.watch);
    if (thread && watches(state, thread)) {
      const { threadId } = thread;
      follows.set(threadId, [...(follows.get(threadId) ?? []), follow]);
      continue;
    }
    // Watching is off: they wait for it to be on again.
    if (!state.buddySettings?.watch?.on) continue;
    const lost = thread ? "unwatched" : "deleted";
    const entry = { key: `follow:${follow.followId}:${lost}`, kind: "follow" as const, threadId: follow.watch };
    // Nothing more can happen to it, so it waits for no company.
    if (!seen.has(caseId(entry))) cases.push({ ...entry, at: now - WATCH.groupMs, follow, lost });
  }
  for (const thread of state.threads) {
    const since = watchedSince(state, thread);
    if (since === undefined || conversationHeadThread(state.threads, thread.threadId) !== thread) continue;
    const found = caseOf(thread, requests.get(thread.threadId), lastTurn.get(thread.threadId), queued, answered);
    if (!found) continue;
    const { happened, wait, short, ...entry } = found;
    if (seen.has(caseId(entry))) continue;
    const managed = managedOf(state, thread) !== undefined;
    // The person gave this chat away, so its questions go to the Primary at once, however long they waited before.
    if (managed && entry.kind === "question") {
      cases.push({ ...entry, at: now - WATCH.groupMs });
      continue;
    }
    // The turns of a chat the Primary runs are for it to follow up on. A follow-up waits until it lets go of the chat.
    if (managed && entry.kind === "finished") continue;
    const at = happened + wait;
    if (happened < since || at > now || at < now - NEWS_MS) continue;
    const due =
      entry.kind === "finished"
        ? (follows.get(thread.threadId) ?? []).filter((follow) => Date.parse(follow.at) < happened)
        : [];
    // The first one takes the place of the plain line, so the same turn is not told twice.
    for (const [index, follow] of due.entries())
      cases.push({
        ...entry,
        kind: "follow",
        at,
        follow,
        ...(index ? { key: `${entry.key}:${follow.followId}` } : {}),
      });
    if (due.length === 0 && !short) cases.push({ ...entry, at });
  }
  return cases.sort((left, right) => left.at - right.at);
}

function caseOf(
  thread: ThreadProjection,
  request: ThreadRequestProjection | undefined,
  turn: NonNullable<RuntimeProjection["turns"]>[number] | undefined,
  queued: ReadonlySet<string>,
  answered: ReadonlyMap<string, number>,
): (Omit<WatchCase, "at"> & { happened: number; wait: number; short?: boolean }) | undefined {
  const { threadId } = thread;
  const changed = Date.parse(thread.updatedAt ?? thread.createdAt ?? "");
  const make = (kind: ReportKind, id: string, happened = changed, wait = 0) => ({
    key: `watch:${threadId}:${kind}:${id}`,
    kind,
    threadId,
    happened,
    wait,
  });
  if (thread.usageLimit) return make("limit", thread.usageLimit.resetsAt ?? thread.updatedAt ?? "");
  if (request && thread.status !== "failed" && thread.status !== "stopped") {
    // A request carries no time. Nothing moves in the chat while it waits, so the last change is when it asked.
    const { requestId } = request;
    if (request.kind === "approval") return { ...make("approval", requestId, changed, WATCH.askMs), requestId };
    const choices = choicesOf(request);
    return { ...make("question", requestId, changed, WATCH.askMs), requestId, ...(choices ? { choices } : {}) };
  }
  if (thread.status === "working") return make("quiet", thread.updatedAt ?? "", changed, WATCH.quietMs);
  if (thread.stopRequested) return undefined;
  if (thread.failedAt) return make("failed", thread.failedAt, Date.parse(thread.failedAt));
  if (thread.status !== "idle" || queued.has(threadId) || turn?.status !== "completed" || !turn.completedAt)
    return undefined;
  const ended = Date.parse(turn.completedAt);
  const from = Math.max(Date.parse(turn.startedAt), answered.get(threadId) ?? 0);
  const short = ended - from < WATCH.minTurnMs;
  return { ...make("finished", turn.turnId, ended), turnId: turn.turnId, short };
}

/** The answers of a question that one click can give: one question, with its options, about nothing secret. */
function choicesOf(request: ThreadRequestProjection): string[] | undefined {
  const [question, ...others] = describeQuestions(request.payload);
  if (!question || others.length > 0 || question.secret) return undefined;
  const labels = question.options.map((option) => option.label);
  const fits = labels.length > 0 && labels.length <= 8 && labels.every((label) => label.length <= 300);
  return fits ? labels : undefined;
}

/** What happened, in words that read on from the chat's name. Made from the chat's own records, with no model. */
export function watchLine(state: RuntimeProjection, found: WatchCase): string {
  const thread = state.threads.find((entry) => entry.threadId === found.threadId);
  if (found.lost) return found.lost === "deleted" ? "was deleted." : "is no longer watched.";
  switch (found.kind) {
    case "finished":
    case "follow": {
      const reply = (state.messages ?? []).findLast(
        (message) => message.threadId === found.threadId && message.role === "assistant" && message.text.trim(),
      );
      const words = reply ? plain(firstSentence(reply.text, LINE_CHARS)) : "";
      return words ? `finished. ${words}${/[.!?…:]$/u.test(words) ? "" : "."}` : "finished.";
    }
    case "failed":
      return thread?.errorMessage ? `failed: ${plain(thread.errorMessage)}` : "failed.";
    case "question": {
      const request = (state.requests ?? []).find((entry) => entry.requestId === found.requestId);
      const questions = request ? describeQuestions(request.payload) : [];
      if (questions.some((question) => question.secret)) return "asks for something only you can give.";
      return `asks: ${plain(questions[0]?.question ?? "The agent needs an answer")}`;
    }
    case "approval":
      return "waits for your approval.";
    case "quiet":
      return `has shown nothing new for ${WATCH.quietMs / 60_000} minutes.`;
    case "limit": {
      const { autoResume, resetsAt } = thread?.usageLimit ?? {};
      return autoResume && resetsAt
        ? `is at its usage limit and carries on by itself at ${clock(resetsAt)}.`
        : "is at its usage limit.";
    }
  }
}

export function reportItem(state: RuntimeProjection, found: WatchCase, title: string): ReportItem {
  return {
    itemId: caseId(found),
    threadId: found.threadId,
    title: title.slice(0, 200),
    kind: found.kind,
    text: watchLine(state, found),
    ...(found.requestId ? { requestId: found.requestId } : {}),
    ...(found.choices ? { choices: found.choices } : {}),
  };
}

/** What the person calls each chat. */
export function chatNames(state: RuntimeProjection): (threadId: string) => string {
  const titles = new Map(machineChats(state).map((chat) => [chat.threadId as string, chat.title]));
  return (threadId) => redactSecrets(titles.get(threadId) ?? "A chat").text;
}

/** The question a chat waits on, when it asks just one. Nothing for a secret, which only the person can give. */
export function soleQuestion(state: RuntimeProjection, requestId: string | undefined) {
  const request = (state.requests ?? []).find((entry) => entry.requestId === requestId && entry.kind === "user-input");
  if (request && isSecretCard(request.requestId)) return undefined;
  const questions = request ? describeQuestions(request.payload) : [];
  return questions.length === 1 && !questions[0]?.secret ? questions[0] : undefined;
}

export function asksSecret(state: RuntimeProjection, requestId: string | undefined): boolean {
  const request = (state.requests ?? []).find((entry) => entry.requestId === requestId);
  if (!request) return false;
  return isSecretCard(request.requestId) || describeQuestions(request.payload).some((question) => question.secret);
}

/** One line without markdown marks or anything that looks like a credential. */
export function plain(text: string): string {
  const line = redactSecrets(text)
    .text.replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/\*\*|`|^\s*(?:#{1,6}|>|[-*])\s+/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  return line.length > LINE_CHARS ? `${line.slice(0, LINE_CHARS - 1).trimEnd()}…` : line;
}

function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
