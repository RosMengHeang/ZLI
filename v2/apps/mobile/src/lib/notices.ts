import { type NotificationContent, notificationPreview, PRIVATE_PREVIEW } from "@zli-v2/remote-protocol";

type Notice = { title: string; body: string };

/** A lock screen press that was not sent. It says nothing about the work, so it shows as it is in private mode too. */
export const REFUSED_PRESS = {
  title: "Nothing was sent",
  body: "It was already answered or has changed. Open it to check.",
} as const;

/** What a one-off notice shows under the person's notification setting, or nothing when they are off. */
export function noticeContent(notice: Notice, content: NotificationContent, threadId?: string) {
  return notificationPreview(
    { ...notice, ...(threadId ? { threadId } : {}) },
    content === "private" && notice === REFUSED_PRESS ? "detailed" : content,
  );
}

/** Whether a notification that arrives with the app open may show: in private mode, only wording that gives nothing away. */
export function mayShow(
  content: NotificationContent,
  shown: { title: string | null; body: string | null; subtitle: string | null },
): boolean {
  if (content !== "private") return content === "detailed";
  return (
    !shown.subtitle &&
    [PRIVATE_PREVIEW, REFUSED_PRESS].some(({ title, body }) => title === shown.title && body === shown.body)
  );
}
