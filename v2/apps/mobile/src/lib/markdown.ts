/**
 * The Markdown agents write, read into blocks the phone can draw: headings, paragraphs, nested lists,
 * quotes, fenced code, aligned tables, images, and rules, with bold, italic, strike, inline code,
 * inline images, and links inside them. Anything else stays as the text it was, so nothing an agent
 * wrote is lost.
 */
import { linkLabel } from "@zli-v2/client-runtime";
import { videoMimeType } from "@zli-v2/contracts";

export type Inline =
  | { kind: "text"; text: string }
  | { kind: "strong"; children: Inline[] }
  | { kind: "em"; children: Inline[] }
  | { kind: "strike"; children: Inline[] }
  | { kind: "code"; text: string }
  | { kind: "link"; url: string; children: Inline[] }
  | { kind: "image"; alt: string; src: string };

export type TableAlign = "left" | "center" | "right" | undefined;

export type ListBlock = { kind: "list"; ordered: boolean; start: number; items: ListItem[] };
export type ListItem = { inline: Inline[]; checked?: boolean; children?: ListBlock[] };

export type Block =
  | { kind: "heading"; level: number; inline: Inline[] }
  | { kind: "paragraph"; inline: Inline[] }
  | { kind: "image"; alt: string; src: string }
  | { kind: "video"; src: string; title?: string }
  | { kind: "code"; language: string | undefined; text: string }
  | ListBlock
  | { kind: "quote"; blocks: Block[] }
  | { kind: "table"; header: Inline[][]; align: TableAlign[]; rows: Inline[][][] }
  | { kind: "rule" };

const FENCE = /^\s{0,3}(`{3,}|~{3,})(.*)$/u;
const FENCE_CLOSE = /^\s*(`{3,}|~{3,})\s*$/u;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/u;
const IMAGE = /^\s*!\[([^\]]*)\]\(((?:[^()\n]+|\([^()\n]*\))+)\)\s*$/u;
const VIDEO_TAG = /^\s*<video\b[^>]*?\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>(?:.*<\/video>)?\s*$/iu;
const INLINE_VIDEO_TAG = /<video\s(?:[^<>\n]*?\s)?src=(?:"[^"<>\n]+"|'[^'<>\n]+')[^<>\n]*>(?:[^<\n]*<\/video>)?/u;
const ITEM = /^(\s*)(?:([-*+])|(\d{1,9})[.)])\s+(.*)$/u;
const TASK = /^\[([ xX])\]\s+(.*)$/su;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/u;
const QUOTE = /^\s{0,3}>\s?(.*)$/u;
const TABLE_DIVIDER = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/u;

/** The room each block keeps above and below it, as the desktop's `.markdown` rules in chat.css set it. */
const BLOCK_ROOM: Record<Block["kind"], { above: number; below: number }> = {
  heading: { above: 22, below: 8 },
  paragraph: { above: 0, below: 12 },
  image: { above: 0, below: 12 },
  video: { above: 0, below: 12 },
  code: { above: 0, below: 10 },
  list: { above: 0, below: 10 },
  quote: { above: 0, below: 10 },
  table: { above: 0, below: 12 },
  rule: { above: 16, below: 16 },
};

/** The space between two blocks. The larger side wins, the way margins collapse in the desktop's CSS. */
export function blockGap(previous: Block | undefined, next: Block): number {
  return previous ? Math.max(BLOCK_ROOM[previous.kind].below, BLOCK_ROOM[next.kind].above) : 0;
}

