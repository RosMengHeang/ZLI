import type { RuntimeProjection, TerminalProjection, WorktreeProjection } from "@zli-v2/contracts";
import { type ReactNode, useMemo, useState } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLink, useLinkStatus, useQuietProjection } from "../LinkContext.js";
import { describeRequest } from "../lib/alerts.js";
import { limitedAgents, usageLimitCopy } from "../lib/usageLimit.js";
import {
  type AgentRow,
  type ProjectSection,
  pendingRequests,
  projectSections,
  providerName,
  terminalStatus,
} from "../lib/views.js";
import { useNavigation } from "../navigation.js";
import { usePrefs } from "../PrefsContext.js";
import { mono, space, TAP, type, usePalette } from "../theme.js";
import {
  EmptyState,
  Header,
  IconButton,
  Notice,
  Row,
  Section,
  StatusText,
  SwipeRow,
  Tappable,
} from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { PullBadge, useWorktreePullRequest } from "../ui/PullBadge.js";
import { useAgentTools } from "./agentTools.js";
import { ConnectionBanner } from "./ConnectionBanner.js";
import { useListActions } from "./ListActions.js";
import { useMinuteClock } from "./UsageLimitNotice.js";

export function HomeScreen() {
  const navigation = useNavigation();
  const link = useLink();
  const { state, pairing } = useLinkStatus();
  const projection = useQuietProjection();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const { desktopName } = pairing;
  const sections = useMemo(() => (projection ? projectSections(projection) : []), [projection]);
  const requests = useMemo(() => pendingRequests(projection), [projection]);
  const limited = useMemo(
    () =>
      limitedAgents(projection).filter(
        (agent) => !requests.some((pending) => pending.thread.threadId === agent.thread.threadId),
      ),
    [projection, requests],
  );
  const now = useMinuteClock(limited.length > 0);
  const waiting = requests.length + limited.length;
  const online = state.kind === "online";
  const [error, setError] = useState<string>();
  const actions = useListActions(setError);

  const canStart = online && (projection?.projects.length ?? 0) > 0;

  return (
    <View style={[local.screen, { backgroundColor: palette.canvas }]}>
      <Header
        large
        title="ZLI"
        actions={
          <IconButton
            icon="squarePen"
            label="New chat"
            variant="primary"
            disabled={!canStart}
            onPress={() => navigation.push({ name: "start" })}
          />
        }
      />
      <ConnectionBanner />
      {projection === undefined ? (
        state.kind === "offline" ? (
          <EmptyState
            icon="monitor"
            title={`Could not reach ${desktopName}`}
            message={state.message}
            action={{ label: "Try now", onPress: () => link.retryNow() }}
          />
        ) : (
          <EmptyState busy title={`Loading from ${desktopName}`} />
        )
      ) : (
        <ScrollView contentContainerStyle={[local.content, { paddingBottom: insets.bottom + space.xxl }]}>
          {error ? (
            <Notice tone="error" message={error} action={{ label: "Dismiss", onPress: () => setError(undefined) }} />
          ) : null}

          {waiting > 0 ? (
            <Section title={waiting === 1 ? "Needs you" : `Needs you (${waiting})`}>
              {requests.map(({ request, thread, name }) => (
                <Row
                  key={request.requestId}
                  leading={<ProviderMark provider={thread.provider} size={20} color={palette.text} />}
                  title={name}
                  subtitle={branchOf(projection, thread.worktreeId)}
                  subtitleMono
                  detail={describeRequest(thread, request).body}
                  trailing={<StatusText label="Answer" tone="amber" />}
                  chevron
                  accessibilityHint="Opens the agent to answer"
                  onPress={() => navigation.push({ name: "agent", threadId: thread.threadId })}
                />
              ))}
              {limited.map(({ thread, limit, name }) => {
                const copy = usageLimitCopy(limit, now);
                return (
                  <Row
                    key={thread.threadId}
                    leading={<ProviderMark provider={thread.provider} size={20} color={palette.text} />}
                    title={name}
                    subtitle={branchOf(projection, thread.worktreeId)}
                    subtitleMono
                    detail="Usage limit reached"
                    trailing={<StatusText label={copy.short} tone="amber" />}
                    chevron
                    accessibilityHint="Opens the agent to resume it"
                    onPress={() => navigation.push({ name: "agent", threadId: thread.threadId })}
                  />
                );
              })}
            </Section>
          ) : null}

          {sections.length === 0 ? (
            <EmptyState
              icon="folder"
              title="No projects yet"
              message={`Add a project in ZLI on ${desktopName} and it shows up here.`}
            />
          ) : (
            sections.map((section) => (
              <ProjectBlock key={section.project.projectId} section={section} online={online} actions={actions} />
            ))
          )}
        </ScrollView>
      )}
      {actions.sheets}
    </View>
  );
}

type ListActions = ReturnType<typeof useListActions>;

/** Chats a project lists before the rest fold under "Show more". */
const AGENTS_SHOWN = 5;

