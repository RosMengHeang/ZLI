import { agentTitle, conversationThreads, latestThread, providerName, threadMessages } from "@zli-v2/client-runtime";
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
import { workProjects, worktreeFolderName, worktreeHasLiveThread } from "@zli-v2/contracts";
import { worktreeRoot } from "@zli-v2/remote-protocol";
import { describeRequest } from "./alerts.js";
import { splitAttachedContext } from "./attachedContext.js";
import { splitAttachedFiles } from "./attachedFiles.js";
import { previewText } from "./markdown.js";

export { agentTitle, providerName, threadMessages } from "@zli-v2/client-runtime";

export type Tone = "neutral" | "blue" | "green" | "amber" | "red";
export type StatusView = { label: string; tone: Tone };

export function threadStatus(thread: Pick<ThreadProjection, "status">, openRequests: number): StatusView {
  if (openRequests > 0 || thread.status === "waiting") return { label: "Needs you", tone: "amber" };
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

export type ActivityBucket = "waiting" | "working" | "done";

export type ActivityCardRow = {
  agent: AgentRow;
  project: ProjectProjection;
  worktree: WorktreeProjection;
  bucket: ActivityBucket;
  preview: string;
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

export function agentRow(projection: RuntimeProjection, thread: ThreadProjection): AgentRow {
  const openRequests = (projection.requests ?? []).filter((request) => request.threadId === thread.threadId).length;
  return {
    thread,
    name: agentTitle(thread, projection.providers),
    status: threadStatus(thread, openRequests),
    openRequests,
    helpers: 0,
    providers: [thread.provider],
  };
}

/** Collect every unique provider associated with a chat (newest/active first, matching desktop's chatAgents). */
export function chatProviders(projection: RuntimeProjection, thread: ThreadProjection): string[] {
  const byId = new Map<string, ThreadProjection>(projection.threads.map((t) => [t.threadId, t]));
  const providers: string[] = [thread.provider];
  for (const other of projection.threads) {
    if (other.threadId === thread.threadId) continue;
    const sameSession = Boolean(thread.sessionId && other.sessionId === thread.sessionId);
    const joined = other.joins === thread.threadId;
    const hostedHelper = !other.forkOf && hostOf(byId, other) === thread.threadId;
    if (sameSession || joined || hostedHelper) {
      providers.push(other.provider);
    }
  }
  return [...new Set(providers)];
}

/** The chat one level up. An agent the person brought into a chat keeps its own row, since it answers only there. */
function parentOf(thread: ThreadProjection): string | undefined {
  return thread.joins ? undefined : (thread.forkOf ?? thread.startedBy);
}

/** The listed chat a thread belongs inside: the one whose agent started it, or the one a side chat was opened from. */
function hostOf(live: ReadonlyMap<string, ThreadProjection>, thread: ThreadProjection): string | undefined {
  let host: string | undefined;
  const seen = new Set<string>([thread.threadId]);
  let above = parentOf(thread);
  while (above && live.has(above) && !seen.has(above)) {
    host = above;
    seen.add(above);
    const next = live.get(above);
    above = next && parentOf(next);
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
 * they belong to, as long as that chat is listed.
 */
export function projectSections(projection: RuntimeProjection, options: ProjectSectionsOptions = {}): ProjectSection[] {
  const doneSet = new Set(options.doneThreadIds ?? []);
  const prStates = options.pullRequestStates;
  const live = new Map<string, ThreadProjection>(
    projection.threads.filter((thread) => thread.status !== "stopped").map((thread) => [thread.threadId, thread]),
  );
  const hosted = new Set<string>();
  const helpers = new Map<string, number>();
  for (const thread of live.values()) {
    const host = hostOf(live, thread);
    if (!host) continue;
    hosted.add(thread.threadId);
    if (!thread.forkOf) helpers.set(host, (helpers.get(host) ?? 0) + 1);
  }
  return workProjects(projection.projects)
    .map((project) => {
      let stoppedAgents = 0;
      const worktrees = projection.worktrees
        .filter((worktree) => worktree.projectId === project.projectId && worktree.status !== "cancelled")
        .map((worktree) => {
          const threads = projection.threads.filter((thread) => thread.worktreeId === worktree.worktreeId);
          stoppedAgents += threads.filter(
            (thread) => thread.status === "stopped" && latestThread(projection.threads, thread.threadId) === thread,
          ).length;
          const prState = prStates?.[worktree.worktreeId];
          const agents = threads
            .filter((thread) => live.has(thread.threadId) && !hosted.has(thread.threadId))
            .map((thread) => ({
              ...agentRow(projection, thread),
              helpers: helpers.get(thread.threadId) ?? 0,
              providers: chatProviders(projection, thread),
            }))
            .filter((agent) => !isAgentDone(agent, doneSet, prState))
            .sort((left, right) => statusOrder[left.status.tone] - statusOrder[right.status.tone]);
          const shells = projection.terminals.filter(
            (terminal) =>
              terminal.worktreeId === worktree.worktreeId &&
              terminal.kind !== "agent" &&
              (terminal.status === "running" || terminal.status === "starting"),
          );
          return { worktree, agents, shells };
        })
        .sort((left, right) => right.agents.length - left.agents.length);
      return { project, worktrees, stoppedAgents };
    })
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

/** A chat's messages across the agents it went through, with a line where it moved from one to the next. */
export function conversationMessages(
  projection: RuntimeProjection,
  thread: ThreadProjection,
): ThreadMessageProjection[] {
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
  if (row.openRequests > 0 || row.thread.status === "waiting" || row.thread.usageLimit) return "waiting";
  if (row.thread.status === "working" || row.thread.status === "starting") return "working";
  return "done";
}

function lastTimestampOf(projection: RuntimeProjection, thread: ThreadProjection): string | undefined {
  const messages = threadMessages(projection, thread.threadId);
  return messages[messages.length - 1]?.createdAt;
}

function activityPreview(
  projection: RuntimeProjection,
  thread: ThreadProjection,
  request: ThreadRequestProjection | undefined,
): string {
  if (request) return describeRequest(thread, request).body;
  if (thread.usageLimit && thread.status !== "working") return "Usage limit reached";
  if (thread.status === "failed" && thread.errorMessage) return thread.errorMessage;
  if (thread.status === "working") {
    const running = currentActivity(projection, thread);
    if (running) return running.command ?? running.title;
  }
  const messages = threadMessages(projection, thread.threadId);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message) continue;
    const raw =
      message.role === "user" ? splitAttachedContext(splitAttachedFiles(message.text).text).body : message.text;
    const clean = previewText(raw);
    if (clean) return message.role === "user" ? `You: ${clean}` : clean;
  }
  return thread.status === "starting" ? "Starting up…" : "Ready for a task";
}

const BUCKET_META: readonly { bucket: ActivityBucket; title: string; tone: Tone }[] = [
  { bucket: "waiting", title: "Waiting for you", tone: "amber" },
  { bucket: "working", title: "Working", tone: "blue" },
  { bucket: "done", title: "Done", tone: "green" },
];

/**
 * All top-level chats arranged as an activity feed: Waiting for you, Working, and Done at the bottom (finished
 * idle/failed chats plus stopped chats), newest activity first inside each group. Hosted sub-agents and side chats
 * stay inside their parent chat.
 */
export function activityGroups(projection: RuntimeProjection): ActivityGroup[] {
  const sections = projectSections(projection);
  const allById = new Map<string, ThreadProjection>(projection.threads.map((t) => [t.threadId, t]));
  const byBucket: Record<ActivityBucket, ActivityCardRow[]> = { waiting: [], working: [], done: [] };
  const seen = new Set<string>();
  for (const section of sections) {
    for (const entry of section.worktrees) {
      for (const agent of entry.agents) {
        seen.add(agent.thread.threadId);
        const request = (projection.requests ?? []).find((candidate) => candidate.threadId === agent.thread.threadId);
        const bucket = threadBucket(agent);
        byBucket[bucket].push({
          agent,
          project: section.project,
          worktree: entry.worktree,
          bucket,
          preview: activityPreview(projection, agent.thread, request),
          lastAt: lastTimestampOf(projection, agent.thread),
          request,
        });
      }
      // Include stopped top-level chats in Done at the bottom, matching desktop's Done section.
      for (const thread of projection.threads) {
        if (thread.worktreeId !== entry.worktree.worktreeId || thread.status !== "stopped") continue;
        if (seen.has(thread.threadId) || hostOf(allById, thread) !== undefined) continue;
        // Another agent took this chat over, so it goes on under that one.
        if (latestThread(projection.threads, thread.threadId) !== thread) continue;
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
          preview: activityPreview(projection, thread, undefined),
          lastAt: lastTimestampOf(projection, thread),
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

/** Running shells across all work projects, for the Recent view. */
export function runningShells(projection: RuntimeProjection): ShellRow[] {
  return projectSections(projection).flatMap((section) =>
    section.worktrees.flatMap((entry) =>
      entry.shells.map((shell) => ({ shell, project: section.project, worktree: entry.worktree })),
    ),
  );
}

export type PendingRequest = { request: ThreadRequestProjection; thread: ThreadProjection; name: string };

export function pendingRequests(projection: RuntimeProjection | undefined, threadId?: string): PendingRequest[] {
  if (!projection) return [];
  return (projection.requests ?? []).flatMap((request) => {
    if (threadId !== undefined && request.threadId !== threadId) return [];
    const thread = projection.threads.find((candidate) => candidate.threadId === request.threadId);
    return thread ? [{ request, thread, name: agentTitle(thread, projection.providers) }] : [];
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
