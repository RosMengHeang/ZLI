import {
  conversationHeadThread,
  firstSentence,
  managedOf,
  managedStep,
  mutedAs,
  type ReportItem,
  type RuntimeProjection,
  redactSecrets,
  stoppedSince,
  type ThreadProjection,
  type ThreadRequestProjection,
  WATCH,
  watches,
} from "@zli-v2/contracts";

import { machineChats } from "./machineChats.js";
import { describeQuestions } from "./requestView.js";

export type BoardGroup = "needs" | "failed" | "working" | "quiet" | "done";
export const BOARD_GROUPS: readonly { group: BoardGroup; label: string }[] = [
  { group: "needs", label: "Needs you" },
  { group: "failed", label: "Failed" },
  { group: "working", label: "Working" },
  { group: "quiet", label: "Quiet" },
  { group: "done", label: "Done" },
];

export type BoardRow = {
  threadId: string;
  /** The chat across model switches. */
  chatId: string;
  title: string;
  project?: string;
  provider: string;
  group: BoardGroup;
  /** What it asks, does or did. */
  line: string;
  /** When the turn it works on began. */
  since?: string;
  /** The person gave it to the Primary. */
  managed: boolean;
  /** The Primary looks after it, so its requests show in the Primary's chat. */
  looked: boolean;
  requestId?: string;
};

const DAY_MS = 24 * 60 * 60_000;
/** How long an ended chat stays on the board. */
const KEPT_MS: Record<BoardGroup, number> = {
  needs: Number.POSITIVE_INFINITY,
  working: Number.POSITIVE_INFINITY,
  failed: 7 * DAY_MS,
  quiet: 7 * DAY_MS,
  done: DAY_MS,
};
const LINE_CHARS = 160;

/** Where every one of the person's chats stands, what needs them first. Read from ZLI's records, with no model. */
export function chatBoard(state: RuntimeProjection, now: number): BoardRow[] {
  const threads = new Map(state.threads.map((thread) => [thread.threadId as string, thread]));
  const requests = new Map((state.requests ?? []).map((request) => [request.threadId as string, request]));
  const turns = new Map((state.turns ?? []).map((turn) => [turn.threadId as string, turn]));
  const queued = new Set((state.queuedMessages ?? []).map((message) => message.threadId as string));
  const steps = new Map<string, string>();
  for (const step of state.activities ?? [])
    if (step.status === "running" && !step.background) steps.set(step.threadId, step.title);
  const replies = new Map<string, string>();
  for (const message of state.messages ?? [])
    if (message.role === "assistant" && message.text.trim()) replies.set(message.threadId, message.text);

  const place = (thread: ThreadProjection): Pick<BoardRow, "group" | "line" | "since" | "requestId"> | undefined => {
    const { threadId } = thread;
    const managed = managedOf(state, thread);
    const turn = turns.get(threadId);
    const request = requests.get(threadId);
    const ended = thread.status === "failed" || thread.status === "stopped";
    if (thread.usageLimit) return { group: "quiet", line: "At its usage limit" };
    if (request && !ended) return { group: "needs", line: asked(request), requestId: request.requestId };
    if (["working", "starting", "waiting"].includes(thread.status) || queued.has(threadId)) {
      const still = now - Date.parse(thread.updatedAt ?? "");
      if (thread.status === "working" && still >= WATCH.quietMs)
        return { group: "quiet", line: `Nothing new for ${Math.floor(still / 60_000)} minutes` };
      const since = turn && !turn.completedAt ? { since: turn.startedAt } : {};
      return { group: "working", line: steps.get(threadId) ?? "Working", ...since };
    }
    if (managed?.waiting && managed.step === managedStep(managed, threadId, turn))
      return { group: "needs", line: managed.waiting };
    if (managed ? stoppedSince(managed, thread, turn) : thread.stopRequested || thread.status === "stopped")
      return { group: "done", line: "Stopped" };
    if (thread.failedAt || thread.status === "failed")
      return { group: "failed", line: thread.errorMessage ?? "Failed" };
    if (managed)
      return {
        group: "working",
        line: state.buddySettings?.paused ? "Waits while buddies are paused" : "Deciding what is next",
      };
    if (!turn) return undefined;
    return { group: "done", line: firstSentence(replies.get(threadId) ?? "", LINE_CHARS) || "Finished" };
  };

  const rows = machineChats(state).flatMap((chat): BoardRow[] => {
    const thread = threads.get(chat.threadId);
    const found = thread && place(thread);
    if (!thread || !found) return [];
    const managed = managedOf(state, thread) !== undefined;
    const at = Date.parse(chat.updatedAt ?? "");
    if (!managed && now - at > KEPT_MS[found.group]) return [];
    return [
      {
        ...found,
        line: clean(found.line),
        threadId: thread.threadId,
        chatId: mutedAs(thread),
        title: clean(chat.title) || "New chat",
        ...(chat.project ? { project: chat.project } : {}),
        provider: thread.provider,
        managed,
        looked: watches(state, thread),
      },
    ];
  });
  // They come newest first already.
  return BOARD_GROUPS.flatMap(({ group }) => rows.filter((row) => row.group === group));
}

