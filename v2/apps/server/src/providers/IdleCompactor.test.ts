import {
  DEFAULT_COMPACT_FOCUS,
  type IdleCompactPlan,
  type RpcRequest,
  type RuntimeProjection,
  ThreadId,
  type ThreadProjection,
} from "@zli-v2/contracts";
import { describe, expect, it, vi } from "vitest";

import type { Engine } from "../orchestration/Engine.js";
import { IdleCompactor } from "./IdleCompactor.js";

const threadId = ThreadId.parse("00000000-0000-4000-8000-000000000101");
const finished = Date.parse("2026-12-29T10:00:00.000Z");
const minutes = (count: number) => finished + count * 60_000;

type Setup = { thread?: Partial<ThreadProjection>; tokens?: number; cacheMinutes?: number; lastAsk?: string } & Partial<
  Pick<RuntimeProjection, "queuedMessages" | "requests" | "activities" | "threads">
>;

function setup({ thread, tokens = 240_000, cacheMinutes = 60, lastAsk = "add the tests", ...rest }: Setup = {}) {
  const sent: RpcRequest[] = [];
  const projection = {
    terminals: [],
    threads: [
      {
        threadId,
        provider: "claude-code",
        status: "idle",
        capabilities: { compaction: "native", compactionInstructions: true },
        ...thread,
      },
    ],
    messages: [
      { messageId: "m1", threadId, role: "user", text: lastAsk, createdAt: new Date(minutes(-1)).toISOString() },
      { messageId: "m2", threadId, role: "assistant", text: "Done." },
    ],
    usage: [
      {
        usageId: "u1",
        threadId,
        turnId: "t1",
        provider: "claude-code",
        recordedAt: new Date(finished).toISOString(),
        usage: { contextTokens: tokens, promptCacheExpiresAt: minutes(cacheMinutes) },
      },
    ],
    ...rest,
  } as unknown as RuntimeProjection;
  /** What the next reads see, before they see the projection itself. */
  const projections: (RuntimeProjection | Promise<RuntimeProjection>)[] = [];
  const engine = {
    projection: async () => projections.shift() ?? projection,
    subscribe: () => () => undefined,
    dispatchPromise: async (request: RpcRequest) => {
      sent.push(request);
      return { status: "accepted" };
    },
  } as unknown as Engine;
  const clock = { now: finished };
  const compactor = new IdleCompactor(engine, { now: () => clock.now });
  const at = async (minute: number, plan: IdleCompactPlan = { enabled: true, skip: [] }) => {
    clock.now = minutes(minute);
    compactor.setPlan(plan);
    await compactor.check();
    compactor.stop();
    return sent.map((request) => request.command);
  };
  return { compactor, clock, sent, at, projection, projections };
}

