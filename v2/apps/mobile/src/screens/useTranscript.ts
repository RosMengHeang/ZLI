import { conversationThreads, liveStepLabel } from "@zli-v2/client-runtime";
import type {
  RuntimeProjection,
  ThreadActivityTodo,
  ThreadMessageProjection,
  ThreadProjection,
} from "@zli-v2/contracts";
import { useMemo, useRef } from "react";

import { activitiesOf } from "../lib/listIndex.js";
import type { OlderPages } from "../lib/olderHistory.js";
import { subAgentsOf, withSubAgents } from "../lib/subAgents.js";
import { currentPlan, keepUnchanged, type TranscriptItem, transcript } from "../lib/transcript.js";
import { conversationMessages, currentActivity, isSwitchLine } from "../lib/views.js";

/** The line that says the chat moved here stays above everything its thread said. */
function withOlder(
  messages: readonly ThreadMessageProjection[],
  older: readonly ThreadMessageProjection[] | undefined,
): readonly ThreadMessageProjection[] {
  if (!older?.length) return messages;
  const [first, ...rest] = messages;
  return first && isSwitchLine(first) ? [first, ...older, ...rest] : [...older, ...messages];
}

/** One chat as its screen draws it, from the first agent that had it on. Rows that did not change keep their identity, so only the others redraw. */
export function useTranscript(
  projection: RuntimeProjection | undefined,
  thread: ThreadProjection | undefined,
  /** Messages from before the ones in the projection, by thread. */
  older?: OlderPages,
): { items: TranscriptItem[]; liveLabel: string; plan: readonly ThreadActivityTodo[] | undefined } {
  const last = useRef<TranscriptItem[]>([]);
  const items = useMemo(() => {
    if (!projection || !thread) return [];
    const messages = conversationMessages(projection, thread);
    const rows = conversationThreads(thread, projection.threads).flatMap(({ threadId }) =>
      transcript(
        withOlder(
          messages.filter((message) => message.threadId === threadId),
          older?.get(threadId)?.messages,
        ),
        // A task is one of the chat's sub-agents, so it is not counted among its own steps.
        activitiesOf(projection.activities, threadId).filter((activity) => !activity.subAgent),
      ),
    );
    last.current = keepUnchanged(last.current, withSubAgents(rows, subAgentsOf(projection, thread.threadId)));
    return last.current;
  }, [projection, thread, older]);
  if (!projection || !thread) return { items, liveLabel: "Working", plan: undefined };
  return {
    items,
    liveLabel: liveStepLabel(currentActivity(projection, thread)),
    plan:
      thread.status === "working" || thread.status === "waiting"
        ? currentPlan(projection.activities ?? [], thread.threadId, thread.activeTurnId)
        : undefined,
  };
}
