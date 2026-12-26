import type { NotificationContent } from "@zli-v2/remote-protocol";

/** The desktop's built-in themes, by the names its Appearance settings show. */
export type ThemeName = "light" | "dark" | "midnight" | "tide";
export type DarkThemeName = Exclude<ThemeName, "light">;
export type ChatTextSize = "small" | "default" | "large" | "larger";
export type HomeView = "recent" | "folders";

/** Choices kept on this phone only. The desktop's own settings stay on the desktop. */
export type Prefs = {
  /** "system" follows the phone's light or dark mode. */
  theme: "system" | ThemeName;
  /** The theme "system" uses while the phone is in dark mode. */
  darkTheme: DarkThemeName;
  /** What Send does while an agent works, as the desktop's "While the agent works" setting. */
  whileWorking: "queue" | "steer";
  /** Messages in agent and buddy chats, as the desktop's chat text size. */
  chatText: ChatTextSize;
  /** Whether each turn's tool steps start folded into one line or listed. */
  steps: "folded" | "open";
  /** How the Chats tab arranges chats: by what they need ("recent") or by project ("folders"). */
  homeView: HomeView;
  /** Leaves the project and branch out of the Chats list, as the desktop's sidebar option. */
  compactList: boolean;
  /** Projects folded shut in the Chats list, by project id. */
  collapsedProjects: readonly string[];
  /** Projects pinned to the top of the Folders list, by project id. */
  pinnedProjects: readonly string[];
  /** Custom top-to-bottom order of project folders, by project id. */
  projectOrder: readonly string[];
  /** Chats the person marked as done on this phone, by thread id. */
  doneThreads: readonly string[];
  /** Which agent alerts show while the phone is connected. */
  alerts: AlertPrefs;
  notificationContent: NotificationContent;
  /** What a new chat starts with: the last model picked, and the permissions set here or picked last. */
  newChat: NewChatPrefs;
  /** The bottom bar: a solid strip, or a floating glass bar. "default" is glass on iOS and solid on Android. */
  tabBar: "default" | "standard" | "glass";
};

export type AlertPrefs = {
  /** Approvals and questions. */
  needsYou: boolean;
  finished: boolean;
  /** Failed or stopped. */
  failed: boolean;
};

export type NewChatPrefs = {
  provider?: string | undefined;
  model?: string | undefined;
  permissionMode: "read-only" | "supervised" | "full-access";
};

export const DEFAULT_PREFS: Prefs = {
  theme: "system",
  darkTheme: "dark",
  whileWorking: "queue",
  chatText: "default",
  steps: "folded",
  homeView: "recent",
  compactList: false,
  collapsedProjects: [],
  pinnedProjects: [],
  projectOrder: [],
  doneThreads: [],
  alerts: { needsYou: true, finished: true, failed: true },
  notificationContent: "private",
  newChat: { permissionMode: "full-access" },
  tabBar: "default",
};

/** Body size and line height for each chat text choice. */
export const CHAT_TEXT: Record<ChatTextSize, { fontSize: number; lineHeight: number }> = {
  small: { fontSize: 14, lineHeight: 20 },
  default: { fontSize: 16, lineHeight: 23 },
  large: { fontSize: 18, lineHeight: 26 },
  larger: { fontSize: 20, lineHeight: 29 },
};

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

function stringList(value: unknown, fallback: readonly string[], limit = 200): readonly string[] {
  if (!Array.isArray(value)) return fallback;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0 || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length >= limit) break;
  }
  return out;
}

/** Reads stored prefs, keeping the default for anything missing or from an older version. */
export function parsePrefs(raw: string | null | undefined): Prefs {
  if (!raw) return DEFAULT_PREFS;
  try {
    const value = JSON.parse(raw) as Partial<Record<keyof Prefs, unknown>>;
    return {
      theme: pick(value.theme, ["system", "light", "dark", "midnight", "tide"], DEFAULT_PREFS.theme),
      darkTheme: pick(value.darkTheme, ["dark", "midnight", "tide"], DEFAULT_PREFS.darkTheme),
      whileWorking: pick(value.whileWorking, ["queue", "steer"], DEFAULT_PREFS.whileWorking),
      chatText: pick(value.chatText, ["small", "default", "large", "larger"], DEFAULT_PREFS.chatText),
      steps: pick(value.steps, ["folded", "open"], DEFAULT_PREFS.steps),
      homeView: pick(value.homeView, ["recent", "folders"], DEFAULT_PREFS.homeView),
      compactList: typeof value.compactList === "boolean" ? value.compactList : DEFAULT_PREFS.compactList,
      collapsedProjects: stringList(value.collapsedProjects, DEFAULT_PREFS.collapsedProjects),
      pinnedProjects: stringList(value.pinnedProjects, DEFAULT_PREFS.pinnedProjects),
      projectOrder: stringList(value.projectOrder, DEFAULT_PREFS.projectOrder),
      doneThreads: stringList(value.doneThreads, DEFAULT_PREFS.doneThreads, 500),
      alerts: parseAlerts(value.alerts),
      notificationContent: pick(value.notificationContent, ["private", "detailed", "off"], "private"),
      newChat: parseNewChat(value.newChat),
      tabBar: pick(value.tabBar, ["default", "standard", "glass"], DEFAULT_PREFS.tabBar),
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

/** The theme to draw with, given the phone's own light or dark mode. */
export function resolveTheme(prefs: Pick<Prefs, "theme" | "darkTheme">, system: "light" | "dark"): ThemeName {
  if (prefs.theme !== "system") return prefs.theme;
  return system === "dark" ? prefs.darkTheme : "light";
}

function flag(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function parseAlerts(value: unknown): AlertPrefs {
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const base = DEFAULT_PREFS.alerts;
  return {
    needsYou: flag(raw.needsYou, base.needsYou),
    finished: flag(raw.finished, base.finished),
    failed: flag(raw.failed, base.failed),
  };
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 200 ? value : undefined;
}

function parseNewChat(value: unknown): NewChatPrefs {
  const raw = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const provider = text(raw.provider);
  const model = provider ? text(raw.model) : undefined;
  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    permissionMode: pick(raw.permissionMode, ["read-only", "supervised", "full-access"], "full-access"),
  };
}

/** Whether an alert of this kind shows, as the person set it in Settings > Notifications. */
export function alertWanted(
  kind: "approval" | "question" | "finished" | "failed" | "stopped",
  alerts: AlertPrefs,
): boolean {
  if (kind === "approval" || kind === "question") return alerts.needsYou;
  if (kind === "finished") return alerts.finished;
  return alerts.failed;
}

/** Whether the bottom bar is glass, given the phone's system: iOS is glass by default, Android solid. */
export function glassTabBar(choice: Prefs["tabBar"], os: string): boolean {
  return choice === "glass" || (choice === "default" && os === "ios");
}