describe("IdleCompactor", () => {
  it("compacts a long chat once, just before its cache expires", async () => {
    const { compactor, clock, sent } = setup();
    compactor.setPlan({ enabled: true, skip: [] });
    clock.now = minutes(56);
    await compactor.check();
    expect(sent).toEqual([]);
    clock.now = minutes(57.5);
    await compactor.check();
    await compactor.check();
    expect(sent.map((request) => request.command)).toEqual([
      expect.objectContaining({ type: "thread.queue", threadId, text: `/compact ${DEFAULT_COMPACT_FOCUS}` }),
    ]);
    compactor.stop();
  });

  it("does nothing before the app says so, when switched off, or for a chat the person is done with", async () => {
    const quiet = setup();
    quiet.clock.now = minutes(58);
    await quiet.compactor.check();
    expect(quiet.sent).toEqual([]);
    quiet.compactor.stop();
    expect(await setup().at(58, { enabled: false, skip: [] })).toEqual([]);
    expect(await setup().at(58, { enabled: true, skip: [threadId] })).toEqual([]);
  });

  it("leaves the chat for the next message once the cache is gone or nearly gone", async () => {
    expect(await setup().at(59.5)).toEqual([]);
    expect(await setup().at(75)).toEqual([]);
  });

  it("does not take a pause within a five-minute cache for stepping away", async () => {
    expect(await setup({ cacheMinutes: 5 }).at(3)).toEqual([]);
  });

  it("compacts a chat marked done once the person writes in it again", async () => {
    expect(await setup().at(58, { enabled: true, skip: [threadId], skipAt: minutes(5) })).toEqual([]);
    expect(await setup().at(58, { enabled: true, skip: [threadId], skipAt: minutes(-5) })).toHaveLength(1);
  });

  it("does nothing when switched off or stopped while the runtime answers", async () => {
    for (const end of ["off", "stop"] as const) {
      const { compactor, clock, sent, projection, projections } = setup();
      clock.now = minutes(58);
      let answer: (value: RuntimeProjection) => void = () => undefined;
      projections.push(new Promise((resolve) => (answer = resolve)));
      compactor.setPlan({ enabled: true, skip: [] });
      if (end === "off") compactor.setPlan({ enabled: false, skip: [] });
      else compactor.stop();
      answer(projection);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(sent).toEqual([]);
      compactor.stop();
    }
  });

  it("judges the next chat on what is true after the one before it", async () => {
    const { compactor, clock, sent, projection, projections } = setup();
    const other = ThreadId.parse("00000000-0000-4000-8000-000000000102");
    const [thread] = projection.threads;
    const twin = <T extends object>(entries: readonly T[] | undefined, id: string) =>
      (entries ?? []).flatMap((entry) => [entry, { ...entry, threadId: other, usageId: id }]);
    const both = {
      ...projection,
      threads: [thread, { ...thread, threadId: other }],
      messages: twin(projection.messages, "u2"),
      usage: twin(projection.usage, "u2"),
    } as unknown as RuntimeProjection;
    const busy = {
      ...both,
      threads: both.threads.map((entry) => (entry.threadId === other ? { ...entry, status: "working" } : entry)),
    } as RuntimeProjection;
    projections.push(both, busy);
    clock.now = minutes(58);
    compactor.setPlan({ enabled: true, skip: [] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    compactor.stop();
    expect(sent.map((request) => request.command)).toEqual([expect.objectContaining({ threadId, ifIdleSince: "u1" })]);
  });

  it("looks again when what kept the chat busy ends without a word from the chat", async () => {
    vi.useFakeTimers();
    try {
      const running = [{ threadId, subAgent: {}, status: "running" }] as never;
      const { compactor, clock, sent, projection } = setup({ activities: running });
      clock.now = minutes(57.5);
      compactor.setPlan({ enabled: true, skip: [] });
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toEqual([]);
      projection.activities = [];
      await vi.advanceTimersByTimeAsync(15_000);
      expect(sent).toHaveLength(1);
      compactor.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a chat alone while an agent it started still works", async () => {
    const child = ThreadId.parse("00000000-0000-4000-8000-000000000103");
    for (const [status, count] of [
      ["working", 0],
      ["idle", 1],
    ] as const) {
      const { at, projection } = setup();
      projection.threads.push({ threadId: child, startedBy: threadId, status, capabilities: {} } as never);
      expect(await at(58)).toHaveLength(count);
    }
  });

  it("leaves a chat alone while an agent further down, or one in a terminal, still works", async () => {
    const child = ThreadId.parse("00000000-0000-4000-8000-000000000103");
    const grandchild = ThreadId.parse("00000000-0000-4000-8000-000000000104");
    const nested = setup();
    nested.projection.threads.push(
      { threadId: child, startedBy: threadId, status: "idle", capabilities: {} } as never,
      { threadId: grandchild, startedBy: child, status: "waiting", capabilities: {} } as never,
    );
    expect(await nested.at(58)).toEqual([]);
    for (const [activity, count] of [
      ["working", 0],
      ["idle", 1],
    ] as const) {
      const { at, projection } = setup();
      projection.terminals.push({ terminalId: "x", startedBy: threadId, status: "running", activity } as never);
      expect(await at(58)).toHaveLength(count);
    }
  });

  it.each<[string, Setup]>([
    ["a short chat", { tokens: 150_000 }],
    ["one that just compacted", { lastAsk: "/compact" }],
    ["one still working", { thread: { status: "working" } }],
    ["one the person stopped", { thread: { stopRequested: true } }],
    ["a sub-agent", { thread: { startedBy: threadId } }],
    ["an agent that cannot compact itself", { thread: { capabilities: { compaction: "none" } as never } }],
    ["one with a message waiting", { queuedMessages: [{ queueId: "q", threadId, text: "next" }] }],
    ["one with an open question", { requests: [{ requestId: "r", threadId, kind: "approval", payload: {} }] as never }],
    ["one whose sub-agent still runs", { activities: [{ threadId, subAgent: {}, status: "running" }] as never }],
  ])("leaves %s alone", async (_name, input) => {
    expect(await setup(input).at(58)).toEqual([]);
  });
});
