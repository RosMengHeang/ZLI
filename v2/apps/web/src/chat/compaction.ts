import type { CompactionMode } from "@zli-v2/client-runtime";
import {
  isCompactCommand,
  isCompactionRequest,
  LONG_CHAT_MIN_TOKENS,
  SUMMARY_REQUEST_HEAD,
  type ThreadMessageProjection,
  type ThreadTurnProjection,
  type ThreadUsageRecord,
} from "@zli-v2/contracts";

import { movedText } from "../sessions/handoff.js";
import type { ContextUsage } from "../usage/usage.js";

export {
  CONTEXT_LOW_AT,
  type CompactionMode,
  compactFocus,
  compactionMode,
  compactRequestText,
  contextLowNote,
  endsWithCompaction,
  knownContextWindow,
  SUMMARY_REQUEST,
  takesCompactFocus,
  withKnownWindow,
} from "@zli-v2/client-runtime";
export {
  COMPACT_COMMAND,
  DEFAULT_COMPACT_FOCUS,
  isCompactCommand,
  isCompactionRequest,
  LONG_CHAT_MIN_TOKENS,
  SUMMARY_REQUEST_HEAD,
} from "@zli-v2/contracts";

/** Smart compact starts once a finished turn leaves the context this full. */
export const AUTO_COMPACT_AT = 0.85;

/** How long a prompt cache is taken to last when the agent does not say: an hour, with some slack. */
const CACHE_FALLBACK_MS = 70 * 60_000;

/**
 * When a chat of this size has outlived its prompt cache, in epoch milliseconds. From then on the next message
 * rereads the whole chat at full price, so compacting first makes every message after it cheaper. Undefined
 * for a chat too small to be worth it.
 */
export function returnCompactAt(context: ContextUsage | undefined): number | undefined {
  if (!context || context.tokens < LONG_CHAT_MIN_TOKENS) return undefined;
  if (context.cacheExpiresAt !== undefined) return context.cacheExpiresAt;
  return context.reportedAt === undefined ? undefined : context.reportedAt + CACHE_FALLBACK_MS;
}

/** The turn that ran a native compaction, and the one after it. Undefined when the runtime no longer keeps it. */
function compactionTurn(
  request: ThreadMessageProjection,
  messages: readonly ThreadMessageProjection[],
  turns: readonly ThreadTurnProjection[],
): { turn: ThreadTurnProjection; next: ThreadTurnProjection | undefined } | undefined {
  const sorted = sortedTurns(turns);
  const sent = messages.filter((message) => message.role === "user" || message.role === "agent");
  const position = sent.findIndex((message) => message.messageId === request.messageId);
  if (position < 0) return undefined;
  const askedAt = Date.parse(request.createdAt ?? "");
  const nextAskedAt = Date.parse(sent[position + 1]?.createdAt ?? "");
  // A message is recorded just before its turn starts. Without times, the nth message ran as the nth turn.
  const index = Number.isNaN(askedAt)
    ? position
    : sorted.findIndex((turn) => {
        const startedAt = Date.parse(turn.startedAt);
        return startedAt >= askedAt && !(startedAt >= nextAskedAt);
      });
  const turn = sorted[index];
  return turn && { turn, next: sorted[index + 1] };
}

/** How the turn of a native compaction ended. One that never became a turn counts as stopped. */
export function nativeCompactionEnd(
  request: ThreadMessageProjection,
  messages: readonly ThreadMessageProjection[],
  turns: readonly ThreadTurnProjection[],
): "completed" | "failed" | "stopped" {
  const ran = compactionTurn(request, messages, turns);
  if (ran) return ran.turn.status ?? "completed";
  const askedAt = Date.parse(request.createdAt ?? "");
  // Only the newest turns are kept, so a missing one says something only when an older one is still there.
  return turns.some((turn) => Date.parse(turn.startedAt) < askedAt) ? "stopped" : "completed";
}

/**
 * When this thread's agent last compacted its own session, in epoch milliseconds. A compaction still running, or
 * one that was skipped, stopped or failed, does not count: the context is as it was.
 */
export function nativeCompactedAt(
  messages: readonly ThreadMessageProjection[],
  running: boolean,
  turns: readonly ThreadTurnProjection[],
): number | undefined {
  let saidAfter = false;
  let reply = "";
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message) continue;
    if (message.role === "assistant") {
      reply = `${message.text}\n\n${reply}`;
      continue;
    }
    if (message.role !== "user" && message.role !== "agent") continue;
    if (isCompactionRequest(message) && isCompactCommand(message.text)) {
      const at = Date.parse(message.createdAt ?? "");
      if (
        (saidAfter || !running) &&
        !compactionReply(reply) &&
        !Number.isNaN(at) &&
        nativeCompactionEnd(message, messages, turns) === "completed"
      )
        return at;
    }
    saidAfter = true;
    reply = "";
  }
  return undefined;
}

