import {
  type Citation,
  citationsFor,
  durationLabel,
  groupDuration,
  isCompactionRequest,
  type Source,
  turnSources,
} from "@zli-v2/client-runtime";
import type { ThreadActivityProjection, ThreadActivityTodo, ThreadMessageProjection } from "@zli-v2/contracts";

import { oncePer } from "./listIndex.js";
import type { SubAgent } from "./subAgents.js";

export type WorkSummary = {
  turnId: string;
  steps: ThreadActivityProjection[];
  failed: number;
  running: boolean;
  /** Files the turn's edits touched, each once. */
  files: string[];
  added: number;
  removed: number;
};

export type TranscriptItem =
  | { kind: "message"; key: string; message: ThreadMessageProjection }
  | { kind: "work"; key: string; work: WorkSummary }
  /** The conversation was compacted here. `summary` is what the agent carries on from, when ZLI asked it to write one. */
  | { kind: "compacted"; key: string; summary: string | undefined }
  /** The agents one prompt led to. */
  | { kind: "agents"; key: string; agents: SubAgent[] };

function summarize(turnId: string, steps: ThreadActivityProjection[]): WorkSummary {
  const files = new Set<string>();
  let added = 0;
  let removed = 0;
  for (const step of steps) {
    if (step.lines) {
      added += step.lines.added;
      removed += step.lines.removed;
      for (const file of step.files ?? []) files.add(file);
    }
  }
  return {
    turnId,
    steps,
    failed: steps.filter((step) => step.status === "failed").length,
    running: steps.some((step) => step.status === "running"),
    files: [...files],
    added,
    removed,
  };
}

/**
 * The chat as the desktop lays it out: each turn's tool steps folded into one work line, placed before the
 * reply they led to. A turn that was stopped before it replied stays above the message sent after it, and a turn
 * still working keeps its work line at the end.
 */
export function transcript(
  messages: readonly ThreadMessageProjection[],
  activities: readonly ThreadActivityProjection[],
): TranscriptItem[] {
  const byTurn = new Map<string, ThreadActivityProjection[]>();
  for (const activity of activities) {
    if (!activity.turnId) continue;
    const list = byTurn.get(activity.turnId) ?? [];
    list.push(activity);
    byTurn.set(activity.turnId, list);
  }
  const before = replylessTurns(messages, byTurn);
  const shown = new Set<string>();
  const items: TranscriptItem[] = [];
  const pushWork = (turnId: string) => {
    const steps = byTurn.get(turnId);
    if (!steps || shown.has(turnId)) return;
    items.push({ kind: "work", key: `work:${turnId}`, work: summarize(turnId, steps) });
    shown.add(turnId);
  };
  let compacted: Extract<TranscriptItem, { kind: "compacted" }> | undefined;
  for (const message of messages) {
    const turnId = message.turnId;
    for (const stopped of before.get(message.messageId) ?? []) pushWork(stopped);
    if (isCompactionRequest(message)) {
      compacted = { kind: "compacted", key: message.messageId, summary: undefined };
      items.push(compacted);
      continue;
    }
    if (compacted && message.role === "assistant") {
      // The reply to the request is the summary, so it belongs to the divider rather than the conversation.
      compacted.summary = [compacted.summary, message.text.trim()].filter(Boolean).join("\n\n") || undefined;
      if (turnId) shown.add(turnId);
      continue;
    }
    compacted = undefined;
    if (message.role === "assistant" && turnId) pushWork(turnId);
    items.push({ kind: "message", key: message.messageId, message });
  }
  for (const turnId of byTurn.keys()) pushWork(turnId);
  return items;
}

/**
 * Turns that ended without a reply, by the message they come before: the first one the person sent after the turn
 * began. Older chats kept no times, so there a turn goes before the message that led to the next answered turn.
 */
function replylessTurns(
  messages: readonly ThreadMessageProjection[],
  byTurn: ReadonlyMap<string, readonly ThreadActivityProjection[]>,
): ReadonlyMap<string, string[]> {
  const before = new Map<string, string[]>();
  const answeredAt = new Map<string, number>();
  messages.forEach((message, index) => {
    if (message.role === "assistant" && message.turnId && !answeredAt.has(message.turnId)) {
      answeredAt.set(message.turnId, index);
    }
  });
  const order = [...byTurn.keys()];
  if (order.every((turnId) => answeredAt.has(turnId))) return before;
  const prompts = messages.flatMap((message, index) =>
    message.role === "user" || (message.role === "agent" && message.prompted) ? [{ message, index }] : [],
  );
  const timed = prompts.length > 0 && prompts.every(({ message }) => message.createdAt !== undefined);
  order.forEach((turnId, at) => {
    if (answeredAt.has(turnId)) return;
    const steps = byTurn.get(turnId) ?? [];
    if (at === order.length - 1 && steps.some((step) => step.status === "running")) return;
    const began = Date.parse(steps.find((step) => step.startedAt)?.startedAt ?? "");
    let next: ThreadMessageProjection | undefined;
    if (timed && Number.isFinite(began)) {
      next = prompts.find(({ message }) => Date.parse(message.createdAt ?? "") > began)?.message;
    } else {
      const later = order.slice(at + 1).find((other) => answeredAt.has(other));
      const reply = later === undefined ? undefined : answeredAt.get(later);
      next = reply === undefined ? undefined : prompts.findLast(({ index }) => index < reply)?.message;
    }
    if (!next) return;
    const list = before.get(next.messageId) ?? [];
    list.push(turnId);
    before.set(next.messageId, list);
  });
  return before;
}

