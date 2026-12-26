import { conversationThreads, providerName, threadMessages } from "@zli-v2/client-runtime";
import type {
  PermissionMode,
  ProjectProjection,
  ProviderDiscovery,
  RuntimeProjection,
  TerminalProjection,
  ThreadActivityProjection,
  ThreadMessageProjection,
  ThreadProjection,
  ThreadQueuedMessage,
  ThreadRequestProjection,
  WorktreeProjection,
} from "@zli-v2/contracts";
import {
  buddyChatRule,
  buddyWorkRule,
  isBuddyHome,
  isOpenTask,
  worktreeFolderName,
  worktreeHasLiveThread,
} from "@zli-v2/contracts";
import { worktreeRoot } from "@zli-v2/remote-protocol";
import { describeRequest } from "./alerts.js";
import { splitAttachedContext } from "./attachedContext.js";
import { splitAttachedFiles } from "./attachedFiles.js";
import { chatName } from "./chatName.js";
import { carriedBy, groupBy, messagesByThread, oncePer, threadsById, wasTakenOver } from "./listIndex.js";
import { previewText } from "./markdown.js";

export { agentTitle, providerName, threadMessages } from "@zli-v2/client-runtime";

export type Tone = "neutral" | "blue" | "green" | "amber" | "red";
export type StatusView = { label: string; tone: Tone };

/**
 * Whether a usage limit holds the agent: "waiting" until the person does something, or "scheduled" when it carries on
 * by itself after the reset. An agent that runs again is held by nothing, whatever limit it still carries.
 */
export function limitState(
  thread: Pick<ThreadProjection, "status" | "usageLimit">,
): "waiting" | "scheduled" | undefined {
  if (!thread.usageLimit || thread.status === "working" || thread.status === "starting") return undefined;
  return thread.usageLimit.autoResume && thread.usageLimit.resetsAt ? "scheduled" : "waiting";
}

export function threadStatus(
  thread: Pick<ThreadProjection, "status" | "usageLimit">,
  openRequests: number,
): StatusView {
  if (openRequests > 0 || thread.status === "waiting") return { label: "Needs you", tone: "amber" };
  const limit = limitState(thread);
  if (limit) {
    return limit === "waiting"
      ? { label: "Limit reached", tone: "amber" }
      : { label: "Resumes by itself", tone: "neutral" };
  }
  switch (thread.status) {
    case "starting":
      return { label: "Starting", tone: "neutral" };
    case "idle":
      return { label: "Ready", tone: "green" };
    case "working":
      return { label: "Working", tone: "blue" };
    case "stopped":
      return { label: "Stopped", tone: "neutral" };
    case "failed":
      return { label: "Failed", tone: "red" };
  }
}

export function terminalStatus(terminal: Pick<TerminalProjection, "status">): StatusView {
  switch (terminal.status) {
    case "starting":
      return { label: "Starting", tone: "neutral" };
    case "running":
      return { label: "Running", tone: "green" };
    case "exited":
      return { label: "Exited", tone: "neutral" };
    case "failed":
      return { label: "Failed", tone: "red" };
  }
}

export type AgentRow = {
  thread: ThreadProjection;
  name: string;
  status: StatusView;
  openRequests: number;
  /** Agents it started that are still running. They show inside its chat, not in the list. */
  helpers: number;
  /** Every unique provider in this chat (active first, then same-session, brought-in teammates, and sub-agents). */
  providers: string[];
};

export type WorktreeSection = {
  worktree: WorktreeProjection;
  agents: AgentRow[];
  shells: TerminalProjection[];
};

export type ProjectSection = { project: ProjectProjection; worktrees: WorktreeSection[]; stoppedAgents: number };

export type ActivityBucket = "waiting" | "working" | "scheduled" | "done";

/** What a chat does, asks for, or said last, with a tone when it needs the person or went wrong. */
export type ChatLine = { text: string; tone?: Tone };

