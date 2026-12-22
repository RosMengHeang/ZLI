import { notificationPreview, PRIVATE_PREVIEW } from "@zli-v2/remote-protocol";
import * as Notifications from "expo-notifications";
import { useEffect, useRef, useState } from "react";
import { AppState, Linking, Platform } from "react-native";

import { useLink } from "./LinkContext.js";
import { type AgentAlert, agentAlerts, answeredAlertKeys, isUrgentAlert, shouldShowAlert } from "./lib/alerts.js";
import { alertWanted } from "./lib/prefs.js";
import { CHANNEL_ID, ensureChannel } from "./notificationChannel.js";
import { notificationContent, usePrefs } from "./PrefsContext.js";

/** What the phone lets this app do: `blocked` means only the system settings can turn it back on. */
export type NotificationAccess = "on" | "off" | "blocked";

Notifications.setNotificationHandler({
  handleNotification: async ({ request }) => {
    const mode = await notificationContent();
    const { title, body, subtitle } = request.content;
    const show =
      mode === "detailed" ||
      (mode === "private" && title === PRIVATE_PREVIEW.title && body === PRIVATE_PREVIEW.body && !subtitle);
    return { shouldShowBanner: show, shouldShowList: show, shouldPlaySound: show, shouldSetBadge: false };
  },
});

function accessOf(permission: Notifications.NotificationPermissionsStatus): NotificationAccess {
  const provisional = permission.ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL;
  if (permission.granted || provisional) return "on";
  return permission.canAskAgain ? "off" : "blocked";
}

export async function notificationAccess(): Promise<NotificationAccess> {
  return accessOf(await Notifications.getPermissionsAsync());
}

export async function askForNotifications(): Promise<NotificationAccess> {
  await ensureChannel();
  return accessOf(await Notifications.requestPermissionsAsync());
}

/** Asks once, on the first launch after pairing. Later changes happen in Settings or the system settings. */
export async function askForNotificationsOnce(): Promise<void> {
  if ((await notificationContent()) === "off") return;
  const permission = await Notifications.getPermissionsAsync();
  if (permission.status === "undetermined" && permission.canAskAgain) await askForNotifications();
}

export function openSystemSettings(): void {
  void Linking.openSettings().catch(() => {});
}

async function show(alert: AgentAlert): Promise<void> {
  if ((await notificationContent()) === "off") return;
  await ensureChannel();
  const preview = notificationPreview(alert, await notificationContent());
  if (!preview) return;
  await Notifications.scheduleNotificationAsync({
    identifier: alert.key,
    content: { ...preview, sound: isUrgentAlert(alert) },
    trigger: Platform.OS === "android" ? { channelId: CHANNEL_ID } : null,
  });
}

/** A one-off message, such as a lock screen answer that did not reach the desktop. A tap opens `threadId`. */
export async function showNotice(title: string, body: string, threadId?: string): Promise<void> {
  if ((await notificationContent()) === "off") return;
  await ensureChannel();
  const content = notificationPreview({ title, body, ...(threadId ? { threadId } : {}) }, await notificationContent());
  if (!content) return;
  await Notifications.scheduleNotificationAsync({
    content,
    trigger: Platform.OS === "android" ? { channelId: CHANNEL_ID } : null,
  });
}

/** Turns changes in the desktop's projection into notifications for as long as it is mounted. */
export function useAgentAlerts(openThread: () => string | undefined): void {
  const link = useLink();
  const open = useRef(openThread);
  open.current = openThread;
  const { alerts, notificationContent: mode } = usePrefs().prefs;
  const previousMode = useRef(mode);
  useEffect(() => {
    if (previousMode.current === mode) return;
    previousMode.current = mode;
    link.refreshPush();
  }, [link, mode]);
  const wanted = useRef(alerts);
  wanted.current = alerts;

  useEffect(() => {
    let previous = link.getSnapshot().projection;
    return link.subscribe(() => {
      const next = link.getSnapshot().projection;
      if (!next || next === previous) return;
      const before = previous;
      previous = next;
      for (const key of answeredAlertKeys(before, next)) {
        void Notifications.dismissNotificationAsync(key).catch(() => {});
      }
      const context = { active: AppState.currentState === "active", openThreadId: open.current() };
      for (const alert of agentAlerts(before, next)) {
        // A refused permission makes scheduling fail; the app works the same without alerts.
        if (shouldShowAlert(alert, context) && alertWanted(alert.kind, wanted.current)) {
          void show(alert).catch(() => {});
        }
      }
    });
  }, [link]);
}

function threadOf(response: Notifications.NotificationResponse | null): string | undefined {
  const threadId = response?.notification.request.content.data?.threadId;
  return typeof threadId === "string" ? threadId : undefined;
}

/** Calls `onOpen` with the agent of a tapped notification, including the one that launched the app. */
export function useNotificationTaps(onOpen: (threadId: string) => void): void {
  const handler = useRef(onOpen);
  handler.current = onOpen;

  useEffect(() => {
    const launched = threadOf(Notifications.getLastNotificationResponse());
    if (launched) {
      Notifications.clearLastNotificationResponse();
      handler.current(launched);
    }
    const subscription = Notifications.addNotificationResponseReceivedListener((response) => {
      const threadId = threadOf(response);
      if (threadId) handler.current(threadId);
    });
    return () => subscription.remove();
  }, []);
}

/** The current permission, refreshed when the person comes back from the system settings. */
export function useNotificationAccess(): [NotificationAccess | undefined, () => Promise<void>] {
  const link = useLink();
  const [access, setAccess] = useState<NotificationAccess>();

  useEffect(() => {
    const refresh = () => void notificationAccess().then(setAccess, () => {});
    refresh();
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") refresh();
    });
    return () => subscription.remove();
  }, []);

  const ask = async () => {
    setAccess(await askForNotifications().catch(() => "blocked" as const));
    link.refreshPush();
  };
  return [access, ask];
}
