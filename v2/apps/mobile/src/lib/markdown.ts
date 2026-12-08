export type InlineToken =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "bold"; text: string }
  | { kind: "italic"; text: string }
  | { kind: "link"; label: string; url: string };

export type MarkdownBlock =
  | { kind: "heading"; level: 1 | 2 | 3; text: string }
  | { kind: "code"; language: string; code: string }
  | { kind: "list"; ordered: boolean; start: number; items: string[] }
  | { kind: "paragraph"; text: string };

const HEADING = /^(#{1,3})\s+(.+)$/u;
const FENCE = /^(`{3,}|~{3,})([^\n]*)$/u;
const BULLET = /^\s*[-*]\s+(.+)$/u;
const ORDERED = /^\s*(\d+)\.\s+(.+)$/u;

/** Splits a Markdown message into display blocks, tolerating unclosed streaming code fences. */
export function parseMarkdownBlocks(source: string): MarkdownBlock[] {
  const lines = source.replace(/\r\n/gu, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let paragraph: string[] = [];

  const flushParagraph = () => {
    const text = paragraph.join("\n").trim();
    if (text) blocks.push({ kind: "paragraph", text });
    paragraph = [];
  };

  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";

    const fence = FENCE.exec(line.trim());
    if (fence) {
      flushParagraph();
      const marker = fence[1] ?? "```";
      const fenceChar = marker[0] ?? "`";
      const closePattern = new RegExp(`^${fenceChar}{${marker.length},}\\s*$`, "u");
      const language = (fence[2] ?? "").trim().split(/\s+/u)[0] ?? "";
      const codeLines: string[] = [];
      index += 1;
      while (index < lines.length && !closePattern.test((lines[index] ?? "").trim())) {
        codeLines.push(lines[index] ?? "");
        index += 1;
      }
      if (index < lines.length) index += 1;
      blocks.push({ kind: "code", language, code: codeLines.join("\n") });
      continue;
    }

    if (!line.trim()) {
      flushParagraph();
      index += 1;
      continue;
    }

    const heading = HEADING.exec(line.trim());
    if (heading) {
      flushParagraph();
      const level = Math.min(3, Math.max(1, (heading[1] ?? "#").length)) as 1 | 2 | 3;
      blocks.push({ kind: "heading", level, text: (heading[2] ?? "").trim() });
      index += 1;
      continue;
    }

    if (BULLET.test(line)) {
      flushParagraph();
      const items: string[] = [];
      while (index < lines.length) {
        const match = BULLET.exec(lines[index] ?? "");
        if (!match) break;
        items.push((match[1] ?? "").trim());
        index += 1;
      }
      blocks.push({ kind: "list", ordered: false, start: 1, items });
      continue;
    }

    const firstOrdered = ORDERED.exec(line);
    if (firstOrdered) {
      flushParagraph();
      const parsedStart = Number.parseInt(firstOrdered[1] ?? "1", 10);
      const start = Number.isNaN(parsedStart) ? 1 : parsedStart;
      const items: string[] = [];
      while (index < lines.length) {
        const match = ORDERED.exec(lines[index] ?? "");
        if (!match) break;
        items.push((match[2] ?? "").trim());
        index += 1;
      }
      blocks.push({ kind: "list", ordered: true, start, items });
      continue;
    }

    paragraph.push(line);
    index += 1;
  }

  flushParagraph();
  return blocks;
}

const INLINE = /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[[^\]\n]+\]\((https?:\/\/[^\s)]+)\))/gu;

/** Parses inline code, bold, italic, and http(s) links inside a single text span. */
export function parseInlineTokens(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let cursor = 0;
  for (const match of text.matchAll(INLINE)) {
    const start = match.index ?? 0;
    if (start > cursor) tokens.push({ kind: "text", text: text.slice(cursor, start) });
    const raw = match[0] ?? "";
    if (raw.startsWith("`") && raw.endsWith("`")) {
      tokens.push({ kind: "code", text: raw.slice(1, -1) });
    } else if (raw.startsWith("**") && raw.endsWith("**")) {
      tokens.push({ kind: "bold", text: raw.slice(2, -2) });
    } else if (raw.startsWith("*") && raw.endsWith("*")) {
      tokens.push({ kind: "italic", text: raw.slice(1, -1) });
    } else if (raw.startsWith("[")) {
      const split = raw.indexOf("](");
      const label = split > 1 ? raw.slice(1, split) : raw;
      const url = match[2] ?? "";
      tokens.push({ kind: "link", label, url });
    } else {
      tokens.push({ kind: "text", text: raw });
    }
    cursor = start + raw.length;
  }
  if (cursor < text.length) tokens.push({ kind: "text", text: text.slice(cursor) });
  return tokens;
}