export type ActivityCardRow = {
  agent: AgentRow;
  project: ProjectProjection;
  worktree: WorktreeProjection;
  bucket: ActivityBucket;
  line: ChatLine;
  lastAt: string | undefined;
  request: ThreadRequestProjection | undefined;
};

export type ActivityGroup = {
  bucket: ActivityBucket;
  title: string;
  tone: Tone;
  items: ActivityCardRow[];
};

export type ShellRow = {
  shell: TerminalProjection;
  project: ProjectProjection;
  worktree: WorktreeProjection;
};

const statusOrder: Record<Tone, number> = { amber: 0, blue: 1, red: 2, green: 3, neutral: 4 };

const NO_REQUESTS: readonly ThreadRequestProjection[] = [];
const NO_MESSAGES: readonly ThreadMessageProjection[] = [];

const requestsByThread = oncePer((requests: readonly ThreadRequestProjection[]) =>
  groupBy(requests, (request) => request.threadId),
);

function requestsOf(projection: RuntimeProjection, threadId: string): readonly ThreadRequestProjection[] {
  return requestsByThread(projection.requests ?? NO_REQUESTS).get(threadId) ?? NO_REQUESTS;
}

export function agentRow(projection: RuntimeProjection, thread: ThreadProjection): AgentRow {
  const openRequests = requestsOf(projection, thread.threadId).length;
  return {
    thread,
    name: chatName(projection, thread),
    status: threadStatus(thread, openRequests),
    openRequests,
    helpers: 0,
    providers: [thread.provider],
  };
}

/** The threads each chat holds besides its own: brought-in agents, sub-agents, and earlier ones of its session. */
const chatMembers = oncePer((threads: readonly ThreadProjection[]) => {
  const byId = threadsById(threads);
  const order = new Map(threads.map((thread, index) => [thread, index]));
  const bySession = groupBy(threads, (thread) => thread.sessionId);
  const inside = new Map<string, ThreadProjection[]>();
  for (const thread of threads) {
    for (const host of new Set([thread.joins, thread.forkOf ? undefined : hostOf(byId, thread)])) {
      if (host === undefined) continue;
      const members = inside.get(host);
      if (members) members.push(thread);
      else inside.set(host, [thread]);
    }
  }
  return (thread: ThreadProjection): ThreadProjection[] => {
    const session = (thread.sessionId && bySession.get(thread.sessionId)) || [];
    return [...new Set([...session, ...(inside.get(thread.threadId) ?? [])])]
      .filter((member) => member.threadId !== thread.threadId)
      .sort((left, right) => (order.get(left) ?? 0) - (order.get(right) ?? 0));
  };
});

/** Collect every unique provider associated with a chat (its own first, matching desktop's chatAgents). */
export function chatProviders(projection: RuntimeProjection, thread: ThreadProjection): string[] {
  return [...new Set([thread, ...chatMembers(projection.threads)(thread)].map((member) => member.provider))];
}

/** The chat one level up. An agent the person brought into a chat keeps its own row, since it answers only there. */
function parentOf(thread: ThreadProjection): string | undefined {
  return thread.joins ? undefined : (thread.forkOf ?? thread.startedBy);
}

/** Finds the chat a thread works in, itself when none. What a buddy starts from its own chat is on its own. */
export function chatRoots(
  projection: Pick<RuntimeProjection, "threads" | "buddies">,
): (thread: ThreadProjection) => ThreadProjection {
  const isBuddyChat = buddyChatRule(projection.buddies);
  const byId = new Map<string, ThreadProjection>(
    projection.threads.filter((thread) => !isBuddyChat(thread)).map((thread) => [thread.threadId, thread]),
  );
  return (thread) => byId.get(hostOf(byId, thread) ?? "") ?? thread;
}

function askingThreads(
  projection: Pick<RuntimeProjection, "requests" | "tasks" | "buddies">,
): ReadonlySet<string | undefined> {
  const removed = new Set((projection.buddies ?? []).filter((buddy) => buddy.archived).map((buddy) => buddy.buddyId));
  return new Set([
    ...(projection.requests ?? []).map((request) => request.threadId),
    // A job's own question is kept with the job, which a removed buddy has no page to show.
    ...(projection.tasks ?? [])
      .filter((task) => task.status === "needs_you" && removed.has(task.buddyId))
      .map((task) => task.threadId),
  ]);
}

