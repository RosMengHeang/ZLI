import { useEffect, useMemo, useState } from "react";
import { ScrollView, StyleSheet, Text, useWindowDimensions, View } from "react-native";

import { quotePassages } from "../lib/quotePassages.js";
import { radius, space, TAP, type, usePalette } from "../theme.js";
import { Button, Sheet, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";

export type Quotable = { messageId: string; role: "user" | "assistant"; text: string };

/** Picks the parts of a message to quote, a paragraph at a time, since selecting text by hand is slow on a phone. */
export function QuoteSheet({
  message,
  visible,
  onQuote,
  onClose,
}: {
  message: Quotable | undefined;
  visible: boolean;
  onQuote: (text: string, message: Quotable) => void;
  onClose: () => void;
}) {
  const palette = usePalette();
  const { height } = useWindowDimensions();
  const passages = useMemo(() => quotePassages(message?.text ?? ""), [message?.text]);
  const [picked, setPicked] = useState<ReadonlySet<number>>(new Set());
  useEffect(() => {
    if (visible) setPicked(new Set(passages.length === 1 ? [0] : []));
  }, [visible, passages]);
  const toggle = (index: number) =>
    setPicked((current) => {
      const next = new Set(current);
      if (!next.delete(index)) next.add(index);
      return next;
    });
  return (
    <Sheet visible={visible} title="Quote" subtitle="Pick what your next message is about" onClose={onClose}>
      <ScrollView style={{ maxHeight: height * 0.55 }}>
        {passages.map((passage, index) => {
          const on = picked.has(index);
          return (
            <Tappable
              // biome-ignore lint/suspicious/noArrayIndexKey: a message's passages never reorder.
              key={index}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: on }}
              accessibilityLabel={passage}
              onPress={() => toggle(index)}
              focusRadius={radius.md}
              style={({ pressed }) => [local.passage, pressed ? { backgroundColor: palette.overlay } : null]}
            >
              <Text style={[local.words, { color: on ? palette.text : palette.muted }]} numberOfLines={6}>
                {passage}
              </Text>
              <View style={local.check}>
                {on ? <Icon name="check" size={20} color={palette.accent} strokeWidth={2.25} /> : null}
              </View>
            </Tappable>
          );
        })}
      </ScrollView>
      <View style={local.foot}>
        <Button
          label="Add to message"
          variant="primary"
          disabled={picked.size === 0}
          onPress={() => {
            if (message) onQuote(passages.filter((_, index) => picked.has(index)).join("\n\n"), message);
          }}
        />
      </View>
    </Sheet>
  );
}

const local = StyleSheet.create({
  passage: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    minHeight: TAP,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    borderRadius: radius.md,
  },
  words: { ...type.footnote, flex: 1 },
  check: { width: 20 },
  foot: { paddingHorizontal: space.sm, paddingTop: space.md },
});
