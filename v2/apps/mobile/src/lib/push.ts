import type { AlertChoices, ClientControl, NotificationContent, PushPlatform } from "@zli-v2/remote-protocol";

/** What the phone tells the desktop about push: a token, or null when notifications are off. */
export type PushRegistration = Omit<Extract<ClientControl, { type: "gateway.push" }>, "type">;

export function registrationFor(
  platform: PushPlatform,
  token: string | null,
  content: NotificationContent,
  alerts?: AlertChoices,
): PushRegistration {
  if (!token || content === "off") return { platform, token: null, content: "off" };
  if (content === "detailed") return { platform, token, content, ...(alerts ? { alerts } : {}) };
  return { platform, token: null, privateToken: token, content: "private", ...(alerts ? { alerts } : {}) };
}

function projectIdOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * The EAS project that push tokens are issued for, from the build or from app.json. Until `eas init`
 * adds one, there is no token to ask for and push stays off.
 */
export function easProjectId(
  expoConfig: { extra?: { eas?: { projectId?: unknown } } } | null | undefined,
  easConfig: { projectId?: unknown } | null | undefined,
): string | undefined {
  return projectIdOf(easConfig?.projectId) ?? projectIdOf(expoConfig?.extra?.eas?.projectId);
}
