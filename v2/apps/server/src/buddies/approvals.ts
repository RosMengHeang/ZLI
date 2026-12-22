import { randomUUID } from "node:crypto";

import {
  CommandId,
  isActiveTask,
  isZliCard,
  jobAccess,
  type PermissionMode,
  type RuntimeCommand,
  type RuntimeProjection,
} from "@zli-v2/contracts";

import type { Engine } from "../orchestration/Engine.js";

type Thread = RuntimeProjection["threads"][number];
type Request = NonNullable<RuntimeProjection["requests"]>[number];

/** The most a buddy's chat or job may do now, or undefined for a chat that is no buddy's. */
export function buddyAccess(state: RuntimeProjection, threadId: string): PermissionMode | undefined {
  const task = state.tasks?.find((entry) => entry.threadId === threadId);
  if (task) return jobAccess(state, task);
  return state.buddies?.find((entry) => entry.chatThreadId === threadId)?.permissionMode;
}

/**
 * Allows a tool approval left open from Ask first once the person gives the buddy full access, so the same turn goes
 * on. ProviderReactor answers the ones nobody has to see before they show. ask_person questions, an agent's own
 * questions and app drafts are never answered here.
 */
export class BuddyApprovals {
  /** Buddies' chats and jobs in the middle of a turn when the person gave the buddy full access. */
  private readonly raised = new Set<string>();
  /** Approvals answered and not yet closed, so a second look does not answer them again. */
  private readonly answered = new Set<string>();

  constructor(private readonly engine: Pick<Engine, "dispatchPromise">) {}

  /**
   * The person changed what a buddy may do. Full access covers the turns it is on too, even in a job that another
   * buddy on Ask first gave it: the person saw it wait and said go. The next turn is held to that buddy again.
   */
  accessChanged(state: RuntimeProjection, buddyId: string, mode: PermissionMode): void {
    const own = [
      state.buddies?.find((buddy) => buddy.buddyId === buddyId)?.chatThreadId,
      ...(state.tasks ?? [])
        .filter((task) => task.buddyId === buddyId && isActiveTask(task))
        .map((task) => task.threadId),
    ];
    for (const threadId of own) {
      if (!threadId) continue;
      const status = state.threads.find((thread) => thread.threadId === threadId)?.status;
      if (mode === "full-access" && (status === "working" || status === "waiting")) this.raised.add(threadId);
      else this.raised.delete(threadId);
    }
  }

  turnEnded(threadId: string): void {
    this.raised.delete(threadId);
  }

  /** The most a buddy's chat or job may do in the turn it is on, or undefined for a chat that is no buddy's. */
  private accessOf(state: RuntimeProjection, threadId: string): PermissionMode | undefined {
    const access = buddyAccess(state, threadId);
    return access && this.raised.has(threadId) ? "full-access" : access;
  }

  /** Whether a job stops for the person on this request. An approval ZLI answers itself does not count. */
  waitsOnPerson(state: RuntimeProjection, thread: Thread, request: Request): boolean {
    if (request.kind !== "approval" || isZliCard(request.requestId)) return true;
    // A chat turns "waiting" only once ZLI has left the approval to the person.
    return thread.status === "waiting" && !this.allows(state, thread, request);
  }

  async answer(state: RuntimeProjection): Promise<void> {
    const open = new Set<string>();
    for (const request of state.requests ?? []) {
      const thread = state.threads.find((entry) => entry.threadId === request.threadId);
      if (!thread || !this.allows(state, thread, request)) continue;
      const key = `${request.threadId}:${request.requestId}`;
      open.add(key);
      if (this.answered.has(key)) continue;
      await this.engine.dispatchPromise({
        protocolVersion: 1,
        // Agents count their request ids from zero again after a restart, so an id made from one could repeat.
        commandId: CommandId.parse(randomUUID()),
        command: {
          type: "thread.respond",
          threadId: request.threadId,
          requestId: request.requestId,
          decision: { approved: true },
        } as RuntimeCommand,
      });
      this.answered.add(key);
    }
    for (const key of this.answered) if (!open.has(key)) this.answered.delete(key);
  }

  private allows(state: RuntimeProjection, thread: Thread, request: Request): boolean {
    if (request.kind !== "approval" || isZliCard(request.requestId)) return false;
    // A chat on Read only stays there for its whole turn: it may be answering a teammate that may do less.
    if (!thread.unattended || thread.status !== "waiting" || thread.permissionMode !== "supervised") return false;
    return this.accessOf(state, thread.threadId) === "full-access";
  }
}
