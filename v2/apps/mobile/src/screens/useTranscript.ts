import { liveStepLabel } from "@zli-v2/client-runtime";
import type { RuntimeProjection, ThreadActivityTodo, ThreadProjection } from "@zli-v2/contracts";
import { useMemo, useRef } from "react";

import { subAgentsOf, withSubAgents } from "../lib/subAgents.js";
import { currentPlan, keepUnchanged, type TranscriptItem, transcript } from "../lib/transcript.js";
import { currentActivity, threadMessages } from "../lib/views.js";

/** One chat as its screen draws it. Rows that did not change keep their identity, so only the others redraw. */
export function useTranscript(
  projection: RuntimeProjection | undefined,
  thread: ThreadProjection | undefined,
): { items: TranscriptItem[]; liveLabel: string; plan: readonly ThreadActivityTodo[] | undefined } {
  const last = useRef<TranscriptItem[]>([]);
  const threadId = thread?.threadId;
  const items = useMemo(() => {
    if (!projection || !threadId) return [];
    const steps = (projection.activities ?? []).filter(
      // A task is one of the chat's sub-agents, so it is not counted among its own steps.
      (activity) => activity.threadId === threadId && !activity.subAgent,
    );
    const next = withSubAgents(
      transcript(threadMessages(projection, threadId), steps),
      subAgentsOf(projection, threadId),
    );
    last.current = keepUnchanged(last.current, next);
    return last.current;
  }, [projection, threadId]);
  if (!projection || !thread) return { items, liveLabel: "Working", plan: undefined };
  return {
    items,
    liveLabel: liveStepLabel(currentActivity(projection, thread)),
    plan:
      thread.status === "working"
        ? currentPlan(projection.activities ?? [], thread.threadId, thread.activeTurnId)
        : undefined,
  };
}
