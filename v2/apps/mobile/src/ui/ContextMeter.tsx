import { compactionMode, formatTokens, takesCompactFocus } from "@zli-v2/client-runtime";
import type { ThreadProjection } from "@zli-v2/contracts";
import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import Svg, { Circle } from "react-native-svg";

import type { CompactView } from "../lib/compact.js";
import { radius, space, TAP, type, usePalette } from "../theme.js";
import { Button, Field, Sheet, Tappable } from "./components.js";

const RING = 16;
const STROKE = 2.5;
const AROUND = Math.PI * (RING - STROKE);

/** How full the agent's memory of the chat is, beside the model. It opens what that means and the way to compact. */
export function ContextMeter({ view, onPress }: { view: CompactView; onPress: () => void }) {
  const palette = usePalette();
  const { context, compacting } = view;
  if (!context && !compacting) return null;
  const share = context?.window ? Math.min(1, context.tokens / context.window) : undefined;
  const label = compacting
    ? "Compacting"
    : share !== undefined
      ? `${Math.round(share * 100)}%`
      : formatTokens(context?.tokens ?? 0);
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={
        compacting ? "Compacting the conversation" : `Context, ${label} ${share === undefined ? "tokens" : "full"}`
      }
      accessibilityHint="Shows the context and compacting"
      onPress={onPress}
      focusRadius={radius.sm}
      style={({ pressed }) => [local.meter, pressed ? { backgroundColor: palette.overlay } : null]}
    >
      {share !== undefined ? (
        <Svg width={RING} height={RING} style={local.ring}>
          <Circle
            cx={RING / 2}
            cy={RING / 2}
            r={(RING - STROKE) / 2}
            fill="none"
            stroke={palette.borderStrong}
            strokeWidth={STROKE}
          />
          <Circle
            cx={RING / 2}
            cy={RING / 2}
            r={(RING - STROKE) / 2}
            fill="none"
            stroke={palette.text}
            strokeWidth={STROKE}
            strokeDasharray={[AROUND * share, AROUND]}
          />
        </Svg>
      ) : null}
      <Text style={[local.label, { color: palette.muted }]}>{label}</Text>
    </Tappable>
  );
}

/** What fills the context, and compacting it. */
export function CompactSheet({
  visible,
  thread,
  view,
  online,
  onCompact,
  onClose,
}: {
  visible: boolean;
  thread: ThreadProjection;
  view: CompactView;
  online: boolean;
  onCompact: (focus: string | undefined) => void;
  onClose: () => void;
}) {
  const palette = usePalette();
  const [focus, setFocus] = useState("");
  const { context } = view;
  const share = context?.window ? Math.min(1, context.tokens / context.window) : undefined;
  return (
    <Sheet visible={visible} title="Context" subtitle="What the agent keeps in mind of this chat" onClose={onClose}>
      <View style={local.body}>
        {context ? (
          <View style={local.numbers}>
            <Text style={[local.figure, { color: palette.text }]}>
              {share !== undefined ? `${Math.round(share * 100)}% full` : `${formatTokens(context.tokens)} tokens`}
            </Text>
            {context.window ? (
              <Text style={[local.note, { color: palette.muted }]}>
                {`${formatTokens(context.tokens)} of ${formatTokens(context.window)} tokens`}
              </Text>
            ) : null}
            {share !== undefined ? (
              <View style={[local.track, { backgroundColor: palette.well }]}>
                <View style={[local.fill, { backgroundColor: palette.text, width: `${Math.round(share * 100)}%` }]} />
              </View>
            ) : null}
          </View>
        ) : null}
        <Text style={[local.note, { color: palette.muted }]}>{view.note}</Text>
        {takesCompactFocus(thread) && !view.blocked ? (
          <Field
            label="Keep in mind (optional)"
            placeholder={compactionMode(thread) === "native" ? "The API decisions" : "The decisions and open bugs"}
            value={focus}
            onChangeText={setFocus}
            maxLength={500}
          />
        ) : null}
        {view.blocked ? <Text style={[local.note, { color: palette.text }]}>{view.blocked}</Text> : null}
        <Button
          label="Compact now"
          variant="primary"
          disabled={!online || view.blocked !== undefined}
          onPress={() => {
            onCompact(focus.trim() || undefined);
            setFocus("");
          }}
        />
      </View>
    </Sheet>
  );
}

const local = StyleSheet.create({
  meter: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs + 1,
    minHeight: TAP,
    paddingHorizontal: space.sm,
    borderRadius: radius.sm,
  },
  ring: { transform: [{ rotate: "-90deg" }] },
  label: { ...type.meta, fontVariant: ["tabular-nums"] },
  body: { gap: space.lg, paddingHorizontal: space.sm, paddingVertical: space.sm },
  numbers: { gap: space.xs },
  figure: { ...type.title, fontWeight: "600", fontVariant: ["tabular-nums"] },
  note: { ...type.footnote },
  track: { height: 6, borderRadius: 3, overflow: "hidden", marginTop: space.xs },
  fill: { height: 6, borderRadius: 3 },
});
