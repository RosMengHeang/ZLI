import { Fragment, memo, type ReactNode, useContext, useMemo, useRef } from "react";

import type { FileLinks } from "../files/FileIndex.js";
import { Icon } from "../ui/Icon.js";
import { ChatImage, isAbsolutePath, isImagePath } from "./ChatImage.js";
import { ChatVideo, isVideoPath } from "./ChatVideo.js";
import { CodeBlock } from "./CodeBlock.js";
import { CitationChip, CitationContext, hostOf, linkLabel, SiteIcon, sourceKey, useOpenWebLink } from "./Sources.js";

export type ListItem = { text: string; checked?: boolean; children: ListBlock[] };
export type ListBlock = { kind: "list"; ordered: boolean; start?: number; items: ListItem[] };
export type TableAlign = "left" | "center" | "right" | undefined;

type Block =
  | { kind: "code"; lang: string; text: string }
  | { kind: "heading"; level: number; text: string }
  | ListBlock
  | { kind: "table"; head: string[]; align: TableAlign[]; rows: string[][] }
  | { kind: "rule" }
  | { kind: "quote"; text: string }
  | { kind: "paragraph"; text: string };

const FENCE = /^\s*(`{3,}|~{3,})(.*)$/u;
const FENCE_CLOSE = /^\s*(`{3,}|~{3,})\s*$/u;

function openFence(line: string): { marker: string; lang: string } | undefined {
  const match = FENCE.exec(line);
  const marker = match?.[1];
  const info = match?.[2] ?? "";
  if (!marker || (marker.startsWith("`") && info.includes("`"))) return undefined;
  return { marker, lang: info.trim().split(/\s+/u)[0] ?? "" };
}

function closesFence(line: string, marker: string): boolean {
  const close = FENCE_CLOSE.exec(line)?.[1];
  return close !== undefined && close[0] === marker[0] && close.length >= marker.length;
}
const HEADING = /^(#{1,6})\s+(.*)$/u;
const ITEM = /^(\s*)(?:([-*+])|(\d{1,9})[.)])\s+(.*)$/u;
const TASK = /^\[([ xX])\]\s+(.*)$/u;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/u;
const QUOTE = /^>\s?(.*)$/u;
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/u;

function indentWidth(space: string): number {
  return space.replaceAll("\t", "    ").length;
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
    } else cell += char;
  }
  cells.push(cell.trim());
  if (text.startsWith("|")) cells.shift();
  if (text.endsWith("|") && !text.endsWith("\\|")) cells.pop();
  return cells;
}

/**
 * A list starting at `index`. Items indented two or more spaces past their parent nest under it,
 * and a blank line between two items keeps them in one list, so "1." and "2." do not both show 1.
 */
function parseList(lines: readonly string[], index: number, indent: number): { block: ListBlock; next: number } {
  const first = ITEM.exec(lines[index] ?? "");
  const ordered = first?.[3] !== undefined;
  const block: ListBlock = { kind: "list", ordered, items: [] };
  if (ordered && first?.[3] !== undefined && Number(first[3]) !== 1) block.start = Number(first[3]);
  let cursor = index;
  while (cursor < lines.length) {
    const line = lines[cursor] ?? "";
    const match = ITEM.exec(line);
    const last = block.items.at(-1);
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
      block.items.push(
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
    if (last && /^\s{2,}\S/u.test(line) && !FENCE.test(line)) {
      last.text += `\n${line.trim()}`;
      cursor += 1;
      continue;
    }
    break;
  }
  return { block, next: cursor };
}

export function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/\r\n?/gu, "\n").split("\n");
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length > 0) blocks.push({ kind: "paragraph", text: paragraph.join("\n") });
    paragraph = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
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
      blocks.push({ kind: "code", lang: fence.lang, text: body.join("\n") });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      flush();
      blocks.push({ kind: "heading", level: heading[1]?.length ?? 1, text: heading[2] ?? "" });
      continue;
    }
    if (RULE.test(line)) {
      flush();
      blocks.push({ kind: "rule" });
      continue;
    }
    if (line.includes("|") && TABLE_RULE.test(lines[index + 1] ?? "") && (lines[index + 1] ?? "").includes("-")) {
      const head = tableCells(line);
      const rule = tableCells(lines[index + 1] ?? "");
      if (head.length > 0 && rule.length === head.length) {
        flush();
        const align = rule.map((cell): TableAlign => {
          const left = cell.startsWith(":");
          const right = cell.endsWith(":");
          return left && right ? "center" : right ? "right" : left ? "left" : undefined;
        });
        const rows: string[][] = [];
        index += 2;
        while (index < lines.length && (lines[index] ?? "").includes("|") && (lines[index] ?? "").trim() !== "") {
          const cells = tableCells(lines[index] ?? "");
          rows.push(head.map((_, column) => cells[column] ?? ""));
          index += 1;
        }
        index -= 1;
        blocks.push({ kind: "table", head, align, rows });
        continue;
      }
    }
    const item = ITEM.exec(line);
    if (item) {
      flush();
      const list = parseList(lines, index, indentWidth(item[1] ?? ""));
      blocks.push(list.block);
      index = list.next - 1;
      continue;
    }
    const quote = QUOTE.exec(line);
    if (quote) {
      flush();
      const body = [quote[1] ?? ""];
      while (QUOTE.test(lines[index + 1] ?? "")) {
        index += 1;
        body.push(QUOTE.exec(lines[index] ?? "")?.[1] ?? "");
      }
      blocks.push({ kind: "quote", text: body.join("\n") });
      continue;
    }
    if (line.trim() === "") flush();
    else paragraph.push(line);
  }
  flush();
  return blocks;
}

