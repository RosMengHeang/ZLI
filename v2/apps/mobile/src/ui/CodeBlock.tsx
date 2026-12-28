import { FOLD_LINES, opensAsPreview, previewDocument, previewKind } from "@zli-v2/client-runtime";
import { memo, type ReactNode, useEffect, useMemo, useState } from "react";
import { ScrollView, StyleSheet, Text, type TextStyle, View } from "react-native";

import { type CodeRun, type CodeStyle, highlightCode, knownHighlight } from "../lib/highlight.js";
import type { Palette } from "../lib/palettes.js";
import { mono, radius, space, type, usePalette } from "../theme.js";
import { Segmented, Tappable } from "./components.js";
import { useCopy } from "./copy.js";
import { Icon } from "./Icon.js";
import { PageFrame } from "./PageFrame.js";

const VIEWS = [
  { value: "preview", label: "Preview" },
  { value: "code", label: "Code" },
] as const;

/** How long a block being written stays still before its new part is colored. */
const GROWING_MS = 120;

type Colored = { text: string; lines: CodeRun[][] };

/** The colored lines, once the language's parser has loaded. While a reply grows, the part colored so far stays. */
function useColored(language: string, text: string): Colored | undefined {
  const [colored, setColored] = useState<Colored | undefined>(() => {
    const lines = knownHighlight(language, text);
    return lines && { text, lines };
  });
  const current = colored?.text === text;
  const growing = colored !== undefined && !current && text.startsWith(colored.text);
  useEffect(() => {
    if (!language || current) return undefined;
    let live = true;
    const timer = setTimeout(
      () => {
        void highlightCode(language, text)
          .then((lines) => {
            if (live && lines) setColored({ text, lines });
          })
          .catch(() => {});
      },
      growing ? GROWING_MS : 0,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [language, text, current, growing]);
  return colored && text.startsWith(colored.text) ? colored : undefined;
}

function runStyle(style: CodeStyle, palette: Palette): TextStyle {
  switch (style) {
    case "heading":
      return { color: palette.syntax.heading, fontWeight: "600" };
    case "link":
      return { color: palette.syntax.function, textDecorationLine: "underline" };
    case "emphasis":
      return { fontStyle: "italic" };
    case "strong":
      return { fontWeight: "700" };
    case "strikethrough":
      return { textDecorationLine: "line-through" };
    case "inserted":
      return { color: palette.syntax.string };
    default:
      return { color: palette.syntax[style] };
  }
}

function coloredText(lines: readonly CodeRun[][], palette: Palette): ReactNode[] {
  return lines.flatMap((line, row) => [
    ...(row > 0 ? ["\n"] : []),
    ...line.map((run, column) =>
      run.style ? (
        // biome-ignore lint/suspicious/noArrayIndexKey: a line's runs come from one text and never reorder.
        <Text key={`${row}-${column}`} style={runStyle(run.style, palette)}>
          {run.text}
        </Text>
      ) : (
        run.text
      ),
    ),
  ]);
}

/**
 * Fenced code in the desktop's colors, in a well that scrolls sideways, with its language and a Copy button on top.
 * Long blocks open folded, and an HTML page or an SVG drawing can be looked at instead of read.
 */
export const CodeBlock = memo(function CodeBlock({
  language = "",
  text,
  size,
}: {
  language: string | undefined;
  text: string;
  size: { fontSize: number; lineHeight: number };
}) {
  const palette = usePalette();
  const { copied, copy } = useCopy();
  const done = copied === "code";
  const kind = previewKind(language, text);
  const [picked, setPicked] = useState<"preview" | "code">();
  const view = kind ? (picked ?? (opensAsPreview(kind, text) ? "preview" : "code")) : "code";
  const [unfolded, setUnfolded] = useState(false);
  const colored = useColored(language, text);
  const plain = useMemo(() => text.split("\n"), [text]);
  const foldable = plain.length > FOLD_LINES;
  const folded = foldable && !unfolded;
  const shown = useMemo(() => {
    const limit = folded ? FOLD_LINES : plain.length;
    if (!colored) return plain.slice(0, limit).join("\n");
    const written = text.slice(colored.text.length).split("\n");
    // The first new piece carries on the last colored line.
    const lines = colored.lines.map((line, index) =>
      index === colored.lines.length - 1 && written[0] ? [...line, { text: written[0] }] : line,
    );
    for (const line of written.slice(1)) lines.push([{ text: line }]);
    return coloredText(lines.slice(0, limit), palette);
  }, [colored, folded, palette, plain, text]);

  return (
    <View style={[local.code, { backgroundColor: palette.raised, borderColor: palette.border }]}>
      <View style={[local.head, { borderColor: palette.border }]}>
        <Text style={[local.language, { color: palette.dim }]} accessibilityElementsHidden numberOfLines={1}>
          {language || "text"}
        </Text>
        <View style={local.tools}>
          {kind ? (
            <View style={local.views}>
              <Segmented options={VIEWS} value={view} onChange={setPicked} label="Show as" compact />
            </View>
          ) : null}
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
      </View>
      {kind && view === "preview" ? (
        <>
          <PageFrame
            html={text}
            title={kind === "svg" ? "SVG drawing" : "HTML page"}
            mode="reply"
            bordered={false}
            {...(kind === "svg" ? { document: previewDocument(text) } : {})}
          />
          <Text style={[local.note, { color: palette.dim, borderTopColor: palette.border }]}>
            Scripts and network requests are off in this preview.
          </Text>
        </>
      ) : (
        <>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={local.scroll}>
            <Text
              selectable
              style={[
                local.text,
                {
                  color: palette.syntax.variable,
                  fontSize: size.fontSize - 2,
                  lineHeight: Math.round((size.fontSize - 2) * 1.6),
                },
              ]}
            >
              {shown}
            </Text>
          </ScrollView>
          {foldable ? (
            <Tappable
              accessibilityRole="button"
              accessibilityState={{ expanded: !folded }}
              accessibilityLabel={folded ? `Show all ${plain.length} lines` : "Show less"}
              onPress={() => setUnfolded((value) => !value)}
              focusRadius={radius.sm}
              style={({ pressed }) => [
                local.fold,
                { borderTopColor: palette.border, backgroundColor: pressed ? palette.overlay : "transparent" },
              ]}
            >
              <Text style={[local.copyText, { color: palette.muted }]}>
                {folded ? `Show all ${plain.length} lines` : "Show less"}
              </Text>
              <Icon name={folded ? "chevronDown" : "chevronUp"} size={13} color={palette.dim} />
            </Tappable>
          ) : null}
        </>
      )}
    </View>
  );
});

const local = StyleSheet.create({
  code: { borderRadius: radius.md, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  head: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
    paddingLeft: space.md,
    paddingRight: space.xs,
    paddingVertical: 1,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  language: { fontFamily: mono, fontSize: 11.5, lineHeight: 15, fontWeight: "500", flexShrink: 1 },
  tools: { flexDirection: "row", alignItems: "center", gap: space.xs },
  views: { width: 148 },
  copy: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    minHeight: 28,
    paddingHorizontal: space.sm,
    borderRadius: radius.sm,
  },
  copyText: { ...type.caption, fontWeight: "500" },
  scroll: { paddingHorizontal: space.md, paddingVertical: space.md - 2 },
  text: { fontFamily: mono },
  fold: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    minHeight: 40,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  note: {
    ...type.caption,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
});
