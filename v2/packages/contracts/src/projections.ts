import * as z from "zod";
import { BrowserTabProjection } from "./browser.js";
import {
  BuddyGroup,
  BuddyMessage,
  BuddyProjection,
  BuddySettings,
  GoalProjection,
  RoutineProjection,
  TaskProjection,
} from "./buddies.js";
import { ThreadCheckpoint } from "./checkpoints.js";
import { DevServerProjection } from "./devServers.js";
import { dropHuddleMembers, HuddlePost, HuddleProjection } from "./huddles.js";
import { EnvironmentId, ProjectId, ThreadId, WorktreeId } from "./ids.js";
import { LegacyImportProjection } from "./import.js";
import { worksForBuddy } from "./machines.js";
import { SetupTrustProjection, WorktreeSetupProjection } from "./projectConfig.js";
import { ProjectNotes } from "./projectNotes.js";
import {
  MAX_REASONING_TEXT,
  ProviderDiscoveryList,
  ThreadActivityProjection,
  ThreadMessageProjection,
  ThreadProjection,
  ThreadQueuedMessage,
  ThreadRequestProjection,
  ThreadTurnProjection,
  ThreadUsageRecord,
  type TurnCutShort,
} from "./provider.js";
import { ReviewProjection } from "./review.js";
import { TerminalProjection } from "./terminal.js";
import { Follow, Managed, mutedAs } from "./watch.js";

export const EnvironmentCapabilities = z.object({
  worktrees: z.boolean().optional(),
  terminals: z.boolean().optional(),
  browser: z.boolean().optional(),
  structuredProviders: z.boolean().optional(),
  eventReplay: z.boolean().optional(),
});
export type EnvironmentCapabilities = z.infer<typeof EnvironmentCapabilities>;

export const EnvironmentDescriptor = z.object({
  environmentId: EnvironmentId,
  label: z.string().min(1),
  protocolVersion: z.literal(1),
  capabilities: EnvironmentCapabilities,
});
export type EnvironmentDescriptor = z.infer<typeof EnvironmentDescriptor>;

export const ProjectProjection = z.object({
  projectId: ProjectId,
  path: z.string().min(1),
  name: z.string().min(1),
  /** False when the folder is not a Git repository. Missing means it is one, or it has not been checked yet. */
  git: z.boolean().optional(),
  /** The person let agents work in this folder, so ZLI answers each agent CLI's own "trust this folder?" question. */
  agentsTrusted: z.boolean().optional(),
  /** What the person keeps about this project for its agents. Only agents working in this project read it. */
  notes: ProjectNotes.optional(),
});
export type ProjectProjection = z.infer<typeof ProjectProjection>;

export const WorktreeProjection = z.object({
  worktreeId: WorktreeId,
  projectId: ProjectId,
  path: z.string().min(1),
  branch: z.string().min(1),
  status: z.enum(["queued", "fetching", "creating", "bootstrapping", "ready", "failed", "cancelling", "cancelled"]),
  errorMessage: z.string().min(1).optional(),
  /** "checkout" is the project's own working copy. Removing it only forgets it; files stay on disk. */
  kind: z.enum(["worktree", "checkout"]).optional(),
  /** The worktree's Metro port, pinned at creation so it never moves while the worktree exists. */
  metroPort: z.number().int().optional(),
});
export type WorktreeProjection = z.infer<typeof WorktreeProjection>;

/** One checkout on the shared project card. Status is included; error text is not. */
export const SharedProjectWorktree = z.object({
  worktreeId: WorktreeId,
  path: z.string().min(1),
  branch: z.string().min(1),
  status: WorktreeProjection.shape.status,
});
export type SharedProjectWorktree = z.infer<typeof SharedProjectWorktree>;

/** One thread on the shared project card: id, status, and provider. No transcript. */
export const SharedProjectThread = z.object({
  threadId: ThreadId,
  worktreeId: WorktreeId,
  provider: z.string().min(1),
  status: ThreadProjection.shape.status,
});
export type SharedProjectThread = z.infer<typeof SharedProjectThread>;

/**
 * Read-only context for a single project. Repo root, that project's worktrees,
 * and that project's threads. Message text stays on the thread transcript.
 */
export const SharedProjectContext = z.object({
  projectId: ProjectId,
  repoRoot: z.string().min(1),
  worktrees: z.array(SharedProjectWorktree),
  threads: z.array(SharedProjectThread),
});
export type SharedProjectContext = z.infer<typeof SharedProjectContext>;

