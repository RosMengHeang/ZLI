import type { SubAgentRecipient, ThreadMessageProjection, ThreadQueuedMessage } from "@zli-v2/contracts";

/** What the person wrote on a sub-agent's page, as the main chat keeps it. */
export type SentToSubAgent = {
  id: string;
  text: string;
  at: number;
  /** Still in the main chat's queue, so its agent has not read it. */
  queued: boolean;
};

/** What came of handing a message to the main chat, and the id the main chat keeps it under. */
export type SubAgentSend = { state: "sent" | "refused" | "unknown"; id: string };

/** Where a sub-agent's page keeps its unsent text, and what happened to the last try to send it. */
export const subAgentDraftKey = (activityId: string) => `task:${activityId}`;

const prefix = (name: string) => `For ${name}: `;

/** The message as the main agent gets it: who it is for, then the person's words. */
export const relayText = (name: string, text: string) => `${prefix(name)}${text}`;

/** The person's own words, without the "For <name>:" the main agent reads. */
export function relayedWords(text: string, { name }: SubAgentRecipient): string {
  return text.startsWith(prefix(name)) ? text.slice(prefix(name).length) : text;
}

/** Everything written to one sub-agent, oldest first. Kept by the chat, so leaving the page loses nothing. */
export function sentToSubAgent(
  activityId: string,
  messages: readonly ThreadMessageProjection[],
  queued: readonly ThreadQueuedMessage[],
): SentToSubAgent[] {
  const read = messages.flatMap((message) =>
    message.toSubAgent?.activityId === activityId
      ? [
          {
            id: message.queueId ?? message.messageId,
            text: relayedWords(message.text, message.toSubAgent),
            at: Date.parse(message.createdAt ?? ""),
            queued: false,
          },
        ]
      : [],
  );
  const waiting = queued.flatMap((entry) =>
    entry.toSubAgent?.activityId === activityId
      ? [
          {
            id: entry.queueId,
            text: relayedWords(entry.text, entry.toSubAgent),
            at: Date.parse(entry.queuedAt ?? ""),
            queued: true,
          },
        ]
      : [],
  );
  return [...read, ...waiting];
}

/** The conversation with the person's messages put in by time, for a transcript that leaves them out. */
export function withSentMessages(
  conversation: readonly ThreadMessageProjection[],
  sent: readonly SentToSubAgent[],
): ThreadMessageProjection[] {
  const merged = [...conversation];
  const [first] = conversation;
  if (!first) return merged;
  for (const message of sent) {
    if (message.queued) continue;
    const later = merged.findIndex((entry) => Date.parse(entry.createdAt ?? "") > message.at);
    merged.splice(later < 0 ? merged.length : later, 0, {
      messageId: message.id,
      threadId: first.threadId,
      role: "user",
      text: message.text,
      ...(Number.isFinite(message.at) ? { createdAt: new Date(message.at).toISOString() } : {}),
    });
  }
  return merged;
}

const plain = (text: string) => text.toLowerCase().replace(/\s+/gu, " ").trim();
/** A short message such as "ok" sits inside many others, so it has to be the whole message. */
const SHORT = 12;
/** The chat records a message a moment after the agent got it, so the sub-agent's copy can be slightly older. */
const CLOCK_SLACK_MS = 2_000;

function carries(relayed: string, sent: string): boolean {
  const [got, wanted] = [plain(relayed), plain(sent)];
  return wanted.length < SHORT ? got === wanted : got.includes(wanted);
}

/**
 * The messages the sub-agent's conversation does not show in the person's words, so none of them goes missing.
 * `waiting` may still be passed on. `passed` belongs in the conversation, with what became of it: the main agent
 * is done and moved on to later ones, or sent something else that may be this one put its own way.
 */
export function undelivered(
  sent: readonly SentToSubAgent[],
  conversation: readonly ThreadMessageProjection[],
  { hostIdle, cut }: { hostIdle: boolean; cut: boolean },
): { waiting: SentToSubAgent[]; passed: { message: SentToSubAgent; note: string }[] } {
  const keptFrom = cut ? Date.parse(conversation[0]?.createdAt ?? "") : Number.NaN;
  // The conversation opens with the task the main agent gave, which is no message of the person's.
  const task = cut ? undefined : conversation.find((message) => message.role === "user");
  const relays = conversation
    .filter((message) => message.role === "user" && message !== task)
    .map((message) => ({ text: message.text, at: Date.parse(message.createdAt ?? "") }));
  const claim = (message: SentToSubAgent, fits: (text: string) => boolean): boolean => {
    const index = relays.findIndex((relay) => relay.at >= message.at - CLOCK_SLACK_MS && fits(relay.text));
    if (index >= 0) relays.splice(index, 1);
    return index >= 0;
  };
  const read = sent.filter((message) => !message.queued && !(message.at < keptFrom));
  const delivered = new Set(read.filter((message) => claim(message, (text) => carries(text, message.text))));
  const lastDelivered = read.findLastIndex((message) => delivered.has(message));
  const waiting: SentToSubAgent[] = [];
  const passed: { message: SentToSubAgent; note: string }[] = [];
  for (const [index, message] of read.entries()) {
    if (delivered.has(message)) continue;
    if (hostIdle && claim(message, () => true))
      passed.push({ message, note: "The main agent may have passed this on in its own words" });
    else if (hostIdle && index < lastDelivered) passed.push({ message, note: "The main agent has not passed this on" });
    else waiting.push(message);
  }
  return { waiting: [...waiting, ...sent.filter((message) => message.queued)], passed };
}
