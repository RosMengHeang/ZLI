import { type ThreadActivityProjection, type ThreadTurnProjection, withoutRoutes } from "@zli-v2/contracts";

import type { TimelineItem } from "../sessions/sessions.js";
import { isAgentHandoffMessage } from "./agentHandoff.js";
import { splitAttachedContext } from "./attachedContext.js";
import { splitAttachedFiles } from "./attachedFiles.js";
import { durationLabel, stepDuration } from "./Thought.js";
import { baseName, exploreCounts } from "./WorkLog.js";

/** One row of the conversation: a timeline item, or an earlier turn's working-out folded into one line. */
export type ChatRow =
  /** `quiet` holds the items after it that say nothing the row does not, so they are not drawn. */
  | { kind: "item"; index: number; quiet?: number[] }
  | { kind: "fold"; key: string; indexes: number[]; activities: ThreadActivityProjection[] };

export type ChatTurns = {
  rows: ChatRow[];
  /** The whole reply of each turn, keyed by the timeline index of its last part, which carries Copy. */
  replies: Map<number, string>;
  /** The messages the person sent, in order, for jumping around a long chat, each with the start of its reply. */
  prompts: { id: string; text: string; reply?: string }[];
  /** Where the latest turn starts in the timeline. */
  latestStart: number;
};

/** A message that starts a turn: the person's, or one another agent sent it to act on, such as a sub-agent's report. */
const isUser = (item: TimelineItem) =>
  item.kind === "message" &&
  (item.message.role === "user" || (item.message.role === "agent" && item.message.prompted === true));
const isReply = (item: TimelineItem) =>
  item.kind === "message" && item.message.role === "assistant" && !item.message.visual;
/** A page or image the agent showed. It never folds away with the steps around it. */
const isShown = (item: TimelineItem) => item.kind === "message" && item.message.visual !== undefined;
/** Work beyond thinking and plan updates, which agents often do after they have already given their answer. */
const isStep = (item: TimelineItem) =>
  item.kind === "work" && item.activities.some((entry) => !entry.todos && entry.kind !== "reasoning");

/** One turn worked out on its own, with indexes counted from the turn's first item. */
type TurnPart = {
  /** The turn's items, compared by identity to tell whether this result still holds. */
  items: readonly TimelineItem[];
  closed: boolean;
  rows: ChatRow[];
  reply: { at: number; text: string } | undefined;
  prompt: ChatTurns["prompts"][number] | undefined;
  /** The rows as last placed in a timeline, and where the turn started there. */
  placed?: { start: number; rows: ChatRow[] };
};

/**
 * Turns worked out before, by their first item. A streamed token changes only the latest turn, so every
 * earlier one is reused instead of being worked out again on each update of a long chat.
 */
const turnParts = new WeakMap<TimelineItem, TurnPart>();
/** What the person typed, without the files and context chips added to it, by message. */
const promptTexts = new WeakMap<object, string>();

function promptText(message: { text: string }): string {
  let text = promptTexts.get(message);
  if (text === undefined) {
    text = withoutRoutes(splitAttachedContext(splitAttachedFiles(message.text).text).body.trim());
    promptTexts.set(message, text);
  }
  return text;
}

/**
 * Splits the timeline into turns at each message the person sent. Once a turn is done, its steps and the
 * remarks between them fold into one row, so what stays in view is the question and the answer, even when the
 * agent did more after answering. The latest turn stays open while the agent is still on it, so its work can be
 * watched.
 */
export function groupTurns(timeline: readonly TimelineItem[], latestDone = false): ChatTurns {
  const rows: ChatRow[] = [];
  const replies = new Map<number, string>();
  const prompts: ChatTurns["prompts"] = [];
  const starts: number[] = [];
  timeline.forEach((item, index) => {
    if (index === 0 || isUser(item)) starts.push(index);
  });
  starts.forEach((start, turn) => {
    const end = starts[turn + 1] ?? timeline.length;
    const closed = turn !== starts.length - 1 || latestDone;
    const first = timeline[start] as TimelineItem;
    let part = turnParts.get(first);
    if (!part || part.closed !== closed || !sameItems(part.items, timeline, start, end)) {
      const earlier = part?.prompt;
      part = workOutTurn(timeline.slice(start, end), closed);
      // The list of messages redraws only when an entry changed, and a reply past its first lines changes none.
      if (earlier && part.prompt && samePrompt(earlier, part.prompt)) part.prompt = earlier;
      turnParts.set(first, part);
    }
    // A turn where it was last time keeps its row objects, so a long chat allocates nothing for it.
    if (part.placed?.start !== start)
      part.placed = {
        start,
        rows: moveRows(part.rows, start),
      };
    for (const row of part.placed.rows) rows.push(row);
    if (part.reply) replies.set(start + part.reply.at, part.reply.text);
    if (part.prompt) prompts.push(part.prompt);
  });
  return { rows, replies, prompts, latestStart: starts.at(-1) ?? 0 };
}

