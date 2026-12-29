import { attachedSection, QUOTE_KIND } from "./attachedContext.js";

/** Maximum characters kept per cited snippet so huge selections cannot overflow provider input limits. */
export const MAX_QUOTE_CHARS = 4_000;
const LABEL_MAX_CHARS = 44;

export type ChatQuote = {
  id: string;
  text: string;
  messageId: string;
  role: "user" | "assistant";
  /** Optional comment attached to this specific quote before sending. */
  note?: string | undefined;
};

/** Normalizes line endings, trims surrounding space, and clips overly long selections. */
export function clipQuoteText(text: string): string {
  const normalized = text.replace(/\r\n?/gu, "\n").trim();
  if (normalized.length <= MAX_QUOTE_CHARS) return normalized;
  return `${normalized.slice(0, MAX_QUOTE_CHARS).trimEnd()}\n(cut at ${MAX_QUOTE_CHARS.toLocaleString("en-US")} characters)`;
}

/** Short single-line preview shown on composer chips and sent quote tags. */
export function quoteLabel(text: string): string {
  const singleLine = text.replace(/\s+/gu, " ").trim();
  if (!singleLine) return "Quote";
  const clipped =
    singleLine.length > LABEL_MAX_CHARS ? `${singleLine.slice(0, LABEL_MAX_CHARS - 1).trimEnd()}…` : singleLine;
  return `“${clipped}”`;
}

/** Stable deduplication key for a cited span from a specific message. */
export function quoteKey(messageId: string, text: string): string {
  return `quote:${messageId}:${text.replace(/\s+/gu, " ").trim()}`;
}

/**
 * Formats a cited snippet as a `<zli-context kind="quote">` block. Agents read plain Markdown blockquotes
 * (with any user note underneath), while the chat UI renders it as an expandable quote tag with Go to source.
 */
export function quoteBlock(quote: ChatQuote): string {
  const clipped = clipQuoteText(quote.text);
  const who = quote.role === "user" ? "you" : "the assistant";
  const quoted = clipped
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
  const note = quote.note?.trim();
  const body = note
    ? `### Context: Quoted from ${who}\n\n${quoted}\n\nComment: ${note}`
    : `### Context: Quoted from ${who}\n\n${quoted}`;
  return attachedSection(QUOTE_KIND, quoteLabel(clipped), body, quote.messageId);
}