/**
 * Tells what lives under Buddies instead of Chats: buddies' own chats, their jobs, and the agents working inside a job.
 * One that asks the person something stays in Chats unless a buddy's row counts it, see buddyRows, so a removed
 * buddy's job, or an agent whose job has ended, can always be answered.
 */
export function buddySide(
  projection: Pick<RuntimeProjection, "threads" | "buddies" | "tasks" | "requests">,
): (thread: ThreadProjection) => boolean {
  const isBuddyWork = buddyWorkRule(projection.buddies);
  const rootOf = chatRoots(projection);
  const asking = askingThreads(projection);
  const present = (projection.buddies ?? []).filter((buddy) => !buddy.archived);
  const presentIds = new Set(present.map((buddy) => buddy.buddyId));
  const shown = new Set([
    ...present.map((buddy) => buddy.chatThreadId),
    ...(projection.tasks ?? [])
      .filter((task) => presentIds.has(task.buddyId) && isOpenTask(task))
      .map((task) => task.threadId),
  ]);
  return (thread) => {
    const root = rootOf(thread);
    if (!isBuddyWork(thread) && !isBuddyWork(root)) return false;
    return !asking.has(thread.threadId) || shown.has(root.threadId);
  };
}

/** The listed chat a thread belongs inside: the one whose agent started it, or the one a side chat was opened from. */
export function hostOf(
  live: ReadonlyMap<string, ThreadProjection>,
  thread: ThreadProjection,
  /** Finds the agent that has a chat now, for a parent that another agent took over. */
  now: (threadId: string) => string = (threadId) => threadId,
): string | undefined {
  let host: string | undefined;
  const seen = new Set<string>([thread.threadId]);
  const up = (from: ThreadProjection) => {
    const parent = parentOf(from);
    return parent && now(parent);
  };
  let above = up(thread);
  while (above && live.has(above) && !seen.has(above)) {
    host = above;
    seen.add(above);
    const next = live.get(above);
    above = next && up(next);
  }
  return host;
}

export type PullRequestState = "OPEN" | "CLOSED" | "MERGED";

/** A chat that is actively running or waiting on the person is never treated as done. */
export function isThreadBusy(thread: Pick<ThreadProjection, "status" | "usageLimit">, openRequests: number): boolean {
  return (
    openRequests > 0 ||
    thread.status === "working" ||
    thread.status === "starting" ||
    thread.status === "waiting" ||
    Boolean(thread.usageLimit)
  );
}

/** Whether a chat is done (stopped, marked done by the person, or its branch PR merged/closed while not busy). */
export function isAgentDone(
  agent: Pick<AgentRow, "thread" | "openRequests">,
  doneThreadIds: ReadonlySet<string>,
  pullRequestState?: PullRequestState,
): boolean {
  if (isThreadBusy(agent.thread, agent.openRequests)) return false;
  if (agent.thread.status === "stopped") return true;
  if (doneThreadIds.has(agent.thread.threadId)) return true;
  return pullRequestState === "MERGED" || pullRequestState === "CLOSED";
}

export type ProjectSectionsOptions = {
  doneThreadIds?: readonly string[];
  pullRequestStates?: Readonly<Record<string, PullRequestState | undefined>>;
};

/**
 * Projects with their live worktrees, active (not done) agents, and shells. Stopped and done agents are
 * hidden so folders stay focused on ongoing work. Sub-agents and side chats are reached from the chat
 * they belong to, as long as that chat is listed. A chat that asks the person something is always listed, even a
 * stopped one or one in the buddies' homes.
 */