function branchOf(projection: RuntimeProjection, worktreeId: string): string | undefined {
  return projection.worktrees.find((worktree) => worktree.worktreeId === worktreeId)?.branch;
}

/**
 * A project as one island: a heading that folds it, then each chat and shell as a row that reads like the chat's
 * own header, its name on top and its branch (and pull request) under it.
 */
function ProjectBlock({
  section,
  online,
  actions,
}: {
  section: ProjectSection;
  online: boolean;
  actions: ListActions;
}) {
  const navigation = useNavigation();
  const palette = usePalette();
  const providers = useQuietProjection()?.providers;
  const { prefs, setPref } = usePrefs();
  const [all, setAll] = useState(false);
  const projectId = section.project.projectId;
  const collapsed = prefs.collapsedProjects.includes(projectId);
  const toggle = () =>
    setPref(
      "collapsedProjects",
      collapsed ? prefs.collapsedProjects.filter((id) => id !== projectId) : [...prefs.collapsedProjects, projectId],
    );
  const agents = section.worktrees.flatMap((entry) =>
    entry.agents.map((agent) => ({ agent, worktree: entry.worktree })),
  );
  const shells = section.worktrees.flatMap((entry) =>
    entry.shells.map((shell) => ({ shell, worktree: entry.worktree })),
  );
  const waiting = agents.filter(({ agent }) => agent.status.tone === "amber").length;
  const shown = all ? agents : agents.slice(0, AGENTS_SHOWN);
  const hidden = agents.length - shown.length;
  const start = () => navigation.push({ name: "start", projectId });
  return (
    <View style={local.project}>
      <Tappable
        accessibilityRole="button"
        accessibilityState={{ expanded: !collapsed }}
        accessibilityLabel={`${section.project.name}${waiting > 0 ? `, ${waiting} waiting on you` : ""}`}
        accessibilityHint={collapsed ? "Shows its chats" : "Hides its chats"}
        onPress={toggle}
        focusRadius={TAP / 2}
        style={({ pressed }) => [local.projectHead, pressed ? { opacity: 0.6 } : null]}
      >
        <Icon name={collapsed ? "chevronRight" : "chevronDown"} size={16} color={palette.muted} />
        <Icon name="folder" size={16} color={palette.muted} />
        <Text accessibilityRole="header" style={[local.projectName, { color: palette.muted }]} numberOfLines={1}>
          {section.project.name}
        </Text>
        {waiting > 0 ? <View style={[local.waitDot, { backgroundColor: palette.tones.amber.ink }]} /> : null}
      </Tappable>
      {collapsed ? null : agents.length === 0 && shells.length === 0 ? (
        <Section>
          <Row
            leading={<Icon name="squarePen" size={20} color={palette.muted} />}
            title="Nothing running"
            subtitle="Start a chat to work in this project"
            chevron
            disabled={!online}
            onPress={start}
          />
        </Section>
      ) : (
        <Section>
          {shown.map(({ agent, worktree }) => {
            const provider = providerName(agent.thread.provider, providers);
            return (
              <SwipeRow
                key={agent.thread.threadId}
                actions={online ? actions.agentActions(agent.thread, agent.name, provider) : []}
              >
                <AgentItem agent={agent} worktree={worktree} online={online} provider={provider} actions={actions} />
              </SwipeRow>
            );
          })}
          {hidden > 0 || (all && agents.length > AGENTS_SHOWN) ? (
            <Row
              title={all ? "Show fewer" : `Show ${hidden} more ${hidden === 1 ? "chat" : "chats"}`}
              tone="muted"
              onPress={() => setAll((value) => !value)}
            />
          ) : null}
          {shells.map(({ shell, worktree }) => (
            <SwipeRow key={shell.terminalId} actions={online ? actions.shellActions(shell) : []}>
              <ShellItem shell={shell} worktree={worktree} online={online} actions={actions} />
            </SwipeRow>
          ))}
        </Section>
      )}
    </View>
  );
}

/** The line under a row's name: the branch on the left, and on the right whatever the row carries there. */
function BranchLine({ branch, trailing }: { branch: string; trailing?: ReactNode }) {
  const palette = usePalette();
  return (
    <View style={local.branchLine}>
      <Icon name="branch" size={13} color={palette.dim} />
      <Text style={[local.branch, { color: palette.muted }]} numberOfLines={1}>
        {branch}
      </Text>
      {trailing}
    </View>
  );
}

/**
 * A chat as its own header reads: the agent's mark and the chat's name, the status while it starts, works, waits or
 * failed, and one "..." menu; under the name, the branch and its pull request.
 */
