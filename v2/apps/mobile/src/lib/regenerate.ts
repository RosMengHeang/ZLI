import type { ThreadMessageProjection } from "@zli-v2/contracts";

import type { TranscriptItem } from "./transcript.js";

/**
 * The person's last message, when it can be sent again for a fresh answer. One with files cannot: a phone sends
 * files as their contents and does not have them.
 */
export function regenerable(items: readonly TranscriptItem[], threadId: string): ThreadMessageProjection | undefined {
  const last = items.findLast((item) => item.kind === "message" && item.message.role === "user");
  if (last?.kind !== "message") return undefined;
  const { message } = last;
  return message.threadId === threadId && message.text.trim() && !message.attachments?.length ? message : undefined;
}

/** The message again, with a note only the agent reads. The desktop's Regenerate says the same. */
export function regenerateCommand(threadId: string, message: ThreadMessageProjection, queueId: string) {
  return {
    type: "thread.queue" as const,
    threadId,
    queueId,
    text: message.text,
    context: "The person asked for a new answer to this message. Answer it again from the start.",
  };
}
