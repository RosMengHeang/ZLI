import type { BuddyRequest } from "@zli-v2/client-runtime";
import { isAppDraft, type RuntimeProjection } from "@zli-v2/contracts";
import { useState } from "react";

import { RequestPager } from "../chat/RequestCard.js";
import { AppDraftCard } from "./AppDraftCard.js";
import type { Run } from "./useRun.js";

/** An answered request closes a moment later. If it is still open after this, the answer did not count. */
const CLOSES_WITHIN_MS = 30_000;
const answered = new Map<string, number>();

/** The requests answered from another page a moment ago, so opening this one does not ask them again. */
function recentlyAnswered(): ReadonlyMap<string, number> {
  for (const [requestId, at] of answered) if (Date.now() - at > CLOSES_WITHIN_MS) answered.delete(requestId);
  return new Map(answered);
}

/** What one conversation's buddies ask the person: approvals and questions in one card, then each app card. */
export function BuddyRequests({
  projection,
  requests,
  run,
}: {
  projection: RuntimeProjection;
  requests: readonly BuddyRequest[];
  run: Run;
}) {
  const [before] = useState(recentlyAnswered);
  const open = requests.filter(({ request }) => {
    const at = before.get(request.requestId);
    return at === undefined || Date.now() - at > CLOSES_WITHIN_MS;
  });
  const reply = async ({ request }: BuddyRequest, command: Record<string, unknown>) => {
    const landed = await run({ ...command, threadId: request.threadId, requestId: request.requestId });
    if (landed) answered.set(request.requestId, Date.now());
    return landed;
  };
  const asks = open
    .filter(({ request }) => !isAppDraft(request.requestId))
    .map((entry) => {
      const { buddy, request } = entry;
      return {
        request,
        buddy,
        provider: projection.threads.find((thread) => thread.threadId === request.threadId)?.provider ?? "",
        displayName: buddy.name,
        onRespond: (decision: unknown) => reply(entry, { type: "thread.respond", decision }),
        onAnswer: (answers: Record<string, string>) => reply(entry, { type: "thread.user-input", answers }),
        ...(request.kind === "approval" && buddy.permissionMode !== "full-access"
          ? {
              onFullAccess: async () => {
                const changes = { permissionMode: "full-access" };
                if (!(await run({ type: "buddy.update", buddyId: buddy.buddyId, changes })))
                  throw new Error(`${buddy.name} still asks first.`);
              },
            }
          : {}),
      };
    });
  return (
    <>
      {asks.length > 0 ? (
        <div className="buddy-chat-entry is-thinking">
          <div className="buddy-chat-ask">
            <RequestPager requests={asks} />
          </div>
        </div>
      ) : null}
      {open
        .filter(({ request }) => isAppDraft(request.requestId))
        .map((entry) => (
          <div key={entry.request.requestId} className="buddy-chat-entry is-draft">
            <AppDraftCard
              request={entry.request}
              onRespond={(decision) => reply(entry, { type: "thread.respond", decision })}
            />
          </div>
        ))}
    </>
  );
}
