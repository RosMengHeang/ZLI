import { type ApprovalView, describeApproval, type RequestChoice } from "@zli-v2/client-runtime";
import type { RuntimeProjection, ThreadProjection, ThreadRequestProjection } from "@zli-v2/contracts";

import { branchLine, describeRequest, lastReply } from "./alerts.js";
import { agentTitle } from "./views.js";

/**
 * A button on the lock screen, in the Dynamic Island, or on the Android notification. The system hands
 * `target` back when it is pressed, possibly much later, so `liveCommand` checks it against the newest
 * projection before anything is sent. The target of "open" is the agent's link instead.
 */
export type LiveAction = { target: string; label: string; kind: "approve" | "reject" | "stop" | "open" };

/** The one agent the live status features, and how many others are busy. */
export type LiveStatus = {
  threadId: string;
  needsYou: boolean;
  agent: string;
  /** What the agent is doing or asks for, in a few words, shown beside its name. */
  state: string;
  detail: string;
  /** A word or two for the compact Dynamic Island and the Android status bar chip. */
  badge: string;
  /** The other agents that need you or are working, or nothing when the featured one is alone. */
  others: string | undefined;
  /** Agents that need you or are working, the featured one included. */
  count: number;
  actions: LiveAction[];
};

/** Where the live status shows outside the app. Each platform has its own; see `src/liveDisplay*.ts`. */
export type LiveDisplay = {
  /**
   * Shows the status or replaces the one shown. `background` means the app is off screen, where iOS
   * stops it soon, so the status should look out of date once that happens.
   */
  show(status: LiveStatus, options: { background: boolean }): Promise<void>;
  hide(): Promise<void>;
  /** Calls `listener` with the `target` of a pressed button. */
  onAction(listener: (target: string) => void): { remove(): void };
  /** Whether showing the status keeps the app running, so the connection can stay open in the background. */
  readonly keepsAppRunning: boolean;
  /**
   * How much of `detail` always shows in full, on the narrowest screen and at the largest text size, in the units
   * of `textRoom`. A request that needs more cannot be approved there.
   */
  readonly room: number;
};

const busyStatuses = new Set<ThreadProjection["status"]>(["starting", "working"]);

function newestFirst(left: ThreadProjection, right: ThreadProjection): number {
  return (right.updatedAt ?? "").localeCompare(left.updatedAt ?? "");
}

/** Letters that take about two places in a proportional font, and everything outside plain ASCII. */
const WIDE = /[A-Z@%&mw]|[^ -~]/gu;

function textRoom(text: string): number {
  return text.replace(WIDE, "$&$&").length;
}

/**
 * All a request asks for, on one line, or nothing when a line cannot hold it as it is: with a line break in it, or
 * when the agent did not say what it would do.
 */
function wholeRequest(view: ApprovalView): string | undefined {
  if (!view.fields.some((field) => field.mono)) return undefined;
  const parts = view.fields.map((field) => (field.label === "Command" ? field.value : `${field.label} ${field.value}`));
  const text = `${view.title}: ${parts.join(" · ")}`;
  return /[^\S ]/u.test(text) ? undefined : text;
}

/**
 * The answers offered outside the app, and the text they answer. Approving takes having seen all of the request, so
 * it is offered only when `room` holds every word; saying no is always safe. Choices that last are left to the app.
 */
function liveAnswer(
  thread: ThreadProjection,
  request: ThreadRequestProjection,
  room: number,
): { shown: string | undefined; choices: RequestChoice[] } {
  const view = describeApproval(thread.provider, request.payload);
  const allow = view.choices.find((choice) => choice.allows && !choice.wider);
  const refuse =
    view.choices.find((choice) => !choice.allows && !choice.wider) ??
    view.choices.find((choice) => choice.tone === "danger");
  const whole = wholeRequest(view);
  const shown = allow && whole !== undefined && textRoom(whole) <= room ? whole : undefined;
  return {
    shown,
    choices: [shown === undefined ? undefined : allow, refuse].filter((choice) => choice !== undefined),
  };
}

function respondTarget(request: ThreadRequestProjection, choice: RequestChoice): string {
  return `respond/${encodeURIComponent(request.requestId)}/${encodeURIComponent(choice.key)}`;
}

function stopAction(thread: ThreadProjection): LiveAction {
  return { target: `stop/${encodeURIComponent(thread.threadId)}`, label: "Stop", kind: "stop" };
}

/**
 * What the lock screen, the Dynamic Island, and the Android notification show while an agent is busy:
 * one quiet status for the active agent (needs-you first, approvals before questions, else a single
 * "Working" status without per-step command updates or 1-second timers). `room` is the display's; without it
 * nothing can be approved.
 */
