import type { ThreadActivityTodo } from "@zli-v2/contracts";
import { StyleSheet, Text, View } from "react-native";

import { radius, space, type, usePalette } from "../theme.js";
import { Icon } from "../ui/Icon.js";

const SAID = { completed: "Done", in_progress: "Working on", pending: "To do" } as const;

/** More pieces than this would be too thin to tell apart, so a longer plan gets one plain bar. */
const MOST_PIECES = 20;

/** The step the plan is on: the one being worked on, or else the next one to start. */
export function currentStep(todos: readonly ThreadActivityTodo[]): number {
  const working = todos.findIndex((todo) => todo.status === "in_progress");
  return working >= 0 ? working : todos.findIndex((todo) => todo.status === "pending");
}

/** How much of the plan is done, one piece for each step. */
export function PlanTrack({ todos }: { todos: readonly ThreadActivityTodo[] }) {
  const palette = usePalette();
  const done = todos.filter((todo) => todo.status === "completed").length;
  const pieces =
    todos.length > MOST_PIECES
      ? [
          { size: done, filled: true },
          { size: todos.length - done, filled: false },
        ]
      : todos.map((_, index) => ({ size: 1, filled: index < done }));
  return (
    <View style={local.track}>
      {pieces.map(({ size, filled }, index) => (
        <View
          // biome-ignore lint/suspicious/noArrayIndexKey: the pieces have no identity beyond their place.
          key={index}
          style={[local.piece, { flex: size, backgroundColor: filled ? palette.text : palette.borderStrong }]}
        />
      ))}
    </View>
  );
}

/** Steps of the plan the agent works through this turn. */
export function PlanSteps({
  todos,
  onStepLayout,
}: {
  todos: readonly ThreadActivityTodo[];
  /** Where a step sits in the list. */
  onStepLayout?: (index: number, y: number) => void;
}) {
  const palette = usePalette();
  const current = currentStep(todos);
  return (
    <View>
      {todos.map((todo, index) => {
        const now = index === current;
        return (
          <View
            // biome-ignore lint/suspicious/noArrayIndexKey: two steps can read the same, and the plan redraws as a whole.
            key={index}
            style={[local.step, now ? { backgroundColor: palette.overlay } : null]}
            onLayout={({ nativeEvent }) => onStepLayout?.(index, nativeEvent.layout.y)}
            accessible
            accessibilityLabel={`${SAID[todo.status]}: ${todo.text}`}
          >
            <View style={local.mark}>
              {todo.status === "completed" ? (
                <Icon name="check" size={16} color={palette.muted} strokeWidth={2} />
              ) : null}
            </View>
            <Text style={[local.stepText, now ? local.now : null, { color: now ? palette.text : palette.muted }]}>
              {todo.text}
            </Text>
          </View>
        );
      })}
    </View>
  );
}

const local = StyleSheet.create({
  track: { flexDirection: "row", gap: 3, height: 3 },
  piece: { height: 3, borderRadius: 1.5 },
  step: {
    flexDirection: "row",
    gap: space.sm,
    paddingHorizontal: space.sm,
    paddingVertical: space.sm + 1,
    borderRadius: radius.md,
  },
  mark: { width: 16, height: 19, alignItems: "center", justifyContent: "center" },
  stepText: { ...type.footnote, flex: 1 },
  now: { fontWeight: "600" },
});
