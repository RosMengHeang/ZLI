import type {
  ReviewProjection,
  ThreadActivityProjection,
  ThreadMessageProjection,
  ThreadProjection,
} from "@zli-v2/contracts";

/**
 * The threads of one chat, oldest first: the thread itself and the ones it carries on, from each time the
 * person moved the chat to another agent or model.
 */
export function conversationThreads(
  thread: ThreadProjection,
  threads: readonly ThreadProjection[] | undefined,
): ThreadProjection[] {
  const chain = [thread];
  const seen = new Set([thread.threadId]);
  let current = thread;
  while (current.continues && !seen.has(current.continues)) {
    const earlier = threads?.find((candidate) => candidate.threadId === current.continues);
    if (!earlier) break;
    chain.unshift(earlier);
    seen.add(earlier.threadId);
    current = earlier;
  }
  return chain;
}

/** Older messages are dropped first; the newest ones carry what the next agent needs most. */
export const HANDOFF_CHAR_BUDGET = 60_000;
const MESSAGE_CHAR_LIMIT = 8_000;

function trimMessage(text: string): string {
  const trimmed = text.trim();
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
    return [`## ${who}\n\n${body}`];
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

/** Room for the record of the work, apart from the conversation's own. */
export const WORK_RECORD_CHAR_BUDGET = 12_000;
const RECORD_COMMANDS = 15;
const RECORD_FAILURES = 3;
const RECORD_FILES = 60;
const FAILURE_CHARS = 1_500;
const LINE_CHARS = 300;

const oneLine = (text: string): string => {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length > LINE_CHARS ? `${line.slice(0, LINE_CHARS)}…` : line;
};

const stepName = (step: ThreadActivityProjection): string => oneLine(step.command ?? step.title);

/**
 * What the agents of a chat did, for the next one: the plan, the files changed, the commands run and how they
 * ended. Only failures carry output, since the text goes to another provider. Undefined when nothing was done.
 */
export function workRecord(input: {
  /** The chat's steps, oldest first, across every agent it went through. */
  activities: readonly ThreadActivityProjection[];
  /** The folder's changes as ZLI last read them. */
  review?: Pick<ReviewProjection, "files"> | undefined;
}): string | undefined {
  const { activities, review } = input;
  const sections: string[] = [];

  const cutOff = activities.findLast((step) => step.kind !== "reasoning");
  if (cutOff?.status === "running") sections.push(`## Cut off while running\n\n- ${stepName(cutOff)}`);

  const todos = activities.findLast((step) => step.todos !== undefined)?.todos ?? [];
  if (todos.length > 0) {
    const mark = { completed: "[x]", in_progress: "[ ] (in progress)", pending: "[ ]" } as const;
    sections.push(`## Plan\n\n${todos.map((todo) => `- ${mark[todo.status]} ${oneLine(todo.text)}`).join("\n")}`);
  }

  const failed = activities.filter((step) => step.status === "failed" && step.detail?.trim()).slice(-RECORD_FAILURES);
  const failures = failed.map((step) => {
    const output = step.detail?.trim() ?? "";
    const tail = output.length > FAILURE_CHARS ? `…${output.slice(-FAILURE_CHARS)}` : output;
    return `${stepName(step)}\n\n${tail.replace(/^/gmu, "    ")}`;
  });
  if (failures.length > 0) sections.push(`## Latest failures\n\n${failures.join("\n\n")}`);

  const reviewed = (review?.files ?? []).map((file) => `${file.path} (${file.kind})`);
  const edited = activities.flatMap((step) => (step.kind === "file-edit" ? (step.files ?? []) : []));
  const files = reviewed.length > 0 ? reviewed : [...new Set(edited)];
  if (files.length > 0) {
    const more = files.length - RECORD_FILES;
    const lines = files.slice(0, RECORD_FILES).map((file) => `- ${oneLine(file)}`);
    if (more > 0) lines.push(`- and ${more} more`);
    sections.push(`## Files changed\n\n${lines.join("\n")}`);
  }

  const outcome = { completed: "passed", failed: "failed", running: "cut off" } as const;
  const commands = activities.filter((step) => step.kind === "command").slice(-RECORD_COMMANDS);
  if (commands.length > 0)
    sections.push(
      `## Latest commands\n\n${commands.map((step) => `- ${outcome[step.status]}: ${stepName(step)}`).join("\n")}`,
    );

  if (sections.length === 0) return undefined;
  const text = sections.join("\n\n");
  return text.length > WORK_RECORD_CHAR_BUDGET ? `${text.slice(0, WORK_RECORD_CHAR_BUDGET)}\n…` : text;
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
  /** What the agents did, from workRecord. */
  record?: string | undefined;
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
    `You are taking over this chat from ${who}, ${movedText(input.branch, input.movedFrom)} ${input.record ? "A record of the work and the conversation so far are below" : "The conversation so far is below"}, oldest first. Files may have changed since, so check them before you rely on it. Then answer the person's new message, which follows.`,
    ...(input.record ? [`<work-so-far>\n${input.record}\n</work-so-far>`] : []),
    `<earlier-conversation>\n${pinned}${transcript.text}\n</earlier-conversation>`,
    "The person's new message:",
  ].join("\n\n");
}

/** Where a carried-on chat now works: the same folder, or a folder the person moved it to. */
export function movedText(branch: string, movedFrom: string | undefined): string {
  return movedFrom === undefined
    ? `in the same folder, on branch ${branch}.`
    : `on branch ${branch}. The person moved the chat here from ${movedFrom}, which is in another folder: changes made there, committed or not, are not in this folder unless the branch already has them.`;
}
