import {
  conversationHeadThread,
  ImportedChat,
  MAX_IMPORTED_THREADS,
  MAX_MESSAGES_PER_THREAD,
  type PermissionMode,
  type RuntimeProjection,
  SessionId,
  type ThreadActivityProjection,
  type ThreadAttachment,
  ThreadMessageProjection,
  type ThreadProjection,
  ThreadQueuedMessage,
  type WorktreeId,
} from "@zli-v2/contracts";
import * as z from "zod";

import { renameFiles } from "./chatFiles.js";
import { MoveError } from "./GitPackage.js";

/** A chat as it travels: every message it ever had, and the ones its agent has not read yet. */
const PackedChat = ImportedChat.extend({
  messages: z.array(ThreadMessageProjection).max(500_000),
  queued: z.array(ThreadQueuedMessage).max(100),
});
type PackedChat = z.infer<typeof PackedChat>;

export type ReceivedChat = {
  chat: ImportedChat;
  /** Messages beyond what a chat keeps at hand, oldest first. They belong before every message in `chat`. */
  older: ThreadMessageProjection[];
  queued: ThreadQueuedMessage[];
  /** Everything that was said, also by agents this machine already knows. */
  said: ReadonlyArray<Pick<ThreadMessageProjection, "threadId" | "role" | "text">>;
};

const LIVE = new Set<string>(["starting", "idle", "working", "waiting"]);

export const isLive = (thread: ThreadProjection) => LIVE.has(thread.status);

/** Every agent that carried the chat, oldest first, ending with `threadId`. */
export function chatThreads(projection: RuntimeProjection, threadId: string): ThreadProjection[] {
  const chain: ThreadProjection[] = [];
  let current = projection.threads.find((thread) => thread.threadId === threadId);
  while (current && !chain.includes(current)) {
    chain.unshift(current);
    const earlier: string | undefined = current.continues;
    current = earlier ? projection.threads.find((thread) => thread.threadId === earlier) : undefined;
  }
  return chain;
}

/** Keeps what the conversation needs. Ids of other chats, accounts and processes mean nothing on another machine. */
function portable(thread: ThreadProjection, sessionId: string, worktreeId: string): ThreadProjection {
  return {
    threadId: thread.threadId,
    worktreeId: worktreeId as WorktreeId,
    provider: thread.provider,
    status: "stopped",
    capabilities: {},
    sessionId: SessionId.parse(sessionId),
    ...(thread.permissionMode ? { permissionMode: thread.permissionMode } : {}),
    ...(thread.model ? { model: thread.model } : {}),
    ...(thread.reasoningEffort ? { reasoningEffort: thread.reasoningEffort } : {}),
    ...(thread.chatTitle ? { chatTitle: thread.chatTitle } : {}),
    ...(thread.continues ? { continues: thread.continues } : {}),
    ...(thread.createdAt ? { createdAt: thread.createdAt } : {}),
    ...(thread.updatedAt ? { updatedAt: thread.updatedAt } : {}),
  };
}

/** `messages` and `steps` are all of them, with what the projection no longer keeps. */
export function exportChat(
  projection: RuntimeProjection,
  threadId: string,
  messages: readonly ThreadMessageProjection[],
  steps: readonly ThreadActivityProjection[],
  names: ReadonlyMap<string, string>,
): PackedChat {
  const threads = chatThreads(projection, threadId).slice(-MAX_IMPORTED_THREADS);
  const last = threads.at(-1);
  if (!last) throw new MoveError("This chat no longer exists.");
  const sessionId = last.sessionId ?? last.threadId;
  const ids = new Set(threads.map((thread) => thread.threadId));
  const nameOf = ({ path }: ThreadAttachment) => names.get(path);
  return {
    threads: threads.map((thread) => portable(thread, sessionId, thread.worktreeId)),
    messages: messages
      .filter((message) => ids.has(message.threadId))
      .map(({ sourceThreadId: _, ...message }) => renameFiles(message, nameOf)),
    activities: steps.filter((step) => ids.has(step.threadId)),
    queued: (projection.queuedMessages ?? [])
      .filter((message) => message.threadId === threadId)
      .map(({ fromThreadId: _, ...message }) => renameFiles(message, nameOf)),
  };
}

const STRICTNESS: readonly PermissionMode[] = ["read-only", "supervised", "full-access"];

/** The strictest of the given modes. A chat that never said counts as supervised. */
export function strictest(...modes: ReadonlyArray<PermissionMode | undefined>): PermissionMode {
  return STRICTNESS[Math.min(...modes.map((mode) => STRICTNESS.indexOf(mode ?? "supervised")))] ?? "read-only";
}

/**
 * Checks a chat another machine sent, and rebuilds each record from only the fields a chat needs. `placeOf` says where
 * an attachment that came along is on this machine.
 */
