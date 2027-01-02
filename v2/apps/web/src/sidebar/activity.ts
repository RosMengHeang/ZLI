/** A chat as the activity list sees it: when it last moved, and whether it is busy now. */
export type ActivityChat = {
  sessionId: string;
  status: string;
  updatedAt?: string | undefined;
  createdAt?: string | undefined;
};

export type ActivityGroup<T> = { key: string; label: string; chats: T[] };

/** What a chat is doing now puts it in Recent, whenever it last changed. */
const BUSY = new Set(["working", "starting", "waiting", "preparing"]);
/** Chats that are running now. A chat waiting on the person sits apart, at the top. */
const WORKING = new Set(["working", "starting", "preparing"]);

/** Whether a chat can be settled now. One that runs or waits on the person cannot. */
export const canSettle = (status: string): boolean => !BUSY.has(status);

export type SettledInput = {
  status: string;
  /** The state of the pull request for the chat's own branch, when it has one. */
  pullRequestState?: "OPEN" | "CLOSED" | "MERGED" | undefined;
  /** What the person chose from the chat's menu, which wins over the automatic rule. */
  choice?: boolean | undefined;
  /** A finished chat the person has not opened yet stays in view until they do. */
  unread: boolean;
  /** When the person last wrote in the chat. Writing after its work was over brings the chat back. */
  askedAt?: string | undefined;
  /** When the pull request merged or closed, if its forge says. */
  closedAt?: string | undefined;
  /** Messages from before this time never bring a chat back. */
  since?: string | undefined;
};

/** Whether the person wrote after `settledAt`. Nothing counts from before `since`. */
export function askedAfter(askedAt: string | undefined, settledAt: string | undefined, since?: string): boolean {
  const asked = Date.parse(askedAt ?? "");
  const settled = Date.parse(settledAt ?? "");
  if (Number.isNaN(asked) || Number.isNaN(settled)) return false;
  return asked > Math.max(settled, Date.parse(since ?? "") || 0);
}

/**
 * A chat whose work is over: its pull request merged or closed. "ended" is not enough, since every chat ends when the
 * app closes. The person can settle or unsettle any chat by hand. A chat that is running again, or waits on the
 * person, is never settled, whatever was chosen.
 */
export function chatSettled({
  status,
  pullRequestState,
  choice,
  unread,
  askedAt,
  closedAt,
  since,
}: SettledInput): boolean {
  if (BUSY.has(status)) return false;
  if (choice !== undefined) return choice;
  if (unread) return false;
  if (askedAfter(askedAt, closedAt, since)) return false;
  return pullRequestState === "MERGED" || pullRequestState === "CLOSED";
}

/**
 * Where the open chat sorts. It keeps the place it had when opened, so it does not move while being read. Once it
 * runs, its place follows its latest activity, so it comes back from Working to the top rather than to its old spot.
 */
export function heldPlace(held: ActivityChat | undefined, open: ActivityChat | undefined): ActivityChat | undefined {
  if (!open) return undefined;
  if (held?.sessionId === open.sessionId && !BUSY.has(open.status)) return held;
  return { sessionId: open.sessionId, status: open.status, updatedAt: open.updatedAt, createdAt: open.createdAt };
}

/** A chat that moved in the last hour is Recent too. */
const RECENT_MS = 60 * 60_000;

/**
 * Every chat from newest to oldest: those waiting on the person first, then the working ones, then pinned ones,
 * then the rest in one list, and the settled ones at the bottom. A chat joins Needs input or Working by what it is doing
 * now, pinned or not, and drops back once it stops. Chats that moved in the last hour lead each group; each row
 * shows its own time, so the list needs no day headings. Empty groups are left out. `held` is the open chat's place
 * in its group, see heldPlace. `statusOf` is what the chat's row shows, which counts the work of its sub-agents.
 */
export function activityGroups<T extends ActivityChat>(
  chats: readonly T[],
  now: Date,
  pinned: (sessionId: string) => boolean,
  held?: ActivityChat,
  settled: (chat: T) => boolean = () => false,
  statusOf: (chat: T) => string = (chat) => chat.status,
): ActivityGroup<T>[] {
  const groups: ActivityGroup<T>[] = [
    { key: "waiting", label: "Needs input", chats: [] },
    { key: "working", label: "Working", chats: [] },
    { key: "pinned", label: "Pinned", chats: [] },
    { key: "chats", label: "Chats", chats: [] },
    { key: "settled", label: "Done", chats: [] },
  ];
  const asSorted = (chat: T): ActivityChat => (held && chat.sessionId === held.sessionId ? held : chat);
  const at = (chat: T) => {
    const { updatedAt, createdAt } = asSorted(chat);
    return Date.parse(updatedAt ?? createdAt ?? "") || 0;
  };
  // The held chat sorts by its status when opened; the rest by what their rows show.
  const busy = (chat: T) => BUSY.has(held && chat.sessionId === held.sessionId ? held.status : statusOf(chat));
  const recent = (chat: T) => busy(chat) || now.getTime() - at(chat) < RECENT_MS;
  const sorted = [...chats].sort((left, right) => Number(recent(right)) - Number(recent(left)) || at(right) - at(left));
  const groupOf = (chat: T) => {
    const status = statusOf(chat);
    if (status === "waiting") return 0;
    if (WORKING.has(status)) return 1;
    if (pinned(chat.sessionId)) return 2;
    return settled(chat) ? 4 : 3;
  };
  for (const chat of sorted) groups[groupOf(chat)]?.chats.push(chat);
  // A running chat moves on every message it streams, so Working lists by when each chat started, newest first:
  // the rows hold their places while they run, and a new chat comes in on top.
  const started = (chat: T) => Date.parse(chat.createdAt ?? "") || 0;
  groups[1]?.chats.sort((left, right) => started(right) - started(left));
  return groups.filter((group) => group.chats.length > 0);
}
