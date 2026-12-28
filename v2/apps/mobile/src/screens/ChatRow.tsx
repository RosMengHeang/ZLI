import type { WorktreeProjection } from "@zli-v2/contracts";
import { StyleSheet, Text, View } from "react-native";

import { useLiveLine } from "../LinkContext.js";
import { listTime } from "../lib/buddies.js";
import { usageLimitCopy } from "../lib/usageLimit.js";
import { type AgentRow, type ChatLine, limitState, type Tone } from "../lib/views.js";
import { useNavigation } from "../navigation.js";
import { GUTTER, mono, space, type, usePalette } from "../theme.js";
import { SwipeRow, Tappable } from "../ui/components.js";
import { Icon, type IconName } from "../ui/Icon.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { PullBadge, useWorktreePullRequest } from "../ui/PullBadge.js";
import type { ListActions, ToolAction } from "./ListActions.js";

/** Logos sit in a column this wide, so every title starts at the same place however many agents a chat has. */
export const MARK_COLUMN = 28;

const MORE = [{ name: "longpress", label: "More actions" }];

/**
 * One chat in a list, on two lines: its name, pull request and time, then what it is doing or asks for and where it
 * works. Its actions come up on a swipe or a long press.
 */
export function ChatRow({
  agent,
  worktree,
  project,
  line,
  lastAt,
  online,
  provider,
  now,
  compact,
  actions,
  toolsFor,
}: {
  agent: AgentRow;
  worktree: WorktreeProjection;
  /** The project's name, in a list that mixes projects. */
  project?: string | undefined;
  line: ChatLine;
  lastAt: string | undefined;
  online: boolean;
  /** The agent's name, such as Claude Code. */
  provider: string;
  now: number;
  /** One line, for people who keep many chats. */
  compact: boolean;
  actions: ListActions;
  toolsFor: (threadId: string) => ToolAction[];
}) {
  const navigation = useNavigation();
  const palette = usePalette();
  const { thread, name, helpers } = agent;
  const live = useLiveLine(thread.threadId);
  const pullRequest = useWorktreePullRequest(worktree.worktreeId, online);
  const held = agent.openRequests > 0 ? undefined : limitState(thread);
  const limited = held && thread.usageLimit ? usageLimitCopy(thread.usageLimit, now).short : undefined;
  const doing: ChatLine = limited
    ? { text: limited, ...(held === "waiting" ? { tone: "amber" } : {}) }
    : live
      ? { text: live }
      : line;
  // A chat that waits or failed keeps its second line, since that line says why.
  const short = compact && !doing.tone;
  const time = listTime(lastAt);
  const where = project ? `${project} · ${worktree.branch}` : worktree.branch;
  const openMenu = () => actions.openAgentMenu(thread, name, provider, toolsFor(thread.threadId));
  return (
    <SwipeRow actions={online ? () => actions.agentActions(thread, name, provider) : undefined}>
      <Tappable
        accessibilityRole="button"
        accessibilityLabel={[
          name,
          agent.status.label,
          doing.text,
          where,
          helpers > 0 ? `${helpers} ${helpers === 1 ? "sub-agent" : "sub-agents"}` : undefined,
          pullRequest ? `pull request ${pullRequest.number}` : undefined,
        ]
          .filter(Boolean)
          .join(", ")}
        accessibilityHint={online ? "Opens the chat. Hold for more." : "Opens the chat."}
        onPress={() => navigation.push({ name: "agent", threadId: thread.threadId })}
        {...(online
          ? {
              onLongPress: openMenu,
              delayLongPress: 400,
              accessibilityActions: MORE,
              onAccessibilityAction: openMenu,
            }
          : {})}
        focusRadius={0}
        style={({ pressed }) => [
          chatRowStyles.row,
          short ? chatRowStyles.short : null,
          pressed ? { backgroundColor: palette.raised } : null,
        ]}
      >
        <View style={chatRowStyles.mark}>
          <ProviderMark provider={agent.thread.provider} size={22} color={palette.text} />
        </View>
        <View style={chatRowStyles.text}>
          <View style={chatRowStyles.line}>
            <Text style={[chatRowStyles.title, { color: palette.text }]} numberOfLines={1}>
              {name}
            </Text>
            {helpers > 0 && !compact ? (
              <View style={chatRowStyles.helpers}>
                <Icon name="users" size={12} color={palette.dim} />
                <Text style={[chatRowStyles.time, { color: palette.dim }]}>{helpers}</Text>
              </View>
            ) : null}
            {pullRequest && !compact ? <PullBadge pullRequest={pullRequest} plain /> : null}
            {time ? <Text style={[chatRowStyles.time, { color: palette.dim }]}>{time}</Text> : null}
          </View>
          {short ? null : (
            <View style={chatRowStyles.line}>
              <Text style={[chatRowStyles.doing, { color: inkOf(palette, doing.tone) }]} numberOfLines={1}>
                {doing.text}
              </Text>
              {compact ? null : <Place project={project} branch={worktree.branch} />}
            </View>
          )}
        </View>
      </Tappable>
    </SwipeRow>
  );
}

