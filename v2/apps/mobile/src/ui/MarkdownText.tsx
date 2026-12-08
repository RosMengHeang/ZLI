import { useMemo } from "react";
import { Linking, ScrollView, StyleSheet, Text, View } from "react-native";

import { type InlineToken, parseInlineTokens, parseMarkdownBlocks } from "../lib/markdown.js";
import { mono, radius, space, type, usePalette } from "../theme.js";

/** Renders agent Markdown replies cleanly on mobile without native WebView overhead. */
export function MarkdownText({ text }: { text: string }) {
  const palette = usePalette();
  const blocks = useMemo(() => parseMarkdownBlocks(text), [text]);

  return (
    <View style={local.root}>
      {blocks.map((block, index) => {
        if (block.kind === "code") {
          return (
            <View
              // biome-ignore lint/suspicious/noArrayIndexKey: blocks are derived purely from immutable message text.
              key={index}
              style={[local.codeBlock, { backgroundColor: palette.surface, borderColor: palette.border }]}
            >
              {block.language ? <Text style={[local.codeLang, { color: palette.dim }]}>{block.language}</Text> : null}
              <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                <Text selectable style={[local.codeText, { color: palette.text }]}>
                  {block.code}
                </Text>
              </ScrollView>
            </View>
          );
        }

        if (block.kind === "heading") {
          const headingStyle = block.level === 1 ? local.h1 : block.level === 2 ? local.h2 : local.h3;
          return (
            <Text
              // biome-ignore lint/suspicious/noArrayIndexKey: blocks are derived purely from immutable message text.
              key={index}
              selectable
              style={[headingStyle, { color: palette.text }]}
            >
              <InlineSpan tokens={parseInlineTokens(block.text)} />
            </Text>
          );
        }

        if (block.kind === "list") {
          return (
            <View
              // biome-ignore lint/suspicious/noArrayIndexKey: blocks are derived purely from immutable message text.
              key={index}
              style={local.list}
            >
              {block.items.map((item, itemIndex) => (
                <View
                  // biome-ignore lint/suspicious/noArrayIndexKey: list items never reorder within one message.
                  key={itemIndex}
                  style={local.listRow}
                >
                  <Text style={[local.listBullet, { color: palette.muted }]}>
                    {block.ordered ? `${block.start + itemIndex}.` : "•"}
                  </Text>
                  <Text selectable style={[local.body, local.listText, { color: palette.text }]}>
                    <InlineSpan tokens={parseInlineTokens(item)} />
                  </Text>
                </View>
              ))}
            </View>
          );
        }

        return (
          <Text
            // biome-ignore lint/suspicious/noArrayIndexKey: blocks are derived purely from immutable message text.
            key={index}
            selectable
            style={[local.body, { color: palette.text }]}
          >
            <InlineSpan tokens={parseInlineTokens(block.text)} />
          </Text>
        );
      })}
    </View>
  );
}

function InlineSpan({ tokens }: { tokens: readonly InlineToken[] }) {
  const palette = usePalette();
  return (
    <>
      {tokens.map((token, index) => {
        if (token.kind === "code") {
          return (
            <Text
              // biome-ignore lint/suspicious/noArrayIndexKey: inline tokens never reorder within one render.
              key={index}
              style={[local.inlineCode, { backgroundColor: palette.raised, color: palette.text }]}
            >
              {token.text}
            </Text>
          );
        }
        if (token.kind === "bold") {
          return (
            <Text
              // biome-ignore lint/suspicious/noArrayIndexKey: inline tokens never reorder within one render.
              key={index}
              style={local.bold}
            >
              {token.text}
            </Text>
          );
        }
        if (token.kind === "italic") {
          return (
            <Text
              // biome-ignore lint/suspicious/noArrayIndexKey: inline tokens never reorder within one render.
              key={index}
              style={local.italic}
            >
              {token.text}
            </Text>
          );
        }
        if (token.kind === "link") {
          return (
            <Text
              // biome-ignore lint/suspicious/noArrayIndexKey: inline tokens never reorder within one render.
              key={index}
              style={[local.link, { color: palette.accent }]}
              onPress={() => void Linking.openURL(token.url).catch(() => undefined)}
            >
              {token.label}
            </Text>
          );
        }
        return token.text;
      })}
    </>
  );
}

const local = StyleSheet.create({
  root: { gap: space.sm },
  body: { ...type.body },
  h1: { ...type.title, fontWeight: "700" },
  h2: { ...type.headline, fontWeight: "600" },
  h3: { ...type.body, fontWeight: "600" },
  bold: { fontWeight: "600" },
  italic: { fontStyle: "italic" },
  link: { textDecorationLine: "underline" },
  inlineCode: { fontFamily: mono, fontSize: 13 },
  codeBlock: {
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    gap: space.xs,
  },
  codeLang: { fontFamily: mono, ...type.caption },
  codeText: { fontFamily: mono, fontSize: 12.5, lineHeight: 18 },
  list: { gap: space.xs },
  listRow: { flexDirection: "row", alignItems: "flex-start", gap: space.sm },
  listBullet: { ...type.body, minWidth: 16 },
  listText: { flex: 1 },
});
