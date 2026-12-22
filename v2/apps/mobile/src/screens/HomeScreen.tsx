import { isBuddyHome, type TerminalProjection, type WorktreeProjection } from "@zli-v2/contracts";
import { type ReactNode, useMemo, useState } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLink, useLinkStatus, useQuietProjection } from "../LinkContext.js";
import { listTime } from "../lib/buddies.js";
import type { HomeView } from "../lib/prefs.js";
import { usageLimitCopy } from "../lib/usageLimit.js";
import {
  type ActivityCardRow,
  type AgentRow,
  activityGroups,
  type FolderMoveDirection,
  moveProjectOrder,
  orderProjectSections,
  type ProjectSection,
  projectSections,
  providerName,
  terminalStatus,
} from "../lib/views.js";
import { useNavigation } from "../navigation.js";
import { usePrefs } from "../PrefsContext.js";
import { mono, radius, space, TAP, type, usePalette } from "../theme.js";
import {
  EmptyState,
  Header,
  IconButton,
  Notice,
  Row,
  Section,
  Segmented,
  Sheet,
  SheetOption,
  StatusDot,
  StatusText,
  SwipeRow,
  Tappable,
} from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { AgentStack } from "../ui/ProviderMark.js";
import { PullBadge, useCachedPullRequestStates, useWorktreePullRequest } from "../ui/PullBadge.js";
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
  const { prefs, setPref } = usePrefs();
  const { desktopName } = pairing;
  const view = prefs.homeView;
  const pullRequestStates = useCachedPullRequestStates();
  const sections = useMemo(
    () => (projection ? projectSections(projection, { doneThreadIds: prefs.doneThreads, pullRequestStates }) : []),
    [projection, prefs.doneThreads, pullRequestStates],
  );
  const orderedSections = useMemo(
    () => orderProjectSections(sections, prefs.pinnedProjects, prefs.projectOrder),
    [sections, prefs.pinnedProjects, prefs.projectOrder],
  );
  const groups = useMemo(() => (projection ? activityGroups(projection) : []), [projection]);
  const hasUsageLimit = useMemo(
    () => groups.some((group) => group.items.some((item) => item.agent.thread.usageLimit !== undefined)),
    [groups],
  );
  const now = useMinuteClock(hasUsageLimit);
  const online = state.kind === "online";
  const [error, setError] = useState<string>();
  const [doneFolded, setDoneFolded] = useState(false);
  const [arranging, setArranging] = useState(false);
  const [folderMenuId, setFolderMenuId] = useState<string>();
  const actions = useListActions(setError);

  const canStart = online && (projection?.projects.length ?? 0) > 0;
  const pinnedSet = useMemo(() => new Set(prefs.pinnedProjects), [prefs.pinnedProjects]);

  const togglePin = (projectId: string) => {
    const next = pinnedSet.has(projectId)
      ? prefs.pinnedProjects.filter((id) => id !== projectId)
      : [...prefs.pinnedProjects, projectId];
    setPref("pinnedProjects", next);
  };

  const moveFolder = (projectId: string, direction: FolderMoveDirection) => {
    const nextOrder = moveProjectOrder(sections, projectId, direction, prefs.pinnedProjects, prefs.projectOrder);
    setPref("projectOrder", nextOrder);
  };

  const folderMenu = folderMenuId
    ? orderedSections.find((section) => section.project.projectId === folderMenuId)
    : undefined;

  const folderMenuBounds = useMemo(() => {
    if (!folderMenu) return { canUp: false, canDown: false };
    const id = folderMenu.project.projectId;
    const isPinned = pinnedSet.has(id);
    const group = orderedSections.filter((section) => pinnedSet.has(section.project.projectId) === isPinned);
    const idx = group.findIndex((section) => section.project.projectId === id);
    return { canUp: idx > 0, canDown: idx >= 0 && idx < group.length - 1 };
  }, [folderMenu, orderedSections, pinnedSet]);

  return (
    <View style={[local.screen, { backgroundColor: palette.canvas }]}>
      <Header
        large
        title="Chats"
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

          {orderedSections.length > 0 ? (
            <View style={local.toolbar}>
              <View style={local.segmentWrap}>
                <Segmented<HomeView>
                  label="Arrange chats"
                  value={view}
                  onChange={(next) => {
                    if (next !== "folders") setArranging(false);
                    setPref("homeView", next);
                  }}
                  options={[
                    { value: "recent", label: "Recent" },
                    { value: "folders", label: "Folders" },
                  ]}
                />
              </View>
              {view === "folders" && orderedSections.length > 1 ? (
                <Tappable
                  accessibilityRole="button"
                  accessibilityLabel={arranging ? "Done arranging folders" : "Arrange folders"}
                  onPress={() => setArranging((value) => !value)}
                  focusRadius={radius.round}
                  style={({ pressed }) => [
                    local.arrangeBtn,
                    {
                      backgroundColor: arranging ? palette.primary : palette.surface,
                      borderColor: arranging ? palette.primary : palette.border,
                      opacity: pressed ? 0.72 : 1,
                    },
                  ]}
                >
                  <Text style={[local.arrangeLabel, { color: arranging ? palette.primaryInk : palette.text }]}>
                    {arranging ? "Done" : "Arrange"}
                  </Text>
                </Tappable>
              ) : null}
            </View>
          ) : null}

          {orderedSections.length === 0 ? (
            <EmptyState
              icon="folder"
              title="No projects yet"
              message={`Add a project in ZLI on ${desktopName} and it shows up here.`}
            />
          ) : view === "recent" ? (
            groups.length === 0 ? (
              <EmptyState
                icon="message"
                title="No active chats"
                message="Start a chat to give an agent a task on your desktop."
                action={
                  canStart
                    ? { label: "New chat", variant: "primary", onPress: () => navigation.push({ name: "start" }) }
                    : undefined
                }
              />
            ) : (
              <View style={local.groups}>
                {groups.map((group) => {
                  const isDone = group.bucket === "done";
                  const folded = isDone && doneFolded;
                  return (
                    <View key={group.bucket} style={local.group}>
                      {isDone ? (
                        <Tappable
                          accessibilityRole="button"
                          accessibilityState={{ expanded: !folded }}
                          accessibilityLabel={`Done, ${group.items.length}`}
                          onPress={() => setDoneFolded((value) => !value)}
                          focusRadius={radius.sm}
                          style={({ pressed }) => [local.doneHead, pressed ? { opacity: 0.6 } : null]}
                        >
                          <Icon name={folded ? "chevronRight" : "chevronDown"} size={14} color={palette.dim} />
                          <Text accessibilityRole="header" style={[local.groupTitle, { color: palette.muted }]}>
                            {group.title}
                          </Text>
                          <Text style={[local.groupCount, { color: palette.dim }]}>{group.items.length}</Text>
                        </Tappable>
                      ) : (
                        <View style={local.groupHead}>
                          <StatusDot tone={group.tone} />
                          <Text accessibilityRole="header" style={[local.groupTitle, { color: palette.muted }]}>
                            {group.title}
                          </Text>
                          <Text style={[local.groupCount, { color: palette.dim }]}>{group.items.length}</Text>
                        </View>
                      )}
                      {folded ? null : (
                        <View style={local.cards}>
                          {group.items.map((item) => {
                            const provider = providerName(item.agent.thread.provider, projection.providers);
                            return (
                              <View
                                key={item.agent.thread.threadId}
                                style={[
                                  local.cardShell,
                                  {
                                    backgroundColor: palette.surface,
                                    borderColor: palette.border,
                                  },
                                ]}
                              >
                                <SwipeRow
                                  actions={
                                    online ? actions.agentActions(item.agent.thread, item.agent.name, provider) : []
                                  }
                                >
                                  <ActivityCard
                                    item={item}
                                    online={online}
                                    provider={provider}
                                    now={now}
                                    actions={actions}
                                  />
                                </SwipeRow>
                              </View>
                            );
                          })}
                        </View>
                      )}
                    </View>
                  );
                })}
              </View>
            )
          ) : arranging ? (
            <View style={local.arrangeList}>
              <Text style={[local.arrangeHint, { color: palette.dim }]}>
                Pin folders to keep them at the top, or move them up and down.
              </Text>
              <Section>
                {orderedSections.map((section) => {
                  const id = section.project.projectId;
                  const pinned = pinnedSet.has(id);
                  const group = orderedSections.filter((s) => pinnedSet.has(s.project.projectId) === pinned);
                  const idx = group.findIndex((s) => s.project.projectId === id);
                  const canUp = idx > 0;
                  const canDown = idx >= 0 && idx < group.length - 1;
                  return (
                    <View key={id} style={local.arrangeRow}>
                      <View style={local.arrangeLeft}>
                        <Icon name="folder" size={18} color={pinned ? palette.accent : palette.muted} />
                        <View style={local.arrangeText}>
                          <Text style={[local.arrangeName, { color: palette.text }]} numberOfLines={1}>
                            {section.project.name}
                          </Text>
                          {pinned ? (
                            <Text style={[local.arrangePinNote, { color: palette.accent }]}>Pinned</Text>
                          ) : null}
                        </View>
                      </View>
                      <View style={local.arrangeControls}>
                        <Tappable
                          accessibilityRole="button"
                          accessibilityLabel={pinned ? `Unpin ${section.project.name}` : `Pin ${section.project.name}`}
                          onPress={() => togglePin(id)}
                          focusRadius={18}
                          style={({ pressed }) => [
                            local.arrangeIconBtn,
                            {
                              backgroundColor: pinned ? palette.tones.blue.soft : "transparent",
                              opacity: pressed ? 0.65 : 1,
                            },
                          ]}
                        >
                          <Icon name="pin" size={16} color={pinned ? palette.accent : palette.dim} />
                        </Tappable>
                        <Tappable
                          accessibilityRole="button"
                          accessibilityLabel={`Move ${section.project.name} up`}
                          disabled={!canUp}
                          onPress={() => moveFolder(id, "up")}
                          focusRadius={18}
                          style={({ pressed }) => [
                            local.arrangeIconBtn,
                            { opacity: !canUp ? 0.28 : pressed ? 0.65 : 1 },
                          ]}
                        >
                          <Icon name="arrowUp" size={16} color={palette.text} />
                        </Tappable>
                        <Tappable
                          accessibilityRole="button"
                          accessibilityLabel={`Move ${section.project.name} down`}
                          disabled={!canDown}
                          onPress={() => moveFolder(id, "down")}
                          focusRadius={18}
                          style={({ pressed }) => [
                            local.arrangeIconBtn,
                            { opacity: !canDown ? 0.28 : pressed ? 0.65 : 1 },
                          ]}
                        >
                          <Icon name="arrowDown" size={16} color={palette.text} />
                        </Tappable>
                      </View>
                    </View>
                  );
                })}
              </Section>
            </View>
          ) : (
            orderedSections.map((section) => (
              <ProjectBlock
                key={section.project.projectId}
                section={section}
                pinned={pinnedSet.has(section.project.projectId)}
                online={online}
                actions={actions}
                onOpenMenu={() => setFolderMenuId(section.project.projectId)}
              />
            ))
          )}
        </ScrollView>
      )}
      <Sheet
        visible={folderMenu !== undefined}
        title={folderMenu?.project.name}
        onClose={() => setFolderMenuId(undefined)}
      >
        {folderMenu ? (
          <>
            <SheetOption
              icon="pin"
              label={pinnedSet.has(folderMenu.project.projectId) ? "Unpin folder" : "Pin folder to top"}
              onPress={() => {
                const id = folderMenu.project.projectId;
                setFolderMenuId(undefined);
                togglePin(id);
              }}
            />
            {folderMenuBounds.canUp ? (
              <>
                <SheetOption
                  icon="arrowUp"
                  label="Move to top"
                  onPress={() => {
                    const id = folderMenu.project.projectId;
                    setFolderMenuId(undefined);
                    moveFolder(id, "top");
                  }}
                />
                <SheetOption
                  icon="chevronUp"
                  label="Move up"
                  onPress={() => {
                    const id = folderMenu.project.projectId;
                    setFolderMenuId(undefined);
                    moveFolder(id, "up");
                  }}
                />
              </>
            ) : null}
            {folderMenuBounds.canDown ? (
              <>
                <SheetOption
                  icon="chevronDown"
                  label="Move down"
                  onPress={() => {
                    const id = folderMenu.project.projectId;
                    setFolderMenuId(undefined);
                    moveFolder(id, "down");
                  }}
                />
                <SheetOption
                  icon="arrowDown"
                  label="Move to bottom"
                  onPress={() => {
                    const id = folderMenu.project.projectId;
                    setFolderMenuId(undefined);
                    moveFolder(id, "bottom");
                  }}
                />
              </>
            ) : null}
            {orderedSections.length > 1 ? (
              <SheetOption
                icon="folder"
                label="Arrange folders"
                onPress={() => {
                  setFolderMenuId(undefined);
                  setArranging(true);
                }}
              />
            ) : null}
            {online ? (
              <SheetOption
                icon="squarePen"
                label="New chat in folder"
                onPress={() => {
                  const id = folderMenu.project.projectId;
                  setFolderMenuId(undefined);
                  navigation.push({ name: "start", projectId: id });
                }}
              />
            ) : null}
          </>
        ) : null}
      </Sheet>
      {actions.sheets}
    </View>
  );
}

