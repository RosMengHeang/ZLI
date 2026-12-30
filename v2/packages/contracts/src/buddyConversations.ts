import { type BuddyMessage, type BuddyProjection, type TaskProjection, taskGroup } from "./buddies.js";
import { APP_DRAFT_TTL_MS, isAppDraft, isAskCard } from "./connectedAppsCatalog.js";
import type { RuntimeProjection } from "./projections.js";
import type { ThreadActivityProjection, ThreadMessageProjection, ThreadRequestProjection } from "./provider.js";

/**
 * A buddy has one hidden chat thread for its own chat with the person and for every group it is in. These say which
 * of those conversations something in the thread belongs to. A conversation is a group's id, or undefined for the
 * buddy's own chat, so an origin that cannot be worked out never lands in a group.
 */
export type BuddyTalk = Partial<
  Pick<
    RuntimeProjection,
    "messages" | "activities" | "queuedMessages" | "requests" | "buddies" | "buddyMessages" | "buddyGroups"
  >
>;
type BuddyChatOf = Pick<BuddyProjection, "buddyId" | "chatThreadId">;

/** One turn of a buddy's chat thread. */
export type BuddyTurn = {
  /** What the agent was sent. */
  ask: ThreadMessageProjection;
  /** What the thread got after it, up to the next turn. */
  replies: ThreadMessageProjection[];
  /** The message in a chat or group that the turn answers. Missing when it cannot be told. */
  message?: BuddyMessage;
  /** The person's answer to a question card: the turn goes on with the message that led to the question. */
  followUp?: true;
};

const FENCE_START = "<<<teammate message";
const FENCE_END = "teammate message>>>";
const FENCED = new RegExp(`${FENCE_START}\\n([\\s\\S]*)\\n${FENCE_END}`, "u");

/** A teammate's words between markers it cannot close early, so they never read as ZLI's or the person's. */
export function fenceTeammateText(text: string): string {
  return [FENCE_START, text.replaceAll("<<<", "‹‹‹").replaceAll(">>>", "›››"), FENCE_END].join("\n");
}

/** How the reactor names a buddy message in the thread's queue. */
export function buddyQueueId(messageId: string): string {
  return `${ASK_PREFIX}${messageId}`;
}

/** How the person's answer to a question card is named there: after the message that led to the question. */
export function buddyAnswerQueueId(messageId: string, answerId: string): string {
  return `${ANSWER_PREFIX}${answerId}:${messageId}`;
}

const ASK_PREFIX = "buddy-chat:";
const ANSWER_PREFIX = "buddy-answer:";

/** The buddy message a queue id was made for. */
function queueOrigin(queueId: string | undefined): { messageId: string; followUp?: true } | undefined {
  if (queueId?.startsWith(ASK_PREFIX)) return { messageId: queueId.slice(ASK_PREFIX.length) };
  if (!queueId?.startsWith(ANSWER_PREFIX)) return undefined;
  return { messageId: queueId.slice(queueId.indexOf(":", ANSWER_PREFIX.length) + 1), followUp: true };
}

/** The note in the asking buddy's chat or group that stands for its message to a teammate. */
export function buddyNoteId(messageId: string): string {
  return `buddy-note:${messageId}`;
}

/** How long a buddy may take over one answer before ZLI stops it and says so. */
export const BUDDY_STALL_MS = 30 * 60_000;

/** Tells the group each message belongs to, or undefined for the buddy's own chat. Deleted groups count as neither. */
export function messageGroups(state: BuddyTalk): (message: BuddyMessage | undefined) => string | undefined {
  const groups = new Set((state.buddyGroups ?? []).map((group) => group.groupId));
  if (groups.size === 0) return () => undefined;
  const byTeam = new Map<string, string>();
  for (const message of state.buddyMessages ?? [])
    if (message.team && message.group) byTeam.set(message.team, message.group);
  return (message) => {
    const group = message?.group ?? (message?.team ? byTeam.get(message.team) : undefined);
    return group !== undefined && groups.has(group) ? group : undefined;
  };
}

/** A buddy's last word on what it was asked: not a line along the way, a note to or from a teammate, or a report. */
function isFinal(message: BuddyMessage): boolean {
  return message.role === "buddy" && !message.progress && !message.to && !message.from && !message.report;
}

/** The same words can be asked in two places, so a teammate's never pass for the person's. */
function askKey(message: BuddyMessage): string {
  return message.from ? `teammate:${fenceTeammateText(message.text)}` : `person:${message.text.trim()}`;
}

function turnKey(ask: ThreadMessageProjection): string {
  const fenced = FENCED.exec(ask.text)?.[0];
  return fenced ? `teammate:${fenced}` : `person:${ask.text.trim()}`;
}

