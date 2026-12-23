import type { RuntimeEventEnvelope, RuntimeProjection, ThreadStepsResult } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { ProjectionStore } from "./ProjectionStore.js";
import { ThreadSteps } from "./threadSteps.js";

const QUIET = "00000000-0000-4000-8000-000000000001";
const BUSY = "00000000-0000-4000-8000-000000000002";

const step = (threadId: string, n: number, extra: object = {}) =>
  ({
    activityId: `${threadId}:${n}`,
    threadId,
    kind: "command",
    title: `step ${n}`,
    status: "completed",
    ...extra,
  }) as never;

const projection = (lastSequence: number, extra: Partial<RuntimeProjection> = {}) =>
  ({
    environment: { environmentId: "local" },
    projects: [],
    worktrees: [],
    threads: [QUIET, BUSY].map((threadId) => ({ threadId, worktreeId: "w", status: "idle" })),
    terminals: [],
    browserTabs: [],
    attention: [],
    activities: [step(BUSY, 1)],
    parkedThreads: [QUIET],
    lastSequence,
    ...extra,
  }) as unknown as RuntimeProjection;

const stepEvent = (sequence: number, activity: never) =>
  ({
    sequence,
    occurredAt: "2026-01-01T00:00:00.000Z",
    event: { type: "thread.activity.updated", activity },
  }) as unknown as RuntimeEventEnvelope;

function setup() {
  const store = new ProjectionStore();
  const reads: Array<(answer: ThreadStepsResult | undefined) => void> = [];
  const steps = new ThreadSteps(
    store,
    () => new Promise((resolve) => reads.push(resolve)),
    async () => undefined,
  );
  const ids = (threadId = QUIET) =>
    (store.current()?.activities ?? [])
      .filter((entry) => entry.threadId === threadId)
      .map((entry) => Number(entry.activityId.split(":")[1]));
  const answer = async (sequence: number, ...activities: never[]) => {
    reads.shift()?.({ sequence, activities });
    await settle();
  };
  return { store, steps, reads, ids, answer };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("ThreadSteps", () => {
  it("loads a parked chat's steps while it is held, and drops them afterwards", async () => {
    const { store, steps, ids, answer } = setup();
    steps.replace(projection(5));
    const release = steps.hold([QUIET]);
    await answer(5, step(QUIET, 1), step(QUIET, 2));
    expect(ids()).toEqual([1, 2]);
    expect(store.current()?.parkedThreads).toEqual([]);
    release();
    // The same chat opened again right away keeps its steps without a read.
    const again = steps.hold([QUIET]);
    await settle();
    expect(ids()).toEqual([1, 2]);
    again();
    await settle();
    expect(ids()).toEqual([]);
    expect(ids(BUSY)).toEqual([1]);
    expect(store.current()?.parkedThreads).toEqual([QUIET]);
  });

  it("asks nothing for a chat whose steps came with the projection", () => {
    const { steps, reads } = setup();
    steps.replace(projection(5));
    steps.hold([BUSY]);
    expect(reads).toHaveLength(0);
  });

  it("reads again when a new turn took a step while the steps were on their way", async () => {
    const { store, steps, reads, ids, answer } = setup();
    steps.replace(projection(5));
    const release = steps.hold([QUIET]);
    store.applyValidated(stepEvent(6, step(QUIET, 3)));
    await answer(5, step(QUIET, 1), step(QUIET, 2));
    expect(store.current()?.parkedThreads).toEqual([QUIET]);
    expect(reads).toHaveLength(1);
    await answer(6, step(QUIET, 1), step(QUIET, 2), step(QUIET, 3));
    expect(ids()).toEqual([1, 2, 3]);
    // The runtime holds this chat again, so its new steps come only as events: closing it must not drop them.
    release();
    await settle();
    expect(ids()).toEqual([1, 2, 3]);
    expect(store.current()?.parkedThreads).toEqual([]);
  });

  it("waits for the events the steps already include, so streamed text is not added twice", async () => {
    const { store, steps, ids, answer } = setup();
    steps.replace(projection(5));
    steps.hold([QUIET]);
    const thought = (text: string) => step(QUIET, 1, { kind: "reasoning", status: "running", text });
    await answer(6, thought("one two"));
    expect(ids()).toEqual([]);
    store.applyValidated(stepEvent(6, thought("two")));
    await settle();
    expect(store.current()?.activities?.filter((entry) => entry.threadId === QUIET)).toEqual([thought("one two")]);
  });

  it("keeps showing an open chat's steps through a new projection, then takes the current ones", async () => {
    const { store, steps, ids, answer } = setup();
    steps.replace(projection(5));
    steps.hold([QUIET]);
    await answer(5, step(QUIET, 1));
    // The runtime restarted, or parked more chats, and sent its projection again.
    steps.replace(projection(9));
    expect(ids()).toEqual([1]);
    expect(store.current()?.parkedThreads).toEqual([]);
    await answer(9, step(QUIET, 1), step(QUIET, 2));
    expect(ids()).toEqual([1, 2]);
  });

  it("does not take an answer read before the projection it would go into", async () => {
    const { steps, ids, answer } = setup();
    steps.replace(projection(5));
    steps.hold([QUIET]);
    steps.replace(projection(9));
    await answer(5, step(QUIET, 1));
    expect(ids()).toEqual([]);
    await answer(9, step(QUIET, 1), step(QUIET, 2));
    expect(ids()).toEqual([1, 2]);
  });

  it("keeps asking while the runtime restarts, and stops once the chat closes", async () => {
    const { steps, reads, ids, answer } = setup();
    steps.replace(projection(5));
    const release = steps.hold([QUIET]);
    reads.shift()?.(undefined);
    await settle();
    expect(reads).toHaveLength(1);
    release();
    await answer(5, step(QUIET, 1));
    expect(ids()).toEqual([]);
    expect(reads).toHaveLength(0);
  });
});