export const AttentionProjection = z.object({
  id: z.string().min(1),
  kind: z.enum(["approval", "user-input", "failure", "conflict"]),
  title: z.string().min(1),
});
export type AttentionProjection = z.infer<typeof AttentionProjection>;

export const SupportBundleProjection = z.object({
  path: z.string().min(1),
  bytes: z.number().int().positive(),
  entries: z.array(z.string().min(1)),
  createdAt: z.string().datetime({ offset: true }),
});
export type SupportBundleProjection = z.infer<typeof SupportBundleProjection>;

export const DiagnosticsProjection = z.object({
  lastBundle: SupportBundleProjection.optional(),
  lastError: z.string().min(1).optional(),
});
export type DiagnosticsProjection = z.infer<typeof DiagnosticsProjection>;

export const RuntimeProjection = z.object({
  environment: EnvironmentDescriptor,
  projects: z.array(ProjectProjection),
  projectContexts: z.array(SharedProjectContext).optional(),
  worktrees: z.array(WorktreeProjection),
  threads: z.array(ThreadProjection),
  providers: ProviderDiscoveryList.optional(),
  messages: z.array(ThreadMessageProjection).optional(),
  requests: z.array(ThreadRequestProjection).optional(),
  queuedMessages: z.array(ThreadQueuedMessage).optional(),
  usage: z.array(ThreadUsageRecord).optional(),
  checkpoints: z.array(ThreadCheckpoint).optional(),
  activities: z.array(ThreadActivityProjection).optional(),
  /** Chats whose steps `activities` leaves out, for a client that subscribed with `parkedSteps`. */
  parkedThreads: z.array(ThreadId).optional(),
  turns: z.array(ThreadTurnProjection).optional(),
  terminals: z.array(TerminalProjection),
  browserTabs: z.array(BrowserTabProjection),
  devServers: z.array(DevServerProjection).optional(),
  reviews: z.array(ReviewProjection).optional(),
  diagnostics: DiagnosticsProjection.optional(),
  legacyImport: LegacyImportProjection.optional(),
  attention: z.array(AttentionProjection),
  lastSequence: z.number().int().nonnegative(),
  worktreeSetups: z.array(WorktreeSetupProjection).optional(),
  setupTrust: z.array(SetupTrustProjection).optional(),
  huddles: z.array(HuddleProjection).optional(),
  huddlePosts: z.array(HuddlePost).optional(),
  buddies: z.array(BuddyProjection).optional(),
  tasks: z.array(TaskProjection).optional(),
  routines: z.array(RoutineProjection).optional(),
  buddySettings: BuddySettings.optional(),
  buddyMessages: z.array(BuddyMessage).optional(),
  goals: z.array(GoalProjection).optional(),
  buddyGroups: z.array(BuddyGroup).optional(),
  follows: z.array(Follow).optional(),
  managed: z.array(Managed).optional(),
});
export type RuntimeProjection = z.infer<typeof RuntimeProjection>;

/**
 * History is capped per chat, not across all of them: a shared cap let a busy chat push every older
 * chat's messages out of the projection.
 */
export const MAX_MESSAGES_PER_THREAD = 1_000;
/** Older messages are stored on disk and read back this many at a time at most, see `thread.history`. */
export const MAX_HISTORY_PAGE = 1_000;
export const MAX_ACTIVITIES_PER_THREAD = 2_000;

/** Follow replacements within one session, never a separate chat copied from it. */
export function conversationHeadThread(threads: readonly ThreadProjection[], threadId: string) {
  let current = threads.find((thread) => thread.threadId === threadId);
  const seen = new Set<string>();
  while (current?.sessionId && !seen.has(current.threadId)) {
    seen.add(current.threadId);
    const prior = current;
    const next = threads.findLast(
      (thread) => thread.continues === prior.threadId && thread.sessionId === prior.sessionId,
    );
    if (!next) break;
    current = next;
  }
  return current;
}
export const MAX_CHECKPOINTS_PER_THREAD = 200;
export const MAX_USAGE_PER_THREAD = 1_000;
export const MAX_TURNS_PER_THREAD = 1_000;

/** Drops the oldest entries of one thread beyond `max`, leaving every other thread's entries in place. */
export function trimThread<T extends { threadId: string }>(items: T[], threadId: string, max: number): T[] {
  let count = 0;
  for (const item of items) if (item.threadId === threadId) count += 1;
  let excess = count - max;
  if (excess <= 0) return items;
  return items.filter((item) => {
    if (excess > 0 && item.threadId === threadId) {
      excess -= 1;
      return false;
    }
    return true;
  });
}

