import { Activity, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Animated, BackHandler, Easing, Keyboard, StyleSheet, View } from "react-native";

import { useLink, useLinkStatus } from "./LinkContext.js";
import type { Target } from "./lib/liveStatus.js";
import { sideChatOf } from "./lib/sideChat.js";
import { isTab, type Navigation, NavigationContext, type Route, type TabName } from "./navigation.js";
import { askForNotificationsOnce, useAgentAlerts, useNotificationTaps } from "./notifications.js";
import { AgentScreen } from "./screens/AgentScreen.js";
import { BrowserScreen } from "./screens/BrowserScreen.js";
import { BuddiesScreen } from "./screens/BuddiesScreen.js";
import { BuddyChatScreen } from "./screens/BuddyChatScreen.js";
import { BuddyProfileScreen } from "./screens/BuddyProfileScreen.js";
import { ChangesScreen } from "./screens/ChangesScreen.js";
import { ChatBoardScreen } from "./screens/ChatBoardScreen.js";
import { CompareRunsScreen } from "./screens/CompareRunsScreen.js";
import { DiffScreen } from "./screens/DiffScreen.js";
import { GroupChatScreen } from "./screens/GroupChatScreen.js";
import { GroupSettingsScreen } from "./screens/GroupSettingsScreen.js";
import { HomeScreen } from "./screens/HomeScreen.js";
import { LocalPreviewScreen } from "./screens/LocalPreviewScreen.js";
import { MachineChatScreen } from "./screens/MachineChatScreen.js";
import { NewBuddyScreen } from "./screens/NewBuddyScreen.js";
import { NewChatScreen } from "./screens/NewChatScreen.js";
import { NewGroupScreen } from "./screens/NewGroupScreen.js";
import { PullRequestScreen } from "./screens/PullRequestScreen.js";
import { PullRequestsScreen } from "./screens/PullRequestsScreen.js";
import { QuotaScreen } from "./screens/QuotaScreen.js";
import { SearchScreen } from "./screens/SearchScreen.js";
import { SettingsPageScreen } from "./screens/SettingsPages.js";
import { SettingsScreen } from "./screens/SettingsScreen.js";
import { SideChatScreen } from "./screens/SideChatScreen.js";
import { SubAgentTaskScreen } from "./screens/SubAgentTaskScreen.js";
import { TabLayout } from "./screens/TabBar.js";
import { TerminalScreen } from "./screens/TerminalScreen.js";
import { UsageScreen } from "./screens/UsageScreen.js";
import { usePalette } from "./theme.js";
import { EmptyState, Header, useReducedMotion } from "./ui/components.js";
import { useLiveStatus } from "./useLiveStatus.js";

/** A screen stack under a bottom bar of four tabs. A handful of screens does not justify a navigation library. */
export function Navigator({ onForget }: { onForget: (notice?: string) => Promise<void> }) {
  const [stack, setStack] = useState<Route[]>([{ name: "home" }]);
  const link = useLink();
  const { state, pairing } = useLinkStatus();
  const palette = usePalette();

  const navigation = useMemo<Navigation>(() => {
    // The keyboard belongs to the screen it was opened on, so it never follows to another one.
    const go = (change: (current: Route[]) => Route[]) => {
      Keyboard.dismiss();
      setStack(change);
    };
    return {
      push: (route) => go((current) => (sameRoute(current[current.length - 1], route) ? current : [...current, route])),
      replace: (route) => go((current) => [...current.slice(0, -1), route]),
      back: () => go((current) => (current.length > 1 ? current.slice(0, -1) : current)),
      tab: (name) => go(() => [{ name }]),
    };
  }, []);

  const top = stack[stack.length - 1];
  useAgentAlerts(() => ({
    openThreadId:
      top?.name === "side"
        ? sideChatOf(link.getSnapshot().projection, top.mainId)?.threadId
        : top?.name === "agent" || top?.name === "machineChat"
          ? top.threadId
          : undefined,
    openMachineId: top?.name === "machineChat" ? top.machineId : undefined,
    openPage: top?.name === "buddy" ? top.buddyId : top?.name === "group" ? `group:${top.groupId}` : undefined,
  }));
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
  const openTarget = ({ threadId, page, machine }: Target) => {
    if (!page && !machine) return openAgent(threadId);
    const route: Route = machine
      ? { name: "machineChat", machineId: machine.id, machineName: machine.name, threadId }
      : page?.startsWith("group:")
        ? { name: "group", groupId: page.slice("group:".length) }
        : { name: "buddy", buddyId: page ?? "" };
    setStack((current) => {
      const same = current.findIndex((entry) => JSON.stringify(entry) === JSON.stringify(route));
      return same >= 0 ? current.slice(0, same + 1) : [...current, route];
    });
  };
  useNotificationTaps(openTarget);
  useLiveStatus(openTarget, () => navigation.tab("home"));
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

  if (state.kind === "blocked") {
    const { message } = state;
    return (
      <View style={{ flex: 1, backgroundColor: palette.canvas }}>
        <Header title={pairing.desktopName} subtitle="Not paired" />
        <EmptyState
          title="Pair this phone again"
          message={message}
          action={{ label: "Pair again", variant: "primary", onPress: () => void onForget(message) }}
        />
      </View>
    );
  }

  const last = stack.length - 1;
  const root = stack[0];
  return (
    <NavigationContext.Provider value={navigation}>
      <View style={{ flex: 1, backgroundColor: palette.canvas }}>
        {/* Screens under the top one stay mounted but hidden, so Back shows them at once, scrolled where they were. */}
        {stack.map((route, index) => (
          <Activity
            key={index === 0 ? "root" : `${index}:${JSON.stringify(route)}`}
            mode={index === last ? "visible" : "hidden"}
          >
            {index === 0 && root && isTab(root) ? (
              <TabLayout
                current={root.name as TabName}
                render={(name) => <Screen route={{ name }} onForget={onForget} />}
              />
            ) : (
              <Pushed>
                <Screen route={route} onForget={onForget} />
              </Pushed>
            )}
          </Activity>
        ))}
      </View>
    </NavigationContext.Provider>
  );
}

