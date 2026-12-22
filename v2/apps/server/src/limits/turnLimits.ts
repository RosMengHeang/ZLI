import { PLAN_LIMIT_PROVIDERS, type RuntimeEventEnvelope, USUAL_LOGIN_ACCOUNT_ID } from "@zli-v2/contracts";

import type { Engine } from "../orchestration/Engine.js";
import type { PlanLimits } from "./PlanLimits.js";

/** Marks a login's plan limits as due when one of its chats finishes a turn. Returns how to stop. */
export function followTurns(
  engine: Pick<Engine, "subscribe" | "projection">,
  limits: Pick<PlanLimits, "noteTurnEnded">,
): () => void {
  return engine.subscribe(({ event }: RuntimeEventEnvelope) => {
    if (event.type !== "thread.status.changed") return;
    if (event.status !== "idle" && event.status !== "stopped" && event.status !== "failed") return;
    void engine.projection().then(
      ({ threads }) => {
        const thread = threads.find((candidate) => candidate.threadId === event.threadId);
        const provider = PLAN_LIMIT_PROVIDERS.find((known) => known === thread?.provider);
        if (provider) limits.noteTurnEnded({ provider, accountId: thread?.accountId ?? USUAL_LOGIN_ACCOUNT_ID });
      },
      // A runtime that is shutting down has nothing left to refresh.
      () => undefined,
    );
  });
}
