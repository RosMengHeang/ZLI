import type { ThreadActivityTodo } from "@zli-v2/contracts";
import { useState } from "react";
import { StyleSheet, Text, View } from "react-native";

import { radius, space, TAP, type, usePalette } from "../theme.js";
import { Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";

/** The plan the agent works through this turn: how far it is and the step it is on, with every step a tap away. */
export function PlanCard({ todos }: { todos: readonly ThreadActivityTodo[] }) {
  const palette = usePalette();
  const [open, setOpen] = useState(false);
  const done = todos.filter((todo) => todo.status === "completed").length;
  const now = todos.find((todo) => todo.status === "in_progress") ?? todos.find((todo) => todo.status === "pending");
  return (
    <View style={[local.card, { backgroundColor: palette.surface, borderColor: palette.border }]}>
      <Tappable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={`Plan, ${done} of ${todos.length} done${now ? `, now ${now.text}` : ""}`}
        onPress={() => setOpen((value) => !value)}
        focusRadius={radius.island}
        style={({ pressed }) => [local.head, pressed ? { backgroundColor: palette.raised } : null]}
      >
        <Text style={[local.count, { color: palette.muted }]}>{`${done}/${todos.length}`}</Text>
        <Text style={[local.now, { color: palette.text }]} numberOfLines={1}>
          {now?.text ?? "Plan finished"}
        </Text>
        <Icon name={open ? "chevronUp" : "chevronDown"} size={15} color={palette.dim} />
      </Tappable>
      {open ? (
        <View style={local.steps}>
          {todos.map((todo, index) => {
            const finished = todo.status === "completed";
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: two steps can read the same, and the plan redraws as a whole.
              <View key={index} style={local.step}>
                <View style={local.mark}>
                  {finished ? (
                    <Icon name="check" size={14} color={palette.tones.green.ink} strokeWidth={2.25} />
                  ) : (
                    <View
                      style={[
                        local.dot,
                        { backgroundColor: todo.status === "in_progress" ? palette.accent : palette.borderStrong },
                      ]}
                    />
                  )}
                </View>
                <Text style={[local.stepText, { color: finished ? palette.muted : palette.text }]}>{todo.text}</Text>
              </View>
            );
          })}
        </View>
      ) : null}
    </View>
  );
}

const local = StyleSheet.create({
  card: { borderRadius: radius.island, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  head: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: TAP, paddingHorizontal: space.md },
  count: { ...type.meta, fontVariant: ["tabular-nums"], fontWeight: "600" },
  now: { ...type.footnote, flex: 1 },
  steps: { gap: space.sm, paddingHorizontal: space.md, paddingBottom: space.md },
  step: { flexDirection: "row", gap: space.sm },
  mark: { width: 16, height: 19, alignItems: "center", justifyContent: "center" },
  dot: { width: 7, height: 7, borderRadius: 4 },
  stepText: { ...type.footnote, flex: 1 },
});