/** Whether a file path or web address names a video the phone can try to play. */
export function isVideoSource(src: string): boolean {
  return videoMimeType(src.split(/[?#]/u)[0] ?? src) !== undefined;
}

/** The address and caption of a `<video>` tag, which some agents write to show a recording. */
function videoTag(token: string): { src: string; title: string } {
  const attribute = (name: string) => {
    const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "iu").exec(token);
    return (match?.[1] ?? match?.[2] ?? "").trim();
  };
  return { src: attribute("src"), title: attribute("label") || attribute("title") };
}

/** Strips `<...>` wrappers and optional Markdown title (`"title"` or `'title'`) from a link/image target. */
function cleanTarget(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("<")) {
    const close = trimmed.indexOf(">");
    if (close > 1) return trimmed.slice(1, close).trim();
  }
  const withoutTitle = trimmed.replace(/\s+(?:"[^"]*"|'[^']*')\s*$/u, "");
  return withoutTitle.trim();
}

function openFence(line: string): { marker: string; language: string | undefined } | undefined {
  const match = FENCE.exec(line);
  const marker = match?.[1];
  const info = match?.[2] ?? "";
  if (!marker || (marker.startsWith("`") && info.includes("`"))) return undefined;
  const language = info.trim().split(/\s+/u)[0];
  return { marker, language: language || undefined };
}

function closesFence(line: string, marker: string): boolean {
  const close = FENCE_CLOSE.exec(line)?.[1];
  return close !== undefined && close[0] === marker[0] && close.length >= marker.length;
}

function indentWidth(whitespace: string): number {
  return whitespace.replaceAll("\t", "    ").length;
}

/** The cells of one table row. A pipe inside inline code or after a backslash stays in its cell. */
export function tableCells(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let inCode = false;
  const text = line.trim();
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index] ?? "";
    if (char === "\\" && text[index + 1] === "|") {
      cell += "|";
      index += 1;
    } else if (char === "`") {
      inCode = !inCode;
      cell += char;
    } else if (char === "|" && !inCode) {
      cells.push(cell.trim());
      cell = "";
    } else {
      cell += char;
    }
  }
  cells.push(cell.trim());
  if (text.startsWith("|")) cells.shift();
  if (text.endsWith("|") && !text.endsWith("\\|")) cells.pop();
  return cells;
}