function AgentItem({
  agent,
  worktree,
  online,
  provider,
  actions,
}: {
  agent: AgentRow;
  worktree: WorktreeProjection;
  online: boolean;
  provider: string;
  actions: ListActions;
}) {
  const navigation = useNavigation();
  const palette = usePalette();
  const [, setError] = useState<string>();
  const tools = useAgentTools(agent.thread.threadId, setError);
  const pullRequest = useWorktreePullRequest(worktree.worktreeId, online);
  const compact = usePrefs().prefs.compactList;
  const helpers =
    agent.helpers > 0 ? `${agent.helpers} ${agent.helpers === 1 ? "sub-agent" : "sub-agents"}` : undefined;
  const openMenu = () => actions.openAgentMenu(agent.thread, agent.name, provider, tools);
  // As in the sidebar, a ready agent shows no status: only the states that ask for a look do.
  const showStatus = agent.status.tone !== "green" && agent.status.tone !== "neutral";
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={[
        agent.name,
        agent.status.label,
        helpers,
        worktree.branch,
        pullRequest ? `pull request ${pullRequest.number}` : undefined,
      ]
        .filter(Boolean)
        .join(", ")}
      accessibilityHint="Opens the chat. Hold for more."
      onPress={() => navigation.push({ name: "agent", threadId: agent.thread.threadId })}
      {...(online ? { onLongPress: openMenu, delayLongPress: 400 } : {})}
      focusRadius={0}
      style={({ pressed }) => [local.row, { backgroundColor: pressed ? palette.raised : "transparent" }]}
    >
      <View style={local.mark}>
        <ProviderMark provider={agent.thread.provider} size={20} color={palette.text} />
      </View>
      <View style={local.text}>
        <View style={local.titleLine}>
          <Text style={[local.title, { color: palette.text }]} numberOfLines={1}>
            {agent.name}
          </Text>
          {showStatus ? <StatusText label={agent.status.label} tone={agent.status.tone} /> : null}
        </View>
        {compact ? null : (
          <BranchLine
            branch={worktree.branch}
            trailing={
              <>
                {helpers ? (
                  <View style={local.helpers}>
                    <Icon name="users" size={13} color={palette.muted} />
                    <Text style={[local.helperCount, { color: palette.muted }]}>{agent.helpers}</Text>
                  </View>
                ) : null}
                {pullRequest ? <PullBadge pullRequest={pullRequest} /> : null}
              </>
            }
          />
        )}
      </View>
      {online || tools.length > 0 ? (
        <IconButton icon="more" label={`More for ${agent.name}`} variant="plain" onPress={openMenu} />
      ) : null}
    </Tappable>
  );
}

/** A shell row: its name and state, the branch it runs in, and a "..." menu so Stop is in reach without a swipe. */
function ShellItem({
  shell,
  worktree,
  online,
  actions,
}: {
  shell: TerminalProjection;
  worktree: WorktreeProjection;
  online: boolean;
  actions: ListActions;
}) {
  const navigation = useNavigation();
  const palette = usePalette();
  const status = terminalStatus(shell);
  const name = shell.title || "Shell";
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={`${name}, shell, ${status.label}, ${worktree.branch}`}
      accessibilityHint="Opens the terminal. Hold for more."
      onPress={() => navigation.push({ name: "terminal", terminalId: shell.terminalId })}
      {...(online ? { onLongPress: () => actions.openShellMenu(shell), delayLongPress: 400 } : {})}
      focusRadius={0}
      style={({ pressed }) => [local.row, { backgroundColor: pressed ? palette.raised : "transparent" }]}
    >
      <View style={local.mark}>
        <Icon name="terminal" size={20} color={palette.text} />
      </View>
      <View style={local.text}>
        <View style={local.titleLine}>
          <Text style={[local.title, { color: palette.text }]} numberOfLines={1}>
            {name}
          </Text>
          <StatusText label={status.label} tone={status.tone} />
        </View>
        <BranchLine branch={worktree.branch} />
      </View>
      {online ? (
        <IconButton
          icon="more"
          label={`More for ${name}`}
          variant="plain"
          accessibilityHint="Stop or close the shell"
          onPress={() => actions.openShellMenu(shell)}
        />
      ) : null}
    </Tappable>
  );
}

const local = StyleSheet.create({
  screen: { flex: 1 },
  content: { paddingHorizontal: space.lg, paddingTop: space.sm, gap: space.xl },
  project: { gap: space.sm },
  projectHead: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    minHeight: TAP,
    paddingHorizontal: space.xs,
  },
  projectName: { flex: 1, ...type.footnote, fontWeight: "600" },
  waitDot: { width: 8, height: 8, borderRadius: 4 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    minHeight: 64,
    paddingLeft: space.lg,
    paddingRight: space.xs,
    paddingVertical: space.sm,
  },
  mark: { width: 24, alignItems: "center" },
  text: { flex: 1, minWidth: 0, gap: 3 },
  titleLine: { flexDirection: "row", alignItems: "center", gap: space.sm },
  title: { ...type.body, fontWeight: "500", flexShrink: 1 },
  branchLine: { flexDirection: "row", alignItems: "center", gap: 5, minHeight: 22 },
  helpers: { flexDirection: "row", alignItems: "center", gap: 4 },
  helperCount: { ...type.caption, fontVariant: ["tabular-nums"] },
  branch: { flex: 1, fontFamily: mono, ...type.caption },
});
