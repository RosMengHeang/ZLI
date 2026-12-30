import { buddyPageSession, buddyTurns, conversationPage, messageGroups, requestMessage } from "@zli-v2/client-runtime";
import {
  type BuddyMessage,
  type BuddyProjection,
  compactedChats,
  isZliCard,
  type RuntimeProjection,
  type TerminalProjection,
  type ThreadProjection,
  type ThreadRequestProjection,
} from "@zli-v2/contracts";

export type AgentAlertKind = "finished" | "approval" | "user-input" | "failed";

export type AgentAlert = {
  /** One key per transition, so a repeated projection never raises the same notification twice. */
  key: string;
  kind: AgentAlertKind;
  /** What the renderer opens when the notification is clicked: a session, or a page of Buddies (buddyPageSession). */
  sessionId: string;
  title: string;
  body: string;
};

export type AlertProjection = Pick<RuntimeProjection, "threads" | "terminals" | "worktrees"> &
  Partial<
    Pick<
      RuntimeProjection,
      | "requests"
      | "messages"
      | "providers"
      | "activities"
      | "queuedMessages"
      | "buddies"
      | "buddyMessages"
      | "buddyGroups"
    >
  >;

/** The parts of a projection that decide alerts, kept between updates. */
export type AlertState = {
  threads: ReadonlyMap<string, ThreadProjection["status"]>;
  agentTerminals: ReadonlyMap<string, TerminalProjection["status"]>;
  requests: ReadonlySet<string>;
  /** Report lines the person asked for with "tell me when". */
  follows: ReadonlySet<string>;
};

const MAX_BODY = 180;

export function alertState(projection: AlertProjection): AlertState {
  const threads = new Map<string, ThreadProjection["status"]>();
  for (const thread of projection.threads) threads.set(thread.threadId, thread.status);
  const agentTerminals = new Map<string, TerminalProjection["status"]>();
  for (const terminal of projection.terminals) {
    if (terminal.kind === "agent") agentTerminals.set(terminal.terminalId, terminal.status);
  }
  return {
    threads,
    agentTerminals,
    requests: new Set(openRequests(projection).map((request) => request.requestId)),
    follows: new Set(followLines(projection).map(({ item }) => item.itemId)),
  };
}

/** What the person asked to be told about. Every other report line is quiet, since the chats alert for themselves. */
function followLines(projection: AlertProjection) {
  return (projection.buddyMessages ?? []).flatMap(({ buddyId, report }) =>
    (report?.items ?? []).filter((item) => item.kind === "follow").map((item) => ({ buddyId, item })),
  );
}

/**
 * The requests that wait on the person. In a buddy's chat or job, ZLI answers some itself the moment they come, such
 * as the buddy's own browser. The chat is waiting only when one was left for the person.
 */
function openRequests(projection: AlertProjection): ThreadRequestProjection[] {
  const requests = projection.requests ?? [];
  if (requests.length === 0) return [];
  const answersItself = new Set<string>(
    projection.threads.flatMap((thread) => (thread.unattended && thread.status !== "waiting" ? [thread.threadId] : [])),
  );
  return requests.filter((request) => isZliCard(request.requestId) || !answersItself.has(request.threadId));
}

/** Where a buddy's hidden chat shows: the page of Buddies its message came from, and the group's name if it is one. */
function buddyPlace(
  projection: AlertProjection,
  thread: ThreadProjection,
  messageOf: (buddy: BuddyProjection) => BuddyMessage | undefined,
): { sessionId: string; group: string | undefined; asked: string | undefined } | undefined {
  // A removed buddy has no page, so its alert opens the chat itself.
  const buddy = projection.buddies?.find((entry) => entry.chatThreadId === thread.threadId && !entry.archived);
  if (!buddy) return undefined;
  const message = messageOf(buddy);
  const groupId = messageGroups(projection)(message);
  return {
    sessionId: buddyPageSession(conversationPage(buddy.buddyId, groupId)),
    group: projection.buddyGroups?.find((entry) => entry.groupId === groupId)?.name,
    asked: message?.text.trim().split(/\r?\n/u)[0],
  };
}

/**
 * The transitions between two projections that a person would want to hear about: a chat turn
 * that finished (working to idle), a new approval or input request, and an agent that failed.
 * Threads and terminals that were not in `previous` never alert, so the first projection after
 * startup is silent.
 */
