import { ThreadVisualData } from "@zli-v2/contracts";

import { sendCommand } from "./launch.js";
import type { RemoteLink } from "./link.js";

export type LoadedPage = { ok: true; html: string } | { ok: false; error: string };

const MAX_KEPT = 12;
const pages = new Map<string, Promise<LoadedPage>>();

/** The page behind a message. The desktop keeps pages out of what it sends for the chat, since they can be large. */
export function loadVisualPage(
  link: Pick<RemoteLink, "command">,
  threadId: string,
  messageId: string,
): Promise<LoadedPage> {
  const key = `${threadId}:${messageId}`;
  const known = pages.get(key);
  if (known) return known;
  const load = sendCommand(
    link,
    { type: "thread.visual.read", threadId, messageId },
    "The page could not be read from the desktop.",
  ).then((outcome): LoadedPage => {
    const parsed = outcome.ok ? ThreadVisualData.safeParse(outcome.result) : undefined;
    if (parsed?.success) return { ok: true, html: parsed.data.html };
    pages.delete(key);
    return outcome.ok
      ? { ok: false, error: "The desktop answered without the page. Update ZLI on the desktop." }
      : outcome;
  });
  pages.set(key, load);
  for (const oldest of pages.keys()) {
    if (pages.size <= MAX_KEPT) break;
    pages.delete(oldest);
  }
  return load;
}
