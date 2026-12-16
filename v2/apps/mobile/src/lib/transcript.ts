import { isCompactionRequest } from "@zli-v2/client-runtime";
import type { ThreadActivityProjection, ThreadActivityTodo, ThreadMessageProjection } from "@zli-v2/contracts";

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
 * reply they led to. A turn still working with no reply yet keeps its work line at the end.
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
  const shown = new Set<string>();
  const items: TranscriptItem[] = [];
  let compacted: Extract<TranscriptItem, { kind: "compacted" }> | undefined;
  for (const message of messages) {
    const turnId = message.turnId;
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
    if (message.role === "assistant" && turnId && !shown.has(turnId)) {
      const steps = byTurn.get(turnId);
      if (steps && steps.length > 0)
        items.push({ kind: "work", key: `work:${turnId}`, work: summarize(turnId, steps) });
      shown.add(turnId);
    }
    items.push({ kind: "message", key: message.messageId, message });
  }
  for (const [turnId, steps] of byTurn) {
    if (!shown.has(turnId)) items.push({ kind: "work", key: `work:${turnId}`, work: summarize(turnId, steps) });
  }
  return items;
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

/** Pull request links the chat's replies mention, each once, in the order they first appear. */
export function pullRequestLinks(messages: readonly Pick<ThreadMessageProjection, "role" | "text">[]): string[] {
  const links: string[] = [];
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const match of message.text.matchAll(PULL_LINK)) {
      if (!links.includes(match[0])) links.push(match[0]);
    }
  }
  return links;
}
