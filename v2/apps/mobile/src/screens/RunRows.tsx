import type { PhoneRun, PhoneRunGroup } from "@zli-v2/contracts";
import { StyleSheet, Text, View } from "react-native";

import type { RunsItem } from "../lib/homeList.js";
import { runStatus, runsLine } from "../lib/runs.js";
import { useNavigation } from "../navigation.js";
import { space, TAP, type, usePalette } from "../theme.js";
import { Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { MARK_COLUMN } from "./ChatRow.js";

/** How a run stands, small enough to sit beside a logo or a word. */
export function RunSign({ state, asks = false }: { state: PhoneRun["state"]; asks?: boolean }) {
  const palette = usePalette();
  const ink = palette.tones[runStatus(state, asks).tone].ink;
  if (state === "running") return <View style={[local.dot, { backgroundColor: ink }]} />;
  return <Icon name={state === "done" ? "check" : "x"} size={12} color={ink} />;
}

/** Each run's agent and how it stands, in the order the runs are numbered. */
function RunMarks({ group, asking }: { group: PhoneRunGroup; asking: readonly number[] }) {
  const palette = usePalette();
  return (
    <View style={local.marks}>
      {group.runs.map((run) => (
        <View key={run.sessionId} style={local.mark}>
          <ProviderMark provider={run.provider ?? "unknown"} size={16} color={palette.text} />
          <RunSign state={run.state} asks={asking.includes(run.number)} />
        </View>
      ))}
    </View>
  );
}

const spoken = (group: PhoneRunGroup, asking: readonly number[]) =>
  group.runs
    .map((run) => `run ${run.number}, ${run.agent}, ${runStatus(run.state, asking.includes(run.number)).label}`)
    .join(", ");

const NONE: readonly number[] = [];

/** A chat's best-of runs in one line under it. */
export function RunsRow({ item }: { item: RunsItem }) {
  const navigation = useNavigation();
  const palette = usePalette();
  const { group, asking, title } = item;
  const { text, ready } = runsLine(group, asking);
  const ink = asking.length > 0 ? palette.tones.amber.ink : ready ? palette.text : palette.muted;
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={`${title ? `${title}, ` : ""}${text}, ${spoken(group, asking)}`}
      onPress={() => navigation.push({ name: "compareRuns", groupId: group.groupId })}
      focusRadius={0}
      style={({ pressed }) => [local.row, pressed ? { backgroundColor: palette.raised } : null]}
    >
      <View style={local.words}>
        {title ? (
          <Text style={[local.title, { color: palette.dim }]} numberOfLines={1}>
            {title}
          </Text>
        ) : null}
        <Text style={[local.text, { color: ink }]} numberOfLines={1}>
          {text}
        </Text>
      </View>
      <RunMarks group={group} asking={asking} />
      <Icon name="chevronRight" size={16} color={palette.dim} />
    </Tappable>
  );
}

/** The runs started from the open chat, as a row of its dock. */
export function ChatRuns({ group, asking = NONE }: { group: PhoneRunGroup; asking?: readonly number[] }) {
  const navigation = useNavigation();
  const palette = usePalette();
  const { text, ready } = runsLine(group, asking);
  const ink = asking.length > 0 ? palette.tones.amber.ink : ready ? palette.text : palette.muted;
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={`${text}, ${spoken(group, asking)}`}
      onPress={() => navigation.push({ name: "compareRuns", groupId: group.groupId })}
      focusRadius={0}
      style={({ pressed }) => [
        local.card,
        { borderColor: palette.border },
        pressed ? { backgroundColor: palette.raised } : null,
      ]}
    >
      <Text style={[local.text, local.words, { color: ink }]} numberOfLines={1}>
        {text}
      </Text>
      <RunMarks group={group} asking={asking} />
      <Icon name="chevronRight" size={16} color={palette.dim} />
    </Tappable>
  );
}

const local = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    minHeight: TAP,
    // Starts where the chat's own words start.
    paddingLeft: space.md + MARK_COLUMN + space.md,
    paddingRight: space.md,
  },
  words: { flex: 1, minWidth: 0 },
  title: { ...type.caption },
  text: { ...type.footnote, fontWeight: "600", fontVariant: ["tabular-nums"] },
  marks: { flexDirection: "row", alignItems: "center", gap: space.md },
  mark: { flexDirection: "row", alignItems: "center", gap: 3 },
  dot: { width: 6, height: 6, marginHorizontal: 3, borderRadius: 3 },
  card: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    minHeight: TAP,
    paddingHorizontal: space.md,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
});
