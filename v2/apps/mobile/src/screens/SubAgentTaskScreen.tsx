import { useMemo, useState } from "react";
import { ActivityIndicator, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLinkSnapshot } from "../LinkContext.js";
import { subAgentsOf } from "../lib/subAgents.js";
import { useNavigation } from "../navigation.js";
import { radius, space, type, useChatText, usePalette } from "../theme.js";
import { EmptyState, IconButton, ShimmerText, StatusText, Tappable } from "../ui/components.js";
import { useCopy } from "../ui/copy.js";
import { Icon } from "../ui/Icon.js";
import { Markdown } from "../ui/Markdown.js";
import { ProviderMark } from "../ui/ProviderMark.js";

const LONG_PROMPT_LINES = 10;
const LONG_PROMPT_CHARS = 800;

/** Full-screen view of a native sub-agent task: what it was asked and what it answered, rendered as chat. */
export function SubAgentTaskScreen({
  threadId,
  activityId,
  worktreeId,
}: {
  threadId: string;
  activityId: string;
  worktreeId?: string | undefined;
}) {
  const palette = usePalette();
  const chatText = useChatText();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const { projection } = useLinkSnapshot();
  const { copied, copy } = useCopy();
  const [promptExpanded, setPromptExpanded] = useState(false);

  const agent = useMemo(() => {
    if (!projection) return undefined;
    return subAgentsOf(projection, threadId).find((entry) => entry.id === activityId);
  }, [projection, threadId, activityId]);

  const resolvedWorktreeId =
    worktreeId ?? projection?.threads.find((thread) => thread.threadId === threadId)?.worktreeId;

  const prompt = agent?.prompt?.trim();
  const longPrompt = Boolean(
    prompt && (prompt.length > LONG_PROMPT_CHARS || prompt.split("\n").length > LONG_PROMPT_LINES),
  );
  const report = agent?.report?.trim();
  const done = copied === "report";

  return (
    <View style={[local.screen, { backgroundColor: palette.canvas }]}>
      <View style={[local.topBar, { paddingTop: insets.top + space.xs, paddingBottom: space.xs }]}>
        <View style={[local.circleBtn, { backgroundColor: palette.surface, borderColor: palette.border }]}>
          <IconButton icon="arrowLeft" label="Back" variant="plain" onPress={navigation.back} />
        </View>
        <View style={[local.centerPill, { backgroundColor: palette.surface, borderColor: palette.border }]}>
          <View style={local.titleRow}>
            {agent ? <ProviderMark provider={agent.provider} size={15} color={palette.text} /> : null}
            <Text style={[local.title, { color: palette.text }]} numberOfLines={1}>
              {agent?.name ?? "Sub-agent"}
            </Text>
          </View>
          {agent && (agent.status.label !== "Done" || agent.agent) ? (
            <View style={local.subRow}>
              {agent.status.label !== "Done" ? (
                <StatusText label={agent.status.label} tone={agent.status.tone} />
              ) : null}
              {agent.agent ? (
                <Text style={[local.subText, { color: palette.muted }]} numberOfLines={1}>
                  {agent.status.label !== "Done" ? `· ${agent.agent}` : agent.agent}
                </Text>
              ) : null}
            </View>
          ) : null}
        </View>
        <View
          accessibilityLabel="Sub-agent"
          style={[local.circleBtn, { backgroundColor: palette.surface, borderColor: palette.border }]}
        >
          <Icon name="bot" size={18} color={palette.muted} />
        </View>
      </View>

      {!agent ? (
        <EmptyState
          icon="users"
          title="Sub-agent not found"
          message="This sub-agent task is no longer in the chat."
          action={{ label: "Back", variant: "secondary", onPress: navigation.back }}
        />
      ) : (
        <ScrollView
          style={local.scroll}
          contentContainerStyle={[local.content, { paddingBottom: insets.bottom + space.xl }]}
        >
          {prompt ? (
            <View style={local.asked}>
              <View style={[local.bubble, { backgroundColor: palette.well, borderColor: palette.border }]}>
                <View style={longPrompt && !promptExpanded ? local.clamped : null}>
                  <Markdown
                    text={prompt}
                    size={chatText}
                    threadId={threadId}
                    worktreeId={resolvedWorktreeId}
                    compactImages
                  />
                </View>
                {longPrompt ? (
                  <Tappable
                    accessibilityRole="button"
                    accessibilityLabel={promptExpanded ? "Show less" : "Show all"}
                    onPress={() => setPromptExpanded((value) => !value)}
                    focusRadius={radius.sm}
                    style={local.moreBtn}
                  >
                    <Text style={[local.moreText, { color: palette.link }]}>
                      {promptExpanded ? "Show less" : "Show all"}
                    </Text>
                  </Tappable>
                ) : null}
              </View>
            </View>
          ) : null}

          <View style={local.reply}>
            {report ? (
              <>
                <Markdown
                  text={report}
                  size={chatText}
                  threadId={threadId}
                  worktreeId={resolvedWorktreeId}
                  showImages
                />
                <View style={local.actions}>
                  <Tappable
                    accessibilityRole="button"
                    accessibilityLabel={done ? "Copied" : "Copy"}
                    onPress={() => copy(report, "report")}
                    hitSlop={8}
                    focusRadius={radius.sm}
                    style={({ pressed }) => [local.action, pressed ? { backgroundColor: palette.raised } : null]}
                  >
                    <Icon
                      name={done ? "check" : "copy"}
                      size={14}
                      color={done ? palette.tones.green.ink : palette.muted}
                    />
                    <Text style={[local.actionText, { color: done ? palette.tones.green.ink : palette.muted }]}>
                      {done ? "Copied" : "Copy"}
                    </Text>
                  </Tappable>
                </View>
              </>
            ) : agent.active ? (
              <View style={local.working} accessibilityLiveRegion="polite">
                <ActivityIndicator size="small" color={palette.accent} style={local.spinner} />
                <ShimmerText text={agent.detail ?? "Working on this task…"} style={local.workingText} />
              </View>
            ) : (
              <Text style={[chatText, { color: palette.muted }]}>It ended without an answer.</Text>
            )}
          </View>
        </ScrollView>
      )}
    </View>
  );
}

