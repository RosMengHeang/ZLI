import { StyleSheet, View } from "react-native";

/**
 * The desktop's reasoning meter: three rising bars filled up to the level, so the level reads at a glance in the
 * chip and on each option. `filled` is 0 for the model's default.
 */
export function ReasoningMeter({
  filled,
  color,
  dim,
  size = 16,
}: {
  filled: number;
  color: string;
  dim: string;
  size?: number;
}) {
  const width = Math.max(3, Math.round(size * 0.2));
  return (
    <View style={[local.meter, { width: size, height: size, gap: Math.max(1, Math.round(size * 0.1)) }]}>
      {[0.45, 0.72, 1].map((height, index) => (
        <View
          key={height}
          style={{ width, height: size * height, borderRadius: 1.5, backgroundColor: index < filled ? color : dim }}
        />
      ))}
    </View>
  );
}

/** How many of the three bars a level fills, from its place among the model's levels. */
export function meterLevel(level: string | undefined, levels: readonly string[]): number {
  if (!level) return 0;
  const index = levels.indexOf(level);
  if (index < 0 || levels.length === 0) return 0;
  return Math.max(1, Math.ceil(((index + 1) / levels.length) * 3));
}

const local = StyleSheet.create({
  meter: { flexDirection: "row", alignItems: "flex-end", justifyContent: "center" },
});