export function projectSections(projection: RuntimeProjection, options: ProjectSectionsOptions = {}): ProjectSection[] {
  const doneSet = new Set(options.doneThreadIds ?? []);
  const prStates = options.pullRequestStates;
  const isBuddys = buddySide(projection);
  const chats = projection.threads.filter((thread) => !isBuddys(thread));
  const asking = askingThreads(projection);
  const live = new Map<string, ThreadProjection>(
    chats
      .filter(
        (thread) =>
          asking.has(thread.threadId) ||
          // An agent that stopped at its limit stays failed for good once another agent has its chat.
          (thread.status !== "stopped" && !wasTakenOver(projection.threads, thread.threadId)),
      )
      .map((thread) => [thread.threadId, thread]),
  );
  const hosted = new Set<string>();
  /** Chats an agent asks from inside of, which is only reached through them. */
  const asked = new Set<string>();
  const helpers = new Map<string, number>();
  for (const thread of live.values()) {
    const host = hostOf(live, thread, (threadId) => carriedBy(projection.threads, threadId));
    if (!host) continue;
    hosted.add(thread.threadId);
    if (asking.has(thread.threadId)) asked.add(host);
    if (!thread.forkOf) helpers.set(host, (helpers.get(host) ?? 0) + 1);
  }
  const chatsByWorktree = groupBy(chats, (thread) => thread.worktreeId);
  const worktreesByProject = groupBy(projection.worktrees, (worktree) =>
    worktree.status === "cancelled" ? undefined : worktree.projectId,
  );
  const shellsByWorktree = groupBy(projection.terminals, (terminal) =>
    terminal.kind !== "agent" && (terminal.status === "running" || terminal.status === "starting")
      ? terminal.worktreeId
      : undefined,
  );
  return projection.projects
    .map((project) => {
      const home = isBuddyHome(project);
      let stoppedAgents = 0;
      const worktrees = (worktreesByProject.get(project.projectId) ?? [])
        .map((worktree) => {
          const threads = chatsByWorktree.get(worktree.worktreeId) ?? [];
          stoppedAgents += threads.filter(
            (thread) => !live.has(thread.threadId) && !wasTakenOver(projection.threads, thread.threadId),
          ).length;
          const prState = prStates?.[worktree.worktreeId];
          const agents = threads
            .filter((thread) => live.has(thread.threadId) && !hosted.has(thread.threadId))
            .filter((thread) => !home || asking.has(thread.threadId) || asked.has(thread.threadId))
            .map((thread) => ({
              ...agentRow(projection, thread),
              helpers: helpers.get(thread.threadId) ?? 0,
              providers: chatProviders(projection, thread),
            }))
            .filter((agent) => !isAgentDone(agent, doneSet, prState))
            .sort((left, right) => statusOrder[left.status.tone] - statusOrder[right.status.tone]);
          return { worktree, agents, shells: shellsByWorktree.get(worktree.worktreeId) ?? [] };
        })
        .sort((left, right) => right.agents.length - left.agents.length);
      return { project: home ? { ...project, name: "Buddies" } : project, worktrees, stoppedAgents };
    })
    .filter((section) => !isBuddyHome(section.project) || section.worktrees.some((entry) => entry.agents.length > 0))
    .sort((left, right) => left.project.name.localeCompare(right.project.name));
}

function switchedText(from: ThreadProjection, to: ThreadProjection, providers: RuntimeProjection["providers"]): string {
  const found = providers?.find((entry) => entry.provider === to.provider);
  const models = found?.status === "found" ? found.models : undefined;
  const model = to.model && (models?.find((entry) => entry.id === to.model)?.label ?? to.model);
  const name = providerName(to.provider, providers);
  if (from.provider === to.provider) return `Switched to ${model || `${name}'s default model`}`;
  return `Switched from ${providerName(from.provider, providers)} to ${name}${model ? ` · ${model}` : ""}`;
}

/** Whether a line was added by conversationMessages. */
export function isSwitchLine(message: Pick<ThreadMessageProjection, "messageId">): boolean {
  return message.messageId.startsWith("switch:");
}

const conversations = oncePer((_: RuntimeProjection) => new Map<string, ThreadMessageProjection[]>());

