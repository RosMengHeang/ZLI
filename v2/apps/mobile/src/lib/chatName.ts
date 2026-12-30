import { conversationThreads } from "@zli-v2/client-runtime";
import {
  type RuntimeProjection,
  type ThreadMessageProjection,
  type ThreadProjection,
  withoutRoutes,
} from "@zli-v2/contracts";

import { splitAttachedContext } from "./attachedContext.js";
import { splitAttachedFiles } from "./attachedFiles.js";
import { messagesByThread, oncePer } from "./listIndex.js";
import { previewText } from "./markdown.js";

const MAX_LENGTH = 72;
const NO_MESSAGES: readonly ThreadMessageProjection[] = [];

/** The line a message names its chat by. Messages from other agents open with a line on who sent them. */
const firstLine = oncePer((message: ThreadMessageProjection): string => {
  const { body, attachments } = splitAttachedContext(splitAttachedFiles(message.text).text);
  const lines = (body.trim() || attachments[0]?.label || "").split(/\r?\n/u).filter((line) => line.trim());
  const heading = lines.length > 1 && /^(?:Task from |Huddle ")/u.test(lines[0] ?? "");
  const line = previewText(withoutRoutes(lines[heading ? 1 : 0] ?? ""));
  return line.length > MAX_LENGTH ? `${line.slice(0, MAX_LENGTH - 1)}…` : line;
});

function firstAsked(projection: Pick<RuntimeProjection, "messages">, threadId: string): string | undefined {
  for (const message of messagesByThread(projection.messages ?? NO_MESSAGES).get(threadId) ?? NO_MESSAGES) {
    const line = message.role === "user" || message.role === "agent" ? firstLine(message) : "";
    if (line) return line;
  }
  return undefined;
}

/**
 * What a chat is called in lists and headers: the name the person gave it, the title ZLI made, or its first message.
 * A chat that moved to another agent keeps its title, which is on the thread it started on.
 */
export function chatName(
  projection: Pick<RuntimeProjection, "threads" | "messages">,
  thread: ThreadProjection,
): string {
  const own = thread.name?.trim();
  if (own) return own;
  const chain = conversationThreads(thread, projection.threads);
  const titled = chain.find((entry) => entry.chatTitle)?.chatTitle;
  if (titled) return titled;
  for (const entry of chain) {
    const asked = firstAsked(projection, entry.threadId);
    if (asked) return asked;
  }
  return "New chat";
}
