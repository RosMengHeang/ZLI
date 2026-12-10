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

export type SelectionRect = {
  top: number;
  left: number;
  bottom: number;
  width: number;
};

export type CapturedSelection = {
  quote: ChatQuote;
  rect: SelectionRect;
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

const IGNORED_SELECTOR = "button, input, textarea, select, [data-citation-ignore]";

function elementOf(node: Node | null): HTMLElement | null {
  if (!node) return null;
  return node.nodeType === Node.ELEMENT_NODE ? (node as HTMLElement) : node.parentElement;
}

/**
 * Reads the current browser text selection if it lives inside one message in `container` and is not inside
 * interactive chrome (buttons, context tags, footers). Returns the quote and its viewport rect.
 */
export function captureSelectionQuote(container: HTMLElement | null): CapturedSelection | undefined {
  if (!container || typeof window === "undefined") return undefined;
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return undefined;
  const raw = selection.toString();
  const text = clipQuoteText(raw);
  if (!text) return undefined;

  const range = selection.getRangeAt(0);
  const startEl = elementOf(range.startContainer);
  const endEl = elementOf(range.endContainer);
  if (!startEl || !endEl) return undefined;
  if (!container.contains(startEl) || !container.contains(endEl)) return undefined;
  if (startEl.closest(IGNORED_SELECTOR) || endEl.closest(IGNORED_SELECTOR)) return undefined;

  const startMessage = startEl.closest<HTMLElement>("[data-citation-message]");
  const endMessage = endEl.closest<HTMLElement>("[data-citation-message]");
  if (!startMessage || startMessage !== endMessage) return undefined;
  if (!container.contains(startMessage)) return undefined;

  const messageId = startMessage.dataset.citationMessage;
  if (!messageId) return undefined;
  const role = startMessage.dataset.citationRole === "user" ? "user" : "assistant";

  const rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return undefined;

  return {
    quote: {
      id: quoteKey(messageId, text),
      text,
      messageId,
      role,
    },
    rect: {
      top: rect.top,
      left: rect.left,
      bottom: rect.bottom,
      width: rect.width,
    },
  };
}

/** Scrolls a cited message into view inside `container` and briefly highlights it. */
export function flashCitedMessage(container: HTMLElement | null, messageId: string): boolean {
  if (!container || !messageId) return false;
  const escaped =
    typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(messageId)
      : messageId.replaceAll('"', '\\"');
  const target = container.querySelector<HTMLElement>(`[data-citation-message="${escaped}"]`);
  if (!target) return false;
  if (typeof target.scrollIntoView === "function") {
    target.scrollIntoView({ behavior: "smooth", block: "center" });
  }
  target.classList.remove("is-citation-flash");
  // Force reflow when jumping to the same message twice in a row.
  void target.offsetWidth;
  target.classList.add("is-citation-flash");
  window.setTimeout(() => target.classList.remove("is-citation-flash"), 1_600);
  return true;
}