/** A chat's messages across the agents it went through, with a line where it moved from one to the next. */
export function conversationMessages(
  projection: RuntimeProjection,
  thread: ThreadProjection,
): readonly ThreadMessageProjection[] {
  const known = conversations(projection);
  const messages = known.get(thread.threadId) ?? readConversation(projection, thread);
  known.set(thread.threadId, messages);
  return messages;
}

function readConversation(projection: RuntimeProjection, thread: ThreadProjection): ThreadMessageProjection[] {
  const messages: ThreadMessageProjection[] = [];
  let before: ThreadProjection | undefined;
  for (const entry of conversationThreads(thread, projection.threads)) {
    const written = threadMessages(projection, entry.threadId);
    if (written.length === 0 && entry !== thread) continue;
    if (before)
      messages.push({
        messageId: `switch:${entry.threadId}`,
        threadId: entry.threadId,
        role: "system",
        text: switchedText(before, entry, projection.providers),
      });
    messages.push(...written);
    before = entry;
  }
  return messages;
}

export type FolderMoveDirection = "top" | "up" | "down" | "bottom";

/** Orders project folders: pinned first, then unpinned; within each group by saved order, then alphabetically. */
export function orderProjectSections(
  sections: readonly ProjectSection[],
  pinnedIds: readonly string[],
  orderIds: readonly string[],
): ProjectSection[] {
  const pinned = new Set(pinnedIds);
  const rank = new Map<string, number>();
  orderIds.forEach((id, index) => {
    if (!rank.has(id)) rank.set(id, index);
  });
  return [...sections].sort((left, right) => {
    const leftPinned = pinned.has(left.project.projectId) ? 0 : 1;
    const rightPinned = pinned.has(right.project.projectId) ? 0 : 1;
    if (leftPinned !== rightPinned) return leftPinned - rightPinned;
    const leftRank = rank.get(left.project.projectId);
    const rightRank = rank.get(right.project.projectId);
    if (leftRank !== undefined && rightRank !== undefined) return leftRank - rightRank;
    if (leftRank !== undefined) return -1;
    if (rightRank !== undefined) return 1;
    return left.project.name.localeCompare(right.project.name);
  });
}

/** Moves a project folder within its group (pinned or unpinned) and returns the new full projectOrder array. */
export function moveProjectOrder(
  sections: readonly ProjectSection[],
  projectId: string,
  direction: FolderMoveDirection,
  pinnedIds: readonly string[],
  orderIds: readonly string[],
): string[] {
  const ordered = orderProjectSections(sections, pinnedIds, orderIds);
  const pinned = new Set(pinnedIds);
  const pinnedGroup: string[] = ordered.filter((s) => pinned.has(s.project.projectId)).map((s) => s.project.projectId);
  const regularGroup: string[] = ordered
    .filter((s) => !pinned.has(s.project.projectId))
    .map((s) => s.project.projectId);
  const group = pinned.has(projectId) ? pinnedGroup : regularGroup;
  const index = group.indexOf(projectId);
  if (index === -1) return [...pinnedGroup, ...regularGroup];
  const nextIndex =
    direction === "top"
      ? 0
      : direction === "bottom"
        ? group.length - 1
        : direction === "up"
          ? Math.max(0, index - 1)
          : Math.min(group.length - 1, index + 1);
  if (nextIndex !== index) {
    group.splice(index, 1);
    group.splice(nextIndex, 0, projectId);
  }
  return [...pinnedGroup, ...regularGroup];
}

function threadBucket(row: AgentRow): ActivityBucket {
  if (row.openRequests > 0 || row.thread.status === "waiting") return "waiting";
  const limit = limitState(row.thread);
  if (limit) return limit;
  if (row.thread.status === "working" || row.thread.status === "starting") return "working";
  return "done";
}

function writtenIn(projection: RuntimeProjection, threadId: string): readonly ThreadMessageProjection[] {
  return messagesByThread(projection.messages ?? NO_MESSAGES).get(threadId) ?? NO_MESSAGES;
}

