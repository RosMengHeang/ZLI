import { redactSecrets } from "@zli-v2/contracts";

const RECAP_CHAR_BUDGET = 30_000;
const RECAP_MESSAGE_CHARS = 6_000;
const LOST_SESSION =
  "Your earlier session in this chat could not be reopened, so you start without it. Here is the end of that conversation, oldest first. Files may have changed since, so check them before you rely on it.";

/**
 * The end of a conversation as text, for a session that does not hold it. `threadIds` are the agents that carried the
 * chat, or undefined for all of `messages`.
 */
export function conversationRecap(
  messages: readonly { threadId: string; role: string; text: string }[],
  threadIds: ReadonlySet<string> | undefined,
  sending: string,
  opening = LOST_SESSION,
): string | undefined {
  const own = messages.filter(
    (message) =>
      (!threadIds || threadIds.has(message.threadId)) &&
      (message.role === "user" || message.role === "assistant" || message.role === "agent") &&
      message.text.trim(),
  );
  if (own.at(-1)?.role === "user" && own.at(-1)?.text === sending) own.pop();
  const parts: string[] = [];
  let room = RECAP_CHAR_BUDGET;
  for (let index = own.length - 1; index >= 0 && room > 0; index -= 1) {
    const message = own[index];
    if (!message) continue;
    const who = message.role === "user" ? "User" : message.role === "agent" ? "Message from another agent" : "You";
    const body = message.text.trim();
    const clipped = body.length > RECAP_MESSAGE_CHARS ? `${body.slice(0, RECAP_MESSAGE_CHARS)}…` : body;
    const part = `## ${who}\n\n${redactSecrets(clipped).text}`;
    if (parts.length > 0 && part.length > room) break;
    parts.unshift(part);
    room -= part.length;
  }
  if (parts.length === 0) return undefined;
  const left = own.length - parts.length;
  return [
    opening,
    `<earlier-conversation>\n${left > 0 ? `(${left} earlier ${left === 1 ? "message" : "messages"} left out)\n\n` : ""}${parts.join("\n\n")}\n</earlier-conversation>`,
  ].join("\n\n");
}
