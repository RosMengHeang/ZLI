import { useSyncExternalStore } from "react";

import { useLink } from "./LinkContext.js";
import type { LinkSnapshot } from "./lib/link.js";

/**
 * One part of what the desktop sent, for a screen that should redraw only when that part changes. `select` returns
 * something the snapshot already holds: an object built on every call would redraw without end.
 */
export function useLinkPart<Part>(select: (snapshot: LinkSnapshot) => Part): Part {
  const link = useLink();
  return useSyncExternalStore(link.subscribe, () => select(link.getSnapshot()));
}
