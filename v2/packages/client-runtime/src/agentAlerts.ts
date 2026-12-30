import {
  buddyTurns,
  compactedChats,
  type MobileProposal,
  messageGroups,
  type ProviderDiscovery,
  type RuntimeProjection,
  requestMessage,
  type ThreadMessageProjection,
  type ThreadProjection,
  type ThreadRequestProjection,
} from "@zli-v2/contracts";

import { conversationPage } from "./buddyConversations.js";
import { describeApproval, describeQuestions } from "./requestView.js";

/**
 * The phone's agent alerts. The phone shows them as local notifications while it is connected, and
 * the desktop sends the same ones as push notifications while it is not, so both read the same.
 */

export type AgentAlertKind = "approval" | "question" | "finished" | "failed" | "stopped";

export type AlertMachine = { id: string; name: string };

export type AgentAlert = {
  /** One notification per request, and one per agent for status changes, so a newer one replaces the older. */
  key: string;
  kind: AgentAlertKind;
  threadId: string;
  /** For a buddy, the page of its conversation: its id, or `group:` and a group's id. Its thread is hidden. */
  page?: string;
  /** The other machine the chat is on. Unset for the desktop's own chats. */
  machine?: AlertMachine;
  /** The agent's name, and the group's for something a buddy says there. */
  title: string;
  /** What happened, in a few words, shown beside the name. */
  state: string;
  body: string;
};

const BODY_LIMIT = 180;

export function providerName(provider: string, providers: readonly ProviderDiscovery[] | undefined): string {
  return providers?.find((entry) => entry.provider === provider)?.displayName ?? provider;
}

/** The name the person gave the agent, the title ZLI gave its chat, or its provider's name. */
export function agentTitle(
  thread: Pick<ThreadProjection, "name" | "chatTitle" | "provider">,
  providers: readonly ProviderDiscovery[] | undefined,
): string {
  return thread.name?.trim() || thread.chatTitle || providerName(thread.provider, providers);
}

/** Where a buddy's hidden chat shows, and who to name: the buddy, or the buddy and its group. */
export function buddyPlace(
  projection: RuntimeProjection,
  thread: ThreadProjection,
  /** What it asks. Without one, the place is that of the turn it is on. */
  request?: ThreadRequestProjection,
): { page: string; title: string } | undefined {
  // A removed buddy has no page, so its alert opens the chat itself.
  const buddy = projection.buddies?.find((entry) => entry.chatThreadId === thread.threadId && !entry.archived);
  if (!buddy) return undefined;
  const message = request ? requestMessage(projection, buddy, request) : buddyTurns(projection, buddy).at(-1)?.message;
  const groupId = messageGroups(projection)(message);
  const group = projection.buddyGroups?.find((entry) => entry.groupId === groupId);
  return {
    page: conversationPage(buddy.buddyId, groupId),
    title: group ? `${buddy.name} in ${group.name}` : buddy.name,
  };
}

export function threadMessages(projection: RuntimeProjection, threadId: string): ThreadMessageProjection[] {
  return (projection.messages ?? []).filter(
    (message) =>
      message.threadId === threadId && (message.text.trim() || message.attachments?.length || message.visual),
  );
}

export function requestAlertKey(requestId: string): string {
  return `request:${requestId}`;
}

export function threadAlertKey(threadId: string): string {
  return `thread:${threadId}`;
}

/** Approvals, questions, and failures play a sound; finished and stopped agents arrive quietly. */
export function isUrgentAlert(alert: Pick<AgentAlert, "kind">): boolean {
  return alert.kind === "approval" || alert.kind === "question" || alert.kind === "failed";
}

/** An alert about a chat on another machine: it says which one, and never replaces an alert from elsewhere. */
export function machineAlert(alert: AgentAlert, machine: AlertMachine): AgentAlert {
  // A body that is only the branch reads "On fix-login", and one "On" is enough.
  const body = alert.body.replace(/^On (?=\S+$)/u, "");
  return {
    ...alert,
    key: `machine:${machine.id}:${alert.key}`,
    machine: { id: machine.id, name: machine.name },
    body: `On ${machine.name} · ${body}`,
  };
}