function moveRows(rows: readonly ChatRow[], by: number): ChatRow[] {
  return rows.map((row) =>
    row.kind === "item"
      ? {
          kind: "item",
          index: by + row.index,
          ...(row.quiet ? { quiet: row.quiet.map((index) => by + index) } : {}),
        }
      : { ...row, indexes: row.indexes.map((index) => by + index) },
  );
}

function samePrompt(left: ChatTurns["prompts"][number], right: ChatTurns["prompts"][number]): boolean {
  return left.id === right.id && left.text === right.text && left.reply === right.reply;
}

function sameItems(items: readonly TimelineItem[], timeline: readonly TimelineItem[], start: number, end: number) {
  if (items.length !== end - start) return false;
  for (let index = start; index < end; index += 1) if (items[index - start] !== timeline[index]) return false;
  return true;
}

const MAX_QUIET_REPLY = 200;

/**
 * How many items only handed the person's words to a sub-agent, counted from the start. Anything else among them,
 * such as a failed hand-over, a longer answer, or other work, makes it none, so they are drawn in full. What the
 * agent goes on to say by itself, as when that sub-agent reports, is a turn of its own and is not counted.
 */
function passedOn(items: readonly TimelineItem[]): number {
  const [first, ...rest] = items;
  if (first?.kind !== "message" || !first.message.toSubAgent) return 0;
  let turnId: string | undefined;
  let count = 1;
  let passed = false;
  let said = 0;
  for (const item of rest) {
    const itsTurn = item.kind === "message" ? item.message.turnId : item.turnId;
    turnId ??= itsTurn;
    if (itsTurn !== undefined && itsTurn !== turnId) break;
    count += 1;
    if (item.kind === "message") {
      if (!isReply(item)) return 0;
      said += item.message.text.trim().length;
      continue;
    }
    for (const step of item.activities) {
      if (step.kind === "reasoning") continue;
      if (step.status !== "completed") return 0;
      if (/^SendMessage\b/u.test(step.title)) {
        // Claude calls the step done even when it refused the message, as for a sub-agent that was stopped.
        if (/"success"\s*:\s*false/u.test(step.detail ?? "")) return 0;
        passed = true;
      } else if (!step.input?.some((field) => field.key === "query" && field.value.includes("SendMessage"))) return 0;
    }
  }
  return passed && said <= MAX_QUIET_REPLY ? count : 0;
}

