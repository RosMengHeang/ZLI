import { useCallback, useEffect, useMemo, useState } from "react";
import { BackHandler, View } from "react-native";

import { useLink, useLinkSnapshot } from "./LinkContext.js";
import { isTab, type Navigation, NavigationContext, type Route, type TabName } from "./navigation.js";
import { askForNotificationsOnce, useAgentAlerts, useNotificationTaps } from "./notifications.js";
import { AgentScreen } from "./screens/AgentScreen.js";
import { BuddiesScreen } from "./screens/BuddiesScreen.js";
import { BuddyChatScreen } from "./screens/BuddyChatScreen.js";
import { BuddyProfileScreen } from "./screens/BuddyProfileScreen.js";
import { ChangesScreen } from "./screens/ChangesScreen.js";
import { DiffScreen } from "./screens/DiffScreen.js";
import { GroupChatScreen } from "./screens/GroupChatScreen.js";
import { GroupSettingsScreen } from "./screens/GroupSettingsScreen.js";
import { HomeScreen } from "./screens/HomeScreen.js";
import { NewBuddyScreen } from "./screens/NewBuddyScreen.js";
import { NewChatScreen } from "./screens/NewChatScreen.js";
import { NewGroupScreen } from "./screens/NewGroupScreen.js";
import { PullRequestScreen } from "./screens/PullRequestScreen.js";
import { PullRequestsScreen } from "./screens/PullRequestsScreen.js";
import { SettingsPageScreen } from "./screens/SettingsPages.js";
import { SettingsScreen } from "./screens/SettingsScreen.js";
import { TabLayout } from "./screens/TabBar.js";
import { TerminalScreen } from "./screens/TerminalScreen.js";
import { UsageScreen } from "./screens/UsageScreen.js";
import { usePalette } from "./theme.js";
import { EmptyState, Header } from "./ui/components.js";
import { useLiveStatus } from "./useLiveStatus.js";

/** A screen stack under a bottom bar of four tabs. A handful of screens does not justify a navigation library. */
export function Navigator({ onForget }: { onForget: (notice?: string) => Promise<void> }) {
  const [stack, setStack] = useState<Route[]>([{ name: "home" }]);
  const link = useLink();
  const snapshot = useLinkSnapshot();
  const palette = usePalette();

  const navigation = useMemo<Navigation>(
    () => ({
      push: (route) => setStack((current) => [...current, route]),
      replace: (route) => setStack((current) => [...current.slice(0, -1), route]),
      back: () => setStack((current) => (current.length > 1 ? current.slice(0, -1) : current)),
      tab: (name) => setStack([{ name }]),
    }),
    [],
  );

  const top = stack[stack.length - 1];
  useAgentAlerts(top?.name === "agent" ? top.threadId : undefined);
  const openAgent = useCallback(
    (threadId: string) =>
      setStack((current) => {
        const shown = current[current.length - 1];
        if (shown?.name === "agent" && shown.threadId === threadId) return current;
        const existingIndex = current.findIndex((entry) => entry.name === "agent" && entry.threadId === threadId);
        if (existingIndex >= 0) return current.slice(0, existingIndex + 1);
        return [...current, { name: "agent", threadId }];
      }),
    [],
  );
  useNotificationTaps(openAgent);
  useLiveStatus(openAgent);
  useEffect(() => {
    void askForNotificationsOnce()
      .catch(() => {})
      .then(() => link.refreshPush());
  }, [link]);

  const depth = stack.length;
  useEffect(() => {
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      if (depth <= 1) return false;
      navigation.back();
      return true;
    });
    return () => subscription.remove();
  }, [depth, navigation]);

  if (snapshot.state.kind === "blocked") {
    const message = snapshot.state.message;
    return (
      <View style={{ flex: 1, backgroundColor: palette.canvas }}>
        <Header title={snapshot.pairing.desktopName} subtitle="Not paired" />
        <EmptyState
          title="Pair this phone again"
          message={message}
          action={{ label: "Pair again", variant: "primary", onPress: () => void onForget(message) }}
        />
      </View>
    );
  }

  const route = stack[stack.length - 1] ?? { name: "home" };
  const atRoot = stack.length === 1 && isTab(route);
  return (
    <NavigationContext.Provider value={navigation}>
      {atRoot ? (
        <View style={{ flex: 1, backgroundColor: palette.canvas }}>
          <TabLayout current={route.name as TabName}>
            <Screen route={route} onForget={onForget} />
          </TabLayout>
        </View>
      ) : (
        <Screen route={route} onForget={onForget} />
      )}
    </NavigationContext.Provider>
  );
}

function Screen({ route, onForget }: { route: Route; onForget: () => Promise<void> }) {
  switch (route.name) {
    case "home":
      return <HomeScreen />;
    case "agent":
      return <AgentScreen key={route.threadId} threadId={route.threadId} />;
    case "start":
      return <NewChatScreen {...(route.projectId ? { projectId: route.projectId } : {})} />;
    case "terminal":
      return (
        <TerminalScreen
          key={route.terminalId}
          terminalId={route.terminalId}
          {...(route.threadId ? { threadId: route.threadId } : {})}
        />
      );
    case "changes":
      return (
        <ChangesScreen
          key={route.worktreeId}
          worktreeId={route.worktreeId}
          {...(route.threadId ? { threadId: route.threadId } : {})}
        />
      );
    case "diff":
      return <DiffScreen key={`${route.worktreeId}:${route.path}`} worktreeId={route.worktreeId} path={route.path} />;
    case "settings":
      return <SettingsScreen />;
    case "settingsPage":
      return <SettingsPageScreen page={route.page} onForget={onForget} />;
    case "buddies":
      return <BuddiesScreen />;
    case "buddy":
      return <BuddyChatScreen key={route.buddyId} buddyId={route.buddyId} />;
    case "buddyProfile":
      return <BuddyProfileScreen key={route.buddyId} buddyId={route.buddyId} />;
    case "buddyNew":
      return <NewBuddyScreen />;
    case "group":
      return <GroupChatScreen key={route.groupId} groupId={route.groupId} />;
    case "groupSettings":
      return <GroupSettingsScreen key={route.groupId} groupId={route.groupId} />;
    case "groupNew":
      return <NewGroupScreen />;
    case "pulls":
      return <PullRequestsScreen />;
    case "pull":
      return <PullRequestScreen key={route.worktreeId} worktreeId={route.worktreeId} />;
    case "usage":
      return <UsageScreen />;
  }
}
