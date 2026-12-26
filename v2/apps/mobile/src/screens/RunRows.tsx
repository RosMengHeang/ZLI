import type { PhoneRun, PhoneRunGroup } from "@zli-v2/contracts";
import type { ReactNode } from "react";
import { StyleSheet, Text, View } from "react-native";

import { runStatus } from "../lib/runs.js";
import { useNavigation } from "../navigation.js";
import { mono, radius, space, TAP, type, usePalette } from "../theme.js";
import { StatusDot, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { MARK_COLUMN } from "./ChatRow.js";

/** A row that belongs to the chat above it, behind a thin rule under that chat's logo. */
function UnderChat({ children }: { children: ReactNode }) {
  const palette = usePalette();
  return (
    <View style={local.row}>
      <View style={local.rail}>
        <View style={[local.rule, { backgroundColor: palette.borderStrong }]} />
      </View>
      <View style={local.body}>{children}</View>
    </View>
  );
}

/** The number a run is known by everywhere: in lists, in Compare, and on the desktop. */
export function RunBadge({ number }: { number: number }) {
  const palette = usePalette();
  return (
    <View style={[local.badge, { backgroundColor: palette.well, borderColor: palette.border }]}>
      <Text style={[local.badgeText, { color: palette.text }]}>{`Run ${number}`}</Text>
    </View>
  );
}

export function RunRow({ run, asks }: { run: PhoneRun; asks: boolean }) {
  const navigation = useNavigation();
  const palette = usePalette();
  const status = runStatus(run.state, asks);
  const { threadId } = run;
  const where = run.branch ?? "No branch yet";
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityState={{ disabled: threadId === undefined }}
      accessibilityLabel={`Run ${run.number}, ${status.label}, ${run.agent}, ${where}`}
      accessibilityHint={threadId ? "Opens this run's chat." : "This run has no chat to open."}
      disabled={threadId === undefined}
      onPress={() => (threadId ? navigation.push({ name: "agent", threadId }) : undefined)}
      focusRadius={0}
      style={({ pressed }) => (pressed ? { backgroundColor: palette.raised } : null)}
    >
      <UnderChat>
        <RunBadge number={run.number} />
        <Text style={[local.branch, { color: palette.muted }]} numberOfLines={1} ellipsizeMode="middle">
          {where}
        </Text>
        <StatusDot tone={status.tone} />
        <Text style={[local.status, { color: palette.tones[status.tone].ink }]}>{status.label}</Text>
      </UnderChat>
    </Tappable>
  );
}

export function RunsRow({ groupId, done, total }: { groupId: string; done: number; total: number }) {
  const navigation = useNavigation();
  const palette = usePalette();
  if (done < total) {
    return (
      <UnderChat>
        <Text style={[local.count, { color: palette.dim }]}>{`${done} of ${total} done`}</Text>
      </UnderChat>
    );
  }
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={`Compare ${total} runs`}
      onPress={() => navigation.push({ name: "compareRuns", groupId })}
      focusRadius={0}
      style={({ pressed }) => (pressed ? { backgroundColor: palette.raised } : null)}
    >
      <UnderChat>
        <Text style={[local.compare, { color: palette.text }]}>Compare runs</Text>
        <Icon name="chevronRight" size={16} color={palette.dim} />
      </UnderChat>
    </Tappable>
  );
}

/** The runs started from the open chat, above its message box. */
export function ChatRuns({ group }: { group: PhoneRunGroup }) {
  const navigation = useNavigation();
  const palette = usePalette();
  const total = group.runs.length;
  const done = group.runs.filter((run) => run.state !== "running").length;
  const progress = done < total ? `${done} of ${total} done` : "Ready to compare";
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={`${total} runs from this chat, ${progress}`}
      accessibilityHint="Shows the runs side by side."
      onPress={() => navigation.push({ name: "compareRuns", groupId: group.groupId })}
      focusRadius={radius.island}
      style={({ pressed }) => [
        local.card,
        { backgroundColor: pressed ? palette.raised : palette.surface, borderColor: palette.border },
      ]}
    >
      <StatusDot tone={done < total ? "blue" : "green"} />
      <Text style={[local.compare, { color: palette.text }]}>{`${total} runs`}</Text>
      <Text style={[local.progress, { color: palette.muted }]}>{progress}</Text>
      <Icon name="chevronRight" size={16} color={palette.dim} />
    </Tappable>
  );
}

export function RunsFromRow({ title }: { title: string }) {
  const palette = usePalette();
  return (
    <View style={local.from}>
      <Text style={[local.count, { color: palette.dim }]} numberOfLines={1}>
        {title}
      </Text>
    </View>
  );
}

const local = StyleSheet.create({
  row: { flexDirection: "row", gap: space.md, minHeight: TAP, paddingHorizontal: space.md },
  rail: { width: MARK_COLUMN, alignItems: "center" },
  rule: { width: 1, flex: 1 },
  body: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.sm },
  badge: {
    paddingHorizontal: space.sm,
    paddingVertical: 2,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
  },
  badgeText: { ...type.caption, fontWeight: "600", fontVariant: ["tabular-nums"] },
  branch: { ...type.caption, fontFamily: mono, flex: 1, minWidth: 0 },
  status: { ...type.caption, fontWeight: "600" },
  count: { ...type.caption, flex: 1, fontVariant: ["tabular-nums"] },
  compare: { ...type.footnote, fontWeight: "600", flex: 1 },
  card: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    minHeight: TAP,
    paddingHorizontal: space.md,
    borderRadius: radius.island,
    borderWidth: StyleSheet.hairlineWidth,
  },
  progress: { ...type.caption, fontVariant: ["tabular-nums"] },
  from: { minHeight: TAP, justifyContent: "center", paddingHorizontal: space.md },
});
