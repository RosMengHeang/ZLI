import { useCallback, useEffect, useRef, useState } from "react";

import type { NotificationSettings, ZliBridge } from "../runtime/bridge.js";
import { hashedBuddy, storedChatBuddy } from "../teammates/chatBuddies.js";
import { isNotificationTone, playNotificationTone } from "./sounds.js";

/**
 * Connects the shell to the main process notifier: reports which agent tiles or buddy page are on screen, opens
 * the one whose notification is clicked, and reads and changes the notification settings.
 */
export function useAgentNotifications(
  bridge: ZliBridge | undefined,
  visibleSessionIds: readonly string[],
  onActivate: (sessionId: string) => void,
  /** The chats whose notifications show their buddy. */
  chatSessionIds: readonly string[] = [],
) {
  const notifications = bridge?.notifications;
  const machine = bridge?.machine;
  const [settings, setSettings] = useState<NotificationSettings>();
  useEffect(() => {
    if (!notifications) return;
    let active = true;
    void notifications
      .getSettings()
      .then((value) => {
        if (active) setSettings(value);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [notifications]);

  const visibleKey = JSON.stringify(visibleSessionIds);
  useEffect(() => {
    const ids = JSON.parse(visibleKey) as string[];
    // The page of another machine has no notifications of its own: the window's cover its chats.
    const told = notifications ? notifications.setViewing(ids) : machine?.setViewing?.(ids);
    void told?.catch(() => undefined);
  }, [notifications, machine, visibleKey]);

  // Each chat's notifications wear its buddy, the same one the sidebar shows.
  const chatsKey = JSON.stringify(chatSessionIds);
  useEffect(() => {
    const setFaces = notifications?.setFaces;
    if (!setFaces) return;
    let live = true;
    const ids = JSON.parse(chatsKey) as string[];
    const loadFaces = async () => {
      const faces: Record<string, string> = {};
      if (!ids.length) return faces;
      const { buddyIcon } = await import("../teammates/buddyIcon.js");
      if (!live) return faces;
      await Promise.all(
        ids.map(async (id) => {
          const icon = await buddyIcon(storedChatBuddy(id) ?? hashedBuddy(id));
          if (icon) faces[id] = icon;
        }),
      );
      return faces;
    };
    void loadFaces()
      .then((faces) => {
        if (!live) return;
        return setFaces(faces);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [notifications, chatsKey]);

  const activateRef = useRef(onActivate);
  activateRef.current = onActivate;
  useEffect(() => notifications?.onActivate(({ sessionId }) => activateRef.current(sessionId)), [notifications]);
  // A notification with one of ZLI's own sounds: main shows it silently and the window plays the sound.
  useEffect(
    () =>
      notifications?.onPlaySound?.(({ tone, volume }) => {
        if (isNotificationTone(tone)) playNotificationTone(tone, volume);
      }),
    [notifications],
  );

  const update = useCallback(
    async (patch: Partial<NotificationSettings>) => {
      if (!notifications) return;
      setSettings(await notifications.setSettings(patch));
    },
    [notifications],
  );
  return { settings, update };
}