type ListActions = ReturnType<typeof useListActions>;

/** Chats a project lists before the rest fold under "Show more". */
const AGENTS_SHOWN = 5;

/** One chat as its own clean activity card: bare provider mark, title, time, preview, and quiet project/branch line. */
function ActivityCard({
  item,
  online,
  provider,
  now,
  actions,
}: {
  item: ActivityCardRow;
  online: boolean;
  provider: string;
  now: number;
  actions: ListActions;
}) {
  const navigation = useNavigation();
  const palette = usePalette();
  const [, setError] = useState<string>();
  const { agent, project, worktree, bucket, lastAt } = item;
  const tools = useAgentTools(agent.thread.threadId, setError);
  const pullRequest = useWorktreePullRequest(worktree.worktreeId, online);
  const time = listTime(lastAt);
  const openMenu = () => actions.openAgentMenu(agent.thread, agent.name, provider, tools);

  // Only surface inline status text when it adds information beyond the section heading itself.
  const signal = (() => {
    if (agent.thread.usageLimit && agent.thread.status !== "working") {
      return { label: usageLimitCopy(agent.thread.usageLimit, now).short, tone: "amber" as const };
    }
    if (bucket === "waiting") return { label: item.request ? "Answer" : "Waiting", tone: "amber" as const };
    if (agent.thread.status === "starting") return { label: "Starting", tone: "blue" as const };
    if (agent.thread.status === "failed") return { label: "Failed", tone: "red" as const };
    return undefined;
  })();

  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={[agent.name, signal?.label ?? bucket, project.name, worktree.branch]
        .filter(Boolean)
        .join(", ")}
      accessibilityHint="Opens the chat. Hold for more."
      onPress={() => navigation.push({ name: "agent", threadId: agent.thread.threadId })}
      {...(online ? { onLongPress: openMenu, delayLongPress: 400 } : {})}
      focusRadius={16}
      style={({ pressed }) => [local.cardBody, pressed ? { backgroundColor: palette.raised } : null]}
    >
      <View style={local.cardTop}>
        <AgentStack providers={agent.providers} size={18} color={palette.text} ringColor={palette.surface} />
        <Text style={[local.cardTitle, { color: palette.text }]} numberOfLines={1}>
          {agent.name}
        </Text>
        {time ? <Text style={[local.cardTime, { color: palette.dim }]}>{time}</Text> : null}
        {online || tools.length > 0 ? (
          <Tappable
            accessibilityRole="button"
            accessibilityLabel={`More for ${agent.name}`}
            onPress={openMenu}
            hitSlop={10}
            focusRadius={14}
            style={({ pressed }) => [local.moreBtn, pressed ? { backgroundColor: palette.well } : null]}
          >
            <Icon name="more" size={16} color={palette.dim} />
          </Tappable>
        ) : null}
      </View>

      <View style={local.cardFoot}>
        <Text style={[local.cardWhere, { color: palette.dim }]} numberOfLines={1}>
          {`${project.name} · ${worktree.branch}`}
        </Text>
        {signal ? (
          <Text style={[local.cardSignal, { color: palette.tones[signal.tone].ink }]} numberOfLines={1}>
            {signal.label}
          </Text>
        ) : null}
        {agent.helpers > 0 ? (
          <View style={local.helpers}>
            <Icon name="users" size={12} color={palette.dim} />
            <Text style={[local.helperCount, { color: palette.dim }]}>{agent.helpers}</Text>
          </View>
        ) : null}
        {pullRequest ? <PullBadge pullRequest={pullRequest} /> : null}
      </View>
    </Tappable>
  );
}

