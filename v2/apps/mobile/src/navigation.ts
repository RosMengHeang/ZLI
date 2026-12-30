import { createContext, useContext } from "react";

export type Route =
  | { name: "home" }
  /** With `messageId`, the chat opens at that message. */
  | { name: "agent"; threadId: string; messageId?: string }
  | { name: "search" }
  /** A chat on another machine, reached through the desktop. */
  | { name: "machineChat"; machineId: string; machineName: string; threadId: string }
  | { name: "subAgent"; threadId: string; activityId: string; worktreeId?: string }
  /** The side chat beside the chat `mainId`. */
  | { name: "side"; mainId: string }
  | { name: "start"; projectId?: string }
  /** With `threadId`, the terminal is one of that agent's tools and shows its tool switch. */
  | { name: "terminal"; terminalId: string; threadId?: string }
  | { name: "changes"; worktreeId: string; threadId?: string }
  | { name: "diff"; worktreeId: string; path: string }
  | { name: "compareRuns"; groupId: string }
  | { name: "browser"; worktreeId: string; threadId?: string; browserTabId?: string; initialUrl?: string }
  | { name: "localPreview"; url: string; worktreeId?: string; threadId?: string }
  | { name: "settings" }
  | { name: "settingsPage"; page: SettingsPage }
  | { name: "buddies" }
  /** Where every chat stands, opened from the Primary's chat. */
  | { name: "chatBoard" }
  | { name: "buddy"; buddyId: string }
  | { name: "buddyProfile"; buddyId: string }
  | { name: "buddyNew" }
  | { name: "group"; groupId: string }
  | { name: "groupSettings"; groupId: string }
  | { name: "groupNew" }
  | { name: "pulls" }
  | { name: "pull"; worktreeId: string }
  | { name: "usage" }
  | { name: "quota" };

/** The pages Settings opens, as the desktop's Settings sections. */
export type SettingsPage = "appearance" | "chat" | "notifications" | "providers" | "desktop" | "buddies" | "about";

/** The screens the bottom bar switches between. Each starts its own stack. */
export type TabName = "home" | "buddies" | "pulls" | "settings";

export function isTab(route: Route): route is Extract<Route, { name: TabName }> {
  return route.name === "home" || route.name === "buddies" || route.name === "pulls" || route.name === "settings";
}

export type Navigation = {
  push(route: Route): void;
  /** Swaps the current screen, so Back skips it. */
  replace(route: Route): void;
  back(): void;
  /** Switches the bottom bar's tab, leaving whatever was open in the old one. */
  tab(name: TabName): void;
};

export const NavigationContext = createContext<Navigation | undefined>(undefined);

export function useNavigation(): Navigation {
  const navigation = useContext(NavigationContext);
  if (!navigation) throw new Error("useNavigation needs a NavigationContext");
  return navigation;
}
