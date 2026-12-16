import {
  type ProjectBranchResult,
  redactSecrets,
  type ThreadActivityProjection,
  type ThreadMessageProjection,
} from "@zli-v2/contracts";

import { handoffBrief } from "./handoffBrief.js";
import { type AgentSession, conversationThreads } from "./sessions.js";

/** Older messages are dropped first; the newest ones carry what the next agent needs most. */
export const HANDOFF_CHAR_BUDGET = 60_000;
const MESSAGE_CHAR_LIMIT = 8_000;

export const HANDOFF_FILE_NAME = "handoff-conversation.md";

export type FirstMessageFile = { name: string; text: string };

export type HandoffMessage = {
  /** What the new agent receives as the message. */
  text: string;
  /** The earlier conversation, attached in a chat and pasted after the message in a terminal. */
  transcript: FirstMessageFile;
  /** Messages included in the transcript, and how many older ones did not fit. */
  included: number;
  omitted: number;
};

function trimMessage(text: string): string {
  const trimmed = redactSecrets(text.trim()).text;
  if (trimmed.length <= MESSAGE_CHAR_LIMIT) return trimmed;
  const half = Math.floor(MESSAGE_CHAR_LIMIT / 2);
  const cut = trimmed.length - half * 2;
  return `${trimmed.slice(0, half)}\n\n[${cut.toLocaleString("en-US")} characters left out]\n\n${trimmed.slice(-half)}`;
}

type SpeakerName = string | ((message: ThreadMessageProjection) => string);

function speaker(message: ThreadMessageProjection, fromName: SpeakerName): string | undefined {
  if (message.role === "user") return "User";
  if (message.role === "assistant") return typeof fromName === "string" ? fromName : fromName(message);
  if (message.role === "agent") return "Message from another agent";
  return undefined;
}

/** The conversation as Markdown sections, newest messages kept when it is over the budget. */
export function handoffTranscript(
  messages: readonly ThreadMessageProjection[],
  fromName: SpeakerName,
  budget = HANDOFF_CHAR_BUDGET,
): { text: string; included: number; omitted: number } {
  const sections = messages.flatMap((message) => {
    const who = speaker(message, fromName);
    if (!who || (!message.text.trim() && !message.attachments?.length)) return [];
    const files = (message.attachments ?? []).map((file) => `- Attached: ${file.name} (${file.path})`);
    const body = [trimMessage(message.text), ...files].filter(Boolean).join("\n");
    return [redactSecrets(`## ${who}\n\n${body}`).text];
  });
  const kept: string[] = [];
  let used = 0;
  for (let index = sections.length - 1; index >= 0; index -= 1) {
    const section = sections[index] ?? "";
    if (kept.length > 0 && used + section.length > budget) break;
    kept.unshift(section);
    used += section.length + 2;
  }
  const omitted = sections.length - kept.length;
  const head = omitted > 0 ? [`(${omitted} earlier ${omitted === 1 ? "message" : "messages"} left out)`] : [];
  return { text: [...head, ...kept].join("\n\n"), included: kept.length, omitted };
}