/** The question an agent's step put to the person, for the steps that ask one. */
function questionOf(step: ThreadActivityProjection): string | undefined {
  return step.input?.find((entry) => entry.key === "question")?.value.trim() || undefined;
}

/** The turn that was running at a time. */
function turnAt(turns: readonly BuddyTurn[], at: number): BuddyTurn | undefined {
  return turns.findLast((turn) => Date.parse(turn.ask.createdAt ?? "") <= at);
}

/** The one turn's message the questions came from, or undefined when they were asked in different conversations. */
function askedIn(
  turns: readonly BuddyTurn[],
  steps: readonly ThreadActivityProjection[],
  groupOf: (message: BuddyMessage | undefined) => string | undefined,
): BuddyMessage | undefined {
  const messages = steps.map((step) => turnAt(turns, Date.parse(step.startedAt ?? ""))?.message);
  const last = messages.at(-1);
  return messages.every((message) => message && groupOf(message) === groupOf(last)) ? last : undefined;
}

/** The newest message when every turn belongs to one conversation: nothing in the thread can be from another. */
function onlyConversation(
  turns: readonly BuddyTurn[],
  groupOf: (message: BuddyMessage | undefined) => string | undefined,
): BuddyMessage | undefined {
  const last = turns.at(-1)?.message;
  return turns.every((turn) => turn.message && groupOf(turn.message) === groupOf(last)) ? last : undefined;
}

/**
 * The turns of the buddy's chat thread, oldest first, each with the message it answers, by the id it was queued
 * under. Turns from before ids were kept are matched by their words, from the newest back, since the queue sends
 * messages in the order they came.
 */
export function buddyTurns(state: BuddyTalk, buddy: BuddyChatOf): BuddyTurn[] {
  const threadId = buddy.chatThreadId;
  if (!threadId) return [];
  const turns: BuddyTurn[] = [];
  for (const message of state.messages ?? []) {
    if (message.threadId !== threadId) continue;
    if (message.role === "user" || (message.role === "agent" && message.prompted))
      turns.push({ ask: message, replies: [] });
    else turns.at(-1)?.replies.push(message);
  }
  if (turns.length === 0) return turns;
  const sentAs = new Map<string, BuddyMessage>();
  for (const message of state.buddyMessages ?? [])
    if (message.buddyId === buddy.buddyId && message.role === "you") sentAs.set(message.messageId, message);
  for (const turn of turns) {
    const origin = queueOrigin(turn.ask.queueId);
    const message = origin && sentAs.get(origin.messageId);
    if (message) Object.assign(turn, { message, ...(origin.followUp ? { followUp: true } : {}) });
  }
  // A message with an id is never matched by its words, not even when what it was sent for is no longer kept.
  const unnamed = turns.filter((turn) => turn.ask.role === "user" && !turn.ask.queueId);
  if (unnamed.length > 0) matchByWords(state, buddy, turns, unnamed);
  const unknown = turns.some((turn) => !turn.message && turn.ask.role === "user" && !queueOrigin(turn.ask.queueId));
  if (unknown) matchAnswers(state, turns);
  return turns;
}

function matchByWords(state: BuddyTalk, buddy: BuddyChatOf, turns: readonly BuddyTurn[], unnamed: BuddyTurn[]): void {
  const named = new Set(turns.flatMap((turn) => (turn.message ? [turn.message] : [])));
  const queued = new Set((state.queuedMessages ?? []).map((entry) => entry.queueId));
  const asked = (state.buddyMessages ?? []).filter(
    (message) =>
      message.buddyId === buddy.buddyId &&
      message.role === "you" &&
      !named.has(message) &&
      !queued.has(buddyQueueId(message.messageId)),
  );
  const places = new Map<string, number[]>();
  for (const [index, message] of asked.entries()) {
    const key = askKey(message);
    const same = places.get(key);
    if (same) same.push(index);
    else places.set(key, [index]);
  }
  let before = asked.length;
  for (const turn of [...unnamed].reverse()) {
    // A message sent after the turn began, but not queued yet, is not what the turn is about.
    const began = Date.parse(turn.ask.createdAt ?? "");
    const index = places
      .get(turnKey(turn.ask))
      ?.findLast((at) => at < before && !(Date.parse(asked[at]?.at ?? "") > began));
    if (index === undefined) continue;
    turn.message = asked[index] as BuddyMessage;
    before = index;
  }
}