/** A copy with one entry swapped. Runs for every streamed event over thousands of entries, so it copies once. */
function replaceAt<T>(items: readonly T[], index: number, item: T): T[] {
  const next = items.slice();
  next[index] = item;
  return next;
}

/**
 * Drops a deleted session's terminals and threads, and everything recorded for those threads. What a buddy's deleted
 * agent started keeps running, so it is marked as the buddy's before the link to it goes.
 */
export function removeSession(
  projection: RuntimeProjection,
  terminalIds: readonly string[],
  threadIds: readonly string[],
): RuntimeProjection {
  const terminals = new Set(terminalIds);
  const threads = new Set(threadIds);
  const dropped = new Set<string>([...terminalIds, ...threadIds]);
  const keepLink = <T extends { startedBy?: string | undefined; continues?: string | undefined }>(
    id: string,
    agent: T,
  ) =>
    [agent.startedBy, agent.continues].some((from) => from && dropped.has(from)) && worksForBuddy(projection, id)
      ? { ...agent, forBuddy: true as const }
      : agent;
  const requests = projection.requests ?? [];
  const removedRequests = new Set(
    requests.filter((request) => threads.has(request.threadId)).map((request) => `thread-request:${request.requestId}`),
  );
  const settings = projection.buddySettings;
  const watch = settings?.watch;
  const deleted = new Set(projection.threads.filter((thread) => threads.has(thread.threadId)).map(mutedAs));
  return {
    ...dropHuddleMembers(projection, [...terminalIds, ...threadIds]),
    ...(projection.managed ? { managed: projection.managed.filter(({ chat }) => !deleted.has(chat)) } : {}),
    ...(settings && watch
      ? {
          buddySettings: {
            ...settings,
            watch: { ...watch, muted: watch.muted.filter((chatId) => !deleted.has(chatId)) },
          },
        }
      : {}),
    terminals: projection.terminals
      .filter((terminal) => !terminals.has(terminal.terminalId))
      .map((terminal) => keepLink(terminal.terminalId, terminal)),
    threads: projection.threads
      .filter((thread) => !threads.has(thread.threadId))
      .map((thread) => keepLink(thread.threadId, thread)),
    ...(projection.messages
      ? { messages: projection.messages.filter((message) => !threads.has(message.threadId)) }
      : {}),
    ...(projection.activities
      ? { activities: projection.activities.filter((activity) => !threads.has(activity.threadId)) }
      : {}),
    ...(projection.turns ? { turns: projection.turns.filter((turn) => !threads.has(turn.threadId)) } : {}),
    ...(projection.requests ? { requests: requests.filter((request) => !threads.has(request.threadId)) } : {}),
    ...(projection.queuedMessages
      ? { queuedMessages: projection.queuedMessages.filter((queued) => !threads.has(queued.threadId)) }
      : {}),
    ...(projection.checkpoints
      ? { checkpoints: projection.checkpoints.filter((checkpoint) => !threads.has(checkpoint.threadId)) }
      : {}),
    attention: projection.attention.filter((item) => !removedRequests.has(item.id)),
  };
}

/**
 * Streamed assistant text for one turn extends that turn's bubble instead of adding a new one. A shown page
 * or image stands alone: text after it starts a new bubble, so the reply reads in the order it came.
 */
export function appendThreadMessage(
  messages: readonly ThreadMessageProjection[],
  message: ThreadMessageProjection,
  at?: string,
): ThreadMessageProjection[] {
  if (message.role === "assistant" && message.turnId && !message.visual) {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const candidate = messages[index];
      if (!candidate || candidate.threadId !== message.threadId) continue;
      if (candidate.role === "assistant" && candidate.turnId === message.turnId && !candidate.visual) {
        return replaceAt(messages, index, { ...candidate, text: candidate.text + message.text });
      }
      break;
    }
  }
  const createdAt = message.createdAt ?? at;
  const stamped = createdAt && !message.createdAt ? { ...message, createdAt } : message;
  return trimThread(
    [...messages.filter((candidate) => candidate.messageId !== message.messageId), stamped],
    message.threadId,
    MAX_MESSAGES_PER_THREAD,
  );
}

/** A message from another agent lands as-is; delivering the same message again replaces it. */
export function deliverAgentMessage(
  messages: readonly ThreadMessageProjection[],
  message: ThreadMessageProjection,
  at?: string,
): ThreadMessageProjection[] {
  const createdAt = message.createdAt ?? at;
  const stamped = createdAt && !message.createdAt ? { ...message, createdAt } : message;
  return trimThread(
    [...messages.filter((candidate) => candidate.messageId !== message.messageId), stamped],
    message.threadId,
    MAX_MESSAGES_PER_THREAD,
  );
}