export function detectAgentAlerts(previous: AlertState, projection: AlertProjection): AgentAlert[] {
  const alerts: AgentAlert[] = [];
  const threadsById = new Map(projection.threads.map((thread) => [thread.threadId as string, thread]));
  // Compacting is housekeeping, often while the person is away, so its end is not news. An agent that failed is.
  let compacted: ReturnType<typeof compactedChats> | undefined;
  for (const thread of projection.threads) {
    const before = previous.threads.get(thread.threadId);
    if (before === undefined || before === thread.status) continue;
    const name = thread.name ?? agentName(thread.provider, projection.providers);
    const place = buddyPlace(projection, thread, (buddy) => buddyTurns(projection, buddy).at(-1)?.message);
    const sessionId = place?.sessionId ?? thread.sessionId ?? thread.threadId;
    const branch = place ? place.group : branchOf(projection, thread.worktreeId);
    if (before === "working" && thread.status === "idle") {
      compacted ??= compactedChats(projection.messages);
      if (compacted.has(thread.threadId)) continue;
      alerts.push({
        key: `thread:${thread.threadId}:finished:${thread.activeTurnId ?? thread.updatedAt ?? ""}`,
        kind: "finished",
        sessionId,
        title: `${name} finished`,
        body: context(place ? place.asked : firstUserLine(projection, thread.threadId), branch),
      });
    } else if (thread.status === "failed") {
      alerts.push({
        key: `thread:${thread.threadId}:failed:${thread.updatedAt ?? ""}`,
        kind: "failed",
        sessionId,
        title: `${name} stopped with an error`,
        body: clip(thread.errorMessage) || context(branch),
      });
    }
  }
  for (const request of openRequests(projection)) {
    if (previous.requests.has(request.requestId)) continue;
    const thread = threadsById.get(request.threadId);
    if (!thread) continue;
    const name = thread.name ?? agentName(thread.provider, projection.providers);
    const place = buddyPlace(projection, thread, (buddy) => requestMessage(projection, buddy, request));
    alerts.push({
      key: `request:${request.requestId}`,
      kind: request.kind,
      sessionId: place?.sessionId ?? thread.sessionId ?? thread.threadId,
      title: request.kind === "approval" ? `${name} needs approval` : `${name} needs input`,
      body: context(requestSummary(request.payload), place ? place.group : branchOf(projection, thread.worktreeId)),
    });
  }
  for (const { buddyId, item } of followLines(projection)) {
    if (previous.follows.has(item.itemId)) continue;
    alerts.push({
      key: `follow:${item.itemId}`,
      kind: "finished",
      sessionId: buddyPageSession(conversationPage(buddyId, undefined)),
      title: projection.buddies?.find((buddy) => buddy.buddyId === buddyId)?.name ?? "Buddy",
      body: clip(`${item.title} ${item.text}`),
    });
  }
  for (const terminal of projection.terminals) {
    if (terminal.kind !== "agent") continue;
    const before = previous.agentTerminals.get(terminal.terminalId);
    if (before === undefined || before === "failed" || terminal.status !== "failed") continue;
    alerts.push({
      key: `terminal:${terminal.terminalId}:failed`,
      kind: "failed",
      sessionId: terminal.sessionId ?? terminal.terminalId,
      title: `${terminal.name ?? (terminal.title || "Agent")} stopped with an error`,
      body: clip(terminal.errorMessage) || context(branchOf(projection, terminal.worktreeId)),
    });
  }
  return alerts;
}

/** Agents with at least one open approval or input request. */
export function waitingAgentCount(projection: AlertProjection): number {
  const requests = openRequests(projection);
  if (requests.length === 0) return 0;
  const threads = new Set(projection.threads.map((thread) => thread.threadId as string));
  const waiting = new Set<string>();
  for (const request of requests) if (threads.has(request.threadId)) waiting.add(request.threadId);
  return waiting.size;
}

/** Names used before provider discovery has reported, matching the renderer's fallbacks. */
const FALLBACK_NAMES: Record<string, string> = {
  codex: "Codex",
  "claude-code": "Claude Code",
  "cursor-agent": "Grok Build",
  droid: "Droid",
  opencode: "OpenCode",
  gemini: "Gemini",
  copilot: "GitHub Copilot",
  kimi: "Kimi Code",
  qwen: "Qwen Code",
  goose: "Goose",
  grok: "Grok",
  devin: "Devin",
  antigravity: "Antigravity",
  vibe: "Mistral Vibe",
};

function agentName(provider: string, providers: AlertProjection["providers"]): string {
  return providers?.find((entry) => entry.provider === provider)?.displayName ?? FALLBACK_NAMES[provider] ?? provider;
}

function branchOf(projection: AlertProjection, worktreeId: string): string | undefined {
  return projection.worktrees.find((worktree) => worktree.worktreeId === worktreeId)?.branch;
}

function firstUserLine(projection: AlertProjection, threadId: string): string | undefined {
  const message = projection.messages?.find(
    (candidate) => candidate.threadId === threadId && candidate.role === "user" && candidate.text.trim(),
  );
  return message?.text.trim().split(/\r?\n/u)[0];
}

function requestSummary(payload: Record<string, unknown>): string | undefined {
  for (const key of ["command", "title", "question", "message"]) {
    const value = payload[key];
    if (typeof value === "string" && value.trim()) return value.trim().split(/\r?\n/u)[0];
  }
  return undefined;
}

function context(...parts: (string | undefined)[]): string {
  return clip(parts.filter((part): part is string => Boolean(part)).join(" · "));
}

function clip(value: string | undefined): string {
  if (!value) return "";
  const text = value.trim();
  return text.length > MAX_BODY ? `${text.slice(0, MAX_BODY - 1)}…` : text;
}