const messagePreview = oncePer((message: ThreadMessageProjection): string => {
  if (message.role !== "user") return previewText(message.text);
  const clean = previewText(splitAttachedContext(splitAttachedFiles(message.text).text).body);
  return clean && `You: ${clean}`;
});

/** The line under a chat's name in a list. A working chat's row shows its running step instead, see liveLine. */
export function chatLine(projection: RuntimeProjection, thread: ThreadProjection): ChatLine {
  const request = requestsOf(projection, thread.threadId)[0];
  if (request) return { text: describeRequest(thread, request).body, tone: "amber" };
  const limit = limitState(thread);
  if (limit)
    return limit === "waiting" ? { text: "Usage limit reached", tone: "amber" } : { text: "Resumes by itself" };
  if (thread.status === "waiting") return { text: "Waiting for you", tone: "amber" };
  if (thread.status === "failed") {
    return { text: thread.errorMessage ? `Failed: ${thread.errorMessage}` : "Failed", tone: "red" };
  }
  if (thread.status === "starting") return { text: "Starting" };
  if (thread.status === "working") {
    const running = currentActivity(projection, thread);
    return { text: running ? (running.command ?? running.title) : "Working" };
  }
  const messages = writtenIn(projection, thread.threadId);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    const said = message && messagePreview(message);
    if (said) return { text: said };
  }
  return { text: "Ready for a task" };
}

/** When a chat last had a message. */
export function lastMessageAt(projection: RuntimeProjection, thread: ThreadProjection): string | undefined {
  return writtenIn(projection, thread.threadId).at(-1)?.createdAt;
}

const BUCKET_META: readonly { bucket: ActivityBucket; title: string; tone: Tone }[] = [
  { bucket: "waiting", title: "Needs you", tone: "amber" },
  { bucket: "working", title: "Working", tone: "blue" },
  { bucket: "scheduled", title: "Resumes later", tone: "neutral" },
  { bucket: "done", title: "Done", tone: "green" },
];

/**
 * All top-level chats arranged as an activity feed: Needs you, Working, and Done at the bottom (finished
 * idle/failed chats plus stopped chats), newest activity first inside each group. Hosted sub-agents and side chats
 * stay inside their parent chat.
 */
export function activityGroups(projection: RuntimeProjection): ActivityGroup[] {
  const sections = projectSections(projection);
  const isBuddys = buddySide(projection);
  const chats = projection.threads.filter((thread) => !isBuddys(thread));
  const stoppedByWorktree = groupBy(chats, (thread) => (thread.status === "stopped" ? thread.worktreeId : undefined));
  const allById = new Map<string, ThreadProjection>(chats.map((t) => [t.threadId, t]));
  const byBucket: Record<ActivityBucket, ActivityCardRow[]> = { waiting: [], working: [], scheduled: [], done: [] };
  const seen = new Set<string>();
  for (const section of sections) {
    for (const entry of section.worktrees) {
      for (const agent of entry.agents) {
        seen.add(agent.thread.threadId);
        const request = requestsOf(projection, agent.thread.threadId)[0];
        const bucket = threadBucket(agent);
        byBucket[bucket].push({
          agent,
          project: section.project,
          worktree: entry.worktree,
          bucket,
          line: chatLine(projection, agent.thread),
          lastAt: lastMessageAt(projection, agent.thread),
          request,
        });
      }
      if (isBuddyHome(section.project)) continue;
      // Include stopped top-level chats in Done at the bottom, matching desktop's Done section.
      for (const thread of stoppedByWorktree.get(entry.worktree.worktreeId) ?? []) {
        if (seen.has(thread.threadId) || hostOf(allById, thread) !== undefined) continue;
        // Another agent took this chat over, so it goes on under that one.
        if (wasTakenOver(projection.threads, thread.threadId)) continue;
        seen.add(thread.threadId);
        const agent: AgentRow = {
          ...agentRow(projection, thread),
          providers: chatProviders(projection, thread),
        };
        byBucket.done.push({
          agent,
          project: section.project,
          worktree: entry.worktree,
          bucket: "done",
          line: chatLine(projection, thread),
          lastAt: lastMessageAt(projection, thread),
          request: undefined,
        });
      }
    }
  }
  const byRecent = (left: ActivityCardRow, right: ActivityCardRow) => {
    const rightMs = right.lastAt ? Date.parse(right.lastAt) : -1;
    const leftMs = left.lastAt ? Date.parse(left.lastAt) : -1;
    if (rightMs !== leftMs) return rightMs - leftMs;
    return left.agent.name.localeCompare(right.agent.name);
  };
  return BUCKET_META.flatMap(({ bucket, title, tone }) => {
    const items = byBucket[bucket].sort(byRecent);
    return items.length > 0 ? [{ bucket, title, tone, items }] : [];
  });
}

