import type { RuntimeProjection, ThreadProjection } from "@zli-v2/contracts";
import { type PropsWithChildren, useEffect, useMemo, useState } from "react";

import { useThreadSteps } from "../runtime/RuntimeProvider.js";
import { conversationThreads } from "../sessions/sessions.js";
import { EmptyState } from "../ui/Pane.js";
import { descendantHelpers, roomGuests, roomHelpers } from "./room.js";

/** Steps usually arrive within a few frames, so the notice waits this long instead of flashing. */
const NOTICE_AFTER_MS = 150;

/** Every chat whose steps a chat view shows: the threads it went through, its guests, and its helpers. */
export function chatStepThreads(
  thread: ThreadProjection,
  projection: Pick<RuntimeProjection, "threads" | "terminals">,
): string[] {
  const chain = conversationThreads(thread, projection.threads).map((entry) => entry.threadId);
  const guests = roomGuests(new Set(chain), projection.threads).map((entry) => entry.threadId);
  const members = [...chain, ...guests];
  const helpers = descendantHelpers(
    roomHelpers(new Set(members), projection.threads, projection.terminals),
    projection.threads,
    projection.terminals,
  );
  return [...members, ...helpers.flatMap((helper) => (helper.kind === "chat" ? [helper.id] : []))];
}

/**
 * Loads a quiet chat's steps before showing it, so it opens complete and at the right scroll position, and lets them
 * go when it closes. A chat already on screen stays there while the steps of a helper it gained load.
 */
export function ChatSteps({
  thread,
  projection,
  children,
}: PropsWithChildren<{ thread: ThreadProjection; projection: Pick<RuntimeProjection, "threads" | "terminals"> }>) {
  const threadIds = useMemo(() => chatStepThreads(thread, projection), [thread, projection]);
  const ready = useThreadSteps(threadIds);
  const [shown, setShown] = useState(ready);
  if (ready && !shown) setShown(true);
  if (ready || shown) return children;
  return <LoadingNotice />;
}

function LoadingNotice() {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), NOTICE_AFTER_MS);
    return () => clearTimeout(timer);
  }, []);
  if (!late) return null;
  return (
    <div role="status">
      <EmptyState media={<span className="spinner" aria-hidden="true" />} title="Loading this chat" />
    </div>
  );
}