// Bold and italic must read each character only one way, or an unclosed `**` freezes the window.
const INLINE =
  /(`[^`\n]+`)|(\*\*(?:`[^`\n]+`|[^*`\n]|\*(?!\*)|`(?![^`\n]+`))+\*\*)|(\[[^\]\n]+\]\((?:<[^<>\n]+>|[^)\s]+)\))|(\*(?!\s)(?:`[^`\n]+`|[^*`\n])+(?<!\s)\*)|(!\[[^\]\n]*\]\((?:<[^<>\n]+>|[^)\s]+)\))|(~~[^~\n]+~~)|(https?:\/\/[^\s<>`]+)|(<video\s(?:[^<>\n]*?\s)?src=(?:"[^"<>\n]+"|'[^'<>\n]+')[^<>\n]*>(?:[^<\n]*<\/video>)?)/gu;
const DATA_IMAGE = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp);base64,[a-z0-9+/=]+$/iu;
const WEB_URL = /^https?:\/\/[^\s]+$/iu;

/** The label and address of a `[label](address)` token. Addresses with spaces come in angle brackets. */
function linkParts(token: string): { label: string; href: string } {
  const split = token.indexOf("](");
  const href = token.slice(split + 2, -1);
  return {
    label: token.slice(token.startsWith("!") ? 2 : 1, split),
    href: href.startsWith("<") && href.endsWith(">") ? href.slice(1, -1).trim() : href,
  };
}

/** The file and caption of a `<video>` tag, which some agents write to show a recording. */
function videoTag(token: string): { href: string; label: string | undefined } {
  const attribute = (name: string) => {
    const match = new RegExp(`\\s${name}=(?:"([^"]*)"|'([^']*)')`, "u").exec(token);
    return (match?.[1] ?? match?.[2])?.trim();
  };
  return { href: attribute("src") ?? "", label: attribute("label") || attribute("title") };
}

