import type { PullRequestCheck } from "@zli-v2/contracts";
import { StyleSheet, View } from "react-native";

import { usePalette } from "../theme.js";

/** Most ticks drawn before they merge into one bar per state, so a big CI matrix still fits. */
const MAX_TICKS = 40;

/**
 * A pull request's checks as a row of ticks, one per check, in the order failed, running, passed,
 * skipped: the desktop's segmented tick bar. The words beside it carry the meaning; this is the glance.
 */
export function CheckTicks({ checks, height = 14 }: { checks: readonly PullRequestCheck[]; height?: number }) {
  const palette = usePalette();
  const color: Record<PullRequestCheck["state"], string> = {
    failed: palette.tones.red.ink,
    pending: palette.tones.amber.ink,
    passed: palette.tones.green.ink,
    skipped: palette.borderStrong,
  };
  const order: PullRequestCheck["state"][] = ["failed", "pending", "passed", "skipped"];
  const counts = order.map((state) => ({ state, count: checks.filter((check) => check.state === state).length }));
  if (checks.length > MAX_TICKS) {
    return (
      <View style={[local.row, { height }]} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        {counts
          .filter(({ count }) => count > 0)
          .map(({ state, count }) => (
            <View key={state} style={[local.bar, { flexGrow: count, backgroundColor: color[state] }]} />
          ))}
      </View>
    );
  }
  return (
    <View style={[local.row, { height }]} accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {counts.flatMap(({ state, count }) =>
        Array.from({ length: count }, (_, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: ticks are identical within a state and never reorder.
          <View key={`${state}${index}`} style={[local.tick, { backgroundColor: color[state] }]} />
        )),
      )}
    </View>
  );
}

const local = StyleSheet.create({
  row: { flexDirection: "row", gap: 3, height: 14 },
  bar: { flexBasis: 0, borderRadius: 2 },
  tick: { flexGrow: 1, flexBasis: 0, maxWidth: 10, minWidth: 3, borderRadius: 2 },
});
