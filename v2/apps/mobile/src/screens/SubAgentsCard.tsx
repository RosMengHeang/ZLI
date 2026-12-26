import { memo, useState } from "react";
import { StyleSheet, Text, View } from "react-native";

import { useMachine } from "../LinkContext.js";
import { type SubAgent, subAgentsLabel } from "../lib/subAgents.js";
import { useNavigation } from "../navigation.js";
import { radius, space, TAP, type, usePalette } from "../theme.js";
import { StatusText, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { ProviderMark } from "../ui/ProviderMark.js";

/** Rows shown before the rest fold. Ones that need the person or still work are never folded. */
const SHOWN = 3;

/**
 * The agents one prompt led to, after its reply. Each row says what that agent is doing and opens it on its own
 * screen: its own chat, its terminal, or its task transcript.
 */
export const SubAgentsCard = memo(function SubAgentsCard({
  agents: listed,
  worktreeId,
}: {
  agents: readonly SubAgent[];
  worktreeId?: string | undefined;
}) {
  const palette = usePalette();
  const navigation = useNavigation();
  const [all, setAll] = useState(false);
  // A terminal on another machine cannot be opened from the phone.
  const agents = useMachine() ? listed.filter((agent) => agent.kind !== "terminal") : listed;
  const open = (agent: SubAgent) => {
    if (agent.kind === "chat") navigation.push({ name: "agent", threadId: agent.id });
    else if (agent.kind === "terminal") navigation.push({ name: "terminal", terminalId: agent.id });
    else
      navigation.push({
        name: "subAgent",
        threadId: agent.parentId,
        activityId: agent.id,
        ...(worktreeId ? { worktreeId } : {}),
      });
  };
  const shown = all ? agents : agents.filter((agent, index) => agent.active || index < SHOWN);
  const hidden = agents.length - shown.length;
  if (agents.length === 0) return null;
  return (
    <View style={[local.card, { backgroundColor: palette.surface, borderColor: palette.border }]}>
      <View style={local.head}>
        <Icon name="bot" size={15} color={palette.muted} />
        <Text style={[local.headText, { color: palette.muted }]} accessibilityLiveRegion="polite">
          {subAgentsLabel(agents)}
        </Text>
      </View>
      {shown.map((agent) => (
        <Tappable
          key={agent.id}
          accessibilityRole="button"
          accessibilityLabel={[agent.name, agent.status.label, agent.detail].filter(Boolean).join(", ")}
          accessibilityHint="Opens it"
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
          {agent.status.label !== "Done" ? <StatusText label={agent.status.label} tone={agent.status.tone} /> : null}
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
    </View>
  );
});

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
});