/** One turn's rows, its reply, and its entry in the list of messages, from the items it holds. */
function workOutTurn(items: readonly TimelineItem[], closed: boolean): TurnPart {
  const rows: ChatRow[] = [];
  const first = items[0];
  const bodyStart = first && isUser(first) ? 1 : 0;
  if (bodyStart > 0) rows.push({ kind: "item", index: 0 });

  let lastWork = -1;
  let lastStep = -1;
  let lastReply = -1;
  const others: number[] = [];
  const parts: string[] = [];
  for (let index = bodyStart; index < items.length; index += 1) {
    const item = items[index];
    if (!item) continue;
    if (item.kind === "work") {
      lastWork = index;
      if (isStep(item)) lastStep = index;
    } else if (isReply(item)) {
      lastReply = index;
      parts.push(item.message.text.trim());
    } else if (!isShown(item)) others.push(index);
  }
  let prompt: TurnPart["prompt"];
  if (first?.kind === "message" && first.message.role === "user" && !isAgentHandoffMessage(first.message)) {
    const text = promptText(first.message);
    if (text)
      prompt = {
        id: first.message.messageId,
        text,
        ...(parts.length > 0 ? { reply: parts.join("\n\n").slice(0, 600) } : {}),
      };
  }
  const handed = passedOn(items);
  if (handed > 0 && (closed || handed < items.length)) {
    const after = workOutTurn(items.slice(handed), closed);
    return {
      items,
      closed,
      rows: [
        { kind: "item", index: 0, quiet: items.slice(1, handed).map((_, index) => index + 1) },
        ...moveRows(after.rows, handed),
      ],
      reply: after.reply && { ...after.reply, at: after.reply.at + handed },
      prompt,
    };
  }
  const foldable = !others.some((index) => index < lastWork);
  const reply =
    (closed || lastReply > lastWork) && parts.length > 0 ? { at: lastReply, text: parts.join("\n\n") } : undefined;

  // A note from another agent or the system in the middle of the steps keeps the turn open, so it is never hidden.
  const foldEnd = closed && foldable && lastWork >= bodyStart ? lastWork : -1;
  // The answer is what the agent said after its last step, or its last words when it ended on a step.
  const answerStart = lastReply > lastStep ? lastStep + 1 : lastReply;
  const keptInView: number[] = [];
  if (foldEnd >= 0) {
    const indexes: number[] = [];
    const activities: ThreadActivityProjection[] = [];
    for (let index = bodyStart; index <= foldEnd; index += 1) {
      const item = items[index];
      if (!item) continue;
      if (isShown(item) || (isReply(item) && index >= answerStart)) {
        keptInView.push(index);
        continue;
      }
      indexes.push(index);
      if (item.kind === "work") activities.push(...item.activities);
    }
    const firstWork = items.slice(bodyStart, foldEnd + 1).find((item) => item.kind === "work");
    rows.push({ kind: "fold", key: `fold-${firstWork?.kind === "work" ? firstWork.key : "0"}`, indexes, activities });
  }
  for (const index of keptInView) rows.push({ kind: "item", index });
  for (let index = Math.max(bodyStart, foldEnd + 1); index < items.length; index += 1)
    rows.push({ kind: "item", index });
  return { items, closed, rows, reply, prompt };
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** A folded turn in a few words: "Explored 3 files · Edited routes.ts · Ran 2 commands". */
export function trailSummary(all: readonly ThreadActivityProjection[]): string {
  // Thinking is not something the agent did to the project, so it only names a turn that did nothing else.
  const activities = all.filter((entry) => entry.kind !== "reasoning");
  if (activities.length === 0 && all.length > 0) return "Thought";
  const explored = activities.filter(
    (entry) => entry.kind === "file-read" || entry.kind === "search" || entry.kind === "web",
  );
  const edited = new Set<string>();
  let unnamedEdits = 0;
  let commands = 0;
  let tools = 0;
  let failed = 0;
  for (const entry of activities) {
    if (entry.status === "failed") failed += 1;
    if (entry.kind === "file-edit") {
      if (entry.files?.length) for (const file of entry.files) edited.add(file);
      else unnamedEdits += 1;
    } else if (entry.kind === "command") commands += 1;
    else if (entry.kind === "tool") tools += 1;
  }
  const parts: string[] = [];
  if (explored.length > 0) parts.push(`Explored ${exploreCounts(explored)}`);
  const edits = edited.size + unnamedEdits;
  const [onlyFile] = edited;
  if (edits === 1 && onlyFile) parts.push(`Edited ${baseName(onlyFile)}`);
  else if (edits > 0) parts.push(`Edited ${plural(edits, "file", "files")}`);
  if (commands > 0) parts.push(`Ran ${plural(commands, "command", "commands")}`);
  if (tools > 0) parts.push(`Used ${plural(tools, "tool", "tools")}`);
  if (failed > 0) parts.push(`${failed} failed`);
  return parts.join(" · ") || plural(activities.length, "step", "steps");
}

/** "Worked for 1m 05s", for a turn that has ended and took at least a second. */
export function workedFor(turn: ThreadTurnProjection | undefined): string | undefined {
  const label = turn ? durationLabel(stepDuration(turn)) : undefined;
  return label ? `Worked for ${label}` : undefined;
}

/** The first line of a message, for the list of messages to jump to. */
export function promptLabel(text: string): string {
  const line = text
    .split(/\r?\n/u)
    .map((value) => value.trim())
    .find(Boolean);
  return line ?? "";
}