const local = StyleSheet.create({
  screen: { flex: 1 },
  topBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
    paddingHorizontal: space.md,
  },
  circleBtn: {
    width: 44,
    height: 44,
    borderRadius: radius.round,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    shadowColor: "#000",
    shadowOpacity: 0.08,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 3,
  },
  spacer: { width: 44, height: 44 },
  centerPill: {
    flexShrink: 1,
    minHeight: 44,
    maxWidth: "70%",
    paddingHorizontal: space.md + 2,
    paddingVertical: 5,
    borderRadius: radius.round,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    gap: 1,
    shadowColor: "#000",
    shadowOpacity: 0.08,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 3,
  },
  titleRow: { flexDirection: "row", alignItems: "center", gap: 6, maxWidth: "100%" },
  title: { ...type.footnote, fontWeight: "600", flexShrink: 1 },
  subRow: { flexDirection: "row", alignItems: "center", gap: 5, maxWidth: "100%" },
  subText: { ...type.caption, flexShrink: 1 },
  scroll: { flex: 1 },
  content: { paddingHorizontal: space.lg + 2, paddingTop: space.md, gap: 18 },
  asked: { gap: space.sm },
  bubble: {
    alignSelf: "flex-end",
    maxWidth: "88%",
    gap: space.sm,
    paddingHorizontal: space.md + 2,
    paddingVertical: space.sm + 2,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
  },
  clamped: { maxHeight: 220, overflow: "hidden" },
  moreBtn: { alignSelf: "flex-start", paddingVertical: 2 },
  moreText: { ...type.caption, fontWeight: "600" },
  reply: { alignSelf: "stretch", gap: space.sm },
  actions: { flexDirection: "row", gap: space.md },
  action: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minHeight: 30,
    marginLeft: -space.xs,
    paddingHorizontal: space.xs,
    borderRadius: radius.sm,
  },
  actionText: { ...type.caption, fontWeight: "500" },
  working: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 36 },
  spinner: { transform: [{ scale: 0.8 }] },
  workingText: { ...type.footnote, fontWeight: "500", flexShrink: 1 },
});