/** Running shells across all work projects, for the list that is not grouped by folder. */
export function runningShells(projection: RuntimeProjection): ShellRow[] {
  const projects = new Map(projection.projects.map((project) => [project.projectId, project]));
  const worktrees = new Map(projection.worktrees.map((worktree) => [worktree.worktreeId, worktree]));
  return projection.terminals.flatMap((shell) => {
    if (shell.kind === "agent" || (shell.status !== "running" && shell.status !== "starting")) return [];
    const worktree = worktrees.get(shell.worktreeId);
    const project = worktree && projects.get(worktree.projectId);
    return worktree && project ? [{ shell, project, worktree }] : [];
  });
}

export type PendingRequest = { request: ThreadRequestProjection; thread: ThreadProjection; name: string };

/** What one agent asks, or without an id everything asked in Chats. What buddies ask is counted under Buddies. */
export function pendingRequests(projection: RuntimeProjection | undefined, threadId?: string): PendingRequest[] {
  if (!projection?.requests?.length) return [];
  const isBuddys = threadId === undefined ? buddySide(projection) : () => false;
  return (projection.requests ?? []).flatMap((request) => {
    if (threadId !== undefined && request.threadId !== threadId) return [];
    const thread = projection.threads.find((candidate) => candidate.threadId === request.threadId);
    return thread && !isBuddys(thread) ? [{ request, thread, name: chatName(projection, thread) }] : [];
  });
}

export function queuedMessages(projection: RuntimeProjection, threadId: string): ThreadQueuedMessage[] {
  return (projection.queuedMessages ?? []).filter((queued) => queued.threadId === threadId);
}

/** The tool call the agent is running now, shown under the conversation while it works. */
export function currentActivity(
  projection: RuntimeProjection,
  thread: ThreadProjection,
): ThreadActivityProjection | undefined {
  if (thread.status !== "working") return undefined;
  const activities = projection.activities ?? [];
  for (let index = activities.length - 1; index >= 0; index -= 1) {
    const activity = activities[index];
    if (activity?.threadId !== thread.threadId) continue;
    if (thread.activeTurnId && activity.turnId && activity.turnId !== thread.activeTurnId) return undefined;
    return activity.status === "running" ? activity : undefined;
  }
  return undefined;
}

export function samePath(left: string, right: string): boolean {
  const normalize = (value: string) => value.replaceAll("\\", "/").replace(/\/+$/u, "").toLowerCase();
  return normalize(left) === normalize(right);
}

function isCheckout(worktree: WorktreeProjection, project: ProjectProjection): boolean {
  return worktree.kind === "checkout" || samePath(worktree.path, project.path);
}

/** The project's own working copy, if the desktop already lists it. */
export function checkoutWorktree(
  projection: Pick<RuntimeProjection, "worktrees">,
  project: ProjectProjection,
): WorktreeProjection | undefined {
  return projection.worktrees.find(
    (worktree) =>
      worktree.projectId === project.projectId && worktree.status !== "cancelled" && isCheckout(worktree, project),
  );
}

