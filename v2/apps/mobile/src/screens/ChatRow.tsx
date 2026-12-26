import type { TerminalProjection, WorktreeProjection } from "@zli-v2/contracts";
import { StyleSheet, Text, View } from "react-native";

import { useLiveLine } from "../LinkContext.js";
import { listTime } from "../lib/buddies.js";
import { usageLimitCopy } from "../lib/usageLimit.js";
import { type AgentRow, type ChatLine, limitState, type Tone, terminalStatus } from "../lib/views.js";
import { useNavigation } from "../navigation.js";
import { mono, space, type, usePalette } from "../theme.js";
import { SwipeRow, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { AgentMarks } from "../ui/ProviderMark.js";
import { PullBadge, useWorktreePullRequest } from "../ui/PullBadge.js";
import type { ListActions, ToolAction } from "./ListActions.js";

/** Logos sit in a column this wide, so every title starts at the same place however many agents a chat has. */
export const MARK_COLUMN = 28;

const MORE = [{ name: "longpress", label: "More actions" }];

/**
 * One chat in a list: its name and time, then what it is doing or asks for, then where it works. Its actions come up
 * on a swipe or a long press.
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
  /** Leaves out where it works, for people who keep many chats. */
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
        style={({ pressed }) => [chatRowStyles.row, pressed ? { backgroundColor: palette.raised } : null]}
      >
        <View style={chatRowStyles.mark}>
          <AgentMarks providers={agent.providers} color={palette.text} ringColor={palette.surface} />
        </View>
        <View style={chatRowStyles.text}>
          <View style={chatRowStyles.line}>
            <Text style={[chatRowStyles.title, { color: palette.text }]} numberOfLines={1}>
              {name}
            </Text>
            {time ? <Text style={[chatRowStyles.time, { color: palette.dim }]}>{time}</Text> : null}
          </View>
          <Text style={[chatRowStyles.doing, { color: inkOf(palette, doing.tone) }]} numberOfLines={1}>
            {doing.text}
          </Text>
          {compact ? null : (
            <View style={chatRowStyles.line}>
              <Text style={[chatRowStyles.where, { color: palette.dim }]} numberOfLines={1}>
                {where}
              </Text>
              {helpers > 0 ? (
                <View style={chatRowStyles.helpers}>
                  <Icon name="users" size={12} color={palette.dim} />
                  <Text style={[chatRowStyles.time, { color: palette.dim }]}>{helpers}</Text>
                </View>
              ) : null}
              {pullRequest ? <PullBadge pullRequest={pullRequest} /> : null}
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

/** A running terminal in a list, laid out like the chats beside it. */
export function ShellRow({
  shell,
  worktree,
  project,
  online,
  actions,
}: {
  shell: TerminalProjection;
  worktree: WorktreeProjection;
  project?: string | undefined;
  online: boolean;
  actions: ListActions;
}) {
  const navigation = useNavigation();
  const palette = usePalette();
  const status = terminalStatus(shell);
  const name = shell.title || "Shell";
  const where = project ? `${project} · ${worktree.branch}` : worktree.branch;
  const openMenu = () => actions.openShellMenu(shell);
  return (
    <SwipeRow actions={online ? () => actions.shellActions(shell) : undefined}>
      <Tappable
        accessibilityRole="button"
        accessibilityLabel={`${name}, shell, ${status.label}, ${where}`}
        accessibilityHint={online ? "Opens the terminal. Hold for more." : "Opens the terminal."}
        onPress={() => navigation.push({ name: "terminal", terminalId: shell.terminalId })}
        {...(online
          ? {
              onLongPress: openMenu,
              delayLongPress: 400,
              accessibilityActions: MORE,
              onAccessibilityAction: openMenu,
            }
          : {})}
        focusRadius={0}
        style={({ pressed }) => [chatRowStyles.row, pressed ? { backgroundColor: palette.raised } : null]}
      >
        <View style={chatRowStyles.mark}>
          <Icon name="terminal" size={20} color={palette.text} />
        </View>
        <View style={chatRowStyles.text}>
          <Text style={[chatRowStyles.title, { color: palette.text }]} numberOfLines={1}>
            {name}
          </Text>
          <Text style={[chatRowStyles.where, { color: palette.dim }]} numberOfLines={1}>
            {where}
          </Text>
        </View>
      </Tappable>
    </SwipeRow>
  );
}

/** How a chat's row is laid out, shared with chats from other computers. */
export const chatRowStyles = StyleSheet.create({
  row: {
    flexDirection: "row",
    gap: space.md,
    minHeight: 60,
    paddingHorizontal: space.md,
    paddingVertical: space.sm + 3,
  },
  mark: { width: MARK_COLUMN, alignItems: "center", paddingTop: 1 },
  text: { flex: 1, minWidth: 0, gap: 1, justifyContent: "center" },
  line: { flexDirection: "row", alignItems: "center", gap: space.sm },
  title: { ...type.body, fontWeight: "600", flex: 1, minWidth: 0 },
  time: { ...type.caption, fontVariant: ["tabular-nums"] },
  doing: { ...type.footnote },
  where: { ...type.caption, fontFamily: mono, flex: 1, minWidth: 0, lineHeight: 20 },
  helpers: { flexDirection: "row", alignItems: "center", gap: 3 },
});