/** One compaction in a chat, as the divider in its place shows it. */
export type Compaction = {
  /** The request's message id. */
  requestId: string;
  mode: CompactionMode;
  /** The agent's summary, for the summary way. Native compaction keeps its summary inside the agent. */
  summary?: string;
  /** What the agent said while it compacted natively. It goes into the divider, never into a reply. */
  reply?: string;
  /** A native compaction that ended normally but compacted nothing, or said it failed. */
  outcome?: "skipped" | "failed";
  /** The agent's own words for a skipped or failed compaction. */
  detail?: string;
};

// Agents report a no-op or a failure in an ordinary reply. The patterns follow Orca's OMP and Hermes
// dialects; the /compress wording covers Qwen Code, which inherits Gemini CLI's command.
const COMPACT_SKIPPED =
  /\b(?:nothing to (?:compact|compress)|already (?:compacted|compressed)|no changes from compression|compression refused|compression was not beneficial)\b/iu;
const COMPACT_FAILED =
  /\b(?:compaction|compression) (?:failed|aborted)\b|\bfailed to (?:compact|compress)\b|\bdoes not take focus instructions\b/iu;
/** How ZLI and the agents open a report of a failure, which can go on for as long as the error does. */
const COMPACT_FAILED_HEAD = /^(?:error:\s*)?(?:compaction|compression) (?:failed|aborted):/iu;
// A real summary can use these words; only a short reply is a status line.
const STATUS_REPLY_MAX = 500;

/** What a normally ended native compaction's reply says about it. Undefined means it compacted. */
export function compactionReply(text: string): { outcome: "skipped" | "failed"; detail: string } | undefined {
  const reply = text.trim();
  if (!reply) return undefined;
  if (reply.length > STATUS_REPLY_MAX) {
    return COMPACT_FAILED_HEAD.test(reply) ? { outcome: "failed", detail: reply } : undefined;
  }
  if (COMPACT_SKIPPED.test(reply)) {
    return { outcome: "skipped", detail: reply.replace(/^(?:compaction|compression) failed:\s*/iu, "") };
  }
  return COMPACT_FAILED.test(reply) ? { outcome: "failed", detail: reply } : undefined;
}

const NOTICE_PREFIX = "compact:";
const notices = new WeakMap<ThreadMessageProjection, ThreadMessageProjection>();

/** The divider's stand-in message. The same request gives the same object, so the timeline keeps its rows. */
function noticeFor(request: ThreadMessageProjection): ThreadMessageProjection {
  const known = notices.get(request);
  if (known) return known;
  const notice: ThreadMessageProjection = {
    messageId: `${NOTICE_PREFIX}${request.messageId}`,
    threadId: request.threadId,
    role: "system",
    text: "Compacted",
  };
  notices.set(request, notice);
  return notice;
}

export function isCompactionNotice(message: ThreadMessageProjection): boolean {
  return message.role === "system" && message.messageId.startsWith(NOTICE_PREFIX);
}

export function compactionRequestId(notice: ThreadMessageProjection): string {
  return notice.messageId.slice(NOTICE_PREFIX.length);
}

const requests = new WeakMap<ThreadMessageProjection, boolean>();

/** Asked of every kept message on each streamed word, so each message is read once. */
function asksToCompact(message: ThreadMessageProjection): boolean {
  if (message.role !== "user") return false;
  let known = requests.get(message);
  if (known === undefined) {
    known = isCompactionRequest(message);
    requests.set(message, known);
  }
  return known;
}

/**
 * The thread's messages as the chat shows them: each compaction request becomes a divider, and the reply that
 * answered it (the summary, or what the agent said while compacting natively) moves into that divider.
 */
export function foldCompactions(messages: readonly ThreadMessageProjection[]): {
  messages: readonly ThreadMessageProjection[];
  compactions: ReadonlyMap<string, Compaction>;
} {
  if (!messages.some(asksToCompact)) return { messages, compactions: new Map() };
  const shown: ThreadMessageProjection[] = [];
  const compactions = new Map<string, Compaction>();
  let replyTo: Compaction | undefined;
  for (const message of messages) {
    if (isCompactionRequest(message)) {
      const mode: CompactionMode = isCompactCommand(message.text) ? "native" : "summary";
      const compaction: Compaction = { requestId: message.messageId, mode };
      compactions.set(message.messageId, compaction);
      shown.push(noticeFor(message));
      replyTo = compaction;
      continue;
    }
    // The summary way's reply is the summary. A native compaction's reply is only what the agent said doing it.
    if (replyTo && message.role === "assistant") {
      const key = replyTo.mode === "summary" ? "summary" : "reply";
      const known = replyTo[key];
      replyTo[key] = known ? `${known}\n\n${message.text}` : message.text;
      continue;
    }
    replyTo = undefined;
    shown.push(message);
  }
  for (const compaction of compactions.values()) {
    const said = compaction.reply === undefined ? undefined : compactionReply(compaction.reply);
    if (said) Object.assign(compaction, said);
  }
  return { messages: shown, compactions };
}

/** The latest summary in a chat's earlier threads, and the messages written after it, oldest first. */
export function latestSummary(
  messages: readonly ThreadMessageProjection[],
): { summary: string; after: readonly ThreadMessageProjection[]; requestId: string } | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "user" || !message.text.trimStart().startsWith(SUMMARY_REQUEST_HEAD)) continue;
    let end = index + 1;
    const parts: string[] = [];
    while (messages[end]?.role === "assistant") {
      parts.push(messages[end]?.text ?? "");
      end += 1;
    }
    const summary = parts.join("\n\n").trim();
    if (!summary) return undefined;
    return { summary, after: messages.slice(end), requestId: message.messageId };
  }
  return undefined;
}

