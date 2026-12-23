import { sideQuestionRules, sideQuestionTranscript, sideQuestionUpdate, threadMessages } from "@zli-v2/client-runtime";
import type {
  PermissionMode,
  RuntimeProjection,
  ThreadAttachmentUpload,
  ThreadMessageProjection,
  ThreadProjection,
} from "@zli-v2/contracts";

import { type CommandOutcome, sendCommand } from "./launch.js";
import type { RemoteLink } from "./link.js";
import { providerName } from "./views.js";

type CommandLink = Pick<RemoteLink, "command" | "getSnapshot">;

export type SideQuestion = {
  text: string;
  model?: string | undefined;
  reasoningEffort?: string | undefined;
  permissionMode: PermissionMode;
  attachments: ThreadAttachmentUpload[];
  steer: boolean;
};

/** The side chat open beside this chat: the newest fork of it that still runs. */
export function sideChatOf(projection: RuntimeProjection | undefined, mainId: string): ThreadProjection | undefined {
  return projection?.threads.findLast(
    (thread) => thread.forkOf === mainId && thread.status !== "stopped" && thread.status !== "failed",
  );
}

function said(projection: RuntimeProjection, threadId: string): ThreadMessageProjection[] {
  return threadMessages(projection, threadId).filter(
    (message) => message.role === "user" || message.role === "assistant",
  );
}

/** Why this chat cannot take a side question, or nothing when it can. */
export function sideChatBlocked(projection: RuntimeProjection, main: ThreadProjection): string | undefined {
  if (said(projection, main.threadId).length === 0) return "Side questions start after the first message.";
  const worktree = projection.worktrees.find((entry) => entry.worktreeId === main.worktreeId);
  if (worktree?.status !== "ready") return "The folder for this chat is not ready.";
  if (projection.providers?.find((entry) => entry.provider === main.provider)?.status !== "found") {
    return `${providerName(main.provider, projection.providers)} cannot run on the desktop right now.`;
  }
  return undefined;
}

/**
 * Asks the first side question: starts a fork of the chat in the same folder, then sends the question with the rules a
 * side chat follows and the conversation as text, which the desktop drops when the agent could copy its own session.
 */
export async function startSideChat(
  link: CommandLink,
  input: { main: ThreadProjection; name: string; question: SideQuestion },
  newId: () => string,
): Promise<CommandOutcome> {
  const { main, name, question } = input;
  const projection = link.getSnapshot().projection;
  const worktree = projection?.worktrees.find((entry) => entry.worktreeId === main.worktreeId);
  if (!projection || !worktree) return { ok: false, error: "The folder for this chat is not ready." };
  const threadId = newId();
  const sessionId = newId();
  const agent = providerName(main.provider, projection.providers);
  const messages = said(projection, main.threadId);
  const started = await sendCommand(
    link,
    {
      type: "thread.start",
      threadId,
      sessionId,
      worktreeId: worktree.worktreeId,
      cwd: worktree.path,
      provider: main.provider,
      permissionMode: question.permissionMode,
      forkOf: main.threadId,
      // It shares the folder with the chat it is beside, whatever runs there.
      shareWorktree: true,
      ...(question.model ? { model: question.model } : {}),
      ...(main.accountId ? { accountId: main.accountId } : {}),
    },
    "The side chat could not start.",
  );
  if (!started.ok) return started;
  const sent = await sendCommand(
    link,
    {
      ...queueCommand(threadId, question, newId),
      context: sideQuestionRules({
        permissionMode: question.permissionMode,
        main: { id: main.threadId, name },
        self: threadId,
      }),
      forkContext: sideQuestionTranscript(messages, () => agent),
    },
    "The question could not be sent.",
  );
  // Without its question, nothing would use the agent that just started, or close it.
  if (!sent.ok) void endSideChat(link, { threadId, sessionId });
  return sent;
}

/** Asks another question, along with what the main chat said since the last one. */
export async function askSideChat(
  link: CommandLink,
  input: { main: ThreadProjection; side: ThreadProjection; question: SideQuestion },
  newId: () => string,
): Promise<CommandOutcome> {
  const { main, side, question } = input;
  const projection = link.getSnapshot().projection;
  const asked = projection
    ? threadMessages(projection, side.threadId).findLast((message) => message.role === "user")?.createdAt
    : undefined;
  const fresh =
    projection && asked
      ? said(projection, main.threadId).filter(
          (message) => message.createdAt !== undefined && Date.parse(message.createdAt) > Date.parse(asked),
        )
      : [];
  const agent = providerName(main.provider, projection?.providers);
  const update = sideQuestionUpdate(fresh, undefined, () => agent);
  return sendCommand(
    link,
    {
      ...queueCommand(side.threadId, question, newId),
      ...(side.capabilities.permissionSwitch === "in-session" ? { permissionMode: question.permissionMode } : {}),
      ...(update ? { context: update } : {}),
    },
    "The question could not be sent.",
  );
}

/** Stops the side chat's agent and deletes its messages, as closing it on the desktop does. */
export async function endSideChat(
  link: Pick<RemoteLink, "command">,
  side: { threadId: string; sessionId?: string | undefined },
): Promise<CommandOutcome> {
  const stopped = await sendCommand(
    link,
    { type: "thread.stop", threadId: side.threadId },
    "The side chat could not be closed.",
  );
  if (!stopped.ok || !side.sessionId) return stopped;
  return sendCommand(link, { type: "session.delete", sessionId: side.sessionId }, "The side chat could not be closed.");
}

function queueCommand(threadId: string, question: SideQuestion, newId: () => string) {
  return {
    type: "thread.queue" as const,
    threadId,
    queueId: newId(),
    text: question.text,
    ...(question.model ? { model: question.model } : {}),
    ...(question.reasoningEffort ? { reasoningEffort: question.reasoningEffort } : {}),
    ...(question.attachments.length > 0 ? { attachments: question.attachments } : {}),
    ...(question.steer ? { steer: true } : {}),
  };
}
