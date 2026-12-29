import {
  type ContextUsage,
  compactionMode,
  compactRequestText,
  contextLowNote,
  endsWithCompaction,
  isCompactionRequest,
  latestContext,
  withKnownWindow,
} from "@zli-v2/client-runtime";
import type { RuntimeProjection, ThreadMessageProjection, ThreadProjection } from "@zli-v2/contracts";

import { sendCommand } from "./launch.js";
import type { RemoteLink } from "./link.js";
import { queuedMessages } from "./views.js";

export type CompactView = {
  /** Undefined while the agent has not said how full its context is, or the desktop is too old to pass it on. */
  context: ContextUsage | undefined;
  compacting: boolean;
  /** Why the chat cannot be compacted right now. */
  blocked: string | undefined;
  /** What compacting does for this agent. */
  note: string;
  lowNote: string | undefined;
};

/** How full a chat's context is, and whether it can be compacted. The desktop's rules, in the same words. */
export function compactView(
  projection: RuntimeProjection,
  thread: ThreadProjection,
  messages: readonly ThreadMessageProjection[],
  options: { movesChats: boolean; ended: boolean; openRequests: number },
): CompactView {
  const own = messages.filter((message) => message.threadId === thread.threadId);
  const usage = (projection.usage ?? []).filter((record) => record.threadId === thread.threadId);
  const context = withKnownWindow(latestContext(usage), thread.model);
  const way = compactionMode(thread);
  const asking = queuedMessages(projection, thread.threadId).some((entry) =>
    isCompactionRequest({ messageId: entry.queueId, threadId: thread.threadId, role: "user", text: entry.text }),
  );
  const working = thread.status === "working" || thread.status === "starting";
  const just = endsWithCompaction(own);
  const compacting = asking || (working && just);
  const started = own.some(
    (message) => (message.role === "user" || message.role === "agent") && !isCompactionRequest(message),
  );
  const blocked = options.ended
    ? "This chat has ended."
    : way === "summary" && !options.movesChats
      ? "Update ZLI on the desktop to compact this agent's chats from here."
      : !started
        ? "Nothing to compact yet."
        : compacting
          ? "Compacting now."
          : working
            ? "Wait for the current turn to finish before compacting."
            : thread.status === "waiting" || options.openRequests > 0
              ? "Answer the open request before compacting."
              : just
                ? "This chat was just compacted. Send a message before compacting again."
                : undefined;
  return {
    context,
    compacting,
    blocked,
    note:
      way === "native"
        ? "The agent swaps the conversation it carries for a short summary. Your messages here stay."
        : "The agent writes a summary, then a fresh session of it carries on from there. Your messages here stay.",
    // The desktop decides when, but its whole explanation is in the sheet the strip opens.
    lowNote: contextLowNote({ context, autoAt: undefined, quiet: compacting || just })?.replace(/(?<=full\.).*$/su, ""),
  };
}

/** Compacts a chat. An agent without a command of its own writes a summary, and the desktop then starts it afresh. */
export async function compactChat(
  link: Pick<RemoteLink, "command" | "switchAgent">,
  thread: ThreadProjection,
  options: { model: string | undefined; reasoningEffort: string | undefined; focus?: string | undefined },
  newId: () => string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const sent = await sendCommand(
    link,
    {
      type: "thread.queue",
      threadId: thread.threadId,
      queueId: newId(),
      text: compactRequestText(thread, options.focus),
    },
    "The request did not reach the desktop.",
  );
  if (!sent.ok) return sent;
  if (compactionMode(thread) === "native") return { ok: true };
  const { error } = await link.switchAgent({
    action: "set",
    change: {
      threadId: thread.threadId,
      provider: thread.provider,
      label: "a fresh session",
      ...(options.model ? { model: options.model } : {}),
      ...(thread.accountId && thread.accountId !== "usual" ? { accountId: thread.accountId } : {}),
      ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
    },
  });
  return error
    ? { ok: false, error: `The agent is writing the summary, but no fresh session waits. ${error}` }
    : { ok: true };
}