export function liveStatus(projection: RuntimeProjection | undefined, room = 0): LiveStatus | undefined {
  if (!projection) return undefined;
  const requests = projection.requests ?? [];
  const asking = new Set(requests.map((request) => request.threadId));
  const live = projection.threads.filter((thread) => thread.status !== "stopped" && thread.status !== "failed");
  const needYou = live.filter((thread) => asking.has(thread.threadId) || thread.status === "waiting");
  const working = live.filter((thread) => !needYou.includes(thread) && busyStatuses.has(thread.status));

  const byThread = (request: ThreadRequestProjection) => needYou.find((thread) => thread.threadId === request.threadId);
  const request =
    requests.find((candidate) => candidate.kind === "approval" && byThread(candidate)) ??
    requests.find((candidate) => byThread(candidate));
  const asked = request ? byThread(request) : undefined;
  if (request && asked) {
    const agent = agentTitle(asked, projection.providers);
    const described = describeRequest(asked, request);
    const answer = described.kind === "approval" ? liveAnswer(asked, request, room) : undefined;
    const actions = answer?.choices.map<LiveAction>((choice) => ({
      target: respondTarget(request, choice),
      label: choice.label,
      kind: choice.allows ? "approve" : "reject",
    })) ?? [stopAction(asked)];
    if (answer && answer.shown === undefined)
      actions.push({ target: agentLink(asked.threadId), label: "Open", kind: "open" });
    return {
      threadId: asked.threadId,
      needsYou: true,
      agent,
      state: described.state,
      detail: answer ? (answer.shown ?? `Open to review. ${described.body}`) : described.body,
      badge: "Needs you",
      others: undefined,
      count: 1,
      actions,
    };
  }

  const waiting = needYou[0];
  if (waiting) {
    const agent = agentTitle(waiting, projection.providers);
    return {
      threadId: waiting.threadId,
      needsYou: true,
      agent,
      state: "Needs you",
      detail: lastReply(projection, waiting) ?? branchLine(projection, waiting),
      badge: "Needs you",
      others: undefined,
      count: 1,
      actions: [stopAction(waiting)],
    };
  }

  const busy = [...working].sort(newestFirst)[0];
  if (!busy) return undefined;
  const agent = agentTitle(busy, projection.providers);
  return {
    threadId: busy.threadId,
    needsYou: false,
    agent,
    state: "Working",
    detail: "Working",
    badge: "Working",
    others: undefined,
    count: 1,
    actions: [stopAction(busy)],
  };
}

/**
 * The command a pressed live status button stands for, if what it answers is still open. A button can be older than
 * this version of the app, so an answer the status would not offer now is not sent.
 */
export function liveCommand(
  projection: RuntimeProjection | undefined,
  target: string,
  room = 0,
): (Record<string, unknown> & { type: string }) | undefined {
  if (!projection) return undefined;
  const [verb, ...rest] = target.split("/");
  const parts = rest.map((part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return undefined;
    }
  });
  if (verb === "stop" && parts.length === 1) {
    const thread = projection.threads.find((candidate) => candidate.threadId === parts[0]);
    if (!thread || thread.status === "stopped" || thread.status === "failed") return undefined;
    return { type: "thread.stop", threadId: thread.threadId };
  }
  if (verb === "respond" && parts.length === 2) {
    const request = (projection.requests ?? []).find((candidate) => candidate.requestId === parts[0]);
    const thread = projection.threads.find((candidate) => candidate.threadId === request?.threadId);
    if (!request || !thread || request.kind !== "approval") return undefined;
    const choice = liveAnswer(thread, request, room).choices.find((candidate) => candidate.key === parts[1]);
    if (!choice) return undefined;
    return {
      type: "thread.respond",
      threadId: thread.threadId,
      requestId: request.requestId,
      decision: choice.decision,
    };
  }
  return undefined;
}

const AGENT_LINK = "zli-remote://agent/";

/** The link a tap on the live status opens, back to the featured agent. */
export function agentLink(threadId: string): string {
  return `${AGENT_LINK}${encodeURIComponent(threadId)}`;
}

export function agentFromLink(url: string | null | undefined): string | undefined {
  if (!url?.startsWith(AGENT_LINK)) return undefined;
  const id = url.slice(AGENT_LINK.length).split(/[/?#]/u)[0];
  if (!id) return undefined;
  try {
    return decodeURIComponent(id);
  } catch {
    return undefined;
  }
}