/** The person's answers to question cards from before those were named after what led to the question. */
function matchAnswers(state: BuddyTalk, turns: readonly BuddyTurn[]): void {
  const groupOf = messageGroups(state);
  const threadId = turns[0]?.ask.threadId;
  const questions = (state.activities ?? []).filter((step) => step.threadId === threadId && questionOf(step));
  for (const [index, turn] of turns.entries()) {
    if (turn.message || turn.ask.role !== "user" || queueOrigin(turn.ask.queueId)) continue;
    const earlier = turns.slice(0, index);
    const steps = questions.filter((step) => turn.ask.text.startsWith(`${questionOf(step)}\n`));
    const message = askedIn(earlier, steps, groupOf) ?? onlyConversation(earlier, groupOf);
    if (message) Object.assign(turn, { message, followUp: true });
  }
}

/** Keeps on a card that outlives its turn which message the buddy was on when it made it. */
export function withBuddyOrigin(state: BuddyTalk, request: ThreadRequestProjection): ThreadRequestProjection {
  if (!isAppDraft(request.requestId) && !isAskCard(request.requestId)) return request;
  const buddy = state.buddies?.find((entry) => entry.chatThreadId === request.threadId);
  const message = buddy && buddyTurns(state, buddy).at(-1)?.message;
  return message ? { ...request, payload: { ...request.payload, buddyMessageId: message.messageId } } : request;
}

/**
 * The message a request came from. A request the agent is paused on belongs to the turn that is running; a card that
 * outlives its turn belongs to the turn that made it. Undefined when that cannot be told.
 */
export function requestMessage(
  state: BuddyTalk,
  buddy: BuddyChatOf,
  request: ThreadRequestProjection,
): BuddyMessage | undefined {
  if (request.threadId !== buddy.chatThreadId) return undefined;
  const { buddyMessageId } = request.payload;
  if (typeof buddyMessageId === "string")
    return state.buddyMessages?.find((message) => message.messageId === buddyMessageId);
  const turns = buddyTurns(state, buddy);
  const { requestId, payload } = request;
  if (!isAppDraft(requestId) && !isAskCard(requestId)) return turns.at(-1)?.message;
  const groupOf = messageGroups(state);
  if (isAppDraft(requestId)) {
    const expires = typeof payload.expiresAt === "string" ? Date.parse(payload.expiresAt) : Number.NaN;
    return turnAt(turns, expires - APP_DRAFT_TTL_MS)?.message ?? onlyConversation(turns, groupOf);
  }
  const [asked] = Array.isArray(payload.questions) ? (payload.questions as Array<{ question?: unknown }>) : [];
  const question = typeof asked?.question === "string" ? asked.question.trim() : undefined;
  const steps = (state.activities ?? []).filter(
    (step) => step.threadId === request.threadId && question !== undefined && questionOf(step) === question,
  );
  return askedIn(turns, steps, groupOf) ?? onlyConversation(turns, groupOf);
}

/** The group a request came from, or undefined for the buddy's own chat. */
export function requestGroup(
  state: BuddyTalk,
  buddy: BuddyChatOf,
  request: ThreadRequestProjection,
): string | undefined {
  return messageGroups(state)(requestMessage(state, buddy, request));
}

/** A request and the buddy that asks it. */
export type BuddyRequest = { buddy: BuddyProjection; request: ThreadRequestProjection };

/** The open requests of one conversation: a buddy's own chat, or a group's, whichever of its buddies asks. */
export function conversationRequests(
  state: BuddyTalk,
  where: { buddyId: string } | { groupId: string },
): BuddyRequest[] {
  const byThread = new Map(
    (state.buddies ?? []).flatMap((buddy) =>
      buddy.chatThreadId && !buddy.archived && (!("buddyId" in where) || where.buddyId === buddy.buddyId)
        ? [[buddy.chatThreadId as string, buddy] as const]
        : [],
    ),
  );
  const wanted = "groupId" in where ? where.groupId : undefined;
  return (state.requests ?? []).flatMap((request) => {
    const buddy = byThread.get(request.threadId);
    return buddy && requestGroup(state, buddy, request) === wanted ? [{ buddy, request }] : [];
  });
}

/** The teammates a group asked for help that now wait for the person, in their own chats. */
export function helpersWaiting(state: BuddyTalk, groupId: string): BuddyProjection[] {
  const groupOf = messageGroups(state);
  return (state.buddies ?? []).filter((buddy) =>
    conversationRequests(state, { buddyId: buddy.buddyId }).some(({ request }) => {
      const asked = requestMessage(state, buddy, request);
      const noteId = asked?.from ? buddyNoteId(asked.messageId) : undefined;
      return noteId && groupOf(state.buddyMessages?.find((message) => message.messageId === noteId)) === groupId;
    }),
  );
}

/**
 * The buddy's messages with no last word yet, oldest first. Each group message is answered on its own, and so is the
 * buddy's own chat: an answer in one never ends the wait in another.
 */
