import type { SessionStatus } from "../sessions/sessions.js";

/** What the mark says about a chat. Faces belong to buddies, so a chat in the list has a mark. */
export type DotTone = "working" | "waiting" | "failed" | "unread" | "idle";

const toneFor: Record<SessionStatus, DotTone> = {
  preparing: "working",
  starting: "working",
  working: "working",
  waiting: "waiting",
  ready: "idle",
  ended: "idle",
  failed: "failed",
};

export function sessionTone(status: SessionStatus, unread: boolean, quietStart = false): DotTone {
  const tone = quietStart && (status === "starting" || status === "preparing") ? "idle" : toneFor[status];
  return tone === "idle" && unread ? "unread" : tone;
}
