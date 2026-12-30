import { contextCarry, type ThreadMessageProjection, type ThreadProjection } from "@zli-v2/contracts";

import { COMPACT_PATTERN, isCompactionRequest, SUMMARY_REQUEST_HEAD } from "./chatView.js";
import type { ContextUsage } from "./contextUsage.js";

/**
 * Compacting a chat: the agent swaps the conversation it carries for a short summary, so the next turns
 * start with room in the context window.
 *
 * Native: the agent's CLI compacts its own session when it gets "/compact" (the server reports it as
 * `capabilities.compaction`, and maps it to the agent's own name for it). Everything else: ZLI asks the agent
 * for a summary as one turn, then carries the chat on in a fresh session of the same agent and model, which
 * reads the summary instead of the full history.
 *
 *   agent                    native command   focus text after it
 *   claude-code              /compact         yes
 *   codex                    /compact         no (thread/compact/start)
 *   copilot, kimi,           /compact         yes
 *   antigravity, vibe
 *   qwen                     /compress        yes (the server sends /compress)
 *   grok, goose, opencode,   /compact         no
 *   devin
 *   gemini, cursor-agent,    none             summary way; the focus goes into ZLI's summary request
 *   droid, anything else
 *
 * "/compact keep the API decisions" passes its focus on where the agent takes one (`compactionInstructions`).
 */
export const COMPACT_COMMAND = "/compact";

export const SUMMARY_REQUEST = [
  `${SUMMARY_REQUEST_HEAD} write a summary that a fresh session of you can continue from, without the messages above.`,
  "Cover what the person asked for, what was decided and why, the files changed, where the work stands, and what is left to do. Keep exact names, paths, commands, and errors. Use short sections with plain headings.",
  "Reply with the summary only. Do not change any files or run anything.",
].join("\n\n");

export type CompactionMode = "native" | "summary";

export function compactionMode(thread: Pick<ThreadProjection, "capabilities">): CompactionMode {
  return contextCarry(thread.capabilities).compaction;
}

/** The focus text after "/compact", if any. */
export function compactFocus(text: string): string | undefined {
  return COMPACT_PATTERN.exec(text.trim())?.[1]?.trim() || undefined;
}

/** Whether this chat's way of compacting can carry focus text. ZLI's own summary request always can. */
export function takesCompactFocus(thread: Pick<ThreadProjection, "capabilities">): boolean {
  return contextCarry(thread.capabilities).compactionFocus;
}

/** What the chat sends to compact: the agent's "/compact" or ZLI's summary request, with the focus where it fits. */
export function compactRequestText(thread: Pick<ThreadProjection, "capabilities">, focus: string | undefined): string {
  const kept = focus && takesCompactFocus(thread) ? focus : undefined;
  if (compactionMode(thread) === "summary") {
    return kept ? `${SUMMARY_REQUEST}\n\nPay most attention to this: ${kept}` : SUMMARY_REQUEST;
  }
  return kept ? `${COMPACT_COMMAND} ${kept}` : COMPACT_COMMAND;
}

/**
 * Context windows of models whose agents do not always report one, from the providers' model pages. Only
 * used when the agent's own report leaves the window out.
 */
const KNOWN_WINDOWS: ReadonlyArray<readonly [RegExp, number]> = [
  [/\[1m\]$/iu, 1_000_000],
  [/^(claude-)?(opus|sonnet|haiku)|^claude-/iu, 200_000],
  [/^gemini-(2\.5|3)/iu, 1_048_576],
  [/^kimi-k2/iu, 262_144],
  [/^grok-4|^grok-code-fast/iu, 256_000],
];

export function knownContextWindow(model: string | undefined): number | undefined {
  if (!model) return undefined;
  return KNOWN_WINDOWS.find(([pattern]) => pattern.test(model))?.[1];
}

/** The context the meter shows: the agent's own window when it reports one, else the model's known window. */
export function withKnownWindow(
  context: ContextUsage | undefined,
  model: string | undefined,
): ContextUsage | undefined {
  if (!context || context.window) return context;
  const window = knownContextWindow(model);
  return window ? { ...context, window } : context;
}

/** From this share of the window the chat says the context is running low, as the meter turns amber. */
export const CONTEXT_LOW_AT = 0.8;

/**
 * What the chat says once the context is running low, or undefined. Quiet while a compaction is under way or
 * just done, and when the agent does not report a window to measure against.
 */
export function contextLowNote(input: {
  context: ContextUsage | undefined;
  /** The share automatic compacting starts at, when it is on. */
  autoAt: number | undefined;
  /** Compacting is under way, or the chat was just compacted. */
  quiet: boolean;
}): string | undefined {
  const { context } = input;
  if (input.quiet || !context?.window) return undefined;
  const share = context.tokens / context.window;
  if (share < CONTEXT_LOW_AT) return undefined;
  const percent = Math.min(100, Math.round(share * 100));
  const next =
    input.autoAt !== undefined && input.autoAt > share
      ? `It compacts by itself at ${Math.round(input.autoAt * 100)}% after a turn ends.`
      : "Compact it to keep room for the work.";
  return `Context is ${percent}% full. ${next} Your requests, instructions and the files you pointed at are kept word for word, and the messages here stay.`;
}

/** The latest request or reply in the thread is a compaction, so another one would compact nothing. */
export function endsWithCompaction(messages: readonly ThreadMessageProjection[]): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role === "system") continue;
    if (isCompactionRequest(message)) return true;
    if (message.role === "assistant") {
      const ask = messages.slice(0, index).findLast((earlier) => earlier.role === "user");
      return ask ? isCompactionRequest(ask) : false;
    }
    return false;
  }
  return false;
}