/** Worktrees an agent can join, not counting the project's own checkout. */
export function readyWorktrees(projection: RuntimeProjection, project: ProjectProjection): WorktreeProjection[] {
  return projection.worktrees.filter(
    (worktree) =>
      worktree.projectId === project.projectId && worktree.status === "ready" && !isCheckout(worktree, project),
  );
}

const branchStems: Record<string, string> = { "claude-code": "claude", "cursor-agent": "cursor" };

export function branchSuffix(): string {
  return Math.random().toString(36).slice(2, 6).padEnd(4, "0");
}

/** The desktop's default branch template, `{agent}-{random}`. */
export function suggestedBranch(provider: string | undefined, random: () => string = branchSuffix): string {
  const stem = provider ? (branchStems[provider] ?? provider) : "agent";
  return `${safeBranchName(stem) || "agent"}-${random()}`;
}

export function installedProviders(
  projection: RuntimeProjection | undefined,
): Extract<ProviderDiscovery, { status: "found" }>[] {
  return (projection?.providers ?? []).filter(
    (provider): provider is Extract<ProviderDiscovery, { status: "found" }> => provider.status === "found",
  );
}

export function safeBranchName(branch: string): string {
  return branch
    .trim()
    .replace(/[^a-zA-Z0-9._/-]/gu, "-")
    .replace(/^[-/]+|[-/]+$/gu, "");
}

/** The same folder layout the desktop uses, which the gateway also requires. */
export function newWorktreePath(projectPath: string, branch: string, worktreeId: string): string {
  return `${worktreeRoot(projectPath)}/${worktreeFolderName(safeBranchName(branch), worktreeId)}`;
}

export function newWorktreeCommand(
  project: ProjectProjection,
  branch: string,
  worktreeId: string,
  options: { checkoutExistingBranch?: boolean; baseRef?: string } = {},
) {
  return {
    type: "worktree.create",
    worktreeId,
    projectId: project.projectId,
    path: newWorktreePath(project.path, branch, worktreeId),
    workspaceRoot: worktreeRoot(project.path),
    branch: options.checkoutExistingBranch ? branch : safeBranchName(branch),
    ...(options.checkoutExistingBranch ? { checkoutExistingBranch: true } : {}),
    ...(options.baseRef ? { baseRef: options.baseRef } : {}),
  } as const;
}

export function importCheckoutCommand(project: ProjectProjection, worktreeId: string) {
  return {
    type: "worktree.import",
    worktreeId,
    projectId: project.projectId,
    path: project.path,
    // The runtime replaces this with the checked-out branch once it reads the repository.
    branch: "HEAD",
    kind: "checkout",
  } as const;
}

export function startAgentCommand(input: {
  threads: readonly ThreadProjection[];
  worktree: { worktreeId: string; path: string };
  provider: string;
  model: string | undefined;
  permissionMode: PermissionMode;
  threadId: string;
  sessionId: string;
}) {
  return {
    type: "thread.start",
    threadId: input.threadId,
    worktreeId: input.worktree.worktreeId,
    provider: input.provider,
    cwd: input.worktree.path,
    sessionId: input.sessionId,
    permissionMode: input.permissionMode,
    ...(input.model ? { model: input.model } : {}),
    // Picking a worktree that already has an agent is a deliberate choice to share it.
    ...(worktreeHasLiveThread(input.threads, input.worktree.worktreeId) ? { shareWorktree: true } : {}),
  } as const;
}

/** The phone cannot see which system the desktop runs, so the worktree path tells. */
export function shellForPath(path: string): string {
  return /^[A-Za-z]:[\\/]/u.test(path) || path.startsWith("\\\\") ? "powershell.exe" : "/bin/bash";
}

export function newShellCommand(worktree: { worktreeId: string; path: string }, terminalId: string) {
  return {
    type: "terminal.create",
    terminalId,
    worktreeId: worktree.worktreeId,
    cwd: worktree.path,
    shell: shellForPath(worktree.path),
    title: "Phone shell",
    cols: 100,
    rows: 32,
  } as const;
}