function oneLine(text: string): string {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length > BODY_LIMIT ? `${line.slice(0, BODY_LIMIT - 1)}…` : line;
}

/** More than an alert holds, so a long reply is not read whole for its first words. */
const REPLY_SOURCE = 1_200;

/** A reply without its Markdown marks, which a notification would show as they are typed. */
export function plainReply(text: string): string {
  return text
    .slice(0, REPLY_SOURCE)
    .replace(/^\s*(?:```|~~~).*$/gmu, "")
    .replace(/^\s*\|?(?:\s*:?-{2,}:?\s*\|)+(?:\s*:?-{2,}:?\s*)?$/gmu, "")
    .replace(/^\s*(?:#{1,6}|>+|[-*+])\s+(?:\[[ xX]\]\s+)?/gmu, "")
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/gu, "$1")
    .replace(/(\*\*|~~)(?=\S)(.+?)(?<=\S)\1/gu, "$2")
    .replace(/(?<![\w*])\*(?=[^\s*])([^*\n]+?)(?<=[^\s*])\*(?![\w*])/gu, "$1")
    .replace(/`+([^`\n]+)`+/gu, "$1");
}

export function branchLine(projection: RuntimeProjection, thread: ThreadProjection): string {
  const branch = projection.worktrees.find((worktree) => worktree.worktreeId === thread.worktreeId)?.branch;
  return branch ? `On ${branch}` : "Open it to see what happened.";
}

export function lastReply(projection: RuntimeProjection, thread: ThreadProjection): string | undefined {
  const reply = threadMessages(projection, thread.threadId)
    .filter((message) => message.role === "assistant" && message.text.trim())
    .at(-1);
  return reply ? oneLine(plainReply(reply.text)) || undefined : undefined;
}

/** What an agent asks for, as a short state and one line, for notifications, the live status, and Home. */
export function describeRequest(
  thread: Pick<ThreadProjection, "provider">,
  request: ThreadRequestProjection,
): { kind: "approval" | "question"; state: string; body: string } {
  if (request.kind === "approval") {
    const view = describeApproval(thread.provider, request.payload);
    const field = view.fields[0];
    return {
      kind: "approval",
      state: "Asks to continue",
      body: oneLine(field ? `${view.title}: ${field.value}` : view.title),
    };
  }
  const questions = describeQuestions(request.payload);
  const first = questions[0]?.question ?? "The agent needs an answer";
  return {
    kind: "question",
    state: "Has a question",
    body: oneLine(questions.length > 1 ? `${first} (${questions.length} questions)` : first),
  };
}

function requestAlert(
  projection: RuntimeProjection,
  thread: ThreadProjection,
  request: ThreadRequestProjection,
): AgentAlert {
  return {
    key: requestAlertKey(request.requestId),
    threadId: thread.threadId,
    title: agentTitle(thread, projection.providers),
    ...buddyPlace(projection, thread, request),
    ...describeRequest(thread, request),
  };
}

function statusAlert(
  projection: RuntimeProjection,
  before: ThreadProjection,
  thread: ThreadProjection,
): AgentAlert | undefined {
  if (before.status === thread.status) return undefined;
  const place = buddyPlace(projection, thread);
  const base = {
    // One per conversation, so a buddy's news in a group does not replace its news in its own chat.
    key: threadAlertKey(place ? `${thread.threadId}:${place.page}` : thread.threadId),
    threadId: thread.threadId,
    title: agentTitle(thread, projection.providers),
    ...place,
  };
  if (thread.status === "failed") {
    return {
      ...base,
      kind: "failed",
      state: "Failed",
      body: thread.errorMessage ? oneLine(thread.errorMessage) : branchLine(projection, thread),
    };
  }
  if (thread.status === "stopped" && before.status !== "failed") {
    return { ...base, kind: "stopped", state: "Stopped", body: branchLine(projection, thread) };
  }
  const asking = (projection.requests ?? []).some((request) => request.threadId === thread.threadId);
  if (before.status === "working" && thread.status === "idle" && !asking) {
    return {
      ...base,
      kind: "finished",
      state: "Finished",
      body: lastReply(projection, thread) ?? branchLine(projection, thread),
    };
  }
  return undefined;
}

/**
 * What changed between two projections that the person would want to hear about. Without a previous
 * projection there is nothing to compare, so the first one after launch only sets the baseline.
 */
export function agentAlerts(previous: RuntimeProjection | undefined, next: RuntimeProjection): AgentAlert[] {
  if (!previous) return [];
  const alerts: AgentAlert[] = [];
  const known = new Set((previous.requests ?? []).map((request) => request.requestId));
  for (const request of next.requests ?? []) {
    if (known.has(request.requestId)) continue;
    const thread = next.threads.find((candidate) => candidate.threadId === request.threadId);
    if (thread) alerts.push(requestAlert(next, thread, request));
  }
  const changed = next.threads.some(
    (thread) => previous.threads.find((entry) => entry.threadId === thread.threadId)?.status !== thread.status,
  );
  // Compacting is housekeeping, often while the person is away, so its end is not news. An agent that failed is.
  const compacted = changed ? compactedChats(next.messages) : undefined;
  for (const thread of next.threads) {
    const before = previous.threads.find((candidate) => candidate.threadId === thread.threadId);
    const alert = before ? statusAlert(next, before, thread) : undefined;
    if (!alert || (alert.kind === "finished" && compacted?.has(thread.threadId))) continue;
    alerts.push(alert);
  }
  return [...alerts, ...followAlerts(previous, next)];
}

/** Reports are quiet, since the chats raise their own alerts. Only what the person asked to be told about rings. */
function followAlerts(previous: RuntimeProjection, next: RuntimeProjection): AgentAlert[] {
  const known = new Set((previous.buddyMessages ?? []).map((message) => message.messageId));
  return (next.buddyMessages ?? []).flatMap((message) =>
    message.report && !known.has(message.messageId)
      ? message.report.items
          .filter((item) => item.kind === "follow")
          .map((item) => ({
            key: `follow:${item.itemId}`,
            kind: "finished" as const,
            threadId: item.threadId,
            page: conversationPage(message.buddyId, undefined),
            title: next.buddies?.find((buddy) => buddy.buddyId === message.buddyId)?.name ?? "Buddy",
            state: "Finished",
            body: oneLine(`${item.title} ${item.text}`),
          }))
      : [],
  );
}

export function proposalAlertKey(proposalId: string): string {
  return `proposal:${proposalId}`;
}

/**
 * Commands and file changes agents newly ask for. A tap opens a chat in the worktree it is for, where the card is. The
 * agent's own words are left out: its title can hold the command, which a notification could cut off or show to others.
 */
export function proposalAlerts(
  previous: readonly MobileProposal[],
  next: readonly MobileProposal[],
  projection: RuntimeProjection,
): AgentAlert[] {
  const known = new Set(previous.map((proposal) => proposal.proposalId));
  return next.flatMap((proposal) => {
    if (proposal.source !== "agent" || proposal.state !== "pending" || known.has(proposal.proposalId)) return [];
    const chats = projection.threads.filter((thread) => thread.worktreeId === proposal.worktreeId);
    const thread = chats.findLast((chat) => chat.status === "working") ?? chats.at(-1);
    if (!thread) return [];
    return [
      {
        key: proposalAlertKey(proposal.proposalId),
        kind: "approval" as const,
        threadId: thread.threadId,
        title: agentTitle(thread, projection.providers),
        ...buddyPlace(projection, thread),
        state: proposal.action.kind === "command" ? "Asks to run a command" : "Asks to change a file",
        body: "Open ZLI to see it and answer.",
      },
    ];
  });
}

/** Requests answered since the previous projection, on this phone or elsewhere, so their alerts can go. */
export function answeredAlertKeys(previous: RuntimeProjection | undefined, next: RuntimeProjection): string[] {
  if (!previous) return [];
  const open = new Set((next.requests ?? []).map((request) => request.requestId));
  return (previous.requests ?? [])
    .filter((request) => !open.has(request.requestId))
    .map((request) => requestAlertKey(request.requestId));
}