export function handoffMessage(input: {
  title: string;
  fromName: string;
  branch: string;
  messages: readonly ThreadMessageProjection[];
  /** The earlier agent's steps, oldest first, for the record of what it changed and what failed. */
  activities?: readonly ThreadActivityProjection[] | undefined;
  note?: string | undefined;
  /** What git said about the folder at handoff. Undefined when it could not be read. */
  git?: ProjectBranchResult | undefined;
  /**
   * The chat is a sub-agent and stays one: who started it, as it is now, and the name it answers to. The
   * new agent keeps the duty to report to that parent instead of becoming a top-level chat.
   */
  subAgent?: { parentId: string; parentName?: string | undefined; selfName: string } | undefined;
}): HandoffMessage {
  const transcript = handoffTranscript(input.messages, input.fromName);
  const note = input.note?.trim();
  const brief = withBrief(input);
  const ending =
    brief.length > 0
      ? ", ending with a handoff brief that separates what ZLI verified from what the earlier agent claimed"
      : "";
  const parent = input.subAgent
    ? `You are ${input.subAgent.selfName}, a sub-agent started by ${input.subAgent.parentName ?? "another agent"} in ZLI. That relation carries over to you: when you finish or get stuck, reply to ${input.subAgent.parentName ?? "the agent that started you"} with message_agent (agent id ${input.subAgent.parentId}), reporting what you did, how you checked it, and what is left.`
    : undefined;
  const text = [
    `Continue: ${input.title.replace(/^(Continue: )+/u, "")}`,
    `You are taking over this work from ${input.fromName} in the same folder, on branch ${input.branch}. Its changes are already on disk. The conversation so far is in ${HANDOFF_FILE_NAME}${ending}.`,
    ...(parent ? [parent] : []),
    note ||
      "Read the conversation, check the current state of the files, then carry on from where it stopped. Start by saying in a sentence or two what you will do next.",
  ].join("\n\n");
  return {
    text,
    transcript: {
      name: HANDOFF_FILE_NAME,
      text: `${[
        `# Conversation with ${input.fromName}`,
        transcript.text,
        ...withRecord(input.activities),
        ...brief,
      ].join("\n\n")}\n`,
    },
    included: transcript.included,
    omitted: transcript.omitted,
  };
}

/** A new chat starts small, so it carries only the end of the last one. */
export const RECENT_CONTEXT_CHAR_BUDGET = 12_000;
export const RECENT_CONTEXT_FILE_NAME = "earlier-chat.md";

/** The first message of a new chat that picks up the recent part of the chat before it. */
export function recentContextMessage(input: {
  title: string;
  name: string;
  branch: string;
  messages: readonly ThreadMessageProjection[];
}): HandoffMessage {
  const transcript = handoffTranscript(input.messages, input.name, RECENT_CONTEXT_CHAR_BUDGET);
  const text = [
    `Continue: ${input.title.replace(/^(Continue: )+/u, "")}`,
    `This is a new chat about work already under way in this folder, on branch ${input.branch}. The end of the earlier chat is in ${RECENT_CONTEXT_FILE_NAME}.`,
    "Read it and check the current state of the files, then say in a sentence or two where things stand. Wait for my next message before changing anything.",
  ].join("\n\n");
  return {
    text,
    transcript: { name: RECENT_CONTEXT_FILE_NAME, text: `# Earlier chat with ${input.name}\n\n${transcript.text}\n` },
    included: transcript.included,
    omitted: transcript.omitted,
  };
}

/** Room for the earlier conversation when a chat moves to another agent, newest messages first. */
export const TAKEOVER_CHAR_BUDGET = 40_000;

/**
 * What an agent reads before the first message it gets in a chat it took over. The chat shows the
 * person's message alone; this goes ahead of it, to the agent only. Over the budget, the newest messages
 * stay, and so does the person's first request, which usually says what the work is for.
 */
export function takeoverContext(input: {
  branch: string;
  /** The branch the chat was on before the person moved it to this folder. */
  movedFrom?: string | undefined;
  /** Earlier messages of the chat, oldest first, and which agent wrote each reply. */
  messages: readonly ThreadMessageProjection[];
  nameOf(message: ThreadMessageProjection): string;
  /** The earlier agents' steps, oldest first, for the record of what they changed and what failed. */
  activities?: readonly ThreadActivityProjection[] | undefined;
  /** What git said about the folder now. Undefined when it could not be read. */
  git?: ProjectBranchResult | undefined;
}): string | undefined {
  const transcript = handoffTranscript(input.messages, input.nameOf, TAKEOVER_CHAR_BUDGET);
  if (transcript.included === 0) return undefined;
  const firstAsk = input.messages.find((message) => message.role === "user" && message.text.trim());
  const pinned =
    transcript.omitted > 0 && firstAsk ? `## User, first request\n\n${trimMessage(firstAsk.text)}\n\n` : "";
  const agents = [
    ...new Set(input.messages.flatMap((message) => (message.role === "assistant" ? [input.nameOf(message)] : []))),
  ];
  const who = agents.length > 0 ? agents.join(" and ") : "another agent";
  return [
    `You are taking over this chat from ${who}, ${movedText(input.branch, input.movedFrom)} The conversation so far is below, oldest first. Files may have changed since, so check them before you rely on it. Then answer the person's new message, which follows.`,
    `<earlier-conversation>\n${pinned}${transcript.text}\n</earlier-conversation>`,
    ...withRecord(input.activities),
    ...withBrief(input),
    "The person's new message:",
  ].join("\n\n");
}