/** A path as it is on disk: links often write its spaces as %20. */
function decodePath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** A bare web address without the sentence punctuation that follows it. */
export function trimUrl(raw: string): string {
  let url = raw.replace(/[.,;:!?'"*]+$/u, "");
  while (url.endsWith(")") && url.split("(").length <= url.split(")").length - 1) url = url.slice(0, -1);
  return url.replace(/[.,;:!?'"*]+$/u, "");
}

/** The worktree file a Markdown image points to. Web images stay unloaded, like web links. */
function imagePath(href: string, links: FileLinks | undefined): string | undefined {
  if (/^[a-z][a-z0-9+.-]*:/iu.test(href) && !/^[a-z]:[\\/]/iu.test(href)) return undefined;
  const resolved = links?.resolve(href)?.path ?? href.replace(/^\.\//u, "");
  return isImagePath(resolved) ? resolved : undefined;
}

/**
 * The video file a link or an embed points to. One the file list leaves out, such as a video Git ignores, is
 * still returned, and the app checks the path before it plays.
 */
function videoPath(href: string, links: FileLinks | undefined): string | undefined {
  const listed = links?.resolve(href) ?? links?.resolve(decodePath(href));
  if (listed) return isVideoPath(listed.path) ? listed.path : undefined;
  if (/^[a-z][a-z0-9+.-]*:/iu.test(href) && !isAbsolutePath(href)) return undefined;
  const path = decodePath(href).replace(/^\.\//u, "");
  return isVideoPath(path) ? path : undefined;
}

/**
 * A web link. It opens in the system browser, never in the app window, and its address shows on
 * hover so the label cannot hide where it goes. A link to a page the turn searched becomes a
 * numbered citation after its words; a bare address of one is the number alone.
 */
export function WebLink({ href, children }: { href: string; children: ReactNode }) {
  const open = useOpenWebLink();
  const citation = useContext(CitationContext)?.get(sourceKey(href));
  if (!WEB_URL.test(href)) {
    return (
      <span className="md-link is-inert" title={href}>
        {children}
      </span>
    );
  }
  if (citation) {
    return (
      <>
        {children === href ? null : children}
        <CitationChip citation={citation} />
      </>
    );
  }
  return (
    <button className="md-link" type="button" title={`Open ${href} in your browser`} onClick={() => open(href)}>
      <SiteIcon host={hostOf(href)} />
      {children === href ? linkLabel(href) : children}
    </button>
  );
}

function renderImage(alt: string, href: string, key: string, links: FileLinks | undefined): ReactNode {
  if (DATA_IMAGE.test(href)) return <ChatImage key={key} source={{ url: href, name: alt || "image" }} alt={alt} />;
  const path = imagePath(href, links);
  if (path) return <ChatImage key={key} source={{ path }} alt={alt} />;
  const video = videoPath(href, links);
  if (video) return <ChatVideo key={key} path={video} />;
  return (
    <WebLink key={key} href={href}>
      {alt || href}
    </WebLink>
  );
}

function fileLink(
  links: FileLinks,
  target: string,
  key: string,
  children: ReactNode,
  chip = false,
): ReactNode | undefined {
  const location = links.resolve(target) ?? links.resolve(decodePath(target));
  if (!location) return undefined;
  const suffix = location.line ? `:${location.line}${location.column ? `:${location.column}` : ""}` : "";
  return (
    <button
      className={`md-file-link ${chip ? "is-chip" : "is-plain"}`}
      type="button"
      key={key}
      title={`Open ${location.path}${suffix}`}
      onClick={() => links.open(location)}
    >
      {chip ? (
        <Icon name={isImagePath(location.path) ? "image" : isVideoPath(location.path) ? "play" : "file"} size={11} />
      ) : null}
      {children}
    </button>
  );
}

function renderText(text: string, keyPrefix: string, links: FileLinks | undefined): ReactNode[] {
  if (!links) return [text];
  const nodes: ReactNode[] = [];
  let last = 0;
  for (const reference of links.find(text)) {
    if (reference.start < last) continue;
    if (reference.start > last) nodes.push(text.slice(last, reference.start));
    const label = text.slice(reference.start, reference.end);
    const { location } = reference;
    nodes.push(
      <button
        className="md-file-link is-plain"
        type="button"
        key={`${keyPrefix}-${reference.start}`}
        title={`Open ${location.path}${location.line ? `:${location.line}` : ""}`}
        onClick={() => links.open(location)}
      >
        {label}
      </button>,
    );
    last = reference.end;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

/** Inline Markdown. With `links`, paths to files in the worktree become buttons that open the file. */
export function renderInline(text: string, links?: FileLinks): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    const start = match.index ?? 0;
    if (start > last) nodes.push(...renderText(text.slice(last, start), `t${last}`, links));
    let token = match[0];
    const key = `${start}`;
    if (match[1]) {
      const code = token.slice(1, -1);
      const element = <code key={key}>{code}</code>;
      nodes.push((links && fileLink(links, code, key, <code>{code}</code>, true)) ?? element);
    } else if (match[2]) nodes.push(<strong key={key}>{renderInline(token.slice(2, -2), links)}</strong>);
    else if (match[3]) {
      const { label, href } = linkParts(token);
      nodes.push(
        (links && fileLink(links, href, key, label)) ?? (
          <WebLink key={key} href={href}>
            {label}
          </WebLink>
        ),
      );
    } else if (match[5]) {
      const { label, href } = linkParts(token);
      nodes.push(renderImage(label, href, key, links));
    } else if (match[6]) nodes.push(<del key={key}>{renderInline(token.slice(2, -2), links)}</del>);
    else if (match[7]) {
      token = trimUrl(token);
      nodes.push(
        <WebLink key={key} href={token}>
          {token}
        </WebLink>,
      );
    } else if (match[8]) {
      const { href, label } = videoTag(token);
      const path = videoPath(href, links);
      nodes.push(path ? <ChatVideo key={key} path={path} label={label} /> : renderImage(label ?? "", href, key, links));
    } else nodes.push(<em key={key}>{renderInline(token.slice(1, -1), links)}</em>);
    last = start + token.length;
  }
  if (last < text.length) nodes.push(...renderText(text.slice(last), `t${last}`, links));
  return nodes;
}

function renderLines(text: string, key: string, links: FileLinks | undefined): ReactNode {
  return text.split("\n").map((line, lineIndex) => (
    <Fragment key={`${key}-${lineIndex.toString()}`}>
      {lineIndex > 0 ? <br /> : null}
      {renderInline(line, links)}
    </Fragment>
  ));
}

function renderList(block: ListBlock, key: string, links: FileLinks | undefined): ReactNode {
  const items = block.items.map((item, index) => {
    const itemKey = `${key}-${index.toString()}`;
    return (
      <li key={itemKey} className={item.checked === undefined ? undefined : "md-task"}>
        {item.checked === undefined ? null : (
          <span
            className={`md-task-box${item.checked ? " is-done" : ""}`}
            role="img"
            aria-label={item.checked ? "Done" : "To do"}
          >
            {item.checked ? <Icon name="check" size={10} /> : null}
          </span>
        )}
        {renderLines(item.text, itemKey, links)}
        {item.children.map((child, childIndex) => renderList(child, `${itemKey}-c${childIndex.toString()}`, links))}
      </li>
    );
  });
  return block.ordered ? (
    <ol key={key} start={block.start}>
      {items}
    </ol>
  ) : (
    <ul key={key}>{items}</ul>
  );
}

function listTexts(block: ListBlock): string[] {
  return block.items.flatMap((item) => [item.text, ...item.children.flatMap(listTexts)]);
}

function isMediaPath(path: string): boolean {
  return isImagePath(path) || isVideoPath(path);
}

/**
 * Image and video files a reply names or links without embedding them, such as "Saved it to assets/logo.png".
 * Code blocks are skipped, since paths there are usually part of a command or a listing.
 */
function mentionedMedia(blocks: readonly Block[], links: FileLinks | undefined): string[] {
  if (!links) return [];
  const embedded = new Set<string>();
  const found = new Set<string>();
  for (const block of blocks) {
    const media = blockMedia(block, links);
    for (const path of media.embedded) embedded.add(path);
    for (const path of media.found) found.add(path);
  }
  return [...found].filter((path) => !embedded.has(path)).slice(0, 8);
}

type BlockMedia = { links: FileLinks; embedded: string[]; found: string[] };
/** Read once per block and file list, since a streaming reply asks for all of them on every word. */
const mediaByBlock = new WeakMap<Block, BlockMedia>();

function blockMedia(block: Block, links: FileLinks): BlockMedia {
  const known = mediaByBlock.get(block);
  if (known?.links === links) return known;
  const media: BlockMedia = { links, embedded: [], found: [] };
  mediaByBlock.set(block, media);
  if (block.kind === "code" || block.kind === "rule") return media;
  const texts =
    block.kind === "list"
      ? listTexts(block)
      : block.kind === "table"
        ? [...block.head, ...block.rows.flat()]
        : [block.text];
  for (const text of texts) {
    for (const match of text.matchAll(INLINE)) {
      if (match[5]) {
        const { href } = linkParts(match[5]);
        const path = imagePath(href, links) ?? videoPath(href, links);
        if (path) media.embedded.push(path);
      } else if (match[8]) {
        const path = videoPath(videoTag(match[8]).href, links);
        if (path) media.embedded.push(path);
      } else if (match[3]) {
        const path = videoPath(linkParts(match[3]).href, links);
        if (path) media.found.push(path);
      } else if (match[1]) {
        const code = match[1].slice(1, -1);
        // A screenshot an agent saved outside the worktree, such as in the temp folder, is named by full path.
        const path = links.resolve(code)?.path ?? (isAbsolutePath(code) ? code : undefined);
        if (path && isMediaPath(path)) media.found.push(path);
      }
    }
    for (const reference of links.find(text)) {
      if (isMediaPath(reference.location.path)) media.found.push(reference.location.path);
    }
  }
  return media;
}

/** The start of a growing reply whose blocks are complete, with those blocks. */
type SettledMarkdown = { text: string; blocks: readonly Block[] };

/**
 * Where the complete blocks of `text` end: after a blank line outside a code fence whose next line is whole and
 * starts a new block. A list goes on over a blank line, so an item or an indented line is no place to split.
 */
function settledEnd(text: string, from: number): number {
  let end = from;
  let fence: string | undefined;
  let blank = false;
  for (let start = from; ; ) {
    const newline = text.indexOf("\n", start);
    if (newline === -1) return end;
    const line = text.slice(start, newline);
    if (fence) {
      if (closesFence(line, fence)) fence = undefined;
    } else {
      if (blank && startsBlock(line)) end = start;
      fence = openFence(line)?.marker;
      // Inside a table this line would be a row, not a fence.
      if (fence && line.includes("|")) return end;
    }
    blank = !fence && line.trim() === "";
    start = newline + 1;
  }
}

/** Whether a line after a blank one starts a block of its own, rather than going on with the list above. */
function startsBlock(line: string): boolean {
  return /^\S/u.test(line) && !ITEM.test(line);
}

/**
 * The blocks of a reply that may still be growing. The complete ones are read once and stay the same objects, so
 * a streamed word reads and draws only the block it lands in.
 */
export function parseGrowing(source: string, known: SettledMarkdown): { blocks: Block[]; settled: SettledMarkdown } {
  const text = source.includes("\r") ? source.replace(/\r\n?/gu, "\n") : source;
  // An edited reply can go on differently after the complete blocks, and a new item there belongs to their last list.
  const goesOn = text.startsWith(known.text) && startsBlock(text.slice(known.text.length).split("\n", 1)[0] ?? "");
  let settled = goesOn ? known : NOTHING_SETTLED;
  const from = settled.text.length;
  const end = settledEnd(text, from);
  if (end > from) {
    // A slice keeps the whole string it came from, so without a copy each block would hold one more old version
    // of the reply in memory.
    const added = ` ${text.slice(from, end)}`.slice(1);
    settled = { text: settled.text + added, blocks: [...settled.blocks, ...parseMarkdown(added)] };
  }
  return { blocks: [...settled.blocks, ...parseMarkdown(text.slice(end))], settled };
}

const NOTHING_SETTLED: SettledMarkdown = { text: "", blocks: [] };

/**
 * Renders agent replies as React elements. No HTML from the agent reaches the app's DOM; HTML and
 * SVG blocks preview inside a sandboxed frame with scripts and network requests off. With
 * `showMedia`, image and video files the reply names show below it.
 */
export const Markdown = memo(function Markdown({
  text,
  links,
  showMedia = false,
}: {
  text: string;
  links?: FileLinks | undefined;
  showMedia?: boolean;
}) {
  const settled = useRef<SettledMarkdown>(undefined);
  const blocks = useMemo(() => {
    // Most replies are drawn once, whole. Only one that grows is worth keeping its complete blocks for.
    if (!settled.current) {
      settled.current = NOTHING_SETTLED;
      return parseMarkdown(text);
    }
    const parsed = parseGrowing(text, settled.current);
    settled.current = parsed.settled;
    return parsed.blocks;
  }, [text]);
  const media = useMemo(() => (showMedia ? mentionedMedia(blocks, links) : []), [showMedia, blocks, links]);
  const images = media.filter(isImagePath);
  const videos = media.filter(isVideoPath);
  return (
    <div className="markdown">
      {blocks.map((block, index) => {
        const key = `${block.kind}-${index}`;
        return <MarkdownBlock key={key} id={key} block={block} links={links} />;
      })}
      {images.length > 0 ? (
        <div className="chat-image-gallery">
          {images.map((path) => (
            <ChatImage key={path} source={{ path }} />
          ))}
        </div>
      ) : null}
      {videos.map((path) => (
        <ChatVideo key={path} path={path} mentioned />
      ))}
    </div>
  );
});

/** One block of a reply. A finished one keeps its object while the reply grows, so it is not drawn again. */
const MarkdownBlock = memo(function MarkdownBlock({
  block,
  id,
  links,
}: {
  block: Block;
  /** Its kind and place, which name the parts inside it. */
  id: string;
  links: FileLinks | undefined;
}) {
  switch (block.kind) {
    case "code":
      return <CodeBlock lang={block.lang} text={block.text} />;
    case "heading":
      return <p className={`md-heading md-h${Math.min(block.level, 3)}`}>{renderInline(block.text, links)}</p>;
    case "list":
      return renderList(block, id, links);
    case "table":
      return (
        <div className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                {block.head.map((cell, column) => (
                  <th key={`${id}-h${column.toString()}`} style={{ textAlign: block.align[column] }}>
                    {renderInline(cell, links)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={`${id}-r${rowIndex.toString()}`}>
                  {row.map((cell, column) => (
                    <td
                      key={`${id}-r${rowIndex.toString()}-${column.toString()}`}
                      style={{ textAlign: block.align[column] }}
                    >
                      {renderInline(cell, links)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "rule":
      return <hr className="md-rule" />;
    case "quote":
      return <blockquote>{renderLines(block.text, id, links)}</blockquote>;
    default:
      return <p>{renderLines(block.text, id, links)}</p>;
  }
});
