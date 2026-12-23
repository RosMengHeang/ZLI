import { handoffTranscript } from "@zli-v2/client-runtime";
import type { ThreadMessageProjection } from "@zli-v2/contracts";

import { type AgentSession, conversationThreads } from "./sessions.js";

export {
  HANDOFF_CHAR_BUDGET,
  handoffTranscript,
  movedText,
  TAKEOVER_CHAR_BUDGET,
  takeoverContext,
} from "@zli-v2/client-runtime";

export const HANDOFF_FILE_NAME = "handoff-conversation.md";

export type FirstMessageFile = { name: string; text: string };

export type HandoffMessage = {
  /** What the new agent receives as the message. */
  text: string;
  /** The earlier conversation, attached in a chat and pasted after the message in a terminal. */
  transcript: FirstMessageFile;
  /** Messages included in the transcript, and how many older ones did not fit. */
  included: number;
  omitted: number;
};

export function handoffMessage(input: {
  title: string;
  fromName: string;
  branch: string;
  messages: readonly ThreadMessageProjection[];
  /** What the agents did, from workRecord. */
  record?: string | undefined;
  note?: string | undefined;
}): HandoffMessage {
  const transcript = handoffTranscript(input.messages, input.fromName);
  const note = input.note?.trim();
  const text = [
    `Continue: ${input.title.replace(/^(Continue: )+/u, "")}`,
    `You are taking over this work from ${input.fromName} in the same folder, on branch ${input.branch}. Its changes are already on disk. The conversation so far is in ${HANDOFF_FILE_NAME}.`,
    note ||
      "Read the conversation, check the current state of the files, then carry on from where it stopped. Start by saying in a sentence or two what you will do next.",
  ].join("\n\n");
  return {
    text,
    transcript: {
      name: HANDOFF_FILE_NAME,
      text: `${input.record ? `# Work so far\n\n${input.record}\n\n` : ""}# Conversation with ${input.fromName}\n\n${transcript.text}\n`,
    },
    included: transcript.included,
    omitted: transcript.omitted,
  };
}

/** A new chat starts small, so it carries only the end of the last one. */
export const RECENT_CONTEXT_CHAR_BUDGET = 12_000;
export const RECENT_CONTEXT_FILE_NAME = "earlier-chat.md";

/** The first message of a new chat that picks up the recent part of the chat before it. */
export function recentContextMessage(input: {
  title: string;
  name: string;
  branch: string;
  messages: readonly ThreadMessageProjection[];
}): HandoffMessage {
  const transcript = handoffTranscript(input.messages, input.name, RECENT_CONTEXT_CHAR_BUDGET);
  const text = [
    `Continue: ${input.title.replace(/^(Continue: )+/u, "")}`,
    `This is a new chat about work already under way in this folder, on branch ${input.branch}. The end of the earlier chat is in ${RECENT_CONTEXT_FILE_NAME}.`,
    "Read it and check the current state of the files, then say in a sentence or two where things stand. Wait for my next message before changing anything.",
  ].join("\n\n");
  return {
    text,
    transcript: { name: RECENT_CONTEXT_FILE_NAME, text: `# Earlier chat with ${input.name}\n\n${transcript.text}\n` },
    included: transcript.included,
    omitted: transcript.omitted,
  };
}

/**
 * A chat with something said in it can be handed to another agent. With the session's threads given, that
 * counts the whole chat, across the agents it moved through; without them, only the current thread.
 */
export function canHandOff(
  session: Pick<AgentSession, "thread" | "threads">,
  messages: readonly ThreadMessageProjection[] | undefined,
): boolean {
  if (!session.thread) return false;
  const ids = new Set(conversationThreads(session.thread, session.threads).map((thread) => thread.threadId));
  return (messages ?? []).some(
    (message) =>
      ids.has(message.threadId) && (message.role === "user" || message.role === "assistant") && message.text.trim(),
  );
}

/** A first message as typed into an agent CLI, which cannot take attachments. */
export function inlineFirstMessage(text: string, file: FirstMessageFile | undefined): string {
  return file ? `${text}\n\n${file.name}:\n\n${file.text.trim()}` : text;
}
