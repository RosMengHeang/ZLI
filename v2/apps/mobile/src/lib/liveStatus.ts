import { type ApprovalView, buddyPlace, describeApproval, type RequestChoice } from "@zli-v2/client-runtime";
import type { RuntimeProjection, ThreadProjection, ThreadRequestProjection } from "@zli-v2/contracts";

import { branchLine, describeRequest, lastReply } from "./alerts.js";
import { chatName } from "./chatName.js";
import { isHelper } from "./subAgents.js";
import { chatRoots } from "./views.js";

/**
 * A button on the lock screen, in the Dynamic Island, or on the Android notification. The system hands
 * `target` back when it is pressed, possibly much later, so `liveCommand` checks it against the newest
 * projection before anything is sent. The target of "open" is the agent's link instead.
 */
export type LiveAction = { target: string; label: string; kind: "approve" | "reject" | "stop" | "open" };

/** What the live status shows: the agent that needs you, the only one at work, or a list when several work. */
export type LiveStatus = {
  /** The agent it is about. In a list, the one that leads it. */
  threadId: string;
  /** For a buddy, the page of its conversation, since its own thread is hidden. */
  page?: string;
  needsYou: boolean;
  /** The title: the agent's name, or how many work. */
  agent: string;
  /** What the agent asks for, in a few words, shown beside its name. Empty when the title or detail says it. */
  state: string;
  detail: string;
  /** A word or two for the compact Dynamic Island and the Android status bar chip. */
  badge: string;
  /** Under the detail: the rest of the list, a name per line, or how many others are busy while one needs you. */
  others: string | undefined;
  /** Agents that need you or are working, the featured one included. */
  count: number;
  /** What a tap opens: the agent, or the chats when several work. */
  url: string;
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

/** Letters that take about two places in a proportional font. The dot between parts is not ASCII and counts so too. */
const WIDE = /[A-Z@%&mw]|[^ -~]/gu;

function textRoom(text: string): number {
  return text.replace(WIDE, "$&$&").length;
}

/**
 * All a request asks for, on one line, or nothing when the status cannot be trusted to show it as it is. Anything but
 * plain ASCII can be wider than counted, reorder the text or break the line. A request that does not say what it would
 * do has nothing to show, and one for a folder lasts for the whole session, which takes the full card.
 */
function wholeRequest(view: ApprovalView, payload: Record<string, unknown>): string | undefined {
  if (view.silent || payload.grantRoot) return undefined;
  // Only ZLI's own "Run a command" says what a command is; a tool's or an app's input of that name keeps its label.
  const labelled = view.title.startsWith("Use ") || payload.kind === "app-action";
  const parts = view.fields.map(({ label, value }) => (label === "Command" && !labelled ? value : `${label} ${value}`));
  if ([view.title, ...parts].some((part) => /[^ -~]/u.test(part))) return undefined;
  return parts.length > 0 ? `${view.title}: ${parts.join(" · ")}` : undefined;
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
  const whole = wholeRequest(view, request.payload);
  const shown = allow && whole !== undefined && textRoom(whole) <= room ? whole : undefined;
  return {
    shown,
    choices: [shown === undefined ? undefined : allow, refuse].filter((choice) => choice !== undefined),
  };
}

/** Fixed words, since an agent writes its own labels and one could say the opposite of what it does. */
function answerAction(request: ThreadRequestProjection, choice: RequestChoice, shown: string | undefined): LiveAction {
  // The thread and, to approve, the text the person read: the request may have changed by the time of the press.
  const parts = [request.threadId, request.requestId, choice.key, ...(choice.allows ? [shown ?? ""] : [])];
  return {
    target: `respond/${parts.map(encodeURIComponent).join("/")}`,
    label: choice.allows ? "Approve" : choice.tone === "danger" ? "Reject and stop" : "Reject",
    kind: choice.allows ? "approve" : "reject",
  };
}

/** Names a list shows before the rest become a number. Four lines are what an iPhone's lock screen has room for. */
const LISTED = 4;
/** Longer names would wrap, and a list that wraps no longer reads as one name per line. */
const NAME_LENGTH = 40;

function shortName(name: string): string {
  return name.length > NAME_LENGTH ? `${name.slice(0, NAME_LENGTH - 1).trimEnd()}…` : name;
}

/** The first name, and the rest under it. */
function nameList(names: readonly string[]): { first: string; rest: string } {
  const listed = names.length > LISTED ? names.slice(0, LISTED - 1) : names;
  const [first = "", ...rest] = listed.map(shortName);
  const more = names.length - listed.length;
  return { first, rest: [...rest, ...(more > 0 ? [`and ${more} more`] : [])].join("\n") };
}

/** Who else is busy while one agent needs you. */
function othersLine(waiting: number, working: number): string | undefined {
  const parts = [
    ...(waiting > 0 ? [`${waiting} more ${waiting === 1 ? "needs" : "need"} you`] : []),
    ...(working > 0 ? [`${working} working`] : []),
  ];
  return parts.length > 0 ? parts.join(", ") : undefined;
}

function stopAction(thread: ThreadProjection): LiveAction {
  return { target: `stop/${encodeURIComponent(thread.threadId)}`, label: "Stop", kind: "stop" };
}

/**
 * What the lock screen, the Dynamic Island, and the Android notification show while an agent is busy:
 * the agent that needs you first (approvals before questions), else the one at work, or a list when several work.
 * It stays quiet, with no per-step updates or ticking timers. `room` is the display's; without it nothing can be
 * approved. `featured` is the agent shown until now: it stays while it works and nobody needs you, so its Stop button
 * never turns into another agent's, and the list keeps its order.
 */
export function liveStatus(
  projection: RuntimeProjection | undefined,
  room = 0,
  featured?: string,
): LiveStatus | undefined {
  if (!projection) return undefined;
  const requests = projection.requests ?? [];
  const asking = new Set(requests.map((request) => request.threadId));
  const live = projection.threads.filter((thread) => thread.status !== "stopped" && thread.status !== "failed");
  const needYou = live.filter((thread) => asking.has(thread.threadId) || thread.status === "waiting");
  const busyThreads = live.filter((thread) => !needYou.includes(thread) && busyStatuses.has(thread.status));
  // A helper works for its chat, so it counts by itself only once that chat is done, as on Home.
  const rootOf = chatRoots(projection);
  const insideOneOf = (thread: ThreadProjection, chats: readonly ThreadProjection[]) => {
    const root = isHelper(thread) ? rootOf(thread) : thread;
    return root !== thread && chats.includes(root);
  };
  const working = busyThreads.filter((thread) => !insideOneOf(thread, [...needYou, ...busyThreads]));
  const waitingCount = needYou.filter((thread) => !insideOneOf(thread, needYou)).length;
  const asks = {
    badge: waitingCount > 1 ? `${waitingCount} need you` : "Needs you",
    others: othersLine(waitingCount - 1, working.length),
    count: waitingCount + working.length,
  };

  const byThread = (request: ThreadRequestProjection) => needYou.find((thread) => thread.threadId === request.threadId);
  const request =
    requests.find((candidate) => candidate.kind === "approval" && byThread(candidate)) ??
    requests.find((candidate) => byThread(candidate));
  const asked = request ? byThread(request) : undefined;
  if (request && asked) {
    const place = buddyPlace(projection, asked, request);
    const agent = place?.title ?? chatName(projection, asked);
    const described = describeRequest(asked, request);
    const answer = described.kind === "approval" ? liveAnswer(asked, request, room) : undefined;
    const actions = answer?.choices.map((choice) => answerAction(request, choice, answer.shown)) ?? [stopAction(asked)];
    if (answer && answer.shown === undefined)
      actions.push({
        target: agentLink({ threadId: asked.threadId, ...(place ? { page: place.page } : {}) }),
        label: "Open",
        kind: "open",
      });
    return {
      threadId: asked.threadId,
      ...(place ? { page: place.page } : {}),
      needsYou: true,
      agent,
      state: described.state,
      detail: answer ? (answer.shown ?? `Open to review. ${described.body}`) : described.body,
      ...asks,
      url: agentLink({ threadId: asked.threadId, page: place?.page }),
      actions,
    };
  }

  const waiting = needYou[0];
  if (waiting) {
    const place = buddyPlace(projection, waiting);
    const agent = place?.title ?? chatName(projection, waiting);
    return {
      threadId: waiting.threadId,
      ...(place ? { page: place.page } : {}),
      needsYou: true,
      agent,
      state: "Needs you",
      detail: lastReply(projection, waiting) ?? branchLine(projection, waiting),
      ...asks,
      url: agentLink({ threadId: waiting.threadId, page: place?.page }),
      actions: [stopAction(waiting)],
    };
  }

  const busy = working.find((thread) => thread.threadId === featured) ?? [...working].sort(newestFirst)[0];
  if (!busy) return undefined;
  const place = buddyPlace(projection, busy);
  const agent = place?.title ?? chatName(projection, busy);
  if (working.length > 1) {
    const rest = working.filter((thread) => thread !== busy);
    const { first, rest: others } = nameList([
      agent,
      ...rest.map((thread) => buddyPlace(projection, thread)?.title ?? chatName(projection, thread)),
    ]);
    return {
      threadId: busy.threadId,
      needsYou: false,
      agent: `${working.length} agents working`,
      state: "",
      detail: first,
      badge: `${working.length} working`,
      others,
      count: working.length,
      url: CHATS_LINK,
      // Stop would not say which one it stops, so it waits for a tap and the agent's own page.
      actions: [],
    };
  }
  const branch = projection.worktrees.find((worktree) => worktree.worktreeId === busy.worktreeId)?.branch;
  return {
    threadId: busy.threadId,
    ...(place ? { page: place.page } : {}),
    needsYou: false,
    agent,
    state: "",
    detail: branch ? `Working on ${branch}` : "Working",
    badge: "Working",
    others: undefined,
    count: 1,
    url: agentLink({ threadId: busy.threadId, page: place?.page }),
    actions: [stopAction(busy)],
  };
}

/** The agent a pressed button is about, or nothing for a target the live status did not make. */
export function liveThread(target: string): string | undefined {
  const [verb, thread] = target.split("/");
  if (!thread || (verb !== "stop" && verb !== "respond")) return undefined;
  try {
    return decodeURIComponent(thread);
  } catch {
    return undefined;
  }
}

/**
 * The command a pressed live status button stands for, if what it answers is still open. A button can be older than
 * the request, or than this version of the app, so nothing is sent unless the status would offer the same answer to
 * the same agent now, and an approval only for the very text the person read.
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
  if (verb === "respond" && parts.length >= 3) {
    const [threadId, requestId, key, read] = parts;
    const request = (projection.requests ?? []).find(
      (candidate) => candidate.requestId === requestId && candidate.threadId === threadId,
    );
    const thread = projection.threads.find((candidate) => candidate.threadId === threadId);
    if (!request || !thread || request.kind !== "approval") return undefined;
    const { shown, choices } = liveAnswer(thread, request, room);
    const choice = choices.find((candidate) => candidate.key === key);
    if (choice?.allows && read !== shown) return undefined;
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
/** What a tap on a list of working agents opens. */
export const CHATS_LINK = "zli-remote://chats";

/** What a tap outside the app opens: an agent, here or on another machine, or for a buddy the page of its conversation. */
export type Target = {
  threadId: string;
  page?: string | undefined;
  machine?: { id: string; name: string } | undefined;
};

/** What a tapped notification is about, from the data it was sent with. */
export function targetOfData(data: Record<string, unknown> | null | undefined): Target | undefined {
  const { threadId, page, machineId, machineName } = data ?? {};
  if (typeof threadId !== "string") return undefined;
  if (typeof machineId === "string") {
    return {
      threadId,
      machine: { id: machineId, name: typeof machineName === "string" ? machineName : "Remote computer" },
    };
  }
  return { threadId, ...(typeof page === "string" ? { page } : {}) };
}

/** The link a tap on the live status opens, back to the featured agent. */
export function agentLink({ threadId, page }: Target): string {
  return `${AGENT_LINK}${encodeURIComponent(threadId)}${page ? `?page=${encodeURIComponent(page)}` : ""}`;
}

export function agentFromLink(url: string | null | undefined): Target | undefined {
  if (!url?.startsWith(AGENT_LINK)) return undefined;
  const rest = url.slice(AGENT_LINK.length);
  const id = rest.split(/[/?#]/u)[0];
  const page = /[?&]page=([^&#]+)/u.exec(rest)?.[1];
  if (!id) return undefined;
  try {
    return { threadId: decodeURIComponent(id), ...(page ? { page: decodeURIComponent(page) } : {}) };
  } catch {
    return undefined;
  }
}
