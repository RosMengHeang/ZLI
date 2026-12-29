import { type MachineChat, type RuntimeProjection, type ThreadProjection, withoutRoutes } from "@zli-v2/contracts";

import { conversationThreads } from "./chatSwitch.js";
import { isCompactionRequest } from "./chatView.js";

const MAX_CHATS = 200;
const TITLE_CHARS = 72;

type Source = Pick<RuntimeProjection, "threads" | "messages" | "worktrees" | "projects" | "buddies">;

/**
 * The chats of a machine for a list on another one, newest first. Leaves out what is no chat of its own there:
 * side questions, agents another agent started or was joined by, buddies' chats, and chats that moved away.
 */
export function machineChats(projection: Source): MachineChat[] {
  const buddyChats = new Set((projection.buddies ?? []).flatMap((buddy) => buddy.chatThreadId ?? []));
  const latest = new Map<string, ThreadProjection>();
  for (const thread of projection.threads) latest.set(thread.sessionId ?? thread.threadId, thread);
  const worktrees = new Map(projection.worktrees.map((worktree) => [worktree.worktreeId, worktree]));
  const projects = new Map(projection.projects.map((project) => [project.projectId, project]));
  const firstText = firstMessages(projection.messages ?? []);
  const askedAt = lastAsked(projection.messages ?? []);
  return [...latest.values()]
    .filter(
      (thread) =>
        !thread.forkOf &&
        !thread.joins &&
        !thread.startedBy &&
        !thread.forBuddy &&
        thread.move?.state !== "departed" &&
        !buddyChats.has(thread.threadId),
    )
    .sort((left, right) => timeOf(right).localeCompare(timeOf(left)))
    .slice(0, MAX_CHATS)
    .map((thread) => {
      const chain = conversationThreads(thread, projection.threads);
      const worktree = worktrees.get(thread.worktreeId);
      const project = worktree ? projects.get(worktree.projectId) : undefined;
      const said = chain.map((entry) => firstText.get(entry.threadId)).find(Boolean);
      const createdAt = chain.map((entry) => entry.createdAt).find(Boolean);
      const asked = askedAt.get(thread.threadId);
      return {
        threadId: thread.threadId,
        chatId: thread.sessionId ?? thread.threadId,
        title: thread.name ?? chain.find((entry) => entry.chatTitle)?.chatTitle ?? said ?? "New chat",
        provider: thread.provider,
        status: thread.status,
        ...(project ? { project: project.name } : {}),
        ...(worktree
          ? {
              branch: worktree.branch,
              worktreeId: worktree.worktreeId,
              checkout: worktree.kind ? worktree.kind === "checkout" : worktree.path === project?.path,
            }
          : {}),
        ...(createdAt ? { createdAt } : {}),
        ...(timeOf(thread) ? { updatedAt: timeOf(thread) } : {}),
        ...(asked ? { askedAt: asked } : {}),
      };
    });
}

const timeOf = (thread: ThreadProjection) => thread.updatedAt ?? thread.createdAt ?? "";

/** When the person last wrote in each thread. Compacting and attached context are not them asking for more work. */
function lastAsked(messages: NonNullable<RuntimeProjection["messages"]>): Map<string, string> {
  const last = new Map<string, string>();
  for (const message of messages) {
    const { threadId, createdAt } = message;
    if (message.role !== "user" || !createdAt) continue;
    if (message.text.trimStart().startsWith("<zli-context") || isCompactionRequest(message)) continue;
    if (createdAt > (last.get(threadId) ?? "")) last.set(threadId, createdAt);
  }
  return last;
}

/** The first line the person wrote in each thread. A message that is only attached context names nothing. */
function firstMessages(messages: NonNullable<RuntimeProjection["messages"]>): Map<string, string> {
  const first = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== "user" || first.has(message.threadId)) continue;
    const line = withoutRoutes(message.text.trimStart().split(/\r?\n/u, 1)[0]?.trim() ?? "");
    if (!line || line.startsWith("<zli-context")) continue;
    first.set(message.threadId, line.length > TITLE_CHARS ? `${line.slice(0, TITLE_CHARS - 1)}…` : line);
  }
  return first;
}