export function inkOf(palette: ReturnType<typeof usePalette>, tone: Tone | undefined): string {
  return tone ? palette.tones[tone].ink : palette.muted;
}

/** Where a row works, at its right end: the project in a list that mixes projects, or the branch. */
export function Place({ project, branch }: { project?: string | undefined; branch?: string | undefined }) {
  const palette = usePalette();
  const text = project ?? branch;
  if (!text) return null;
  return (
    <Text
      style={[chatRowStyles.place, project ? null : chatRowStyles.branch, { color: palette.dim }]}
      numberOfLines={1}
    >
      {text}
    </Text>
  );
}

/** A name with the searched words in it heavier than the rest. */
export function Marked({ text, words }: { text: string; words: string }) {
  const at = words ? text.toLowerCase().indexOf(words.toLowerCase()) : -1;
  if (at < 0) return text;
  return (
    <>
      {text.slice(0, at)}
      <Text style={chatRowStyles.marked}>{text.slice(at, at + words.length)}</Text>
      {text.slice(at + words.length)}
    </>
  );
}

/** Heads a group of rows: what it holds, how many, and at the far end what kind of place that is. */
export function ListHead({
  title,
  count,
  icon,
  note,
}: {
  title: string;
  count?: number | undefined;
  icon?: IconName | undefined;
  note?: string | undefined;
}) {
  const palette = usePalette();
  return (
    <View style={chatRowStyles.head}>
      {icon ? <Icon name={icon} size={15} color={palette.muted} /> : null}
      <Text accessibilityRole="header" style={[chatRowStyles.headTitle, { color: palette.muted }]} numberOfLines={1}>
        {title}
      </Text>
      {count === undefined ? null : <Text style={[chatRowStyles.time, { color: palette.dim }]}>{count}</Text>}
      {note ? (
        <Text style={[chatRowStyles.note, { color: palette.dim }]} numberOfLines={1}>
          {note}
        </Text>
      ) : null}
    </View>
  );
}

/** How a chat's row is laid out, shared with chats from other computers. */
export const chatRowStyles = StyleSheet.create({
  row: {
    flexDirection: "row",
    gap: space.md,
    minHeight: 64,
    paddingHorizontal: GUTTER,
    paddingVertical: space.sm + 2,
  },
  short: { minHeight: 48, alignItems: "center" },
  mark: { width: MARK_COLUMN, alignItems: "center", paddingTop: 1 },
  text: { flex: 1, minWidth: 0, gap: 1, justifyContent: "center" },
  line: { flexDirection: "row", alignItems: "center", gap: space.sm },
  title: { ...type.body, fontWeight: "500", flex: 1, minWidth: 0 },
  time: { ...type.caption, fontVariant: ["tabular-nums"] },
  doing: { ...type.footnote, flex: 1, minWidth: 0 },
  // What the chat is doing matters more, so a long branch gives way first.
  place: { ...type.caption, flexShrink: 1, maxWidth: "42%" },
  branch: { fontFamily: mono },
  marked: { fontWeight: "700" },
  helpers: { flexDirection: "row", alignItems: "center", gap: 3 },
  head: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingHorizontal: GUTTER,
    paddingTop: space.md,
    paddingBottom: space.xxs,
  },
  headTitle: { ...type.meta, fontWeight: "600", flexShrink: 1 },
  note: { ...type.caption, flex: 1, minWidth: 0, textAlign: "right" },
});
