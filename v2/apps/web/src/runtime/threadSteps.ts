import type { ThreadSteps } from "@zli-v2/client-runtime";
import { ThreadStepsResult } from "@zli-v2/contracts";

import type { ZliBridge } from "./bridge.js";
import { makeCommandId } from "./commandId.js";

export type StepHolds = {
  hold(threadIds: readonly string[]): () => void;
  /** Applies the holds taken so far and later ones to `steps`, until the returned function is called. */
  attach(steps: ThreadSteps): () => void;
};

/** The chats on screen that need their steps. A page can ask before the connection to the runtime exists. */
export function createStepHolds(): StepHolds {
  const holds = new Map<symbol, { threadIds: readonly string[]; release?: () => void }>();
  let attached: ThreadSteps | undefined;
  return {
    hold(threadIds) {
      const id = Symbol("steps");
      const release = attached?.hold(threadIds);
      holds.set(id, { threadIds, ...(release ? { release } : {}) });
      return () => {
        holds.get(id)?.release?.();
        holds.delete(id);
      };
    },
    attach(steps) {
      attached = steps;
      for (const [id, { threadIds }] of holds) holds.set(id, { threadIds, release: steps.hold(threadIds) });
      return () => {
        attached = undefined;
        for (const [id, { threadIds }] of holds) holds.set(id, { threadIds });
      };
    },
  };
}

/** Undefined when the runtime could not answer, so the caller asks again. */
export async function readThreadSteps(bridge: ZliBridge, threadId: string): Promise<ThreadStepsResult | undefined> {
  const response = await bridge.runtime.dispatch({
    protocolVersion: 1,
    commandId: makeCommandId(),
    command: { type: "thread.steps", threadIds: [threadId] },
  });
  return response?.accepted ? ThreadStepsResult.safeParse(response.result).data : undefined;
}