/** A bare web address without the sentence punctuation that follows it, preserving balanced parens. */
export function trimUrl(raw: string): string {
  let url = raw.replace(/[.,;:!?'"*]+$/u, "");
  while (url.endsWith(")") && url.split("(").length <= url.split(")").length - 1) url = url.slice(0, -1);
  return url.replace(/[.,;:!?'"*]+$/u, "");
}

/**
 * A list starting at `index`. Items indented two or more spaces past their parent nest under it,
 * and a blank line between two items keeps them in one list, so "1." and "2." do not split apart.
 */
function parseList(lines: readonly string[], index: number, indent: number): { block: ListBlock; next: number } {
  const first = ITEM.exec(lines[index] ?? "");
  const ordered = first?.[3] !== undefined;
  const start = ordered && first?.[3] !== undefined ? Number.parseInt(first[3], 10) : 1;
  const rawItems: { text: string; checked?: boolean; children: ListBlock[] }[] = [];
  let cursor = index;

  while (cursor < lines.length) {
    const line = lines[cursor] ?? "";
    const match = ITEM.exec(line);
    const last = rawItems.at(-1);
    if (match) {
      const width = indentWidth(match[1] ?? "");
      if (width < indent) break;
      if (width >= indent + 2 && last) {
        const nested = parseList(lines, cursor, width);
        last.children.push(nested.block);
        cursor = nested.next;
        continue;
      }
      if ((match[3] !== undefined) !== ordered) break;
      const body = match[4] ?? "";
      const task = TASK.exec(body);
      rawItems.push(
        task ? { text: task[2] ?? "", checked: task[1] !== " ", children: [] } : { text: body, children: [] },
      );
      cursor += 1;
      continue;
    }
    if (line.trim() === "") {
      const next = ITEM.exec(lines[cursor + 1] ?? "");
      if (next && indentWidth(next[1] ?? "") >= indent) {
        cursor += 1;
        continue;
      }
      break;
    }
    if (last && /^\s{2,}\S/u.test(line) && !openFence(line)) {
      last.text += `\n${line.trim()}`;
      cursor += 1;
      continue;
    }
    break;
  }

  return {
    block: {
      kind: "list",
      ordered,
      start,
      items: rawItems.map((item) => ({
        inline: parseInline(item.text),
        ...(item.checked !== undefined ? { checked: item.checked } : {}),
        ...(item.children.length > 0 ? { children: item.children } : {}),
      })),
    },
    next: cursor,
  };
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

    const fence = openFence(line);
    if (fence) {
      flush();
      const body: string[] = [];
      index += 1;
      while (index < lines.length && !closesFence(lines[index] ?? "", fence.marker)) {
        body.push(lines[index] ?? "");
        index += 1;
      }
      index += 1;
      blocks.push({ kind: "code", language: fence.language, text: body.join("\n") });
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

    const image = IMAGE.exec(line);
    if (image) {
      flush();
      const rawSrc = cleanTarget(image[2] ?? "");
      const title = (image[1] ?? "").trim();
      if (isVideoSource(rawSrc)) blocks.push({ kind: "video", src: rawSrc, ...(title ? { title } : {}) });
      else if (rawSrc) blocks.push({ kind: "image", alt: (image[1] ?? "").trim(), src: rawSrc });
      index += 1;
      continue;
    }

    if (VIDEO_TAG.test(line)) {
      flush();
      const { src, title } = videoTag(line);
      blocks.push({ kind: "video", src, ...(title ? { title } : {}) });
      index += 1;
      continue;
    }

    if (RULE.test(line)) {
      flush();
      blocks.push({ kind: "rule" });
      index += 1;
      continue;
    }

    if (line.includes("|") && TABLE_DIVIDER.test(lines[index + 1] ?? "") && (lines[index + 1] ?? "").includes("-")) {
      const rawHeader = tableCells(line);
      const rawRule = tableCells(lines[index + 1] ?? "");
      if (rawHeader.length > 0 && rawRule.length === rawHeader.length) {
        flush();
        const align = rawRule.map((cell): TableAlign => {
          const left = cell.startsWith(":");
          const right = cell.endsWith(":");
          return left && right ? "center" : right ? "right" : left ? "left" : undefined;
        });
        const header = rawHeader.map(parseInline);
        const rows: Inline[][][] = [];
        index += 2;
        while (index < lines.length && (lines[index] ?? "").includes("|") && !openFence(lines[index] ?? "")) {
          const rowCells = tableCells(lines[index] ?? "");
          rows.push(rawHeader.map((_, column) => parseInline(rowCells[column] ?? "")));
          index += 1;
        }
        blocks.push({ kind: "table", header, align, rows });
        continue;
      }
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

    const item = ITEM.exec(line);
    if (item) {
      flush();
      const list = parseList(lines, index, indentWidth(item[1] ?? ""));
      blocks.push(list.block);
      index = list.next;
      continue;
    }

    paragraph.push(line);
    index += 1;
  }
  flush();
  return blocks;
}

/** Blocks by the piece of text they came from, so a reply being written keeps the blocks that did not change. */
export type ParsedPieces = ReadonlyMap<string, Block[]>;

/**
 * The same blocks as `parseMarkdown`, taking pieces already read from `known`. A reply grows at its end, so only its
 * last piece is read again for each new word, and the earlier blocks keep their identity.
 */
export function parseGrowing(source: string, known: ParsedPieces): { blocks: Block[]; pieces: ParsedPieces } {
  const pieces = new Map<string, Block[]>();
  const blocks: Block[] = [];
  for (const piece of splitPieces(source)) {
    const parsed = pieces.get(piece) ?? known.get(piece) ?? parseMarkdown(piece);
    pieces.set(piece, parsed);
    blocks.push(...parsed);
  }
  return { blocks, pieces };
}

/** Cuts text at the blank lines that end every block: outside code, and not before a list item, which carries a list on. */
function splitPieces(source: string): string[] {
  const lines = source.replace(/\r\n?/gu, "\n").split("\n");
  const pieces: string[] = [];
  let from = 0;
  let marker: string | undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (marker !== undefined) {
      if (closesFence(line, marker)) marker = undefined;
      continue;
    }
    marker = openFence(line)?.marker;
    if (marker !== undefined || line.trim() || ITEM.test(lines[index + 1] ?? "")) continue;
    if (index > from) pieces.push(lines.slice(from, index).join("\n"));
    from = index + 1;
  }
  if (from < lines.length) pieces.push(lines.slice(from).join("\n"));
  return pieces;
}

type Rule = { pattern: RegExp; make: (match: RegExpExecArray) => { node: Inline; consumed: number } };

const INLINE_RULES: Rule[] = [
  {
    pattern: /``([^`\n]+(?:`[^`\n]+)*)``/u,
    make: (match) => ({ node: { kind: "code", text: (match[1] ?? "").trim() }, consumed: match[0].length }),
  },
  {
    pattern: /`([^`\n]+)`/u,
    make: (match) => ({ node: { kind: "code", text: match[1] ?? "" }, consumed: match[0].length }),
  },
  {
    pattern: /\[!\[([^\]]*)\]\(((?:[^()\n]+|\([^()\n]*\))+)\)\]\(((?:[^()\s]+|\([^()\s]*\))+)\)/u,
    make: (match) => ({
      node: {
        kind: "link",
        url: cleanTarget(match[3] ?? ""),
        children: [{ kind: "image", alt: (match[1] ?? "").trim(), src: cleanTarget(match[2] ?? "") }],
      },
      consumed: match[0].length,
    }),
  },
  {
    pattern: INLINE_VIDEO_TAG,
    make: (match) => {
      const { src, title } = videoTag(match[0]);
      return { node: { kind: "image", alt: title, src }, consumed: match[0].length };
    },
  },
  {
    pattern: /!\[([^\]]*)\]\(((?:[^()\n]+|\([^()\n]*\))+)\)/u,
    make: (match) => ({
      node: {
        kind: "image",
        alt: (match[1] ?? "").trim(),
        src: cleanTarget(match[2] ?? ""),
      },
      consumed: match[0].length,
    }),
  },
  {
    pattern: /\[([^\]\n]+)\]\(((?:[^()\s]+|\([^()\s]*\))+)\)/u,
    make: (match) => ({
      node: { kind: "link", url: cleanTarget(match[2] ?? ""), children: parseInline(match[1] ?? "") },
      consumed: match[0].length,
    }),
  },
  {
    pattern: /\*\*(?=\S)([\s\S]*?\S)\*\*/u,
    make: (match) => ({ node: { kind: "strong", children: parseInline(match[1] ?? "") }, consumed: match[0].length }),
  },
  {
    pattern: /__(?=\S)([\s\S]*?\S)__/u,
    make: (match) => ({ node: { kind: "strong", children: parseInline(match[1] ?? "") }, consumed: match[0].length }),
  },
  {
    pattern: /~~(?=\S)([\s\S]*?\S)~~/u,
    make: (match) => ({ node: { kind: "strike", children: parseInline(match[1] ?? "") }, consumed: match[0].length }),
  },
  {
    pattern: /\*(?=[^\s*])([^*\n]*?[^\s*])\*/u,
    make: (match) => ({ node: { kind: "em", children: parseInline(match[1] ?? "") }, consumed: match[0].length }),
  },
  {
    pattern: /(?<![\w])_(?=[^\s_])([^_\n]*?[^\s_])_(?![\w])/u,
    make: (match) => ({ node: { kind: "em", children: parseInline(match[1] ?? "") }, consumed: match[0].length }),
  },
  {
    pattern: /https?:\/\/[^\s<>`]+/u,
    make: (match) => {
      const url = trimUrl(match[0]);
      return {
        node: { kind: "link", url, children: [{ kind: "text", text: linkLabel(url) }] },
        consumed: url.length,
      };
    },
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
    const { node, consumed } = best.rule.make(best.match);
    out.push(node);
    rest = rest.slice(best.index + Math.max(1, consumed));
  }
  return out;
}

const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|avif|bmp|svg|ico)$/iu;

function canonicalImageKey(raw: string): string {
  const stripped = raw.trim().split(/[?#]/u)[0] ?? "";
  return stripped
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/u, "")
    .replace(/\/+/gu, "/");
}

function isMentionablePath(candidate: string): boolean {
  if (!candidate || /[*?{}<>|"\n]/u.test(candidate) || /^(?:https?|mailto|data):/iu.test(candidate)) return false;
  if (!IMAGE_EXT.test(candidate) && !isVideoSource(candidate)) return false;
  const base = candidate.replaceAll("\\", "/").split("/").at(-1) ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0;
}

function walkInline(inline: readonly Inline[], visit: (part: Inline) => void): void {
  for (const part of inline) {
    visit(part);
    if ("children" in part) walkInline(part.children, visit);
  }
}

function listInlines(block: ListBlock): Inline[][] {
  return block.items.flatMap((item) => [item.inline, ...(item.children ?? []).flatMap(listInlines)]);
}

/**
 * Picture and video files an agent named in inline code or linked (e.g. ``Saved to `assets/out.png` ``), skipping
 * code blocks and files already embedded. Matches the desktop's `mentionedMedia`.
 */
export function mentionedMedia(blocks: readonly Block[]): string[] {
  const embedded = new Set<string>();
  const found: string[] = [];
  const seen = new Set<string>();
  const inspect = (inline: readonly Inline[]) => {
    walkInline(inline, (part) => {
      if (part.kind === "image" && part.src) embedded.add(canonicalImageKey(part.src));
      else if (part.kind === "code" || part.kind === "link") {
        const candidate = (part.kind === "code" ? part.text : part.url).trim();
        if (isMentionablePath(candidate)) {
          const key = canonicalImageKey(candidate);
          if (!seen.has(key)) {
            seen.add(key);
            found.push(candidate);
          }
        }
      }
    });
  };
  const walkBlock = (block: Block) => {
    switch (block.kind) {
      case "code":
      case "rule":
        return;
      case "video":
      case "image":
        if (block.src) embedded.add(canonicalImageKey(block.src));
        return;
      case "heading":
      case "paragraph":
        inspect(block.inline);
        return;
      case "list":
        for (const inline of listInlines(block)) inspect(inline);
        return;
      case "table":
        for (const cell of block.header) inspect(cell);
        for (const row of block.rows) for (const cell of row) inspect(cell);
        return;
      case "quote":
        for (const child of block.blocks) walkBlock(child);
        return;
    }
  };
  for (const block of blocks) walkBlock(block);
  return found.filter((path) => !embedded.has(canonicalImageKey(path))).slice(0, 8);
}

/** The words of inline content, for screen readers and previews. */
export function plainText(inline: readonly Inline[]): string {
  return inline
    .map((part) => {
      if ("children" in part) return plainText(part.children);
      if (part.kind === "image") return part.alt;
      return part.text;
    })
    .join("");
}

/** More than one line of a list can hold, so a long reply is not read whole for its first words. */
const PREVIEW_SOURCE = 1_200;

/** Markdown read down to one line of plain words, for a chat list's preview. */
export function previewText(text: string): string {
  const source = text.slice(0, PREVIEW_SOURCE);
  const words = (block: Block): string[] => {
    switch (block.kind) {
      case "heading":
      case "paragraph":
        return [plainText(block.inline)];
      case "list":
        return block.items.flatMap((item) => [
          plainText(item.inline),
          ...(item.children ?? []).flatMap((child) => words(child)),
        ]);
      case "quote":
        return block.blocks.flatMap(words);
      case "image":
        return block.alt ? [block.alt] : [];
      case "code":
        return [block.text];
      case "table":
        return [block.header.map(plainText).join(" ")];
      case "video":
      case "rule":
        return [];
    }
  };
  return parseMarkdown(source).flatMap(words).join(" ").replace(/\s+/gu, " ").trim();
}
