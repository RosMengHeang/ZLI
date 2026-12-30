import type { ThreadProjection } from "@zli-v2/contracts";

import type { TranscriptItem } from "./transcript.js";

export const APPROVE_TEXT = "Go ahead with the plan.";
export const CHANGE_TEXT = "Change the plan: ";

/** The reply that is a plan to approve: the last word of an agent that may only read, once its turn has ended. */
export function planToApprove(
  thread: Pick<ThreadProjection, "threadId" | "permissionMode">,
  items: readonly TranscriptItem[],
  settled: boolean,
): string | undefined {
  if (!settled || thread.permissionMode !== "read-only") return undefined;
  const last = items.at(-1);
  if (last?.kind !== "message") return undefined;
  const { message } = last;
  return message.role === "assistant" && message.threadId === thread.threadId && message.text.trim() && !message.visual
    ? message.messageId
    : undefined;
}

/** What approving does to the agent's permissions, so nobody grants more than they meant to. */
export function approveNote(thread: Pick<ThreadProjection, "provider" | "capabilities">): string {
  if (thread.capabilities.permissionSwitch !== "in-session")
    return "This agent keeps Read only for the whole chat, so it may not be able to make the changes.";
  return thread.provider === "cursor-agent"
    ? "Approving moves this chat to Full access, without a sandbox."
    : "Approving moves this chat to Full access.";
}
