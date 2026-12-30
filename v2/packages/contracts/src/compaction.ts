import type { ThreadMessageProjection } from "./provider.js";

/** The first line of ZLI's summary request. It marks the request so the chat shows a divider instead. */
export const SUMMARY_REQUEST_HEAD = "Compact this conversation:";

export const COMPACT_COMMAND = "/compact";
export const COMPACT_PATTERN = /^\/compact(?:\s+([\s\S]*))?$/iu;

/** The focus automatic compacting asks for, where the agent takes one. */
export const DEFAULT_COMPACT_FOCUS = "Keep the current task, decisions made, files changed and open questions.";

/** Below this, rereading a chat without its cache costs less than the detail a compaction loses. */
export const LONG_CHAT_MIN_TOKENS = 200_000;

/** "/compact", alone or with focus text after it. */
export function isCompactCommand(text: string): boolean {
  return COMPACT_PATTERN.test(text.trim());
}

export function isCompactionRequest(message: Pick<ThreadMessageProjection, "role" | "text">): boolean {
  return (
    message.role === "user" &&
    (isCompactCommand(message.text) || message.text.trimStart().startsWith(SUMMARY_REQUEST_HEAD))
  );
}

/**
 * Chats whose latest message asked to compact, with when each last had something else said in it. Compacting is
 * housekeeping: it is not news, and it does not make a chat recent.
 */
export function compactedChats(
  messages: readonly ThreadMessageProjection[] | undefined,
): ReadonlyMap<string, string | undefined> {
  const compacted = new Map<string, string | undefined>();
  const lastSaid = new Map<string, string>();
  for (const message of messages ?? []) {
    const { threadId } = message;
    if (isCompactionRequest(message)) {
      if (!compacted.has(threadId)) compacted.set(threadId, lastSaid.get(threadId));
      continue;
    }
    if (message.role === "user" || message.role === "agent") compacted.delete(threadId);
    if (message.createdAt && !compacted.has(threadId)) lastSaid.set(threadId, message.createdAt);
  }
  return compacted;
}