export function appendCheckpoint(
  checkpoints: readonly ThreadCheckpoint[],
  checkpoint: ThreadCheckpoint,
): ThreadCheckpoint[] {
  return trimThread(
    [...checkpoints.filter((candidate) => candidate.checkpointId !== checkpoint.checkpointId), checkpoint],
    checkpoint.threadId,
    MAX_CHECKPOINTS_PER_THREAD,
  );
}

/** A turn reports usage as it goes; the latest report for a turn replaces the earlier one. */
export function upsertUsageRecord(
  records: readonly ThreadUsageRecord[],
  record: ThreadUsageRecord,
): ThreadUsageRecord[] {
  const index = records.findIndex((candidate) => candidate.usageId === record.usageId);
  if (index === -1) return trimThread([...records, record], record.threadId, MAX_USAGE_PER_THREAD);
  return replaceAt(records, index, record);
}

/**
 * A later update for the same tool call replaces it in place so the work log keeps its order.
 * `at` is when the event was recorded: the first update stamps startedAt and the first finished one
 * stamps completedAt. A reasoning step's text arrives in parts, so each update adds to it. A finished
 * sub-agent can be set to work again, and the time in between is kept as idleMs.
 */
export function upsertThreadActivity(
  activities: readonly ThreadActivityProjection[],
  activity: ThreadActivityProjection,
  at?: string,
): ThreadActivityProjection[] {
  // Ids are unique and the step being updated is almost always among the newest, so this looks from the end.
  const index = activities.findLastIndex((candidate) => candidate.activityId === activity.activityId);
  const previous = index === -1 ? undefined : activities[index];
  const startedAt = previous?.startedAt ?? activity.startedAt ?? at;
  const completedAt = activity.status === "running" ? undefined : (previous?.completedAt ?? activity.completedAt ?? at);
  const idle =
    activity.status === "running" && previous?.completedAt && at
      ? Date.parse(at) - Date.parse(previous.completedAt)
      : 0;
  const text = activity.kind === "reasoning" ? reasoningText(previous?.text, activity.text) : undefined;
  const truncated = previous?.truncated === true || activity.truncated === true || text?.truncated === true;
  const stamped: ThreadActivityProjection = {
    ...activity,
    ...(startedAt ? { startedAt } : {}),
    ...(completedAt ? { completedAt } : {}),
    ...(idle > 0 ? { idleMs: (previous?.idleMs ?? 0) + idle } : {}),
    ...(text?.value ? { text: text.value } : {}),
    ...(truncated ? { truncated } : {}),
  };
  if (!previous) return trimThread([...activities, stamped], activity.threadId, MAX_ACTIVITIES_PER_THREAD);
  const { completedAt: _previousCompletedAt, ...kept } = previous;
  const movedTurn = activity.turnId !== undefined && activity.turnId !== previous.turnId;
  const merged: ThreadActivityProjection = {
    ...(activity.status === "running" ? kept : previous),
    ...stamped,
    ...(activity.files || previous.files ? { files: activity.files ?? previous.files } : {}),
    // A call keeps its place when later updates report it again. The place counts characters in one turn's reply,
    // so a call reported under another turn, as after a restart, takes its place there instead.
    ...(previous.textOffset === undefined
      ? {}
      : { textOffset: movedTurn ? (activity.textOffset ?? 0) : previous.textOffset }),
  };
  return replaceAt(activities, index, merged);
}

function reasoningText(
  previous: string | undefined,
  added: string | undefined,
): { value: string; truncated: boolean } | undefined {
  if (previous === undefined && added === undefined) return undefined;
  const joined = (previous ?? "") + (added ?? "");
  if (joined.length <= MAX_REASONING_TEXT) return { value: joined, truncated: false };
  return { value: joined.slice(0, MAX_REASONING_TEXT), truncated: true };
}

/**
 * Keeps each turn's start and end from the thread's status changes. Working on a new turn starts it;
 * idle, stopped, or failed ends the open turn the change names, or every open turn of the thread when
 * it names none. Turns are keyed by the agent's own turn id, the one messages and activities carry.
 */
