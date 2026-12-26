import { memo, useMemo, useRef } from "react";
import { Linking, ScrollView, StyleSheet, Text, type TextStyle, View } from "react-native";
import { useMachine } from "../LinkContext.js";
import {
  type Block,
  type Inline,
  type ListBlock,
  mentionedImages,
  type ParsedPieces,
  parseGrowing,
  plainText,
} from "../lib/markdown.js";
import { mono, radius, space, type, usePalette } from "../theme.js";
import { ChatFiles, UrlImage, WorktreeImage } from "./ChatFiles.js";
import { Tappable } from "./components.js";
import { useCopy } from "./copy.js";
import { Icon } from "./Icon.js";

type Size = { fontSize: number; lineHeight: number };

const WEB_OR_MAIL_URL = /^(?:https?:\/\/|mailto:)/iu;
const IMAGE_NAME = /\.(?:png|jpe?g|gif|webp|avif|bmp|svg|ico)/iu;
const DATA_IMAGE = /^data:image\/(?:png|jpe?g|gif|webp|avif|bmp|svg\+xml);base64,[a-z0-9+/=]+$/iu;

function guessImageMime(src: string): "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/svg+xml" {
  const lower = src.toLowerCase().split(/[?#]/u)[0] ?? "";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  return "image/png";
}

function fileNameOf(src: string): string {
  return src.split(/[\\/]/u).at(-1) || "image.png";
}

/** Pulls inline image nodes out so React Native never nests View-based images inside `<Text>`. */
function extractInlineImages(inline: readonly Inline[]): { text: Inline[]; images: { alt: string; src: string }[] } {
  const images: { alt: string; src: string }[] = [];
  const strip = (parts: readonly Inline[]): Inline[] => {
    const kept: Inline[] = [];
    for (const part of parts) {
      if (part.kind === "image") {
        if (part.src) images.push({ alt: part.alt, src: part.src });
      } else if ("children" in part) {
        const children = strip(part.children);
        if (children.length > 0) kept.push({ ...part, children });
      } else {
        kept.push(part);
      }
    }
    return kept;
  };
  return { text: strip(inline), images };
}

/**
 * An agent's or buddy's reply drawn the way the desktop's chat draws it: headings, nested lists,
 * quotes, full-width aligned tables, inline/mentioned images, and code in sunken wells.
 */
export function Markdown({
  text,
  size,
  color,
  threadId,
  worktreeId,
  showImages = false,
  compactImages = false,
}: {
  text: string;
  size: Size;
  color?: string;
  /** When set, attachment paths can fall back to `thread.attachment.read`. */
  threadId?: string | undefined;
  /** When set, local worktree and temp image paths load from the desktop like desktop's ChatImage. */
  worktreeId?: string | undefined;
  /** When true (assistant replies), image paths mentioned in inline code also preview below the reply. */
  showImages?: boolean;
  /** When true (inside shrink-wrapped user bubbles), render images as fixed-width thumbnails. */
  compactImages?: boolean;
}) {
  const pieces = useRef<ParsedPieces>(new Map());
  const blocks = useMemo(() => {
    const parsed = parseGrowing(text, pieces.current);
    pieces.current = parsed.pieces;
    return parsed.blocks;
  }, [text]);
  const gallery = useMemo(
    () => (showImages && worktreeId && IMAGE_NAME.test(text) ? mentionedImages(blocks) : []),
    [showImages, worktreeId, blocks, text],
  );
  return (
    <View style={local.blocks}>
      <Blocks
        blocks={blocks}
        size={size}
        compactImages={compactImages}
        {...(color ? { color } : {})}
        {...(threadId ? { threadId } : {})}
        {...(worktreeId ? { worktreeId } : {})}
      />
      {gallery.length > 0 && worktreeId ? (
        <View style={local.gallery}>
          {gallery.map((path) => (
            <WorktreeImage key={path} worktreeId={worktreeId} path={path} name={fileNameOf(path)} large silentOnError />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function Blocks({
  blocks,
  size,
  color,
  threadId,
  worktreeId,
  compactImages = false,
}: {
  blocks: Block[];
  size: Size;
  color?: string;
  threadId?: string | undefined;
  worktreeId?: string | undefined;
  compactImages?: boolean;
}) {
  return (
    <View style={local.blocks}>
      {blocks.map((block, index) => (
        <BlockView
          // biome-ignore lint/suspicious/noArrayIndexKey: blocks come from one text and re-render as a whole.
          key={index}
          block={block}
          size={size}
          compactImages={compactImages}
          {...(color ? { color } : {})}
          {...(threadId ? { threadId } : {})}
          {...(worktreeId ? { worktreeId } : {})}
        />
      ))}
    </View>
  );
}

function ListView({
  block,
  size,
  body,
  lineHeight,
  threadId,
  worktreeId,
  compactImages = false,
  nested = false,
}: {
  block: ListBlock;
  size: Size;
  body: TextStyle;
  lineHeight: number;
  threadId?: string | undefined;
  worktreeId?: string | undefined;
  compactImages?: boolean;
  nested?: boolean;
}) {
  const palette = usePalette();
  return (
    <View style={[local.list, nested ? local.nestedList : null]}>
      {block.items.map((item, index) => {
        const { text: itemInline, images } = extractInlineImages(item.inline);
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: list items have no ids and never reorder.
          <View key={index} style={local.itemWrap}>
            <View style={local.item}>
              <View style={[local.marker, block.ordered ? local.markerOrdered : null, { height: lineHeight }]}>
                {item.checked !== undefined ? (
                  <View
                    style={[
                      local.box,
                      {
                        borderColor: item.checked ? palette.accent : palette.borderStrong,
                        backgroundColor: item.checked ? palette.accent : "transparent",
                      },
                    ]}
                  >
                    {item.checked ? <Icon name="check" size={12} color={palette.accentInk} strokeWidth={2.5} /> : null}
                  </View>
                ) : block.ordered ? (
                  <Text style={[body, local.number, { color: palette.muted }]}>{`${block.start + index}.`}</Text>
                ) : (
                  <View style={[local.bullet, { backgroundColor: palette.muted }]} />
                )}
              </View>
              <View style={local.itemBody}>
                {itemInline.length > 0 ? (
                  <Text selectable style={[body, local.itemText]}>
                    <Inlines inline={itemInline} size={size} />
                  </Text>
                ) : null}
                {images.map((img, imgIndex) => (
                  <MarkdownImage
                    // biome-ignore lint/suspicious/noArrayIndexKey: inline images in one item never reorder.
                    key={imgIndex}
                    alt={img.alt}
                    src={img.src}
                    threadId={threadId}
                    worktreeId={worktreeId}
                    compact={compactImages}
                  />
                ))}
                {item.children?.map((child, childIndex) => (
                  <ListView
                    // biome-ignore lint/suspicious/noArrayIndexKey: nested lists never reorder.
                    key={childIndex}
                    block={child}
                    size={size}
                    body={body}
                    lineHeight={lineHeight}
                    threadId={threadId}
                    worktreeId={worktreeId}
                    compactImages={compactImages}
                    nested
                  />
                ))}
              </View>
            </View>
          </View>
        );
      })}
    </View>
  );
}

/** Memoized, so a reply being written draws only the block that grows. */
const BlockView = memo(function BlockView({
  block,
  size,
  color,
  threadId,
  worktreeId,
  compactImages = false,
}: {
  block: Block;
  size: Size;
  color?: string;
  threadId?: string | undefined;
  worktreeId?: string | undefined;
  compactImages?: boolean;
}) {
  const palette = usePalette();
  const ink = color ?? palette.text;
  const lineHeight = Math.max(size.lineHeight, Math.round(size.fontSize * 1.55));
  const body: TextStyle = { fontSize: size.fontSize, lineHeight, color: ink, includeFontPadding: false };
  switch (block.kind) {
    case "heading": {
      const step = block.level <= 1 ? 5 : block.level === 2 ? 2.5 : 0.5;
      return (
        <Text
          selectable
          accessibilityRole="header"
          style={[body, local.heading, { fontSize: size.fontSize + step, lineHeight: size.lineHeight + step + 1 }]}
        >
          <Inlines inline={block.inline} size={size} />
        </Text>
      );
    }
    case "paragraph": {
      const { text: inlineText, images } = extractInlineImages(block.inline);
      if (images.length === 0) {
        return (
          <Text selectable style={body}>
            <Inlines inline={block.inline} size={size} />
          </Text>
        );
      }
      return (
        <View style={local.paragraphWithImages}>
          {inlineText.length > 0 ? (
            <Text selectable style={body}>
              <Inlines inline={inlineText} size={size} />
            </Text>
          ) : null}
          {images.map((img, index) => (
            <MarkdownImage
              // biome-ignore lint/suspicious/noArrayIndexKey: images in one paragraph never reorder.
              key={index}
              alt={img.alt}
              src={img.src}
              threadId={threadId}
              worktreeId={worktreeId}
              compact={compactImages}
            />
          ))}
        </View>
      );
    }
    case "image":
      return (
        <MarkdownImage
          alt={block.alt}
          src={block.src}
          threadId={threadId}
          worktreeId={worktreeId}
          compact={compactImages}
        />
      );
    case "video":
      return <VideoFile src={block.src} />;
    case "code":
      return <CodeBlock language={block.language} text={block.text} size={size} />;
    case "list":
      return (
        <ListView
          block={block}
          size={size}
          body={body}
          lineHeight={lineHeight}
          threadId={threadId}
          worktreeId={worktreeId}
          compactImages={compactImages}
        />
      );
    case "quote":
      return (
        <View style={[local.quote, { borderLeftColor: palette.borderStrong, backgroundColor: palette.well }]}>
          <Blocks
            blocks={block.blocks}
            size={size}
            color={palette.muted}
            compactImages={compactImages}
            {...(threadId ? { threadId } : {})}
            {...(worktreeId ? { worktreeId } : {})}
          />
        </View>
      );
    case "table": {
      const colCount = Math.max(block.header.length, ...block.rows.map((row) => row.length), 1);
      const cellMin = colCount <= 2 ? 130 : colCount === 3 ? 105 : 110;
      const cellMax = 260;
      const charWidth = Math.max(7, Math.round((size.fontSize - 1) * 0.62));
      const allRows = [block.header, ...block.rows];
      const colWidths = Array.from({ length: colCount }, (_, colIndex) => {
        let longest = 0;
        for (const row of allRows) {
          const cell = row[colIndex];
          if (cell) longest = Math.max(longest, plainText(cell).length);
        }
        return Math.min(cellMax, Math.max(cellMin, longest * charWidth + 28));
      });
      return (
        <View style={[local.tableCard, { borderColor: palette.border, backgroundColor: palette.surface }]}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={local.tableScrollContent}
          >
            <View style={local.table}>
              {allRows.map((row, rowIndex) => (
                <View
                  // biome-ignore lint/suspicious/noArrayIndexKey: table rows never reorder.
                  key={rowIndex}
                  style={[
                    local.tableRow,
                    rowIndex === 0
                      ? { backgroundColor: palette.well }
                      : rowIndex % 2 === 0
                        ? { backgroundColor: palette.raised, borderTopColor: palette.separator }
                        : { borderTopColor: palette.separator },
                    rowIndex > 0 ? local.tableRule : null,
                  ]}
                >
                  {row.map((cell, cellIndex) => {
                    const align = block.align[cellIndex];
                    return (
                      <View
                        // biome-ignore lint/suspicious/noArrayIndexKey: table cells never reorder.
                        key={cellIndex}
                        style={[
                          local.cellWrap,
                          { width: colWidths[cellIndex] ?? cellMin },
                          cellIndex > 0 ? [local.cellRule, { borderLeftColor: palette.separator }] : null,
                        ]}
                      >
                        <Text
                          selectable
                          style={[
                            local.cell,
                            {
                              color: palette.text,
                              fontSize: size.fontSize - 1,
                              lineHeight: size.lineHeight - 1,
                              ...(align ? { textAlign: align } : {}),
                            },
                            rowIndex === 0 ? local.headCell : null,
                          ]}
                        >
                          <Inlines
                            inline={cell}
                            size={{ fontSize: size.fontSize - 1, lineHeight: size.lineHeight - 1 }}
                          />
                        </Text>
                      </View>
                    );
                  })}
                </View>
              ))}
            </View>
          </ScrollView>
        </View>
      );
    }
    case "rule":
      return <View style={[local.rule, { backgroundColor: palette.separator }]} />;
  }
});

const NON_PATH_SCHEME = /^[a-z][a-z0-9+.-]*:/iu;
const WINDOWS_DRIVE = /^[a-z]:[\\/]/iu;

/**
 * Inline image from Markdown: remote http(s) and `data:image/...` URLs render with UrlImage,
 * worktree / temp paths load via `files.readData` / `files.readImage`, and thread attachments fall back to ChatFiles.
 */
function MarkdownImage({
  alt,
  src,
  threadId,
  worktreeId,
  compact = false,
}: {
  alt: string;
  src: string;
  threadId: string | undefined;
  worktreeId: string | undefined;
  compact?: boolean;
}) {
  const palette = usePalette();
  const machine = useMachine();
  const name = alt || fileNameOf(src);
  const large = !compact;

  if (/^https?:\/\//iu.test(src) || DATA_IMAGE.test(src)) {
    return (
      <View style={local.imageWrap}>
        <UrlImage uri={src} name={name} large={large} />
        {alt ? <Text style={[local.imageCaption, { color: palette.dim }]}>{alt}</Text> : null}
      </View>
    );
  }

  const isLocalPath = !NON_PATH_SCHEME.test(src) || WINDOWS_DRIVE.test(src);

  // Files from the chat's folder are read with commands a machine connection does not allow.
  if (worktreeId && isLocalPath && !machine) {
    return (
      <View style={local.imageWrap}>
        <WorktreeImage worktreeId={worktreeId} path={src} name={name} large={large} />
        {alt ? <Text style={[local.imageCaption, { color: palette.dim }]}>{alt}</Text> : null}
      </View>
    );
  }

  if (threadId && isLocalPath && !(machine && worktreeId)) {
    const file = { path: src, name, mimeType: guessImageMime(src) };
    return (
      <View style={local.imageWrap}>
        <ChatFiles threadId={threadId} files={[file]} large={large} />
        {alt ? <Text style={[local.imageCaption, { color: palette.dim }]}>{alt}</Text> : null}
      </View>
    );
  }

  return (
    <View style={[local.imageFallback, { backgroundColor: palette.well, borderColor: palette.border }]}>
      <Icon name="image" size={16} color={palette.muted} />
      <Text style={[local.imageFallbackText, { color: palette.muted }]} numberOfLines={1}>
        {name}
      </Text>
    </View>
  );
}

/** The phone has no way to stream a file from the desktop, so a video there is named, and one on the web opens. */
function VideoFile({ src }: { src: string }) {
  const palette = usePalette();
  const web = /^https?:\/\//iu.test(src);
  const name = fileNameOf(src.split(/[?#]/u)[0] ?? src);
  return (
    <Tappable
      accessibilityRole={web ? "link" : "text"}
      accessibilityLabel={web ? `Play ${name}` : `Video ${name}, plays on the desktop`}
      disabled={!web}
      onPress={() => void Linking.openURL(src).catch(() => {})}
      focusRadius={radius.md}
      style={({ pressed }) => [
        local.imageFallback,
        { backgroundColor: pressed ? palette.overlay : palette.well, borderColor: palette.border },
      ]}
    >
      <Icon name="play" size={16} color={palette.muted} />
      <View style={local.videoText}>
        <Text style={[local.videoName, { color: palette.text }]} numberOfLines={1}>
          {name}
        </Text>
        <Text style={[local.imageCaption, { color: palette.muted }]}>
          {web ? "Opens in the browser" : "Plays in this chat on the desktop"}
        </Text>
      </View>
    </Tappable>
  );
}

/** Fenced code in a sunken well that scrolls sideways, with its language and a Copy button on top. */
function CodeBlock({ language, text, size }: { language: string | undefined; text: string; size: Size }) {
  const palette = usePalette();
  const { copied, copy } = useCopy();
  const done = copied === "code";
  return (
    <View style={[local.code, { backgroundColor: palette.surface, borderColor: palette.border }]}>
      <View style={[local.codeHead, { backgroundColor: palette.well, borderColor: palette.separator }]}>
        <Text style={[local.language, { color: palette.muted }]} accessibilityElementsHidden numberOfLines={1}>
          {language ?? "code"}
        </Text>
        <Tappable
          accessibilityRole="button"
          accessibilityLabel={done ? "Copied" : "Copy the code"}
          onPress={() => copy(text, "code")}
          hitSlop={8}
          focusRadius={radius.sm}
          style={({ pressed }) => [local.copy, pressed ? { backgroundColor: palette.overlay } : null]}
        >
          <Icon name={done ? "check" : "copy"} size={13} color={done ? palette.tones.green.ink : palette.muted} />
          <Text style={[local.copyText, { color: done ? palette.tones.green.ink : palette.muted }]}>
            {done ? "Copied" : "Copy"}
          </Text>
        </Tappable>
      </View>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={local.codeScroll}>
        <Text
          selectable
          style={[
            local.codeText,
            { color: palette.text, fontSize: size.fontSize - 2, lineHeight: size.lineHeight - 3 },
          ]}
        >
          {text}
        </Text>
      </ScrollView>
    </View>
  );
}

function Inlines({ inline, size }: { inline: readonly Inline[]; size: Size }) {
  return (
    <>
      {inline.map((part, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: inline parts come from one text and never reorder.
        <InlinePart key={index} part={part} size={size} />
      ))}
    </>
  );
}

function InlinePart({ part, size }: { part: Inline; size: Size }) {
  const palette = usePalette();
  switch (part.kind) {
    case "text":
      return <>{part.text}</>;
    case "strong":
      return (
        <Text style={local.strong}>
          <Inlines inline={part.children} size={size} />
        </Text>
      );
    case "em":
      return (
        <Text style={local.em}>
          <Inlines inline={part.children} size={size} />
        </Text>
      );
    case "strike":
      return (
        <Text style={local.strike}>
          <Inlines inline={part.children} size={size} />
        </Text>
      );
    case "code":
      return (
        <Text
          style={[
            local.inlineCode,
            { backgroundColor: palette.well, color: palette.text, fontSize: size.fontSize - 1.5 },
          ]}
        >
          {` ${part.text} `}
        </Text>
      );
    case "image":
      return <Text style={{ color: palette.muted }}>{part.alt || fileNameOf(part.src)}</Text>;
    case "link":
      if (!WEB_OR_MAIL_URL.test(part.url)) {
        return (
          <Text style={[local.fileLink, { color: palette.link }]}>
            <Inlines inline={part.children} size={size} />
          </Text>
        );
      }
      return (
        <Text
          accessibilityRole="link"
          style={[local.link, { color: palette.link }]}
          onPress={() => void Linking.openURL(part.url).catch(() => {})}
        >
          <Inlines inline={part.children} size={size} />
        </Text>
      );
  }
}

const local = StyleSheet.create({
  blocks: { gap: 14 },
  gallery: { gap: 10 },
  paragraphWithImages: { gap: 10 },
  heading: { fontWeight: "700", letterSpacing: -0.25, marginTop: 6 },
  imageWrap: { gap: 6 },
  imageCaption: { ...type.caption },
  imageFallback: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingHorizontal: space.md,
    paddingVertical: space.sm + 2,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  videoText: { flex: 1, minWidth: 0 },
  videoName: { ...type.footnote, fontWeight: "500" },
  imageFallbackText: { ...type.footnote, flex: 1 },
  code: { borderRadius: 12, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  codeHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingLeft: space.md,
    paddingRight: space.xs,
    paddingVertical: 4,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  language: { fontFamily: mono, fontSize: 11.5, lineHeight: 15, fontWeight: "500", flexShrink: 1 },
  copy: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    minHeight: 28,
    paddingHorizontal: space.sm,
    borderRadius: radius.sm,
  },
  copyText: { ...type.caption, fontWeight: "500" },
  codeScroll: { paddingHorizontal: space.md, paddingVertical: space.md - 2 },
  codeText: { fontFamily: mono },
  list: { gap: 10 },
  nestedList: { marginTop: 6, gap: 6 },
  itemWrap: { gap: 6 },
  item: { flexDirection: "row", alignItems: "flex-start", gap: 8 },
  itemBody: { flex: 1, gap: 8 },
  marker: { width: 20, alignItems: "center", justifyContent: "center" },
  markerOrdered: { width: 22, alignItems: "flex-end" },
  bullet: { width: 5, height: 5, borderRadius: 2.5 },
  number: { fontVariant: ["tabular-nums"], fontWeight: "500" },
  box: { width: 16, height: 16, borderRadius: 4, borderWidth: 1.5, alignItems: "center", justifyContent: "center" },
  itemText: {},
  quote: {
    borderLeftWidth: 3,
    paddingLeft: space.md,
    paddingRight: space.md,
    paddingVertical: space.sm,
    borderTopRightRadius: 10,
    borderBottomRightRadius: 10,
  },
  tableCard: {
    width: "100%",
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    overflow: "hidden",
  },
  tableScrollContent: { minWidth: "100%" },
  table: { minWidth: "100%" },
  tableRow: { flexDirection: "row" },
  tableRule: { borderTopWidth: StyleSheet.hairlineWidth },
  cellWrap: {
    flexShrink: 0,
    paddingHorizontal: 12,
    paddingVertical: 9,
    justifyContent: "center",
  },
  cellRule: { borderLeftWidth: StyleSheet.hairlineWidth },
  cell: {},
  headCell: { fontWeight: "600" },
  rule: { height: StyleSheet.hairlineWidth, marginVertical: space.xs },
  strong: { fontWeight: "700" },
  em: { fontStyle: "italic" },
  strike: { textDecorationLine: "line-through" },
  inlineCode: { fontFamily: mono },
  link: { textDecorationLine: "underline" },
  fileLink: { fontWeight: "500" },
});
