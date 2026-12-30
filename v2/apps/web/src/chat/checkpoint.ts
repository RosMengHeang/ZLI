import {
  redactSecrets,
  type ThreadActivityProjection,
  type ThreadMessageProjection,
  type ThreadTurnProjection,
} from "@zli-v2/contracts";

import {
  type CheckRun,
  checkLine,
  checkRuns,
  clipMiddle,
  recordedFiles,
  referencesIn,
  typedText,
} from "../sessions/evidence.js";
import { compactionReply, isCompactCommand, isCompactionRequest, nativeCompactionEnd } from "./compaction.js";

/**
 * What ZLI keeps from a chat when it compacts, built from the stored history without asking any model: the
 * person's own requests and standing instructions word for word, what they pointed at, and what the tool
 * steps show was changed and checked. The agent's summary can drop or bend any of these; this cannot, so the
 * session after the compaction reads both. The full history stays stored and is not changed.
 */
export type CompactionCheckpoint = {
  firstRequest?: string | undefined;
  /** The person's latest requests, oldest first. */
  recentRequests: string[];
  /** Requests between the first and the recent ones that are not listed. */
  omittedRequests: number;
  /** Messages that read as rules for the rest of the work: "always…", "never…", "don't…". */
  instructions: string[];
  references: string[];
  changedFiles: string[];
  checks: CheckRun[];
};

const RECENT_REQUESTS = 5;
const REQUEST_CHARS = 1_500;
const INSTRUCTIONS = 8;
const INSTRUCTION_CHARS = 600;
const LISTED_FILES = 30;
const STANDING = /\b(?:always|never|don'?t|do not|must|make sure|remember|from now on|keep using|only use|avoid)\b/iu;

export function compactionCheckpoint(
  messages: readonly ThreadMessageProjection[],
  activities: readonly ThreadActivityProjection[],
): CompactionCheckpoint | undefined {
  const asks = messages.filter((message) => message.role === "user" && !isCompactionRequest(message));
  const typed = asks.map((message) => ({ message, text: typedText(message) })).filter((entry) => entry.text);
  if (typed.length === 0 && activities.length === 0) return undefined;
  const [first, ...rest] = typed;
  const recent = rest.slice(-RECENT_REQUESTS);
  const instructions = typed
    .filter((entry) => STANDING.test(entry.text))
    .slice(-INSTRUCTIONS)
    .map((entry) => clipMiddle(entry.text, INSTRUCTION_CHARS));
  return {
    firstRequest: first ? clipMiddle(first.text, REQUEST_CHARS) : undefined,
    recentRequests: recent.map((entry) => clipMiddle(entry.text, REQUEST_CHARS)),
    omittedRequests: Math.max(0, rest.length - recent.length),
    instructions,
    references: referencesIn(asks),
    changedFiles: recordedFiles(activities).slice(0, LISTED_FILES),
    checks: checkRuns(activities),
  };
}

function quote(text: string): string {
  return text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

/** The checkpoint as Markdown, for the agent after the compaction and for the person to read in the chat. */
export function checkpointMarkdown(checkpoint: CompactionCheckpoint): string {
  const parts: string[] = [];
  if (checkpoint.firstRequest) parts.push(`### First request\n\n${quote(checkpoint.firstRequest)}`);
  if (checkpoint.instructions.length > 0) {
    parts.push(`### Instructions the person gave\n\n${checkpoint.instructions.map(quote).join("\n\n")}`);
  }
  if (checkpoint.recentRequests.length > 0) {
    const skipped =
      checkpoint.omittedRequests > 0
        ? `\n\n(${checkpoint.omittedRequests} earlier ${checkpoint.omittedRequests === 1 ? "request" : "requests"} not listed; the full history is kept.)`
        : "";
    parts.push(`### Latest requests, oldest first\n\n${checkpoint.recentRequests.map(quote).join("\n\n")}${skipped}`);
  }
  if (checkpoint.references.length > 0) {
    parts.push(
      `### Files and links the person pointed at\n\n${checkpoint.references.map((ref) => `- ${ref}`).join("\n")}`,
    );
  }
  if (checkpoint.changedFiles.length > 0) {
    parts.push(
      `### Files changed by recorded edits, newest first\n\n${checkpoint.changedFiles.map((file) => `- ${file}`).join("\n")}`,
    );
  }
  if (checkpoint.checks.length > 0) {
    parts.push(`### Checks run, latest result each\n\n${checkpoint.checks.map(checkLine).join("\n")}`);
  }
  return parts.join("\n\n");
}

/** What the session after a compaction reads alongside the summary, so the person's words survive it. */
export function checkpointContext(checkpoint: CompactionCheckpoint | undefined): string | undefined {
  // Quoted to an agent, so anything that looks like a credential stays out, as with the project notes.
  const body = checkpoint ? redactSecrets(checkpointMarkdown(checkpoint)).text : "";
  if (!body) return undefined;
  return [
    "<kept-by-zli>",
    "ZLI kept this from the conversation when compacting was asked for. The person's words are quoted as they wrote them, and the files and checks come from ZLI's record of tool steps. Where the summary and this disagree, this is right.",
    body,
    "</kept-by-zli>",
  ].join("\n\n");
}

/**
 * The checkpoint for one compaction request: from the messages said before it and the tool steps of those
 * turns. Messages of the chat's earlier agents count too, so a chat that moved between agents keeps all of it.
 */
export function checkpointBefore(
  requestId: string,
  messages: readonly ThreadMessageProjection[],
  activities: readonly ThreadActivityProjection[],
): CompactionCheckpoint | undefined {
  const at = messages.findIndex((message) => message.messageId === requestId);
  if (at < 0) return undefined;
  const before = messages.slice(0, at);
  const request = messages[at];
  // Steps of the request's own thread count up to its last turn before the request; earlier threads count whole.
  const turns = new Set(before.flatMap((message) => (message.turnId ? [message.turnId] : [])));
  const steps = activities.filter(
    (step) => step.threadId !== request?.threadId || (step.turnId !== undefined && turns.has(step.turnId)),
  );
  return compactionCheckpoint(before, steps);
}

/** The latest native compaction in this thread, when nothing has been sent since, so the next send carries it. */
export function pendingNativeCheckpoint(
  thread: readonly ThreadMessageProjection[],
  all: readonly ThreadMessageProjection[],
  activities: readonly ThreadActivityProjection[],
  turns: readonly ThreadTurnProjection[],
): CompactionCheckpoint | undefined {
  for (let index = thread.length - 1; index >= 0; index -= 1) {
    const message = thread[index];
    if (!message || message.role === "assistant" || message.role === "system") continue;
    if (!isCompactionRequest(message) || !isCompactCommand(message.text)) return undefined;
    // A compaction that was skipped, stopped or failed left the context as it was: nothing to restore.
    const reply = thread
      .slice(index + 1)
      .filter((entry) => entry.role === "assistant")
      .map((entry) => entry.text)
      .join("\n\n");
    if (compactionReply(reply) || nativeCompactionEnd(message, thread, turns) !== "completed") return undefined;
    return checkpointBefore(message.messageId, all, activities);
  }
  return undefined;
}
