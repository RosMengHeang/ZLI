/**
 * At most this much context before the match, so it stays in view on a narrow sidebar row. The snippet starts
 * at a word inside it; the rest of the row shows what follows the match.
 */
const BEFORE_CHARS = 14;
const SNIPPET_CHARS = 120;

export type MessageMatch = {
  messageId: string;
  /** The text around the match on one line, with the match at `start` for `length` characters. */
  snippet: string;
  start: number;
  length: number;
};

type SearchableMessage = { messageId: string; threadId: string; role: string; text: string };

/**
 * The newest user or agent message of each thread whose text contains `needle`, ignoring case. Nothing is
 * indexed: the scan reads the messages the window already holds, once per search.
 */
export function newestMatches(
  messages: readonly SearchableMessage[] | undefined,
  needle: string,
): ReadonlyMap<string, MessageMatch> {
  // The sidebar draws again while a search is open; the same messages and words give the same answer.
  if (last && last.messages === messages && last.needle === needle) return last.found;
  const found = scan(messages, needle);
  last = { messages, needle, found };
  return found;
}

let last:
  | { messages: readonly SearchableMessage[] | undefined; needle: string; found: ReadonlyMap<string, MessageMatch> }
  | undefined;

function scan(messages: readonly SearchableMessage[] | undefined, needle: string): ReadonlyMap<string, MessageMatch> {
  const found = new Map<string, MessageMatch>();
  const wanted = needle.trim().toLowerCase();
  if (!messages || wanted.length < 2) return found;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || found.has(message.threadId)) continue;
    if (message.role !== "user" && message.role !== "assistant") continue;
    const at = message.text.toLowerCase().indexOf(wanted);
    if (at === -1) continue;
    found.set(message.threadId, snippetAround(message.messageId, message.text, at, wanted.length));
  }
  return found;
}

function snippetAround(messageId: string, text: string, at: number, length: number): MessageMatch {
  const earliest = Math.max(0, at - BEFORE_CHARS);
  const wordStart = earliest === 0 ? 0 : text.slice(earliest, at).search(/\s\S/u);
  const from = wordStart === -1 ? at : earliest + wordStart + (earliest === 0 ? 0 : 1);
  const raw = text.slice(from, from + SNIPPET_CHARS);
  const lead = from > 0 ? "…" : "";
  // Collapsing whitespace before the match moves it, so the match is found again in the collapsed text.
  const before = collapse(raw.slice(0, at - from));
  const match = collapse(raw.slice(at - from, at - from + length));
  const after = collapse(raw.slice(at - from + length));
  const tail = from + SNIPPET_CHARS < text.length ? "…" : "";
  const head = `${lead}${before.trimStart()}`;
  return { messageId, snippet: `${head}${match}${after.trimEnd()}${tail}`, start: head.length, length: match.length };
}

function collapse(text: string): string {
  return text.replace(/\s+/gu, " ");
}
