import { useMemo } from "react";
import { Linking, ScrollView, StyleSheet, Text, type TextStyle, View } from "react-native";

import { type Block, type Inline, parseMarkdown } from "../lib/markdown.js";
import { mono, radius, space, type, usePalette } from "../theme.js";
import { Tappable } from "./components.js";
import { useCopy } from "./copy.js";
import { Icon } from "./Icon.js";

type Size = { fontSize: number; lineHeight: number };

/**
 * An agent's or buddy's reply drawn the way the desktop's chat draws it: headings, lists, quotes, tables,
 * and code in sunken wells that scroll sideways rather than wrap. `size` is the chat text size.
 */
export function Markdown({ text, size, color }: { text: string; size: Size; color?: string }) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  return <Blocks blocks={blocks} size={size} {...(color ? { color } : {})} />;
}

function Blocks({ blocks, size, color }: { blocks: Block[]; size: Size; color?: string }) {
  return (
    <View style={local.blocks}>
      {blocks.map((block, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: blocks come from one text and re-render as a whole.
        <BlockView key={index} block={block} size={size} {...(color ? { color } : {})} />
      ))}
    </View>
  );
}

function BlockView({ block, size, color }: { block: Block; size: Size; color?: string }) {
  const palette = usePalette();
  const ink = color ?? palette.text;
  const body: TextStyle = { ...size, color: ink };
  switch (block.kind) {
    case "heading": {
      const step = block.level <= 1 ? 4 : block.level === 2 ? 2 : 0;
      return (
        <Text
          selectable
          accessibilityRole="header"
          style={[body, local.heading, { fontSize: size.fontSize + step, lineHeight: size.lineHeight + step }]}
        >
          <Inlines inline={block.inline} size={size} />
        </Text>
      );
    }
    case "paragraph":
      return (
        <Text selectable style={body}>
          <Inlines inline={block.inline} size={size} />
        </Text>
      );
    case "code":
      return <CodeBlock language={block.language} text={block.text} size={size} />;
    case "list":
      return (
        <View style={local.list}>
          {block.items.map((item, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: list items have no ids and never reorder.
            <View key={index} style={local.item}>
              <View style={[local.marker, { minHeight: size.lineHeight }]}>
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
              <Text selectable style={[body, local.itemText]}>
                <Inlines inline={item.inline} size={size} />
              </Text>
            </View>
          ))}
        </View>
      );
    case "quote":
      return (
        <View style={[local.quote, { borderColor: palette.borderStrong }]}>
          <Blocks blocks={block.blocks} size={size} color={palette.muted} />
        </View>
      );
    case "table":
      return (
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
          <View style={[local.table, { borderColor: palette.border }]}>
            {[block.header, ...block.rows].map((row, rowIndex) => (
              <View
                // biome-ignore lint/suspicious/noArrayIndexKey: table rows never reorder.
                key={rowIndex}
                style={[
                  local.tableRow,
                  rowIndex === 0 ? { backgroundColor: palette.well } : { borderTopColor: palette.separator },
                  rowIndex > 0 ? local.tableRule : null,
                ]}
              >
                {row.map((cell, cellIndex) => (
                  <Text
                    // biome-ignore lint/suspicious/noArrayIndexKey: table cells never reorder.
                    key={cellIndex}
                    selectable
                    style={[
                      local.cell,
                      { color: palette.text, fontSize: size.fontSize - 2, lineHeight: size.lineHeight - 3 },
                      rowIndex === 0 ? local.headCell : null,
                    ]}
                  >
                    <Inlines inline={cell} size={size} />
                  </Text>
                ))}
              </View>
            ))}
          </View>
        </ScrollView>
      );
    case "rule":
      return <View style={[local.rule, { backgroundColor: palette.separator }]} />;
  }
}

/** Fenced code in a sunken well that scrolls sideways, with its language and a Copy button on top. */
function CodeBlock({ language, text, size }: { language: string | undefined; text: string; size: Size }) {
  const palette = usePalette();
  const { copied, copy } = useCopy();
  const done = copied === "code";
  return (
    <View style={[local.code, { backgroundColor: palette.well, borderColor: palette.border }]}>
      <View style={[local.codeHead, { borderColor: palette.separator }]}>
        <Text style={[local.language, { color: palette.dim }]} accessibilityElementsHidden numberOfLines={1}>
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
            { color: palette.text, fontSize: size.fontSize - 3, lineHeight: size.lineHeight - 4 },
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
        <Text style={[local.inlineCode, { backgroundColor: palette.well, fontSize: size.fontSize - 2 }]}>
          {` ${part.text} `}
        </Text>
      );
    case "link":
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
  blocks: { gap: space.md },
  heading: { fontWeight: "700", marginTop: space.xs },
  code: { borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  codeHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingLeft: space.md,
    paddingRight: space.xs,
    paddingVertical: 2,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  language: { fontFamily: mono, fontSize: 11, lineHeight: 14, flexShrink: 1 },
  copy: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    minHeight: 30,
    paddingHorizontal: space.sm,
    borderRadius: radius.sm,
  },
  copyText: { ...type.caption, fontWeight: "500" },
  codeScroll: { paddingHorizontal: space.md, paddingVertical: space.sm + 2 },
  codeText: { fontFamily: mono },
  list: { gap: space.xs + 2 },
  item: { flexDirection: "row", gap: space.sm },
  marker: { width: 20, alignItems: "center", justifyContent: "center" },
  bullet: { width: 5, height: 5, borderRadius: 3 },
  number: { fontVariant: ["tabular-nums"] },
  box: { width: 16, height: 16, borderRadius: 4, borderWidth: 1.5, alignItems: "center", justifyContent: "center" },
  itemText: { flex: 1 },
  quote: { borderLeftWidth: 2, paddingLeft: space.md },
  table: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.sm, overflow: "hidden" },
  tableRow: { flexDirection: "row" },
  tableRule: { borderTopWidth: StyleSheet.hairlineWidth },
  cell: { minWidth: 80, maxWidth: 260, paddingHorizontal: space.sm + 2, paddingVertical: space.xs + 2 },
  headCell: { fontWeight: "600" },
  rule: { height: StyleSheet.hairlineWidth, marginVertical: space.xs },
  strong: { fontWeight: "700" },
  em: { fontStyle: "italic" },
  strike: { textDecorationLine: "line-through" },
  inlineCode: { fontFamily: mono },
  link: { textDecorationLine: "underline" },
});
