import {
  BOARD_GROUPS,
  type BoardGroup,
  type BoardRow,
  chatBoard,
  chatRequests,
  machineChats,
} from "@zli-v2/client-runtime";
import {
  type BuddyProjection,
  handChatText,
  managedOf,
  ownChat,
  type RuntimeProjection,
  type ThreadProjection,
  type ThreadRequestProjection,
} from "@zli-v2/contracts";

/** Where the person's chats stand and what they ask, as the desktop shows them in the Primary's chat. */

const SHOWN_DONE = 5;
const MINUTE_MS = 60_000;

export type BoardSection = {
  group: BoardGroup;
  title: string;
  data: BoardRow[];
  /** Done chats folded away. */
  hidden: number;
};

export function boardSections(projection: RuntimeProjection, now: number, all: boolean): BoardSection[] {
  const rows = chatBoard(projection, now);
  return BOARD_GROUPS.flatMap(({ group, label }) => {
    const own = rows.filter((row) => row.group === group);
    if (own.length === 0) return [];
    const data = group === "done" && !all ? own.slice(0, SHOWN_DONE) : own;
    return [{ group, title: `${label} ${own.length}`, data, hidden: own.length - data.length }];
  });
}

/** The quiet last line of a row: the project, how long it works, and who has it. */
export function rowFacts(row: BoardRow, now: number, primary: string): string {
  const minutes = row.group === "working" && row.since ? Math.floor((now - Date.parse(row.since)) / MINUTE_MS) : 0;
  return [row.project, minutes > 0 ? `${minutes} min` : undefined, row.managed ? `With ${primary}` : undefined]
    .filter(Boolean)
    .join(", ");
}

export function primaryOf(projection: Pick<RuntimeProjection, "buddies">): BuddyProjection | undefined {
  return projection.buddies?.find((buddy) => buddy.role === "primary" && !buddy.archived);
}

export function manageCommand(threadId: string, managed: boolean) {
  return { type: managed ? ("buddies.manage.remove" as const) : ("buddies.manage.set" as const), threadId };
}

/** The chat menu's way to give a chat to the Primary, or take it back. Buddies' own chats have none. */
export function manageAction(projection: RuntimeProjection, thread: ThreadProjection) {
  const primary = primaryOf(projection);
  if (!primary || !ownChat(thread)) return undefined;
  const managed = managedOf(projection, thread) !== undefined;
  return {
    label: managed ? `Take back from ${primary.name}` : `Give to ${primary.name}`,
    description: managed ? "You carry on with it yourself" : "It runs the chat and asks you about big steps",
    command: manageCommand(thread.threadId, managed),
  };
}

/** Hands a chat over. The Primary runs it itself; anyone else, and any terminal, gets a message about it. */
export function handCommand(
  projection: RuntimeProjection | undefined,
  chat: { id: string; title: string; project: string | undefined },
  note: string,
  to: { groupId: string } | { buddyId: string },
  messageId: string,
): { type: string } & Record<string, unknown> {
  if ("groupId" in to)
    return { type: "buddies.team.send", messageId, text: handChatText(chat, note), groupId: to.groupId };
  if (
    projection &&
    primaryOf(projection)?.buddyId === to.buddyId &&
    projection.threads.some((thread) => thread.threadId === chat.id)
  ) {
    const goal = note.trim();
    return { type: "buddies.manage.set", threadId: chat.id, ...(goal ? { goal } : {}) };
  }
  return { type: "buddy.chat.send", buddyId: to.buddyId, messageId, text: handChatText(chat, note) };
}

export type ChatAsk = {
  request: ThreadRequestProjection;
  provider: string;
  title: string;
  /** What the Primary would answer. */
  advice?: string;
};

/** What the chats the Primary looks after ask right now, answered in the Primary's chat. */
export function chatAsks(projection: RuntimeProjection | undefined): ChatAsk[] {
  if (!projection) return [];
  const requests = chatRequests(projection);
  if (requests.length === 0) return [];
  const primary = primaryOf(projection);
  if (!primary) return [];
  const titles = new Map(machineChats(projection).map((chat) => [chat.threadId as string, chat.title]));
  const advice = new Map<string, string>();
  for (const message of projection.buddyMessages ?? [])
    for (const item of message.report?.items ?? [])
      if (item.requestId && item.advice) advice.set(item.requestId, item.advice);
  return requests.map((request) => {
    const said = advice.get(request.requestId);
    return {
      request,
      provider: projection.threads.find((thread) => thread.threadId === request.threadId)?.provider ?? "",
      title: titles.get(request.threadId) || "New chat",
      ...(said ? { advice: `${primary.name}: ${said}` } : {}),
    };
  });
}
