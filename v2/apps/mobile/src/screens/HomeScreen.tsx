import { isBuddyHome } from "@zli-v2/contracts";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { FlatList, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import {
  useLink,
  useLinkStatus,
  useMachines,
  useQuietProjection,
  useQuietSnapshot,
  useRunGroups,
} from "../LinkContext.js";
import { listTime } from "../lib/buddies.js";
import { byFolder, byNeed, type Edge, edgeOf, type HomeItem, machineItems } from "../lib/homeList.js";
import { orderProjectSections, projectSections, providerName } from "../lib/views.js";
import { useNavigation } from "../navigation.js";
import { usePrefs } from "../PrefsContext.js";
import { radius, space, TAP, type, usePalette } from "../theme.js";
import { Button, EmptyState, Header, IconButton, Notice, Row, StatusDot, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { useCachedPullRequestStates } from "../ui/PullBadge.js";
import { useToolsFor } from "./agentTools.js";
import { ChatRow, MARK_COLUMN, ShellRow } from "./ChatRow.js";
import { ConnectionBanner } from "./ConnectionBanner.js";
import { ArrangeFolders, FolderMenu } from "./Folders.js";
import { useListActions } from "./ListActions.js";
import { MachineRow } from "./MachineRow.js";
import { RunRow, RunsFromRow, RunsRow } from "./RunRows.js";
import { useMinuteClock } from "./UsageLimitNotice.js";

export function HomeScreen() {
  const navigation = useNavigation();
  const link = useLink();
  const { state, pairing } = useLinkStatus();
  const projection = useQuietProjection();
  const runs = useRunGroups();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const { prefs, setPref } = usePrefs();
  const { desktopName } = pairing;
  const folders = prefs.homeView === "folders";
  const pullRequestStates = useCachedPullRequestStates();
  const [doneOpen, setDoneOpen] = useState<boolean>();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [arranging, setArranging] = useState(false);
  const [folderMenuId, setFolderMenuId] = useState<string>();
  const [error, setError] = useState<string>();
  const actions = useListActions(setError);
  const toolsFor = useToolsFor(setError);

  const sections = useMemo(
    () =>
      projection && folders
        ? orderProjectSections(
            projectSections(projection, { doneThreadIds: prefs.doneThreads, pullRequestStates }),
            prefs.pinnedProjects,
            prefs.projectOrder,
          )
        : [],
    [projection, folders, prefs.doneThreads, pullRequestStates, prefs.pinnedProjects, prefs.projectOrder],
  );
  const machines = useMachines();
  const elsewhere = useMemo(() => machineItems(machines), [machines]);
  const own = useMemo(() => {
    if (!projection) return [];
    return folders
      ? byFolder(projection, sections, { collapsed: prefs.collapsedProjects, expanded }, runs)
      : byNeed(projection, doneOpen, runs);
  }, [projection, runs, folders, sections, prefs.collapsedProjects, expanded, doneOpen]);
  const items = useMemo(() => [...own, ...elsewhere], [own, elsewhere]);
  const now = useMinuteClock(items.some((item) => item.kind === "chat" && item.agent.thread.usageLimit !== undefined));
  const online = state.kind === "online";
  const hasProjects = (projection?.projects.length ?? 0) > 0;
  const canScratch = useQuietSnapshot().capabilities.scratch;
  const canStart = online && (hasProjects || canScratch);

  const toggleFolder = (projectId: string, collapsed: boolean) =>
    setPref(
      "collapsedProjects",
      collapsed ? prefs.collapsedProjects.filter((id) => id !== projectId) : [...prefs.collapsedProjects, projectId],
    );
  const toggleMore = (projectId: string) =>
    setExpanded((open) => {
      const next = new Set(open);
      if (!next.delete(projectId)) next.add(projectId);
      return next;
    });
  const keyOf = useCallback((item: HomeItem) => item.key, []);

  const row = (item: HomeItem): ReactNode => {
    switch (item.kind) {
      case "chat":
        return (
          <ChatRow
            agent={item.agent}
            worktree={item.worktree}
            project={item.project}
            line={item.line}
            lastAt={item.lastAt}
            online={online}
            provider={providerName(item.agent.thread.provider, projection?.providers)}
            now={now}
            compact={prefs.compactList}
            actions={actions}
            toolsFor={toolsFor}
          />
        );
      case "shell":
        return (
          <ShellRow
            shell={item.shell}
            worktree={item.worktree}
            project={item.project}
            online={online}
            actions={actions}
          />
        );
      case "machineChat":
        return (
          <MachineRow
            chat={item.chat}
            machineId={item.machineId}
            machineName={item.machineName}
            compact={prefs.compactList}
          />
        );
      case "run":
        return <RunRow run={item.run} asks={item.asks} />;
      case "runs":
        return <RunsRow groupId={item.groupId} done={item.done} total={item.total} />;
      case "runsFrom":
        return <RunsFromRow title={item.title} />;
      case "more":
        return (
          <Row
            title={item.hidden > 0 ? `Show ${item.hidden} more ${item.hidden === 1 ? "chat" : "chats"}` : "Show fewer"}
            tone="muted"
            onPress={() => toggleMore(item.projectId)}
          />
        );
      case "emptyFolder":
        return (
          <Row
            title="No active chats"
            subtitle="Start a chat to work in this folder"
            tone="muted"
            chevron
            disabled={!online}
            onPress={() => navigation.push({ name: "start", projectId: item.projectId })}
          />
        );
      default:
        return null;
    }
  };

  const errorNotice = error ? (
    <Notice tone="error" message={error} action={{ label: "Dismiss", onPress: () => setError(undefined) }} />
  ) : null;
  const padding = { paddingBottom: insets.bottom + space.xxl };

  return (
    <View style={[local.screen, { backgroundColor: palette.canvas }]}>
      <Header
        large
        title="Chats"
        actions={
          arranging ? (
            <Button label="Done" variant="primary" onPress={() => setArranging(false)} />
          ) : (
            <>
              {hasProjects ? (
                <IconButton
                  icon={folders ? "queue" : "folder"}
                  label={folders ? "Show by status" : "Show folders"}
                  variant="plain"
                  onPress={() => setPref("homeView", folders ? "recent" : "folders")}
                />
              ) : null}
              <IconButton
                icon="squarePen"
                label="New chat"
                variant="primary"
                disabled={!canStart}
                onPress={() => navigation.push({ name: "start" })}
              />
            </>
          )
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
      ) : arranging ? (
        <ScrollView contentContainerStyle={[local.content, padding]}>
          <ArrangeFolders sections={sections} />
        </ScrollView>
      ) : (
        <FlatList
          data={items}
          keyExtractor={keyOf}
          extraData={[online, now, prefs.compactList, palette, prefs.doneThreads]}
          contentContainerStyle={[local.content, padding]}
          initialNumToRender={12}
          ListHeaderComponent={errorNotice ?? undefined}
          ListEmptyComponent={
            hasProjects ? (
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
              <EmptyState
                icon="folder"
                title="No projects yet"
                message={`Add a project in ZLI on ${desktopName} and it shows up here.`}
                action={
                  canStart
                    ? {
                        label: "Chat without a project",
                        variant: "primary",
                        onPress: () => navigation.push({ name: "start" }),
                      }
                    : undefined
                }
              />
            )
          }
          renderItem={({ item, index }) =>
            item.kind === "group" ? (
              <GroupHead
                item={item}
                onToggle={item.folded === undefined ? undefined : () => setDoneOpen(item.folded === true)}
              />
            ) : item.kind === "machine" ? (
              <MachineHead item={item} />
            ) : item.kind === "folder" ? (
              <FolderHead
                item={item}
                pinned={prefs.pinnedProjects.includes(item.section.project.projectId)}
                online={online}
                onToggle={() => toggleFolder(item.section.project.projectId, item.collapsed)}
                onMenu={() => setFolderMenuId(item.section.project.projectId)}
                onStart={() => navigation.push({ name: "start", projectId: item.section.project.projectId })}
              />
            ) : (
              <IslandRow edge={edgeOf(items, index)}>{row(item)}</IslandRow>
            )
          }
        />
      )}
      <FolderMenu
        folder={folderMenuId ? sections.find((section) => section.project.projectId === folderMenuId) : undefined}
        sections={sections}
        online={online}
        onArrange={() => setArranging(true)}
        onClose={() => setFolderMenuId(undefined)}
      />
      {actions.sheets}
    </View>
  );
}

/** One row of an island. A virtualized list has no box around a group, so each row draws its part of the border. */
function IslandRow({ edge, children }: { edge: Edge; children: ReactNode }) {
  const palette = usePalette();
  return (
    <View
      style={[
        local.island,
        { backgroundColor: palette.surface, borderColor: palette.border },
        edge.first ? local.first : null,
        edge.last ? local.last : null,
      ]}
    >
      {children}
      {edge.last ? null : <View style={[local.divider, { backgroundColor: palette.separator }]} />}
    </View>
  );
}

function GroupHead({
  item,
  onToggle,
}: {
  item: Extract<HomeItem, { kind: "group" }>;
  onToggle: (() => void) | undefined;
}) {
  const palette = usePalette();
  const time = item.newest ? listTime(item.newest.lastAt) : undefined;
  const title = (
    <>
      {onToggle ? (
        <Icon name={item.folded ? "chevronRight" : "chevronDown"} size={14} color={palette.dim} />
      ) : (
        <StatusDot tone={item.tone} />
      )}
      <Text accessibilityRole="header" style={[local.headTitle, { color: palette.text }]}>
        {item.title}
      </Text>
      <Text style={[local.count, { color: palette.dim }]}>{item.count}</Text>
      {item.newest ? (
        <Text style={[local.newest, { color: palette.dim }]} numberOfLines={1}>
          {time ? `${item.newest.name}, ${time}` : item.newest.name}
        </Text>
      ) : null}
    </>
  );
  if (!onToggle) return <View style={local.head}>{title}</View>;
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityState={{ expanded: !item.folded }}
      accessibilityLabel={`${item.title}, ${item.count}`}
      onPress={onToggle}
      focusRadius={radius.sm}
      style={({ pressed }) => [local.head, pressed ? { opacity: 0.6 } : null]}
    >
      {title}
    </Tappable>
  );
}