export function unansweredMessages(state: BuddyTalk, buddy: BuddyChatOf): BuddyMessage[] {
  const answered = new Set<string>();
  const open: BuddyMessage[] = [];
  for (const message of [...(state.buddyMessages ?? [])].reverse()) {
    if (message.buddyId !== buddy.buddyId) continue;
    if (isFinal(message)) answered.add(message.team ?? "");
    else if (message.role === "you" && !answered.has(message.team ?? "")) open.unshift(message);
  }
  return open;
}

/** Whether the person answered a question card and the buddy has not said its last word on that yet. */
export function followUpOpen(state: BuddyTalk, turn: BuddyTurn): boolean {
  const { message, ask } = turn;
  if (!turn.followUp || !message) return false;
  return !(state.buddyMessages ?? []).some(
    (said) =>
      said.buddyId === message.buddyId &&
      isFinal(said) &&
      said.team === message.team &&
      Date.parse(said.at) >= Date.parse(ask.createdAt ?? ""),
  );
}

/**
 * The messages the buddy still has to answer, oldest first: the one its chat is on, those queued behind it, and those
 * not queued yet. One the chat has already moved past is over, answered or not, and so is one that was never sent
 * while nothing happened in the chat for as long as an answer may take: it is left from before, not waiting.
 */
export function waitingMessages(state: BuddyTalk, buddy: BuddyChatOf, at: TalkTime = {}): BuddyMessage[] {
  return openMessages(state, buddy, at).waiting;
}

/** The messages that were never sent and are too old to send now, oldest first. */
export function missedMessages(state: BuddyTalk, buddy: BuddyChatOf, at: TalkTime = {}): BuddyMessage[] {
  return openMessages(state, buddy, at).missed;
}

type TalkTime = { turns?: readonly BuddyTurn[]; now?: number };

function openMessages(
  state: BuddyTalk,
  buddy: BuddyChatOf,
  { turns = buddyTurns(state, buddy), now = Date.now() }: TalkTime,
): { waiting: BuddyMessage[]; missed: BuddyMessage[] } {
  const open = unansweredMessages(state, buddy);
  const current = turns.at(-1);
  const goingOn = current && followUpOpen(state, current) ? current.message : undefined;
  if (open.length === 0) return { waiting: goingOn ? [goingOn] : [], missed: [] };
  const queued = new Set((state.queuedMessages ?? []).map((entry) => entry.queueId));
  const isQueued = (message: BuddyMessage) => queued.has(buddyQueueId(message.messageId));
  const sent = new Set(turns.flatMap((turn) => (turn.message && !turn.followUp ? [turn.message] : [])));
  const all = state.buddyMessages ?? [];
  const reached = all.findLastIndex(
    (message) =>
      message.buddyId === buddy.buddyId && message.role === "you" && (sent.has(message) || isQueued(message)),
  );
  const lastSaid = all.findLast((message) => message.buddyId === buddy.buddyId && message.role === "buddy")?.at;
  const latest = Math.max(0, ...[current?.ask.createdAt, lastSaid].map((at) => Date.parse(at ?? "") || 0));
  const fresh = (message: BuddyMessage) => now - Math.max(latest, Date.parse(message.at)) < BUDDY_STALL_MS;
  const unsent = new Set(all.slice(reached + 1));
  const waiting = open.filter(
    (message) => message === current?.message || isQueued(message) || (unsent.has(message) && fresh(message)),
  );
  return {
    waiting: goingOn && !waiting.includes(goingOn) ? [goingOn, ...waiting] : waiting,
    missed: open.filter((message) => unsent.has(message) && !waiting.includes(message)),
  };
}

/** The message the buddy's chat is on now: the newest turn's, while it still waits on its last word. */
export function runningMessage(state: BuddyTalk, buddy: BuddyChatOf): BuddyMessage | undefined {
  const turns = buddyTurns(state, buddy);
  const current = turns.at(-1)?.message;
  return current && waitingMessages(state, buddy, { turns }).includes(current) ? current : undefined;
}

/** The group a job was started in, followed back through the jobs it was handed on from. */
export function jobGroup(
  state: Pick<RuntimeProjection, "buddyGroups" | "goals" | "tasks">,
  task: TaskProjection,
): string | undefined {
  const seen = new Set<string>();
  for (let at: TaskProjection | undefined = task; at && !seen.has(at.taskId); ) {
    seen.add(at.taskId);
    const group = taskGroup(state, at);
    if (group) return group.groupId;
    const { parentTaskId }: TaskProjection = at;
    at = parentTaskId ? state.tasks?.find((entry) => entry.taskId === parentTaskId) : undefined;
  }
  return undefined;
}