/** `next` with the items that did not change taken from `previous`, so the list redraws only the rows that did. */
export function keepUnchanged(previous: readonly TranscriptItem[], next: readonly TranscriptItem[]): TranscriptItem[] {
  const known = new Map(previous.map((item) => [item.key, item]));
  return next.map((item) => {
    const before = known.get(item.key);
    if (item.kind === "message") return before?.kind === "message" && before.message === item.message ? before : item;
    if (item.kind === "compacted")
      return before?.kind === "compacted" && before.summary === item.summary ? before : item;
    if (item.kind === "agents") {
      return before?.kind === "agents" && JSON.stringify(before.agents) === JSON.stringify(item.agents) ? before : item;
    }
    if (before?.kind !== "work" || before.work.steps.length !== item.work.steps.length) return item;
    return before.work.steps.every((step, index) => step === item.work.steps[index]) ? before : item;
  });
}

/** The plan the agent is working through this turn, as of its newest update. */
export function currentPlan(
  activities: readonly ThreadActivityProjection[],
  threadId: string,
  turnId: string | undefined,
): readonly ThreadActivityTodo[] | undefined {
  const step = activities.findLast(
    (activity) => activity.threadId === threadId && activity.todos !== undefined && activity.turnId === turnId,
  );
  return step?.todos && step.todos.length > 0 ? step.todos : undefined;
}

/** "5 steps · 2 files +12 −3", the folded work line's words. */
export function workLabel(work: WorkSummary): string {
  const steps = `${work.steps.length} ${work.steps.length === 1 ? "step" : "steps"}`;
  const failed = work.failed > 0 ? ` · ${work.failed} failed` : "";
  const files =
    work.files.length > 0
      ? ` · ${work.files.length} ${work.files.length === 1 ? "file" : "files"} +${work.added} −${work.removed}`
      : "";
  return `${steps}${failed}${files}`;
}

/**
 * The newest `keep` turns of a chat, oldest first, and how many items fell before them. A turn starts at one of
 * the person's messages, so folding never splits a question from its answer.
 */
export function lastTurns(items: readonly TranscriptItem[], keep: number): { shown: TranscriptItem[]; hidden: number } {
  let seen = 0;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item?.kind === "message" && item.message.role === "user") {
      seen += 1;
      if (seen === keep) return { shown: items.slice(index), hidden: index };
    }
  }
  return { shown: [...items], hidden: 0 };
}

export type TurnSources = { sources: readonly Source[]; citations: ReadonlyMap<string, Citation> };

const sourcesIn = oncePer((work: WorkSummary): TurnSources | undefined => {
  const sources = turnSources(work.steps);
  return sources.length > 0 ? { sources, citations: citationsFor(sources) } : undefined;
});

/** The web pages each turn looked at, by turn. The same object until the turn takes another step. */
export function sourcesByTurn(items: readonly TranscriptItem[]): ReadonlyMap<string, TurnSources> {
  const turns = new Map<string, TurnSources>();
  for (const item of items) {
    const found = item.kind === "work" ? sourcesIn(item.work) : undefined;
    if (item.kind === "work" && found) turns.set(item.work.turnId, found);
  }
  return turns;
}

/** How long a finished turn's steps took, or nothing when that was too short or not recorded. */
export function workTime(work: WorkSummary): string | undefined {
  return work.running ? undefined : durationLabel(groupDuration(work.steps));
}

/** Keys of the replies that end a turn: the last reply before the person speaks again, or the last one of all. */
export function turnEnds(items: readonly TranscriptItem[]): Set<string> {
  const ends = new Set<string>();
  let pending: string | undefined;
  for (const item of items) {
    if (item.kind !== "message") continue;
    if (item.message.role === "user") {
      if (pending) ends.add(pending);
      pending = undefined;
    } else if (item.message.role === "assistant" && item.message.text.trim()) {
      pending = item.key;
    }
  }
  if (pending) ends.add(pending);
  return ends;
}

/**
 * When each of the person's messages was answered, by message key: the first step the agent took for it. Messages
 * carry no time of their own, so a turn without steps has none.
 */
export function turnStarts(items: readonly TranscriptItem[]): Map<string, string> {
  const starts = new Map<string, string>();
  let asked: string | undefined;
  for (const item of items) {
    if (item.kind === "message" && item.message.role === "user") {
      asked = item.key;
    } else if (item.kind === "work" && asked) {
      const first = item.work.steps
        .map((step) => step.startedAt)
        .filter((at): at is string => at !== undefined)
        .sort()[0];
      if (first) starts.set(asked, first);
      asked = undefined;
    }
  }
  return starts;
}

const PULL_LINK = /https:\/\/[^\s/]+\/[^\s/]+\/[^\s/]+\/pull\/\d+/gu;

const linksIn = oncePer((message: Pick<ThreadMessageProjection, "text">) => [
  ...new Set([...message.text.matchAll(PULL_LINK)].map(([url]) => url)),
]);

/** Pull request links the chat's replies mention, each once, in the order they first appear. */
export function pullRequestLinks(messages: readonly Pick<ThreadMessageProjection, "role" | "text">[]): string[] {
  return [...new Set(messages.flatMap((message) => (message.role === "assistant" ? linksIn(message) : [])))];
}
