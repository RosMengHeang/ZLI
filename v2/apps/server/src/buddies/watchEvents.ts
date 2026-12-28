import { describeQuestions, machineChats } from "@zli-v2/client-runtime";
import {
  conversationHeadThread,
  firstSentence,
  type ReportItem,
  type ReportKind,
  type RuntimeProjection,
  redactSecrets,
  type ThreadProjection,
  type ThreadRequestProjection,
  WATCH,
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
};

/** Older than this is no news. It also covers reports that fell out of the Primary's kept messages. */
const NEWS_MS = 24 * 60 * 60_000;
const LINE_CHARS = 300;

export function caseId(found: Pick<WatchCase, "key">): string {
  return stableId(found.key);
}

/** What the watched chats did that no report in `seen` has yet, oldest first. */
export function findCases(state: RuntimeProjection, seen: ReadonlySet<string>, now: number): WatchCase[] {
  const since = Date.parse(state.buddySettings?.watch?.since ?? "");
  if (!state.buddySettings?.watch?.on || Number.isNaN(since)) return [];
  const requests = new Map((state.requests ?? []).map((request) => [request.threadId, request]));
  const queued = new Set((state.queuedMessages ?? []).map((message) => message.threadId));
  const lastTurn = new Map((state.turns ?? []).map((turn) => [turn.threadId, turn]));
  const cases: WatchCase[] = [];
  for (const thread of state.threads) {
    if (!watches(state, thread) || conversationHeadThread(state.threads, thread.threadId) !== thread) continue;
    const found = caseOf(thread, requests.get(thread.threadId), lastTurn.get(thread.threadId), queued);
    if (!found) continue;
    const { happened, wait, ...entry } = found;
    const at = happened + wait;
    if (happened < since || at > now || at < now - NEWS_MS || seen.has(caseId(entry))) continue;
    cases.push({ ...entry, at });
  }
  return cases.sort((left, right) => left.at - right.at);
}

function caseOf(
  thread: ThreadProjection,
  request: ThreadRequestProjection | undefined,
  turn: NonNullable<RuntimeProjection["turns"]>[number] | undefined,
  queued: ReadonlySet<string>,
): (Omit<WatchCase, "at"> & { happened: number; wait: number }) | undefined {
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
  if (thread.status === "failed") return make("failed", thread.updatedAt ?? "");
  if (thread.status !== "idle" || queued.has(threadId) || turn?.status !== "completed" || !turn.completedAt)
    return undefined;
  const ended = Date.parse(turn.completedAt);
  if (ended - Date.parse(turn.startedAt) < WATCH.minTurnMs) return undefined;
  return { ...make("finished", turn.turnId, ended), turnId: turn.turnId };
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
  const questions = request ? describeQuestions(request.payload) : [];
  return questions.length === 1 && !questions[0]?.secret ? questions[0] : undefined;
}

export function asksSecret(state: RuntimeProjection, requestId: string | undefined): boolean {
  const request = (state.requests ?? []).find((entry) => entry.requestId === requestId);
  return request !== undefined && describeQuestions(request.payload).some((question) => question.secret);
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
