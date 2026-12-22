import type { RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it, vi } from "vitest";

import type { Engine } from "../orchestration/Engine.js";
import { RoutineReactor } from "./RoutineReactor.js";

describe("RoutineReactor", () => {
  it("proposes each lesson of the day's look-back once, and tries again only when it did not get through", async () => {
    let now = new Date(2026, 10, 23, 19, 0);
    const state = {
      buddies: [{ buddyId: "b1", memory: [], pendingMemory: [] }],
      tasks: ["Fix the cart", "Write the docs"].map((goal, index) => ({
        taskId: `t${index}`,
        buddyId: "b1",
        projectId: "p1",
        goal,
        updatedAt: new Date(2026, 10, 25).toISOString(),
        reviews: [],
        revisions: [{ note: "Keep it short", at: now.toISOString() }],
      })),
    } as unknown as RuntimeProjection;
    const dispatchPromise = vi.fn<(request: unknown) => Promise<unknown>>(async () => ({ status: "accepted" }));
    dispatchPromise.mockRejectedValueOnce(new Error("database is locked"));
    const engine = { subscribe: () => () => undefined, projection: async () => state, dispatchPromise };
    const reactor = new RoutineReactor(engine as unknown as Engine, { now: () => now });
    try {
      await reactor.tick();
      expect(dispatchPromise).toHaveBeenCalledTimes(2);
      await reactor.tick();
      expect(dispatchPromise).toHaveBeenCalledTimes(3);
      expect(dispatchPromise.mock.calls[2]).toEqual(dispatchPromise.mock.calls[0]);
      await reactor.tick();
      expect(dispatchPromise).toHaveBeenCalledTimes(3);
      now = new Date(2026, 10, 24, 19, 0);
      await reactor.tick();
      expect(dispatchPromise).toHaveBeenCalledTimes(5);
    } finally {
      reactor.stop();
    }
  });
});
