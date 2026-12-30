import { describeQuestions, liveReportItems, machineChats } from "@zli-v2/client-runtime";
import {
  type BuddyMessage,
  type BuddyProjection,
  managedOf,
  type ReportItem,
  type RuntimeProjection,
} from "@zli-v2/contracts";

/** The Primary's reports on the person's chats, as the desktop shows them. */

export type ReportRow = {
  itemId: string;
  threadId: string;
  title: string;
  text: string;
  /** Answers one tap can give, while the question still waits. */
  choices: string[];
  /** The chat still exists. */
  canOpen: boolean;
  settled?: string;
  /** All of the message that waits for the person's yes. */
  message?: string;
  /** The Primary just got this chat and still has it. */
  takeBack?: true;
};

export function reportRows(projection: RuntimeProjection, message: BuddyMessage): ReportRow[] {
  const threads = new Map(projection.threads.map((thread) => [thread.threadId as string, thread]));
  const has = (item: ReportItem) => {
    const thread = item.given ? threads.get(item.threadId) : undefined;
    return thread !== undefined && managedOf(projection, thread) !== undefined;
  };
  return liveReportItems(projection, message.report?.items ?? []).map((item) => ({
    itemId: item.itemId,
    threadId: item.threadId,
    title: item.title,
    text: item.text,
    choices: waitsToSend(item) ? [SEND, "Don't send"] : openQuestion(projection, item) ? (item.choices ?? []) : [],
    canOpen: threads.has(item.threadId),
    ...(item.settled ? { settled: item.settled } : {}),
    ...(waitsToSend(item) && item.pass ? { message: item.pass.text } : {}),
    ...(has(item) ? { takeBack: true as const } : {}),
  }));
}

const SEND = "Send it";

/** A message for another project's chat that waits for the person's yes. */
function waitsToSend(item: ReportItem): boolean {
  return item.pass !== undefined && !item.settled;
}

/** Does what a tap on a line's button means, or nothing when the line no longer waits. */
export function answerCommand(projection: RuntimeProjection, messageId: string, item: ReportItem, choice: string) {
  if (waitsToSend(item))
    return { type: "buddy.report.pass" as const, messageId, itemId: item.itemId, send: choice === SEND };
  const request = openQuestion(projection, item);
  const question = request ? describeQuestions(request.payload)[0] : undefined;
  if (!request || !question) return undefined;
  return {
    type: "thread.user-input" as const,
    threadId: request.threadId,
    requestId: request.requestId,
    answers: { [question.id]: choice },
  };
}

function openQuestion(projection: RuntimeProjection, item: ReportItem) {
  if (item.settled) return undefined;
  return projection.requests?.find((entry) => entry.requestId === item.requestId && entry.kind === "user-input");
}

/** The Primary offers to watch the person's chats until they said yes or no once. */
export function offersWatch(
  projection: RuntimeProjection | undefined,
  buddy: Pick<BuddyProjection, "buddyId" | "role">,
): boolean {
  const watch = projection?.buddySettings?.watch;
  return projection !== undefined && buddy.role === "primary" && !watch?.on && !watch?.offered;
}

export type WatchRow = {
  key: string;
  title: string;
  action: string;
  command: { type: string } & Record<string, unknown>;
};

/** The chats left out of the watch, and what the Primary does once a chat is done, each with its way out. */
export function watchRows(projection: RuntimeProjection): WatchRow[] {
  const titles = new Map<string, string>();
  for (const chat of machineChats(projection)) {
    titles.set(chat.threadId, chat.title);
    if (chat.chatId) titles.set(chat.chatId, chat.title);
  }
  const name = (id: string) => titles.get(id) ?? "a deleted chat";
  return [
    ...(projection.buddySettings?.watch?.muted ?? []).map((chatId) => ({
      key: chatId,
      title: `Not watching ${name(chatId)}`,
      action: "Unmute",
      command: { type: "buddies.watch.mute", threadId: chatId, muted: false },
    })),
    ...(projection.follows ?? []).map((follow) => ({
      key: follow.followId,
      title: `When ${name(follow.watch)} is done, tell ${follow.to ? name(follow.to) : "you"}`,
      action: "Remove",
      command: { type: "buddies.follow.remove", followId: follow.followId },
    })),
  ];
}