const SINCE_SUMMARY_CHAR_BUDGET = 40_000;

/** What the fresh session reads before the person's next message: the summary, then anything said since. */
export function summaryContext(input: {
  summary: string;
  after: readonly ThreadMessageProjection[];
  branch: string;
  /** The branch the chat was on before the person moved it to this folder. */
  movedFrom?: string | undefined;
  nameOf(message: ThreadMessageProjection): string;
  /** Another agent wrote the summary, before the chat moved to this one. */
  byAnother?: boolean | undefined;
  /** What ZLI kept word for word from before the compaction, see `checkpointContext`. */
  kept?: string | undefined;
}): string {
  // A sub-agent's report is part of the conversation too, so a fresh session still reads it.
  const said = input.after
    .filter(
      (message) =>
        (message.role === "user" || message.role === "assistant" || message.role === "agent") && message.text.trim(),
    )
    .map(
      (message) =>
        `## ${message.role === "user" ? "User" : message.role === "agent" ? "Message from another agent" : input.nameOf(message)}\n\n${message.text.trim()}`,
    );
  // The newest messages since the summary, within the same room a takeover gets.
  const later: string[] = [];
  let room = SINCE_SUMMARY_CHAR_BUDGET;
  for (let index = said.length - 1; index >= 0 && room > 0; index -= 1) {
    const part = said[index] ?? "";
    later.unshift(part.length > room ? `${part.slice(0, room)}…` : part);
    room -= part.length;
  }
  return [
    `This chat was compacted to save context. ${input.byAnother ? "The agent before you wrote the summary below." : "You wrote the summary below in an earlier session."} You now work ${movedText(input.branch, input.movedFrom)} Carry on from it. Files may have changed since, so check them before you rely on it. Then answer the person's new message, which follows.`,
    `<summary>\n${input.summary}\n</summary>`,
    ...(input.kept ? [input.kept] : []),
    ...(later.length > 0 ? [`<since-the-summary>\n${later.join("\n\n")}\n</since-the-summary>`] : []),
    "The person's new message:",
  ].join("\n\n");
}

/** Whether a turn that just ended should be followed by a compaction. */
export function shouldAutoCompact(input: {
  enabled: boolean;
  context: ContextUsage | undefined;
  idle: boolean;
  /** Messages waiting to go, an open request, or a compaction already under way. */
  busy: boolean;
  /** The latest message in the thread is already a compaction request or its summary. */
  justCompacted: boolean;
}): boolean {
  const { context } = input;
  if (!input.enabled || !input.idle || input.busy || input.justCompacted || !context?.window) return false;
  return context.tokens / context.window >= AUTO_COMPACT_AT;
}

/** The context before and after a compaction. `estimated`: the agent has not reported the new size yet. */
export type CompactedTokens = { before: number; after: number; estimated?: boolean };

/**
 * What a native compaction did to the context: its size before the turn, and what the turn reported.
 */
export function nativeCompactedTokens(input: {
  requestId: string;
  messages: readonly ThreadMessageProjection[];
  turns: readonly ThreadTurnProjection[];
  usage: readonly ThreadUsageRecord[];
}): CompactedTokens | undefined {
  const request = input.messages.find((message) => message.messageId === input.requestId);
  const ran = request && compactionTurn(request, input.messages, input.turns);
  if (!ran) return undefined;
  const startedAt = Date.parse(ran.turn.startedAt);
  const nextStartedAt = Date.parse(ran.next?.startedAt ?? "");
  let before: number | undefined;
  let after: number | undefined;
  for (const record of input.usage) {
    const tokens = record.usage.contextTokens;
    const at = record.recordedAt ? Date.parse(record.recordedAt) : Number.NaN;
    if (!tokens || Number.isNaN(at)) continue;
    if (at < startedAt) before = tokens;
    else if (after === undefined && !(at >= nextStartedAt)) after = tokens;
  }
  return before !== undefined && after !== undefined && before > after ? { before, after } : undefined;
}

function sortedTurns(turns: readonly ThreadTurnProjection[]): ThreadTurnProjection[] {
  return [...turns].sort((left, right) => Date.parse(left.startedAt) - Date.parse(right.startedAt));
}

/**
 * What the summary way did to the context: the old session's last size, and what the fresh one starts from, or an
 * estimate of the summary's size (about four characters a token) before the fresh session reports.
 */
export function summaryCompactedTokens(input: {
  before: number | undefined;
  freshContext: number | undefined;
  summary: string | undefined;
}): CompactedTokens | undefined {
  if (input.before === undefined) return undefined;
  const after = input.freshContext ?? (input.summary ? Math.ceil(input.summary.length / 4) : undefined);
  if (after === undefined || input.before <= after) return undefined;
  return { before: input.before, after, ...(input.freshContext === undefined ? { estimated: true } : {}) };
}
