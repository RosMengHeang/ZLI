/**
 * The Markdown agents write, read into blocks the phone can draw: headings, paragraphs, lists, quotes,
 * fenced code, tables and rules, with bold, italic, strike, inline code and links inside them. Anything
 * else stays as the text it was, so nothing an agent wrote is lost.
 */

export type Inline =
  | { kind: "text"; text: string }
  | { kind: "strong"; children: Inline[] }
  | { kind: "em"; children: Inline[] }
  | { kind: "strike"; children: Inline[] }
  | { kind: "code"; text: string }
  | { kind: "link"; url: string; children: Inline[] };

export type ListItem = { inline: Inline[]; checked?: boolean };

export type Block =
  | { kind: "heading"; level: number; inline: Inline[] }
  | { kind: "paragraph"; inline: Inline[] }
  | { kind: "code"; language: string | undefined; text: string }
  | { kind: "list"; ordered: boolean; start: number; items: ListItem[] }
  | { kind: "quote"; blocks: Block[] }
  | { kind: "table"; header: Inline[][]; rows: Inline[][][] }
  | { kind: "rule" };

const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)/u;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/u;
const BULLET = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/u;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/u;
const QUOTE = /^\s{0,3}>\s?(.*)$/u;
const TABLE_DIVIDER = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/u;

function cells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/u, "").replace(/\|$/u, "");
  return trimmed.split(/(?<!\\)\|/u).map((cell) => cell.trim().replaceAll("\\|", "|"));
}

export function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/\r\n?/gu, "\n").split("\n");
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length > 0) blocks.push({ kind: "paragraph", inline: parseInline(paragraph.join("\n")) });
    paragraph = [];
  };

  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";

    const fence = FENCE.exec(line);
    if (fence) {
      flush();
      const marker = fence[1] ?? "```";
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !(lines[index] ?? "").trim().startsWith(marker)) {
        body.push(lines[index] ?? "");
        index += 1;
      }
      index += 1;
      blocks.push({ kind: "code", language: fence[2] || undefined, text: body.join("\n") });
      continue;
    }

    if (!line.trim()) {
      flush();
      index += 1;
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      flush();
      blocks.push({ kind: "heading", level: heading[1]?.length ?? 1, inline: parseInline(heading[2] ?? "") });
      index += 1;
      continue;
    }

    if (RULE.test(line)) {
      flush();
      blocks.push({ kind: "rule" });
      index += 1;
      continue;
    }

    if (line.includes("|") && TABLE_DIVIDER.test(lines[index + 1] ?? "")) {
      flush();
      const header = cells(line).map(parseInline);
      const rows: Inline[][][] = [];
      index += 2;
      while (index < lines.length && (lines[index] ?? "").includes("|") && (lines[index] ?? "").trim()) {
        rows.push(cells(lines[index] ?? "").map(parseInline));
        index += 1;
      }
      blocks.push({ kind: "table", header, rows });
      continue;
    }

    if (QUOTE.test(line)) {
      flush();
      const body: string[] = [];
      while (index < lines.length && QUOTE.test(lines[index] ?? "")) {
        body.push(QUOTE.exec(lines[index] ?? "")?.[1] ?? "");
        index += 1;
      }
      blocks.push({ kind: "quote", blocks: parseMarkdown(body.join("\n")) });
      continue;
    }

    const bullet = BULLET.exec(line);
    if (bullet) {
      flush();
      const ordered = /\d/u.test(bullet[2] ?? "");
      const start = ordered ? Number.parseInt(bullet[2] ?? "1", 10) : 1;
      const items: string[] = [];
      while (index < lines.length) {
        const current = lines[index] ?? "";
        const match = BULLET.exec(current);
        if (match && /\d/u.test(match[2] ?? "") === ordered) {
          items.push(match[3] ?? "");
        } else if (match) {
          // A nested list of the other kind reads as part of the item above it.
          items.push(`${items.pop() ?? ""}\n${match[2]} ${match[3]}`);
        } else if (current.trim() && /^\s+/u.test(current) && items.length > 0) {
          items.push(`${items.pop() ?? ""}\n${current.trim()}`);
        } else {
          break;
        }
        index += 1;
      }
      blocks.push({
        kind: "list",
        ordered,
        start,
        items: items.map((item) => {
          const task = /^\[([ xX])\]\s+(.*)$/su.exec(item);
          return task
            ? { inline: parseInline(task[2] ?? ""), checked: task[1] !== " " }
            : { inline: parseInline(item) };
        }),
      });
      continue;
    }

    paragraph.push(line);
    index += 1;
  }
  flush();
  return blocks;
}

type Rule = { pattern: RegExp; make: (match: RegExpExecArray) => Inline };

const INLINE_RULES: Rule[] = [
  { pattern: /`([^`\n]+)`/u, make: (match) => ({ kind: "code", text: match[1] ?? "" }) },
  {
    pattern: /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/u,
    make: (match) => ({ kind: "link", url: match[2] ?? "", children: parseInline(match[1] ?? "") }),
  },
  {
    pattern: /\*\*(?=\S)([\s\S]*?\S)\*\*/u,
    make: (match) => ({ kind: "strong", children: parseInline(match[1] ?? "") }),
  },
  { pattern: /__(?=\S)([\s\S]*?\S)__/u, make: (match) => ({ kind: "strong", children: parseInline(match[1] ?? "") }) },
  { pattern: /~~(?=\S)([\s\S]*?\S)~~/u, make: (match) => ({ kind: "strike", children: parseInline(match[1] ?? "") }) },
  {
    pattern: /\*(?=[^\s*])([^*\n]*?[^\s*])\*/u,
    make: (match) => ({ kind: "em", children: parseInline(match[1] ?? "") }),
  },
  {
    pattern: /(?<![\w])_(?=[^\s_])([^_\n]*?[^\s_])_(?![\w])/u,
    make: (match) => ({ kind: "em", children: parseInline(match[1] ?? "") }),
  },
  {
    pattern: /https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"]/u,
    make: (match) => ({ kind: "link", url: match[0], children: [{ kind: "text", text: match[0] }] }),
  },
];

export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let rest = text;
  while (rest.length > 0) {
    let best: { index: number; match: RegExpExecArray; rule: Rule } | undefined;
    for (const rule of INLINE_RULES) {
      const match = rule.pattern.exec(rest);
      if (match && (best === undefined || match.index < best.index)) best = { index: match.index, match, rule };
    }
    if (!best) {
      out.push({ kind: "text", text: rest });
      break;
    }
    if (best.index > 0) out.push({ kind: "text", text: rest.slice(0, best.index) });
    out.push(best.rule.make(best.match));
    rest = rest.slice(best.index + best.match[0].length);
  }
  return out;
}

/** The words of inline content, for screen readers and previews. */
export function plainText(inline: readonly Inline[]): string {
  return inline.map((part) => ("children" in part ? plainText(part.children) : part.text)).join("");
}

/** Markdown read down to one line of plain words, for a chat list's preview. */
export function previewText(source: string): string {
  const words = (block: Block): string[] => {
    switch (block.kind) {
      case "heading":
      case "paragraph":
        return [plainText(block.inline)];
      case "list":
        return block.items.map((item) => plainText(item.inline));
      case "quote":
        return block.blocks.flatMap(words);
      case "code":
        return [block.text];
      case "table":
        return [block.header.map(plainText).join(" ")];
      case "rule":
        return [];
    }
  };
  return parseMarkdown(source).flatMap(words).join(" ").replace(/\s+/gu, " ").trim();
}
