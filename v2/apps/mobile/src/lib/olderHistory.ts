import { MAX_MESSAGES_PER_THREAD, ThreadHistoryResult, type ThreadMessageProjection } from "@zli-v2/contracts";

import { sendCommand } from "./launch.js";
import type { RemoteLink } from "./link.js";

/** Older messages read at a time. */
export const HISTORY_PAGE = 200;

type Messages = readonly ThreadMessageProjection[];
/** One thread's messages from before the ones the desktop sends by itself. */
export type OlderPage = { messages: Messages; more: boolean; lost: boolean };
export type OlderPages = ReadonlyMap<string, OlderPage>;

/** The thread of a chat to read further back in: the newest one that may have more, or none. */
export function nextOlder(
  threadIds: readonly string[],
  kept: (threadId: string) => number,
  pages: OlderPages,
): string | undefined {
  return threadIds.findLast((threadId) => pages.get(threadId)?.more ?? kept(threadId) >= MAX_MESSAGES_PER_THREAD);
}

export async function readOlder(
  link: Pick<RemoteLink, "command">,
  threadId: string,
  before: string | undefined,
): Promise<{ ok: true; page: OlderPage } | { ok: false; error: string }> {
  const outcome = await sendCommand(
    link,
    { type: "thread.history", threadIds: [threadId], limit: HISTORY_PAGE, ...(before ? { before } : {}) },
    "The older messages could not be read.",
  );
  if (!outcome.ok) return outcome;
  const parsed = ThreadHistoryResult.safeParse(outcome.result);
  if (!parsed.success) return { ok: false, error: "The older messages could not be read. Update ZLI on both." };
  const { messages, more, lost } = parsed.data;
  return { ok: true, page: { messages, more, lost } };
}

/** A page put before the ones already read, without the messages shown already. */
export function addOlder(held: OlderPage | undefined, page: OlderPage, kept: Messages): OlderPage {
  const known = new Set([...(held?.messages ?? []), ...kept].map((message) => message.messageId));
  const added = page.messages.filter((message) => !known.has(message.messageId));
  return { messages: [...added, ...(held?.messages ?? [])], more: page.more, lost: page.lost };
}

/** Messages the desktop stopped sending because newer ones came, joined to the older ones so there is no gap. */
export function keepLeaving(held: OlderPage, before: Messages, now: Messages): OlderPage {
  if (before === now) return held;
  const present = new Set(now.map((message) => message.messageId));
  const known = new Set(held.messages.map((message) => message.messageId));
  const head = now[0]?.messageId;
  const left: ThreadMessageProjection[] = [];
  for (const message of before) {
    if (message.messageId === head) break;
    if (!present.has(message.messageId) && !known.has(message.messageId)) left.push(message);
  }
  return left.length > 0 ? { ...held, messages: [...held.messages, ...left] } : held;
}
