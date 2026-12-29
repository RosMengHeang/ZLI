import type { ReplacedRange } from "@zli-v2/client-runtime";

export { type ReplacedRange, replacedIndexes, replaceNote } from "@zli-v2/client-runtime";

const STORE = "zli.chat.replaced.";

/** The edits a chat remembers, so the dimmed turns stay dimmed after a reload. */
export function loadReplaced(threadId: string): ReplacedRange[] {
  try {
    const raw = localStorage.getItem(STORE + threadId);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (range): range is ReplacedRange => typeof range?.from === "string" && typeof range?.after === "string",
    );
  } catch {
    return [];
  }
}

export function saveReplaced(threadId: string, ranges: readonly ReplacedRange[]): void {
  try {
    localStorage.setItem(STORE + threadId, JSON.stringify(ranges));
  } catch {
    // Without storage the marks last until the chat closes.
  }
}