export function recordTurnStatus(
  turns: readonly ThreadTurnProjection[],
  change: {
    threadId: ThreadId;
    status: ThreadProjection["status"];
    turnId?: string | undefined;
    providerTurnId?: string | undefined;
    cutShort?: TurnCutShort | undefined;
  },
  at: string,
): ThreadTurnProjection[] {
  const named = change.providerTurnId ?? change.turnId;
  if (change.status === "working") {
    if (!named) return [...turns];
    const known = turns.some((turn) => turn.threadId === change.threadId && turn.turnId === named);
    if (known) return [...turns];
    return trimThread(
      [...turns, { threadId: change.threadId, turnId: named, startedAt: at }],
      change.threadId,
      MAX_TURNS_PER_THREAD,
    );
  }
  const ended =
    change.status === "idle"
      ? (change.cutShort ?? "completed")
      : change.status === "failed"
        ? "failed"
        : change.status === "stopped"
          ? "stopped"
          : undefined;
  if (!ended) return [...turns];
  return turns.map((turn) =>
    turn.threadId === change.threadId && !turn.completedAt && (!named || turn.turnId === named)
      ? { ...turn, completedAt: at, status: ended }
      : turn,
  );
}

export function finishTurnActivities(
  activities: readonly ThreadActivityProjection[],
  change: {
    threadId: ThreadId;
    status: ThreadProjection["status"];
    turnId?: string | undefined;
    providerTurnId?: string | undefined;
  },
  at: string,
): ThreadActivityProjection[] {
  if (change.status !== "idle" && change.status !== "failed" && change.status !== "stopped") return [...activities];
  const named = change.providerTurnId ?? change.turnId;
  const closedStatus = change.status === "failed" ? ("failed" as const) : ("completed" as const);
  let changed = false;
  const next = activities.map((activity) => {
    if (
      activity.threadId !== change.threadId ||
      activity.status !== "running" ||
      (activity.subAgent && change.status === "idle") ||
      (named && activity.turnId !== named)
    ) {
      return activity;
    }
    changed = true;
    if (activity.subAgent && change.status === "stopped")
      return { ...activity, status: "failed" as const, detail: "Stopped", completedAt: at };
    return { ...activity, status: closedStatus, completedAt: activity.completedAt ?? at };
  });
  return changed ? next : (activities as ThreadActivityProjection[]);
}

const retiredWorktreeStatuses = new Set<WorktreeProjection["status"]>(["cancelled"]);
const closedThreadStatuses = new Set<ThreadProjection["status"]>(["stopped"]);

/**
 * Statuses that still hold a worktree for a new bind.
 * Stopped and failed threads leave the worktree free.
 * Threads already sharing a worktree stay where they are; only a new start is checked.
 */
const occupyingThreadStatuses = new Set<ThreadProjection["status"]>(["starting", "idle", "working", "waiting"]);

export function threadOccupiesWorktree(status: ThreadProjection["status"]): boolean {
  return occupyingThreadStatuses.has(status);
}

export function worktreeHasLiveThread(
  threads: readonly { worktreeId: string; status: ThreadProjection["status"] }[],
  worktreeId: string,
): boolean {
  return threads.some((thread) => thread.worktreeId === worktreeId && threadOccupiesWorktree(thread.status));
}

/**
 * Project the live card from projects, worktrees, and threads already in the runtime.
 * Cancelled checkouts and stopped threads drop off. Transcripts are never copied.
 */
export function deriveSharedProjectContexts(state: {
  projects: readonly ProjectProjection[];
  worktrees: readonly WorktreeProjection[];
  threads: readonly ThreadProjection[];
}): SharedProjectContext[] {
  const worktreesByProject = new Map<ProjectId, SharedProjectWorktree[]>();
  const projectIdByWorktree = new Map<WorktreeId, ProjectId>();
  for (const worktree of state.worktrees) {
    projectIdByWorktree.set(worktree.worktreeId, worktree.projectId);
    if (retiredWorktreeStatuses.has(worktree.status)) continue;
    const entries = worktreesByProject.get(worktree.projectId) ?? [];
    entries.push({
      worktreeId: worktree.worktreeId,
      path: worktree.path,
      branch: worktree.branch,
      status: worktree.status,
    });
    worktreesByProject.set(worktree.projectId, entries);
  }

  const threadsByProject = new Map<ProjectId, SharedProjectThread[]>();
  for (const thread of state.threads) {
    if (closedThreadStatuses.has(thread.status)) continue;
    const projectId = projectIdByWorktree.get(thread.worktreeId);
    if (projectId === undefined) continue;
    const entries = threadsByProject.get(projectId) ?? [];
    entries.push({
      threadId: thread.threadId,
      worktreeId: thread.worktreeId,
      provider: thread.provider,
      status: thread.status,
    });
    threadsByProject.set(projectId, entries);
  }

  return state.projects.map((project) => ({
    projectId: project.projectId,
    repoRoot: project.path,
    worktrees: worktreesByProject.get(project.projectId) ?? [],
    threads: threadsByProject.get(project.projectId) ?? [],
  }));
}
