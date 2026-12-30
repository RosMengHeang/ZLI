import { Activity, useEffect, useMemo, useState } from "react";
import { BackHandler, Keyboard, StyleSheet, View } from "react-native";

import { MachineLinkProvider, useLink, useLinkStatus, useQuietProjection } from "../LinkContext.js";
import { type Navigation, NavigationContext, type Route, useNavigation } from "../navigation.js";
import { usePalette } from "../theme.js";
import { EmptyState, Header } from "../ui/components.js";
import { AgentScreen } from "./AgentScreen.js";
import { SubAgentTaskScreen } from "./SubAgentTaskScreen.js";

type Page = Extract<Route, { name: "agent" | "subAgent" }>;

function isPage(route: Route): route is Page {
  return route.name === "agent" || route.name === "subAgent";
}

const same = (left: Page | undefined, right: Page) => JSON.stringify(left) === JSON.stringify(right);

/** A chat on another computer the desktop is connected to, over a connection of its own that closes with the screen. */
export function MachineChatScreen({
  machineId,
  machineName,
  threadId,
}: {
  machineId: string;
  machineName: string;
  threadId: string;
}) {
  return (
    <MachineLinkProvider machineId={machineId} name={machineName}>
      <MachinePages machineName={machineName} threadId={threadId} />
    </MachineLinkProvider>
  );
}

/**
 * The chat and the sub-agents opened from it. They keep a stack here because the app's own stack belongs to the
 * desktop's connection, where these chats do not exist.
 */
function MachinePages({ machineName, threadId }: { machineName: string; threadId: string }) {
  const outer = useNavigation();
  const [pages, setPages] = useState<Page[]>([{ name: "agent", threadId }]);
  const depth = pages.length;
  const navigation = useMemo<Navigation>(() => {
    const go = (change: (current: Page[]) => Page[]) => {
      Keyboard.dismiss();
      setPages(change);
    };
    return {
      push: (route) => {
        if (isPage(route)) go((current) => (same(current.at(-1), route) ? current : [...current, route]));
      },
      replace: (route) => {
        if (isPage(route)) go((current) => [...current.slice(0, -1), route]);
      },
      back: () => (depth > 1 ? go((current) => current.slice(0, -1)) : outer.back()),
      tab: outer.tab,
    };
  }, [depth, outer]);

  useEffect(() => {
    if (depth <= 1) return undefined;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      navigation.back();
      return true;
    });
    return () => subscription.remove();
  }, [depth, navigation]);

  const loaded = useQuietProjection() !== undefined;
  if (!loaded) return <Opening machineName={machineName} />;
  return (
    <NavigationContext.Provider value={navigation}>
      {pages.map((page, index) => (
        <Activity
          key={index === 0 ? "first" : `${index}:${JSON.stringify(page)}`}
          mode={index === depth - 1 ? "visible" : "hidden"}
        >
          <View style={StyleSheet.absoluteFill}>
            {page.name === "agent" ? (
              <AgentScreen threadId={page.threadId} />
            ) : (
              <SubAgentTaskScreen
                threadId={page.threadId}
                activityId={page.activityId}
                {...(page.worktreeId ? { worktreeId: page.worktreeId } : {})}
              />
            )}
          </View>
        </Activity>
      ))}
    </NavigationContext.Provider>
  );
}

function Opening({ machineName }: { machineName: string }) {
  const { back } = useNavigation();
  const link = useLink();
  const { state } = useLinkStatus();
  const palette = usePalette();
  const failed = state.kind === "offline" || state.kind === "blocked";
  return (
    <View style={{ flex: 1, backgroundColor: palette.canvas }}>
      <Header title="Chat" subtitle={`On ${machineName}`} onBack={back} />
      {failed ? (
        <EmptyState
          icon="monitor"
          title={`Could not open ${machineName}`}
          message={state.message}
          action={state.kind === "offline" ? { label: "Try now", onPress: () => link.retryNow() } : undefined}
        />
      ) : (
        <EmptyState busy title={`Connecting to ${machineName}`} />
      )}
    </View>
  );
}
