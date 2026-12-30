import { StyleSheet, Text, View } from "react-native";

import { space, type, usePalette } from "../theme.js";
import { Button } from "../ui/components.js";

/** Asks what to do with a plan the agent wrote without changing anything. */
export function PlanAnswer({
  note,
  online,
  busy,
  onApprove,
  onChange,
}: {
  note: string;
  online: boolean;
  busy: boolean;
  onApprove: () => void;
  onChange: () => void;
}) {
  const palette = usePalette();
  return (
    <View style={local.ask}>
      <Text accessibilityRole="header" style={[local.title, { color: palette.text }]}>
        Go ahead with this plan?
      </Text>
      <Text style={[local.note, { color: palette.muted }]}>{note}</Text>
      <View style={local.actions}>
        <Button label="Approve plan" variant="primary" busy={busy} disabled={!online} onPress={onApprove} />
        <Button label="Change plan" onPress={onChange} />
      </View>
    </View>
  );
}

const local = StyleSheet.create({
  ask: { gap: space.xs, paddingHorizontal: space.md, paddingTop: space.md, paddingBottom: space.sm },
  title: { ...type.footnote, fontWeight: "600" },
  note: { ...type.meta },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: space.sm, paddingTop: space.sm },
});