/** The board in one line: "2 need you, 1 working". */
export function boardLine(rows: readonly Pick<BoardRow, "group">[]): string | undefined {
  const count = (group: BoardGroup) => rows.filter((row) => row.group === group).length;
  const [needs, failed, working] = [count("needs"), count("failed"), count("working")];
  const parts = [
    ...(needs > 0 ? [`${needs} ${needs === 1 ? "needs" : "need"} you`] : []),
    ...(failed > 0 ? [`${failed} failed`] : []),
    ...(working > 0 ? [`${working} working`] : []),
  ];
  return parts.length > 0 ? parts.join(", ") : undefined;
}

type Asking = Pick<RuntimeProjection, "threads" | "requests" | "buddySettings" | "managed" | "turns">;

/** What the chats the Primary looks after ask the person right now. */
export function chatRequests(state: Asking): ThreadRequestProjection[] {
  const threads = new Map(state.threads.map((thread) => [thread.threadId as string, thread]));
  return (state.requests ?? []).filter((request) => {
    const thread = threads.get(request.threadId);
    if (!thread || thread.status === "failed" || thread.status === "stopped") return false;
    return watches(state, thread) && conversationHeadThread(state.threads, thread.threadId) === thread;
  });
}

/** How many of them wait for the person: on an answer, or on something the Primary asked about them. */
export function chatsWaiting(state: Asking): number {
  const waiting = new Set(chatRequests(state).map((request) => request.threadId as string));
  for (const managed of state.managed ?? []) {
    if (!managed.waiting) continue;
    const thread = state.threads.findLast((entry) => mutedAs(entry) === managed.chat);
    if (!thread || !["idle", "failed", "stopped"].includes(thread.status)) continue;
    const turn = state.turns?.findLast((entry) => entry.threadId === thread.threadId);
    if (managed.step === managedStep(managed, thread.threadId, turn)) waiting.add(thread.threadId);
  }
  return waiting.size;
}

/** A report's lines without those whose request shows above the message box, where it can be answered. */
export function liveReportItems(state: Asking, items: readonly ReportItem[]): ReportItem[] {
  const open = new Set(chatRequests(state).map((request) => request.requestId));
  return items.filter((item) => item.settled !== undefined || !item.requestId || !open.has(item.requestId));
}

function asked(request: ThreadRequestProjection): string {
  if (request.kind === "approval") return "Waits for your approval";
  const questions = describeQuestions(request.payload);
  if (questions.some((question) => question.secret)) return "Asks for something only you can give";
  return questions[0]?.question ?? "Needs an answer";
}

function clean(text: string): string {
  const line = redactSecrets(text)
    .text.replace(/\*\*|`/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  return line.length > LINE_CHARS ? `${line.slice(0, LINE_CHARS - 1).trimEnd()}…` : line;
}
