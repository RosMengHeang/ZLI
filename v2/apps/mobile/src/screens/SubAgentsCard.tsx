import { memo, useState } from "react";
import { ScrollView, StyleSheet, Text, useWindowDimensions, View } from "react-native";

import { type SubAgent, subAgentsLabel } from "../lib/subAgents.js";
import { useNavigation } from "../navigation.js";
import { radius, space, TAP, type, useChatText, usePalette } from "../theme.js";
import { Sheet, StatusText, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { Markdown } from "../ui/Markdown.js";
import { ProviderMark } from "../ui/ProviderMark.js";

/** Rows shown before the rest fold. Ones that need the person or still work are never folded. */
const SHOWN = 3;

/**
 * The agents one prompt led to, after its reply. Each row says what that agent is doing and opens it: its own chat, its
 * terminal, or what a task was asked and answered.
 */
export const SubAgentsCard = memo(function SubAgentsCard({ agents }: { agents: readonly SubAgent[] }) {
  const palette = usePalette();
  const navigation = useNavigation();
  const [all, setAll] = useState(false);
  const [task, setTask] = useState<string>();
  const open = (agent: SubAgent) => {
    if (agent.kind === "chat") navigation.push({ name: "agent", threadId: agent.id });
    else if (agent.kind === "terminal") navigation.push({ name: "terminal", terminalId: agent.id });
    else setTask(agent.id);
  };
  const shown = all ? agents : agents.filter((agent, index) => agent.active || index < SHOWN);
  const hidden = agents.length - shown.length;
  const picked = agents.find((agent) => agent.id === task);
  return (
    <View style={[local.card, { backgroundColor: palette.surface, borderColor: palette.border }]}>
      <View style={local.head}>
        <Icon name="users" size={15} color={palette.muted} />
        <Text style={[local.headText, { color: palette.muted }]} accessibilityLiveRegion="polite">
          {subAgentsLabel(agents)}
        </Text>
      </View>
      {shown.map((agent) => (
        <Tappable
          key={agent.id}
          accessibilityRole="button"
          accessibilityLabel={[agent.name, agent.status.label, agent.detail].filter(Boolean).join(", ")}
          accessibilityHint={agent.kind === "task" ? "Shows what it was asked and what it found" : "Opens it"}
          onPress={() => open(agent)}
          focusRadius={radius.sm}
          style={({ pressed }) => [
            local.row,
            {
              paddingLeft: space.md + Math.min(agent.depth, 3) * space.lg,
              borderTopColor: palette.separator,
              backgroundColor: pressed ? palette.raised : "transparent",
            },
          ]}
        >
          <ProviderMark provider={agent.provider} size={18} color={palette.text} />
          <View style={local.text}>
            <Text style={[local.name, { color: palette.text }]} numberOfLines={1}>
              {agent.name}
            </Text>
            {agent.detail || agent.agent ? (
              <Text style={[local.detail, { color: palette.muted }]} numberOfLines={1}>
                {agent.detail ?? agent.agent}
              </Text>
            ) : null}
          </View>
          <StatusText label={agent.status.label} tone={agent.status.tone} />
          <Icon name="chevronRight" size={15} color={palette.dim} />
        </Tappable>
      ))}
      {hidden > 0 || all ? (
        <Tappable
          accessibilityRole="button"
          onPress={() => setAll((value) => !value)}
          focusRadius={radius.sm}
          style={({ pressed }) => [
            local.more,
            { borderTopColor: palette.separator, backgroundColor: pressed ? palette.raised : "transparent" },
          ]}
        >
          <Text style={[local.headText, { color: palette.muted }]}>{all ? "Show fewer" : `Show ${hidden} more`}</Text>
        </Tappable>
      ) : null}
      <TaskSheet agent={picked} onClose={() => setTask(undefined)} />
    </View>
  );
});

function TaskSheet({ agent, onClose }: { agent: SubAgent | undefined; onClose: () => void }) {
  const palette = usePalette();
  const chatText = useChatText();
  const { height } = useWindowDimensions();
  return (
    <Sheet
      visible={agent !== undefined}
      title={agent?.name}
      subtitle={agent ? [agent.agent, agent.status.label].filter(Boolean).join(", ") : undefined}
      onClose={onClose}
    >
      <ScrollView style={{ maxHeight: height * 0.6 }} contentContainerStyle={local.sheet}>
        {agent?.prompt ? (
          <View style={local.part}>
            <Text style={[local.partName, { color: palette.muted }]}>Asked</Text>
            <Text selectable style={[chatText, { color: palette.text }]}>
              {agent.prompt}
            </Text>
          </View>
        ) : null}
        <View style={local.part}>
          <Text style={[local.partName, { color: palette.muted }]}>Answer</Text>
          {agent?.report ? (
            <Markdown text={agent.report} size={chatText} />
          ) : (
            <Text style={[chatText, { color: palette.muted }]}>
              {agent?.active
                ? (agent.detail ?? "Still working. Its answer shows here.")
                : "It ended without an answer."}
            </Text>
          )}
        </View>
      </ScrollView>
    </Sheet>
  );
}

const local = StyleSheet.create({
  card: { borderRadius: radius.island, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  head: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingHorizontal: space.md,
    paddingVertical: space.sm + 2,
  },
  headText: { ...type.meta, fontWeight: "500" },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm + 2,
    minHeight: TAP + 8,
    paddingRight: space.md,
    paddingVertical: space.xs + 2,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  text: { flex: 1, minWidth: 0 },
  name: { ...type.footnote, fontWeight: "500" },
  detail: { ...type.caption },
  more: {
    minHeight: TAP,
    alignItems: "center",
    justifyContent: "center",
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  sheet: { gap: space.lg, paddingHorizontal: space.lg, paddingBottom: space.md },
  part: { gap: space.xs },
  partName: { ...type.meta, fontWeight: "600" },
});