/**
 * A project folder as one island: a folder-icon header that folds, pins, and reorders it, a quick "+" button
 * to start a chat in it, then each active (not done) chat and shell as a row.
 */
function ProjectBlock({
  section,
  pinned,
  online,
  actions,
  onOpenMenu,
}: {
  section: ProjectSection;
  pinned: boolean;
  online: boolean;
  actions: ListActions;
  onOpenMenu: () => void;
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
      <View style={local.projectBar}>
        <Tappable
          accessibilityRole="button"
          accessibilityState={{ expanded: !collapsed }}
          accessibilityLabel={[
            section.project.name,
            pinned ? "pinned" : undefined,
            agents.length > 0 ? `${agents.length} active` : undefined,
            waiting > 0 ? `${waiting} waiting on you` : undefined,
          ]
            .filter(Boolean)
            .join(", ")}
          accessibilityHint={
            collapsed ? "Shows its chats. Hold for folder options." : "Hides its chats. Hold for folder options."
          }
          onPress={toggle}
          onLongPress={onOpenMenu}
          delayLongPress={400}
          focusRadius={TAP / 2}
          style={({ pressed }) => [local.projectHead, pressed ? { opacity: 0.6 } : null]}
        >
          <Icon name={collapsed ? "folder" : "folderOpen"} size={17} color={pinned ? palette.accent : palette.muted} />
          <Text accessibilityRole="header" style={[local.projectName, { color: palette.text }]} numberOfLines={1}>
            {section.project.name}
          </Text>
          {pinned ? <Icon name="pin" size={13} color={palette.accent} /> : null}
          {agents.length > 0 ? <Text style={[local.projectCount, { color: palette.dim }]}>{agents.length}</Text> : null}
          {waiting > 0 ? <View style={[local.waitDot, { backgroundColor: palette.tones.amber.ink }]} /> : null}
          <Icon name={collapsed ? "chevronRight" : "chevronDown"} size={14} color={palette.dim} />
        </Tappable>
        {isBuddyHome(section.project) ? null : (
          <IconButton
            icon="plus"
            label={`New chat in ${section.project.name}`}
            variant="plain"
            disabled={!online}
            onPress={start}
          />
        )}
        <IconButton
          icon="more"
          label={`Folder options for ${section.project.name}`}
          variant="plain"
          onPress={onOpenMenu}
        />
      </View>
      {collapsed ? null : agents.length === 0 && shells.length === 0 ? (
        <Section>
          <Row
            leading={<Icon name="squarePen" size={20} color={palette.muted} />}
            title="No active chats"
            subtitle="Start a chat to work in this folder"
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
      <Text style={[local.branch, { color: palette.dim }]} numberOfLines={1}>
        {branch}
      </Text>
      {trailing}
    </View>
  );
}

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
        <AgentStack providers={agent.providers} size={19} color={palette.text} ringColor={palette.surface} />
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
                    <Icon name="users" size={12} color={palette.dim} />
                    <Text style={[local.helperCount, { color: palette.dim }]}>{agent.helpers}</Text>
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
        <Icon name="terminal" size={19} color={palette.text} />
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
  content: { paddingHorizontal: space.lg, paddingTop: space.xs, gap: space.lg },
  toolbar: { flexDirection: "row", alignItems: "center", gap: space.sm },
  segmentWrap: { flex: 1 },
  arrangeBtn: {
    height: 36,
    paddingHorizontal: space.md,
    borderRadius: radius.round,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  arrangeLabel: { ...type.meta, fontWeight: "600" },
  arrangeList: { gap: space.sm },
  arrangeHint: { ...type.caption, paddingHorizontal: 4 },
  arrangeRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
    minHeight: 54,
    paddingLeft: space.lg,
    paddingRight: space.sm,
    paddingVertical: space.xs,
  },
  arrangeLeft: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.md },
  arrangeText: { flex: 1, minWidth: 0, gap: 1 },
  arrangeName: { ...type.body, fontWeight: "600" },
  arrangePinNote: { ...type.caption, fontWeight: "600" },
  arrangeControls: { flexDirection: "row", alignItems: "center", gap: 2 },
  arrangeIconBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
  },
  groups: { gap: space.lg + 4 },
  group: { gap: space.sm },
  groupHead: { flexDirection: "row", alignItems: "center", gap: 7, paddingHorizontal: 4 },
  doneHead: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 2, minHeight: 28 },
  groupTitle: { ...type.meta, fontWeight: "600" },
  groupCount: { ...type.caption, fontWeight: "600", fontVariant: ["tabular-nums"] },
  cards: { gap: space.sm + 2 },
  cardShell: { borderRadius: 16, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  cardBody: {
    paddingHorizontal: space.lg,
    paddingVertical: space.md + 1,
    gap: 6,
  },
  cardTop: { flexDirection: "row", alignItems: "center", gap: space.sm + 1 },
  cardTitle: { ...type.body, fontWeight: "600", flex: 1, minWidth: 0 },
  cardTime: { ...type.caption, fontVariant: ["tabular-nums"] },
  moreBtn: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
    marginRight: -6,
  },
  cardFoot: { flexDirection: "row", alignItems: "center", gap: space.sm, paddingTop: 2 },
  cardWhere: { flex: 1, fontFamily: mono, ...type.caption },
  cardSignal: { ...type.caption, fontWeight: "600" },
  project: { gap: space.xs + 2 },
  projectBar: { flexDirection: "row", alignItems: "center" },
  projectHead: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    minHeight: TAP,
    paddingHorizontal: space.xs,
  },
  projectName: { ...type.meta, fontWeight: "600", flexShrink: 1 },
  projectCount: { ...type.caption, fontWeight: "600", fontVariant: ["tabular-nums"] },
  waitDot: { width: 7, height: 7, borderRadius: 3.5 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    minHeight: 62,
    paddingLeft: space.lg,
    paddingRight: space.xs,
    paddingVertical: space.sm,
  },
  mark: { minWidth: 22, alignItems: "center" },
  text: { flex: 1, minWidth: 0, gap: 3 },
  titleLine: { flexDirection: "row", alignItems: "center", gap: space.sm },
  title: { ...type.body, fontWeight: "500", flexShrink: 1 },
  branchLine: { flexDirection: "row", alignItems: "center", gap: 6, minHeight: 20 },
  helpers: { flexDirection: "row", alignItems: "center", gap: 3 },
  helperCount: { ...type.caption, fontVariant: ["tabular-nums"] },
  branch: { flex: 1, fontFamily: mono, ...type.caption },
});