function sameRoute(left: Route | undefined, right: Route): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** A screen that opens over the last one: it slides in from the side it goes back to, once. */
function Pushed({ children }: { children: ReactNode }) {
  const palette = usePalette();
  const reduced = useReducedMotion();
  const [enter] = useState(() => new Animated.Value(0));
  const entered = useRef(false);
  useEffect(() => {
    if (entered.current || reduced) {
      enter.setValue(1);
      return undefined;
    }
    entered.current = true;
    const slide = Animated.timing(enter, {
      toValue: 1,
      duration: 180,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    });
    slide.start();
    return () => {
      slide.stop();
      enter.setValue(1);
    };
  }, [enter, reduced]);
  return (
    <Animated.View
      style={[
        StyleSheet.absoluteFill,
        {
          backgroundColor: palette.canvas,
          opacity: enter,
          transform: [{ translateX: enter.interpolate({ inputRange: [0, 1], outputRange: [28, 0] }) }],
        },
      ]}
    >
      {children}
    </Animated.View>
  );
}

function Screen({ route, onForget }: { route: Route; onForget: () => Promise<void> }) {
  switch (route.name) {
    case "home":
      return <HomeScreen />;
    case "agent":
      return (
        <AgentScreen
          key={route.threadId}
          threadId={route.threadId}
          {...(route.messageId ? { messageId: route.messageId } : {})}
        />
      );
    case "search":
      return <SearchScreen />;
    case "machineChat":
      return (
        <MachineChatScreen
          key={`${route.machineId}:${route.threadId}`}
          machineId={route.machineId}
          machineName={route.machineName}
          threadId={route.threadId}
        />
      );
    case "subAgent":
      return (
        <SubAgentTaskScreen
          key={`${route.threadId}:${route.activityId}`}
          threadId={route.threadId}
          activityId={route.activityId}
          {...(route.worktreeId ? { worktreeId: route.worktreeId } : {})}
        />
      );
    case "side":
      return <SideChatScreen key={route.mainId} mainId={route.mainId} />;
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
    case "browser":
      return (
        <BrowserScreen
          key={route.worktreeId}
          worktreeId={route.worktreeId}
          {...(route.threadId ? { threadId: route.threadId } : {})}
          {...(route.browserTabId ? { browserTabId: route.browserTabId } : {})}
          {...(route.initialUrl ? { initialUrl: route.initialUrl } : {})}
        />
      );
    case "localPreview":
      return (
        <LocalPreviewScreen
          key={route.url}
          url={route.url}
          {...(route.worktreeId ? { worktreeId: route.worktreeId } : {})}
          {...(route.threadId ? { threadId: route.threadId } : {})}
        />
      );
    case "diff":
      return <DiffScreen key={`${route.worktreeId}:${route.path}`} worktreeId={route.worktreeId} path={route.path} />;
    case "compareRuns":
      return <CompareRunsScreen key={route.groupId} groupId={route.groupId} />;
    case "settings":
      return <SettingsScreen />;
    case "settingsPage":
      return <SettingsPageScreen page={route.page} onForget={onForget} />;
    case "buddies":
      return <BuddiesScreen />;
    case "chatBoard":
      return <ChatBoardScreen />;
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
    case "quota":
      return <QuotaScreen />;
  }
}