export function receiveChat(
  raw: unknown,
  projection: RuntimeProjection,
  worktreeId: string,
  placeOf: (threadId: string, attachment: ThreadAttachment) => string | undefined,
): ReceivedChat {
  const parsed = PackedChat.safeParse(raw);
  if (!parsed.success) throw new MoveError("The chat in this package cannot be read.");
  const chat = parsed.data;
  const ids = new Set(chat.threads.map((thread) => thread.threadId));
  const head = chat.threads.at(-1);
  if (!head || ids.size !== chat.threads.length) throw new MoveError("The chat in this package cannot be read.");
  const known = projection.threads.filter((thread) => ids.has(thread.threadId));
  const knownSession = known[0] ? (known[0].sessionId ?? known[0].threadId) : undefined;
  const sent = head.sessionId ?? head.threadId;
  const taken = projection.threads.some((thread) => (thread.sessionId ?? thread.threadId) === sent);
  // Without a shared agent, a chat that claims another chat's place here would be shown inside it.
  if (known.length === 0 && taken) throw new MoveError("Another chat here already uses this chat's id.");
  const sessionId = knownSession ?? sent;
  const here = new Set(known.map((thread) => thread.threadId));
  const arriving = chat.messages
    .filter((message) => ids.has(message.threadId) && !here.has(message.threadId))
    .map(({ sourceThreadId: _, ...message }) =>
      withoutLostImage(renameFiles(message, (attachment) => placeOf(message.threadId, attachment))),
    );
  const { older, kept } = splitHistory(
    chat.threads.map((thread) => thread.threadId),
    arriving,
  );
  return {
    said: chat.messages,
    chat: {
      threads: chat.threads.map((thread, index) => {
        const { continues: _, ...record } = portable(thread, sessionId, worktreeId);
        const earlier = chat.threads[index - 1];
        return earlier ? { ...record, continues: earlier.threadId } : record;
      }),
      messages: kept,
      activities: chat.activities.filter((step) => ids.has(step.threadId)),
    },
    older,
    // A waiting message cannot loosen what its agent may do, and brings no word from an agent left behind.
    queued: chat.queued.map(({ fromThreadId: _from, permissionMode: _mode, ...message }) => message),
  };
}

/** A shown image is its file. Without it, its caption still says what was there. */
function withoutLostImage(message: ThreadMessageProjection): ThreadMessageProjection {
  const { visual, ...rest } = message;
  if (visual?.kind !== "image" || rest.attachments) return message;
  return { ...rest, text: rest.text || visual.caption || "An image that is no longer there." };
}

/**
 * Keeps each agent's newest messages at hand and stores the rest. Stored messages read as older than all kept ones, so
 * once one agent has some to store, everything the agents before it said is stored too.
 */
function splitHistory(threadIds: readonly string[], messages: readonly ThreadMessageProjection[]) {
  const byThread = new Map<string, ThreadMessageProjection[]>(threadIds.map((id) => [id, []]));
  for (const message of messages) byThread.get(message.threadId)?.push(message);
  const long = threadIds.findLastIndex((id) => (byThread.get(id)?.length ?? 0) > MAX_MESSAGES_PER_THREAD);
  const older: ThreadMessageProjection[] = [];
  const kept: ThreadMessageProjection[] = [];
  for (const [index, id] of threadIds.entries()) {
    const said = byThread.get(id) ?? [];
    const store = index < long ? said.length : index === long ? said.length - MAX_MESSAGES_PER_THREAD : 0;
    for (const [at, message] of said.entries()) (at < store ? older : kept).push(message);
  }
  return { older, kept };
}

/** Why this chat cannot leave, apart from its files. */
export function chatBlockers(projection: RuntimeProjection, thread: ThreadProjection, moveId?: string): string[] {
  const blockers: string[] = [];
  if (thread.move && thread.move.moveId !== moveId)
    blockers.push(`This chat is already on its way to ${thread.move.machineLabel}, or there.`);
  if (thread.unattended) blockers.push("A buddy's chat stays on this machine.");
  if (thread.startedBy) blockers.push("Another agent started this one. Move that chat instead.");
  if (conversationHeadThread(projection.threads, thread.threadId)?.threadId !== thread.threadId)
    blockers.push("A newer agent carries this chat on. Move that one.");
  if ((projection.huddles ?? []).some((huddle) => JSON.stringify(huddle).includes(`"${thread.threadId}"`)))
    blockers.push("This chat is in a huddle. Take it out first.");
  const others = projection.threads.filter((other) => other.threadId !== thread.threadId && isLive(other));
  if (others.some((other) => other.startedBy === thread.threadId || other.joins === thread.threadId))
    blockers.push("Agents this chat works with are still open. Stop them first.");
  else if (others.some((other) => other.worktreeId === thread.worktreeId))
    blockers.push("Another agent works in the same folder. Stop it first.");
  return blockers;
}
