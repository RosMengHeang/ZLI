import { type ReplacedRange, replacedIndexes, replaceNote } from "@zli-v2/client-runtime";

import type { TranscriptItem } from "./transcript.js";

const LATEST_NOTE =
  "The person edited their previous message. This message replaces it: follow this version, and undo or drop what you did for the earlier one where it no longer applies.";

export type EditPlan = {
  /** What only the agent reads with the new version. */
  note: string;
  /** What the new version replaces in the chat, for a message that others came after. */
  range: ReplacedRange | undefined;
};

/** How the new version of a sent message goes out. The desktop says the same to the agent. */
export function editPlan(items: readonly TranscriptItem[], edit: { messageId: string; text: string }): EditPlan {
  const last = items.findLast((item) => item.kind === "message" && item.message.role === "user");
  if (!last || last.key === edit.messageId) return { note: LATEST_NOTE, range: undefined };
  return { note: replaceNote(edit.text), range: { from: edit.messageId, after: last.key } };
}

/** The rows an edit of an older message replaced. */
export function replacedKeys(items: readonly TranscriptItem[], ranges: readonly ReplacedRange[]): ReadonlySet<string> {
  if (ranges.length === 0) return NONE;
  const timeline = items.map((item) =>
    item.kind === "message" ? { kind: item.kind, message: item.message } : ({ kind: "work" } as const),
  );
  const keys = new Set<string>();
  for (const index of replacedIndexes(timeline, ranges)) {
    const item = items[index];
    if (item) keys.add(item.key);
  }
  return keys;
}

const NONE: ReadonlySet<string> = new Set();

/** The phone's safe storage takes about 2 KB a value, so the oldest edits are forgotten first. */
const MAX_STORED_CHARS = 1_900;

export function parseRanges(raw: string | null): ReplacedRange[] {
  try {
    const value: unknown = JSON.parse(raw ?? "[]");
    if (!Array.isArray(value)) return [];
    return value.flatMap((entry) =>
      Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string"
        ? [{ from: entry[0], after: entry[1] }]
        : [],
    );
  } catch {
    return [];
  }
}

export function storeRanges(ranges: readonly ReplacedRange[]): string {
  let kept = [...ranges];
  let raw = JSON.stringify(kept.map(({ from, after }) => [from, after]));
  while (raw.length > MAX_STORED_CHARS && kept.length > 1) {
    kept = kept.slice(1);
    raw = JSON.stringify(kept.map(({ from, after }) => [from, after]));
  }
  return raw;
}
