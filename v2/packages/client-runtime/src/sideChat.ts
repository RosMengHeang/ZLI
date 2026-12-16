import { type PermissionMode, redactSecrets, type ThreadMessageProjection } from "@zli-v2/contracts";

/** Older messages are dropped first; the newest ones carry what the next agent needs most. */
export const HANDOFF_CHAR_BUDGET = 60_000;
const MESSAGE_CHAR_LIMIT = 8_000;

/** One message as another agent reads it: secrets hidden, and the middle of a very long one left out. */
export function trimTranscriptMessage(text: string): string {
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
    const body = [trimTranscriptMessage(message.text), ...files].filter(Boolean).join("\n");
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

/**
 * How much of the main chat a side chat reads as text, when its agent cannot fork the main chat's own session.
 * The newest messages are kept when it is longer.
 */
export const SIDE_CONTEXT_CHAR_BUDGET = 150_000;
/** How much of what the main chat said since the last side answer a follow-up carries. */
export const SIDE_UPDATE_CHAR_BUDGET = 12_000;

const READ_ONLY_RULE =
  "Do not edit files, run commands that change anything, or start the work yourself. If a good answer needs more than a quick look, say so.";
/** A side chat given more than read access may act, but only when asked: the main chat owns the work. */
const ACTING_RULE =
  "Change files or run commands only when the person asks for it here. The main chat owns the work, so leave it alone otherwise.";

type NameOf = (message: ThreadMessageProjection) => string;

/** Who the side chat is beside, and who it is, so it can pass a message on to the main chat. */
export type SideRulesInput = {
  permissionMode?: PermissionMode;
  /** The main chat's agent id and name. */
  main?: { id: string; name: string } | undefined;
  /** The side chat's own agent id, which signs what it sends. */
  self?: string | undefined;
};

/**
 * What the side chat is, sent with its first question. It has the main chat's conversation, as its own session
 * or as text, and can pass a message on to the main chat when the person asks it to.
 */
export function sideQuestionRules({ permissionMode = "read-only", main, self }: SideRulesInput = {}): string {
  const name = main ? ` (${main.name})` : "";
  const rules = [
    `You are a side chat beside the main chat${name}. You have its conversation so far, but you are not part of it: nothing you say here is added to it. Answer the person's side questions briefly and directly.`,
    permissionMode === "read-only" ? READ_ONLY_RULE : ACTING_RULE,
  ];
  if (main) {
    const signed = self ? `, as "${self}"` : "";
    const shell = self ? ` --as ${self}` : "";
    rules.push(
      `When the person asks you to pass something on to the main chat, such as "tell it to implement this when it is done", send it with the message_agent tool (agent "${main.id}"${signed}), or with \`zli send ${main.id}${shell} "<message>"\` where you only have a shell. Write it as an instruction the main chat can act on without this side chat. A busy main chat gets it after its current turn. Send nothing unless the person asks.`,
    );
  }
  return rules.join(" ");
}

/**
 * The main chat so far as text, for a side chat whose agent could not fork the main chat's own session. The server
 * drops it when the fork was native, so the conversation is never read twice.
 */
export function sideQuestionTranscript(messages: readonly ThreadMessageProjection[], nameOf: NameOf): string {
  const transcript = handoffTranscript(messages, nameOf, SIDE_CONTEXT_CHAR_BUDGET);
  return transcript.included > 0
    ? `The main chat so far:\n<main-chat>\n${transcript.text}\n</main-chat>`
    : "The main chat has no messages yet.";
}

/**
 * What the main chat said after the message with `afterId`, sent with a follow-up so the side agent keeps up.
 * Undefined when nothing new was said, or when `afterId` is gone (the chat was edited), which sends nothing extra.
 */
export function sideQuestionUpdate(
  messages: readonly ThreadMessageProjection[],
  afterId: string | undefined,
  nameOf: NameOf,
): string | undefined {
  const start = afterId === undefined ? 0 : messages.findIndex((message) => message.messageId === afterId) + 1;
  if (start === 0 && afterId !== undefined) return undefined;
  const fresh = messages.slice(start);
  const transcript = handoffTranscript(fresh, nameOf, SIDE_UPDATE_CHAR_BUDGET);
  if (transcript.included === 0) return undefined;
  return [
    "The main chat moved on since your last answer. Its new messages, oldest first:",
    `<main-chat-update>\n${transcript.text}\n</main-chat-update>`,
    "The next side question:",
  ].join("\n\n");
}