const LISTED_FILES = 30;
const LISTED_FAILURES = 8;
const FAILURE_LINE_CHARS = 300;

/**
 * What the earlier agent did, from its steps rather than its words: the files it changed, and the commands
 * that failed and were not later run again with success. The transcript says what it meant to do; this
 * says what happened, so the next agent does not try again what already failed.
 */
export function workRecord(activities: readonly ThreadActivityProjection[]): string | undefined {
  const changed: string[] = [];
  const seenFiles = new Set<string>();
  const failures: string[] = [];
  const settledCommands = new Set<string>();
  // Newest first, so a command that failed and then passed counts as passed.
  for (let index = activities.length - 1; index >= 0; index -= 1) {
    const step = activities[index];
    if (!step || step.status === "running") continue;
    if (step.kind === "file-edit" && step.status === "completed") {
      for (const file of step.files ?? []) {
        if (seenFiles.has(file)) continue;
        seenFiles.add(file);
        changed.push(file);
      }
    }
    if (step.kind !== "command") continue;
    const line = (step.command ?? step.title).trim();
    if (settledCommands.has(line)) continue;
    settledCommands.add(line);
    if (step.status === "completed" || failures.length >= LISTED_FAILURES) continue;
    const reason = lastLine(step.detail);
    failures.push(`- \`${oneLine(line, FAILURE_LINE_CHARS)}\`${reason ? `: ${reason}` : ""}`);
  }
  if (changed.length === 0 && failures.length === 0) return undefined;
  const parts: string[] = [];
  if (changed.length > 0) {
    const listed = changed.slice(0, LISTED_FILES).join(", ");
    const more = changed.length > LISTED_FILES ? `, and ${changed.length - LISTED_FILES} more` : "";
    parts.push(`Files it changed (${changed.length}), newest first: ${listed}${more}.`);
  }
  if (failures.length > 0)
    parts.push(`Commands that failed and were not run again with success:\n${failures.join("\n")}`);
  return `## What the earlier work did\n\n${parts.join("\n\n")}`;
}

function lastLine(text: string | undefined): string | undefined {
  const line = text
    ?.split("\n")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .at(-1);
  return line ? oneLine(line, FAILURE_LINE_CHARS) : undefined;
}

function oneLine(text: string, limit: number): string {
  const flat = text.replace(/\s+/gu, " ");
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

function withRecord(activities: readonly ThreadActivityProjection[] | undefined): string[] {
  const record = activities ? workRecord(activities) : undefined;
  return record ? [redactSecrets(record).text] : [];
}

function withBrief(input: {
  messages: readonly ThreadMessageProjection[];
  activities?: readonly ThreadActivityProjection[] | undefined;
  git?: ProjectBranchResult | undefined;
  branch: string;
}): string[] {
  const brief = handoffBrief(input);
  return brief ? [brief] : [];
}

/** Where a carried-on chat now works: the same folder, or a folder the person moved it to. */
export function movedText(branch: string, movedFrom: string | undefined): string {
  return movedFrom === undefined
    ? `in the same folder, on branch ${branch}.`
    : `on branch ${branch}. The person moved the chat here from ${movedFrom}, which is in another folder: changes made there, committed or not, are not in this folder unless the branch already has them.`;
}

/**
 * A chat with something said in it can be handed to another agent. With the session's threads given, that
 * counts the whole chat, across the agents it moved through; without them, only the current thread.
 */
export function canHandOff(
  session: Pick<AgentSession, "thread" | "threads">,
  messages: readonly ThreadMessageProjection[] | undefined,
): boolean {
  if (!session.thread) return false;
  const ids = new Set(conversationThreads(session.thread, session.threads).map((thread) => thread.threadId));
  return (messages ?? []).some(
    (message) =>
      ids.has(message.threadId) && (message.role === "user" || message.role === "assistant") && message.text.trim(),
  );
}

/** A first message as typed into an agent CLI, which cannot take attachments. */
export function inlineFirstMessage(text: string, file: FirstMessageFile | undefined): string {
  return file ? `${text}\n\n${file.name}:\n\n${file.text.trim()}` : text;
}
