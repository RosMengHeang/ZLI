import {
  DEFAULT_COMPACT_FOCUS,
  type RpcRequest,
  type RuntimeProjection,
  ThreadId,
  type ThreadProjection,
} from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import type { Engine } from "../orchestration/Engine.js";
import { IdleCompactor } from "./IdleCompactor.js";

const threadId = ThreadId.parse("00000000-0000-4000-8000-000000000101");
const finished = Date.parse("2026-12-29T10:00:00.000Z");
const minutes = (count: number) => finished + count * 60_000;

type Setup = { thread?: Partial<ThreadProjection>; tokens?: number; cacheMinutes?: number; lastAsk?: string } & Partial<
  Pick<RuntimeProjection, "queuedMessages" | "requests" | "activities">
>;

function setup({ thread, tokens = 240_000, cacheMinutes = 60, lastAsk = "add the tests", ...rest }: Setup = {}) {
  const sent: RpcRequest[] = [];
  const projection = {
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
      { messageId: "m1", threadId, role: "user", text: lastAsk },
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
  const engine = {
    projection: async () => projection,
    subscribe: () => () => undefined,
    dispatchPromise: async (request: RpcRequest) => {
      sent.push(request);
      return { status: "accepted" };
    },
  } as unknown as Engine;
  const clock = { now: finished };
  const compactor = new IdleCompactor(engine, { now: () => clock.now });
  const at = async (minute: number, plan = { enabled: true, skip: [] as ThreadId[] }) => {
    clock.now = minutes(minute);
    compactor.setPlan(plan);
    await compactor.check();
    compactor.stop();
    return sent.map((request) => request.command);
  };
  return { compactor, clock, sent, at };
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
