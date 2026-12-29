import Constants from "expo-constants";
import * as Device from "expo-device";
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";

import { easProjectId, type PushRegistration, registrationFor } from "./lib/push.js";
import { ensureChannel } from "./notificationChannel.js";
import { alertChoices, notificationContent } from "./PrefsContext.js";

/**
 * Clear the desktop registration when this build cannot receive push notifications.
 */
export async function pushRegistration(): Promise<PushRegistration | undefined> {
  const platform = Platform.OS;
  if (platform !== "ios" && platform !== "android") return undefined;
  const clear = registrationFor(platform, null, "off");
  if ((await notificationContent()) === "off") return clear;
  const projectId = easProjectId(Constants.expoConfig, Constants.easConfig);
  if (!projectId || !Device.isDevice) return clear;
  try {
    const permission = await Notifications.getPermissionsAsync();
    const allowed = permission.granted || permission.ios?.status === Notifications.IosAuthorizationStatus.PROVISIONAL;
    if (!allowed) return clear;
    await ensureChannel();
    const token = await Notifications.getExpoPushTokenAsync({ projectId });
    return registrationFor(platform, token.data, await notificationContent(), await alertChoices());
  } catch {
    // Never leave a previous detailed registration in place when a private refresh fails.
    return clear;
  }
}
