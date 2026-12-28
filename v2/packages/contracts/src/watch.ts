import * as z from "zod";

import type { BuddySettings } from "./buddies.js";
import type { ThreadProjection } from "./provider.js";

/**
 * The Primary's watch over the person's chats. ZLI follows what the chats do and posts reports in the Primary's chat;
 * these are the records it keeps for that.
 */

const Id = z.string().min(1).max(200);
const Time = z.string().datetime({ offset: true });

export const WATCH = {
  /** A finished turn shorter than this is not worth a report. */
  minTurnMs: 2 * 60_000,
  /** How long a question or an approval waits before it is reported. */
  askMs: 2 * 60_000,
  /** How long a working chat may show nothing new before it counts as quiet. */
  quietMs: 20 * 60_000,
  /** What happens this close together goes in one report. */
  groupMs: 60_000,
  /** How often in a day the Primary's agent may be started to judge a case. */
  wakesPerDay: 30,
  follows: 20,
  /** Lines in one report. */
  items: 12,
} as const;

export const ReportKind = z.enum(["finished", "failed", "question", "approval", "quiet", "limit", "follow"]);
export type ReportKind = z.infer<typeof ReportKind>;

/** One line of a report: what happened in one chat. */
export const ReportItem = z.object({
  itemId: Id,
  threadId: Id,
  /** What the chat was called then. It still names the chat once that is deleted. */
  title: z.string().min(1).max(200),
  kind: ReportKind,
  /** Reads on from the chat's name, as in "finished. Tests pass." */
  text: z.string().min(1).max(1_000),
  /** The question or approval it is about. */
  requestId: Id.optional(),
  /** Answers the person can pick with one click. */
  choices: z.array(z.string().min(1).max(300)).max(8).optional(),
  /** A message for another project's chat, which goes out only when the person says so. */
  pass: z.object({ to: Id, text: z.string().min(1).max(5_000) }).optional(),
  /** ZLI started the failed chat again. */
  restarted: z.literal(true).optional(),
  /** How it ended, once nothing is left to do about it. */
  settled: z.string().min(1).max(300).optional(),
});
export type ReportItem = z.infer<typeof ReportItem>;
export const Report = z.object({
  items: z.array(ReportItem).min(1).max(WATCH.items),
  /** Ids of the lines that did not fit, so they are not reported again. */
  more: z.array(Id).max(1_000).optional(),
  /** Something about the watch itself, said once under the lines. */
  note: z.string().min(1).max(300).optional(),
});
export type Report = z.infer<typeof Report>;

export const Watch = z.object({
  on: z.boolean(),
  /** When it was last turned on. Nothing from before is reported. */
  since: Time.optional(),
  /** Chats the person took out, by `mutedAs`. */
  muted: z.array(Id),
  /** The Primary has offered to watch, so it does not ask again. */
  offered: z.literal(true).optional(),
});
export type Watch = z.infer<typeof Watch>;
export const DEFAULT_WATCH: Watch = { on: false, muted: [] };

/** What to do once a chat's work is done, asked for by the person. */
export const Follow = z.object({
  followId: Id,
  /** The chat it waits for. */
  watch: Id,
  /** The chat to tell. Left out: the person. */
  to: Id.optional(),
  /** What the watched chat was called then, to name it by once it is deleted. */
  title: z.string().min(1).max(200).optional(),
  note: z.string().max(2_000),
  at: Time,
});
export type Follow = z.infer<typeof Follow>;

/** What a mute is kept under: the chat, which goes on under the same session when it moves to another model. */
export function mutedAs(thread: Pick<ThreadProjection, "threadId" | "sessionId">): string {
  return thread.sessionId ?? thread.threadId;
}

/** Whether the Primary looks after this chat: one of the person's own, watching on, and not taken out. */
export function watches(
  state: { buddySettings?: Pick<BuddySettings, "watch"> | undefined },
  thread: ThreadProjection,
): boolean {
  const watch = state.buddySettings?.watch;
  if (!watch?.on || watch.muted.includes(mutedAs(thread))) return false;
  // Buddies, and whoever started or forked a chat, already look after these.
  if (thread.unattended || thread.buddyChat || thread.forBuddy || thread.startedBy) return false;
  return !thread.joins && !thread.forkOf && !thread.move;
}

/** The report as plain text, for phones and PCs that do not draw report cards. `more` counts what was left out. */
export function reportText(items: readonly ReportItem[], more = 0, note?: string): string {
  const lines = items.map((item) => `- **${item.title}** ${item.text}${item.settled ? ` ${item.settled}` : ""}`);
  return [...lines, ...(more > 0 ? [`and ${more} more`] : []), ...(note ? ["", note] : [])].join("\n");
}

/** The agents ZLI can start with no tools at all, the person's own included. Only these may read a watched chat. */
const BARE_AGENTS: ReadonlySet<string> = new Set(["claude-code", "codex"]);
export function canJudge(provider: string): boolean {
  return BARE_AGENTS.has(provider);
}
