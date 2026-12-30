import { chatsWaiting, liveReportItems } from "@zli-v2/client-runtime";
import {
  type BuddyMessage,
  type BuddyProjection,
  inOwnChat,
  isOpenTask,
  jobGroup,
  type RuntimeProjection,
  requestGroup,
  type TaskProjection,
} from "@zli-v2/contracts";

import { previewText } from "./markdown.js";
import { chatRoots, type StatusView } from "./views.js";

/** The desktop's buddy colors (apps/web/src/teammates/buddies.ts), so a buddy wears the same face on both. */
export const BUDDY_HEX: Record<BuddyProjection["color"], string> = {
  sky: "#4aa8ff",
  indigo: "#6f6cf6",
  orchid: "#c56ff0",
  rose: "#ff7aa8",
  tomato: "#ef5a47",
  tangerine: "#ff8a3d",
  butter: "#f2cf5b",
  lime: "#a6d44f",
  jade: "#2fbf8f",
  clay: "#c9825b",
  paper: "#ece8df",
  slate: "#8a93a3",
};

export type BuddyRow = {
  buddy: BuddyProjection;
  status: StatusView;
  /** What it is doing now, or the last thing it did. */
  line: string | undefined;
  /** Jobs it has open: queued, working, or waiting on the person. */
  openJobs: number;
};

function tasksOf(projection: RuntimeProjection, buddyId: string): TaskProjection[] {
  return (projection.tasks ?? []).filter((task) => task.buddyId === buddyId);
}

export function buddyStatus(tasks: readonly Pick<TaskProjection, "status">[], asks?: string): StatusView {
  if (asks) return { label: asks, tone: "amber" };
  if (tasks.some((task) => task.status === "working" || task.status === "preparing")) {
    return { label: "Working", tone: "blue" };
  }
  if (tasks.some((task) => task.status === "queued")) return { label: "Queued", tone: "neutral" };
  return { label: "Free", tone: "green" };
}

/** Tells the open jobs that have an agent inside them asking the person something. */
export function helperAsks(
  projection: Pick<RuntimeProjection, "threads" | "buddies" | "requests">,
): (task: TaskProjection) => boolean {
  const rootOf = chatRoots(projection);
  const jobs = new Set<string>();
  for (const { threadId } of projection.requests ?? []) {
    const thread = projection.threads.find((entry) => entry.threadId === threadId);
    const root = thread && rootOf(thread).threadId;
    if (root && root !== threadId) jobs.add(root);
  }
  return (task) => isOpenTask(task) && task.threadId !== undefined && jobs.has(task.threadId);
}

/**
 * "Needs you" when a buddy's chat or a job of it asks the person, with the group to answer in when nothing waits in the
 * buddy's own chat.
 */
function needsYou(
  projection: RuntimeProjection,
  buddy: BuddyProjection,
  tasks: readonly TaskProjection[],
): string | undefined {
  const groups = tasks.filter((task) => task.status === "needs_you").map((task) => jobGroup(projection, task));
  if (projection.requests?.length) {
    for (const request of projection.requests) {
      if (request.threadId === buddy.chatThreadId) groups.push(requestGroup(projection, buddy, request));
      const task = tasks.find((entry) => entry.threadId === request.threadId);
      if (task) groups.push(jobGroup(projection, task));
    }
    // The group shows only what the job itself asks. An agent inside it is reached from the buddy's page.
    if (tasks.some(helperAsks(projection))) groups.push(undefined);
  }
  if (buddy.role === "primary" && chatsWaiting(projection) > 0) groups.push(undefined);
  if (groups.length === 0) return undefined;
  const group = groups.includes(undefined)
    ? undefined
    : projection.buddyGroups?.find((entry) => entry.groupId === groups[0]);
  return group ? `Needs you in ${group.name}` : "Needs you";
}