function MachineHead({ item }: { item: Extract<HomeItem, { kind: "machine" }> }) {
  const palette = usePalette();
  return (
    <View style={local.head}>
      <StatusDot tone={item.tone} />
      <Text
        accessibilityRole="header"
        style={[local.headTitle, local.folderName, { color: palette.text }]}
        numberOfLines={1}
      >
        {item.title}
      </Text>
      <Text style={[local.count, { color: palette.dim }]}>{item.count}</Text>
      {item.note ? <Text style={[local.newest, { color: palette.dim }]}>{item.note}</Text> : null}
    </View>
  );
}

function FolderHead({
  item,
  pinned,
  online,
  onToggle,
  onMenu,
  onStart,
}: {
  item: Extract<HomeItem, { kind: "folder" }>;
  pinned: boolean;
  online: boolean;
  onToggle: () => void;
  onMenu: () => void;
  onStart: () => void;
}) {
  const palette = usePalette();
  const { project } = item.section;
  return (
    <View style={local.folder}>
      <Tappable
        accessibilityRole="button"
        accessibilityState={{ expanded: !item.collapsed }}
        accessibilityLabel={[
          project.name,
          pinned ? "pinned" : undefined,
          item.chats > 0 ? `${item.chats} active` : undefined,
          item.waiting > 0 ? `${item.waiting} waiting on you` : undefined,
        ]
          .filter(Boolean)
          .join(", ")}
        accessibilityHint={
          item.collapsed ? "Shows its chats. Hold for folder options." : "Hides its chats. Hold for folder options."
        }
        accessibilityActions={[{ name: "longpress", label: "Folder options" }]}
        onAccessibilityAction={onMenu}
        onPress={onToggle}
        onLongPress={onMenu}
        delayLongPress={400}
        focusRadius={TAP / 2}
        style={({ pressed }) => [local.head, local.folderHead, pressed ? { opacity: 0.6 } : null]}
      >
        <Icon name={item.collapsed ? "chevronRight" : "chevronDown"} size={14} color={palette.dim} />
        <Text
          accessibilityRole="header"
          style={[local.headTitle, local.folderName, { color: palette.text }]}
          numberOfLines={1}
        >
          {project.name}
        </Text>
        {pinned ? <Icon name="pin" size={13} color={palette.dim} /> : null}
        {item.chats > 0 ? <Text style={[local.count, { color: palette.dim }]}>{item.chats}</Text> : null}
        {item.collapsed && item.waiting > 0 ? <StatusDot tone="amber" /> : null}
      </Tappable>
      {isBuddyHome(project) ? null : (
        <IconButton
          icon="plus"
          label={`New chat in ${project.name}`}
          variant="plain"
          disabled={!online}
          onPress={onStart}
        />
      )}
    </View>
  );
}

const local = StyleSheet.create({
  screen: { flex: 1 },
  content: { paddingHorizontal: space.lg },
  island: {
    overflow: "hidden",
    borderLeftWidth: StyleSheet.hairlineWidth,
    borderRightWidth: StyleSheet.hairlineWidth,
  },
  first: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopLeftRadius: radius.island,
    borderTopRightRadius: radius.island,
  },
  last: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomLeftRadius: radius.island,
    borderBottomRightRadius: radius.island,
  },
  divider: { height: StyleSheet.hairlineWidth, marginLeft: space.md + MARK_COLUMN + space.md },
  head: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: TAP, paddingHorizontal: space.xs },
  headTitle: { ...type.meta, fontWeight: "600" },
  count: { ...type.caption, fontVariant: ["tabular-nums"] },
  newest: { ...type.caption, flex: 1, minWidth: 0, textAlign: "right" },
  folder: { flexDirection: "row", alignItems: "center" },
  folderHead: { flex: 1 },
  folderName: { flexShrink: 1 },
});
