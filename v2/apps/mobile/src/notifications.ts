import { notificationPreview } from "@zli-v2/remote-protocol";
import * as Notifications from "expo-notifications";
import { useEffect, useRef, useState } from "react";
import { AppState, Linking, Platform } from "react-native";

import { quietProjection, useLink } from "./LinkContext.js";
import {
  type AgentAlert,
  type AlertContext,
  agentAlerts,
  answeredAlertKeys,
  isUrgentAlert,
  proposalAlertKey,
  proposalAlerts,
  shouldShowAlert,
} from "./lib/alerts.js";

import { NO_PROPOSALS } from "./lib/link.js";
import { type Target, targetOfData } from "./lib/liveStatus.js";
import { machineAlerts } from "./lib/machineAlerts.js";
import { mayShow, noticeContent } from "./lib/notices.js";
import { alertWanted } from "./lib/prefs.js";
import { CHANNEL_ID, ensureChannel } from "./notificationChannel.js";
import { notificationContent, usePrefs } from "./PrefsContext.js";

/** What the phone lets this app do: `blocked` means only the system settings can turn it back on. */
export type NotificationAccess = "on" | "off" | "blocked";

Notifications.setNotificationHandler({
  handleNotification: async ({ request }) => {
    const show = mayShow(await notificationContent(), request.content);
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
export async function showNotice(notice: { title: string; body: string }, threadId?: string): Promise<void> {
  if ((await notificationContent()) === "off") return;
  await ensureChannel();
  const content = noticeContent(notice, await notificationContent(), threadId);
  if (!content) return;
  await Notifications.scheduleNotificationAsync({
    content,
    trigger: Platform.OS === "android" ? { channelId: CHANNEL_ID } : null,
  });
}

/** Turns changes in the desktop's projection, and in its list of other machines, into notifications for as long as it is mounted. */
export function useAgentAlerts(shown: () => Pick<AlertContext, "openThreadId" | "openPage" | "openMachineId">): void {
  const link = useLink();
  const open = useRef(shown);
  open.current = shown;
  const { alerts, notificationContent: mode } = usePrefs().prefs;
  // The desktop follows these choices for the alerts it pushes.
  const choice = `${mode}:${alerts.needsYou}:${alerts.finished}:${alerts.failed}`;
  const previousChoice = useRef(choice);
  useEffect(() => {
    if (previousChoice.current === choice) return;
    previousChoice.current = choice;
    link.refreshPush();
  }, [link, choice]);
  const wanted = useRef(alerts);
  wanted.current = alerts;

  useEffect(() => {
    const announce = (news: readonly AgentAlert[], answered: readonly string[]) => {
      for (const key of answered) void Notifications.dismissNotificationAsync(key).catch(() => {});
      const context = { active: AppState.currentState === "active", ...open.current() };
      for (const alert of news) {
        // A refused permission makes scheduling fail; the app works the same without alerts.
        if (shouldShowAlert(alert, context) && alertWanted(alert.kind, wanted.current)) {
          void show(alert).catch(() => {});
        }
      }
    };
    let previous = quietProjection(link);
    let machines = link.getMachines();
    let { proposals } = link.getSnapshot();
    return link.subscribe(() => {
      const listed = link.getMachines();
      if (listed !== machines) {
        const news = machineAlerts(machines, listed);
        machines = listed;
        announce(news.alerts, news.answered);
      }
      const snapshot = link.getSnapshot();
      if (snapshot.proposals !== proposals && snapshot.projection) {
        const before = proposals;
        proposals = snapshot.proposals;
        const open = new Set(proposals.map((proposal) => proposal.proposalId));
        const answered = before.filter((proposal) => !open.has(proposal.proposalId));
        announce(
          // What waited before the app started was announced then, and shows at the top of Chats.
          before === NO_PROPOSALS ? [] : proposalAlerts(before, proposals, snapshot.projection),
          answered.map((proposal) => proposalAlertKey(proposal.proposalId)),
        );
      }
      // Alerts come from a chat's status and requests, which the quiet projection always has up to date.
      const quiet = quietProjection(link);
      const next = link.getSnapshot().projection;
      if (!next || quiet === previous) return;
      const before = previous;
      previous = quiet;
      announce(agentAlerts(before, next), answeredAlertKeys(before, next));
    });
  }, [link]);
}

function tappedOf(response: Notifications.NotificationResponse | null): Target | undefined {
  return targetOfData(response?.notification.request.content.data);
}

/** Calls `onOpen` with what a tapped notification is about, including the one that launched the app. */
export function useNotificationTaps(onOpen: (tapped: Target) => void): void {
  const handler = useRef(onOpen);
  handler.current = onOpen;

  useEffect(() => {
    const launched = tappedOf(Notifications.getLastNotificationResponse());
    if (launched) {
      Notifications.clearLastNotificationResponse();
      handler.current(launched);
    }
    const subscription = Notifications.addNotificationResponseReceivedListener((response) => {
      const tapped = tappedOf(response);
      if (tapped) handler.current(tapped);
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