/** Live buddies, the Primary first, then in the order the person dragged them into. */
export function buddyRows(projection: RuntimeProjection | undefined): BuddyRow[] {
  if (!projection) return [];
  return (projection.buddies ?? [])
    .filter((buddy) => !buddy.archived)
    .sort((left, right) => (left.role === right.role ? left.order - right.order : left.role === "primary" ? -1 : 1))
    .map((buddy) => {
      const tasks = tasksOf(projection, buddy.buddyId);
      const open = tasks.filter(isOpenTask);
      const active = open.find((task) => task.status !== "queued" && task.status !== "ready");
      return {
        buddy,
        status: buddyStatus(open, needsYou(projection, buddy, open)),
        line: active?.goal ?? buddy.lastLine?.text,
        openJobs: open.length,
      };
    });
}

/**
 * The person's own chat with one buddy, oldest first. Team chat lines belong to the team view, and a report about
 * nothing but open requests waits until they are answered: they show as cards.
 */
export function buddyChat(projection: RuntimeProjection | undefined, buddyId: string): BuddyMessage[] {
  return (projection?.buddyMessages ?? [])
    .filter((message) => message.buddyId === buddyId && inOwnChat(message) && message.from === undefined)
    .filter(
      ({ report }) => !projection || !report?.items.length || liveReportItems(projection, report.items).length > 0,
    )
    .sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
}

/** A buddy is still answering while its newest message is the person's, or a progress line. Reports answer nothing. */
export function buddyIsAnswering(messages: readonly BuddyMessage[]): boolean {
  const last = messages.findLast((message) => !message.report);
  return last !== undefined && (last.role === "you" || last.progress === true);
}

export type BuddyInboxRow = BuddyRow & {
  /** The newest message of the person's chat with it, progress lines included. */
  last: BuddyMessage | undefined;
};

/**
 * Buddies as a chat list: the Primary pinned on top, then the newest conversation first. Buddies the person
 * has not talked to yet go last, in the order the person dragged them into.
 */
export function buddyInbox(projection: RuntimeProjection | undefined): BuddyInboxRow[] {
  const rows = buddyRows(projection).map((row) => ({ ...row, last: buddyChat(projection, row.buddy.buddyId).at(-1) }));
  const at = (row: BuddyInboxRow) => (row.last ? Date.parse(row.last.at) : Number.NEGATIVE_INFINITY);
  return rows
    .map((row, index) => ({ row, index }))
    .sort((left, right) => {
      const pinned = Number(right.row.buddy.role === "primary") - Number(left.row.buddy.role === "primary");
      if (pinned !== 0) return pinned;
      const recent = at(right.row) - at(left.row);
      return Number.isNaN(recent) || recent === 0 ? left.index - right.index : recent;
    })
    .map(({ row }) => row);
}

/** The words a chat list row shows under the name: what it is doing, or the last thing said. */
export function inboxPreview(row: BuddyInboxRow): string | undefined {
  if (row.status.tone === "blue" || row.status.tone === "amber") {
    if (row.line) return row.line;
  }
  if (row.last) return `${row.last.role === "you" ? "You: " : ""}${previewText(row.last.text)}`;
  return row.line;
}

/** A chat list's time: the clock today, "Yesterday", the weekday this week, then the date. */
export function listTime(iso: string | undefined, now: Date = new Date()): string | undefined {
  if (!iso) return undefined;
  const then = new Date(iso);
  if (Number.isNaN(then.getTime())) return undefined;
  const day = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((day(now) - day(then)) / 86_400_000);
  if (days <= 0) return `${String(then.getHours()).padStart(2, "0")}:${String(then.getMinutes()).padStart(2, "0")}`;
  if (days === 1) return "Yesterday";
  if (days < 7) return then.toLocaleDateString(undefined, { weekday: "short" });
  return then.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** A reply the person has not opened yet: the buddy spoke last, after the chat was last open. */
export function isUnread(row: Pick<BuddyInboxRow, "last">, seenAt: string | undefined): boolean {
  const last = row.last;
  if (last?.role !== "buddy" || last.progress) return false;
  return seenAt === undefined || Date.parse(last.at) > Date.parse(seenAt);
}
