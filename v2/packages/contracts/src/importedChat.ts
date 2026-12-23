import * as z from "zod";

import { MAX_ACTIVITIES_PER_THREAD, MAX_MESSAGES_PER_THREAD, type RuntimeProjection } from "./projections.js";
import { ThreadActivityProjection, ThreadMessageProjection, ThreadProjection } from "./provider.js";
import type { ThreadMove } from "./threadMove.js";

export const MAX_IMPORTED_THREADS = 200;

/** One chat's conversation from another machine: every agent that worked in it, oldest first. */
export const ImportedChat = z.object({
  threads: z.array(ThreadProjection).min(1).max(MAX_IMPORTED_THREADS),
  messages: z.array(ThreadMessageProjection).max(MAX_IMPORTED_THREADS * MAX_MESSAGES_PER_THREAD),
  activities: z.array(ThreadActivityProjection).max(MAX_IMPORTED_THREADS * MAX_ACTIVITIES_PER_THREAD),
});
export type ImportedChat = z.infer<typeof ImportedChat>;

/**
 * Adds a chat that came from another machine. An agent already known here keeps its own record and messages, so a
 * machine that sends a chat back can add to it but never rewrite what is stored here.
 */
export function importChat(projection: RuntimeProjection, chat: ImportedChat): RuntimeProjection {
  const known = new Set(projection.threads.map((thread) => thread.threadId));
  const added = chat.threads.filter((thread) => !known.has(thread.threadId));
  const addedIds = new Set(added.map((thread) => thread.threadId));
  const incoming = new Map(chat.threads.map((thread) => [thread.threadId, thread]));
  const messageIds = new Set((projection.messages ?? []).map((message) => message.messageId));
  const activityIds = new Set((projection.activities ?? []).map((step) => step.activityId));
  return {
    ...projection,
    threads: [
      ...projection.threads.map((thread) => {
        const sessionId = incoming.get(thread.threadId)?.sessionId;
        return sessionId && !thread.sessionId ? { ...thread, sessionId } : thread;
      }),
      ...added,
    ],
    messages: [
      ...(projection.messages ?? []),
      ...chat.messages.filter((message) => addedIds.has(message.threadId) && !messageIds.has(message.messageId)),
    ],
    activities: [
      ...(projection.activities ?? []),
      ...chat.activities.filter((step) => addedIds.has(step.threadId) && !activityIds.has(step.activityId)),
    ],
  };
}

export function setThreadMove(
  projection: RuntimeProjection,
  threadId: string,
  move: ThreadMove | undefined,
): RuntimeProjection {
  return {
    ...projection,
    threads: projection.threads.map((thread) => {
      if (thread.threadId !== threadId) return thread;
      const { move: _, ...rest } = thread;
      return move ? { ...rest, move } : rest;
    }),
  };
}
