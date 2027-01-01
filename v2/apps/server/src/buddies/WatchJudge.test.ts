import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BUDDY_HOMES_FOLDER,
  type BuddyProjection,
  CommandId,
  type EnvironmentDescriptor,
  EnvironmentId,
  type ProviderDiscovery,
  type RuntimeCommand,
  type RuntimeEventEnvelope,
} from "@zli-v2/contracts";
import { afterEach, describe, expect, it } from "vitest";

import { Database } from "../db/Database.js";
import { Engine } from "../orchestration/Engine.js";
import { BuddyHomes } from "./homes.js";
import { stableId } from "./stableId.js";
import { WatchJudge } from "./WatchJudge.js";

const environment: EnvironmentDescriptor = {
  environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000005"),
  label: "Judge",
  protocolVersion: 1,
  capabilities: { eventReplay: true, worktrees: true },
};
const found = (provider: string, extra: object = {}) =>
  ({ provider, displayName: provider, status: "found", path: provider, models: [], ...extra }) as ProviderDiscovery;

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

let counter = 0;
function send(engine: Engine, command: Record<string, unknown>) {
  counter += 1;
  return engine.dispatchPromise({
    protocolVersion: 1,
    commandId: CommandId.parse(stableId(`judge-test:${counter}`)),
    command: command as RuntimeCommand,
  });
}

/** An agent that starts and gives each message this answer, or ends the way it is told to. */
function agent(engine: Engine, reply: string | "fail" | "silent" | "asks") {
  const off = engine.subscribe(({ event }: RuntimeEventEnvelope) => {
    if (event.type === "thread.start.requested")
      void send(engine, {
        type: "thread.status",
        threadId: event.thread.threadId,
        status: reply === "fail" ? "failed" : "idle",
      });
    if (event.type !== "thread.send.requested" || reply === "silent") return;
    const { threadId } = event;
    void (async () => {
      await send(engine, { type: "thread.status", threadId, status: "working", providerTurnId: "t1" });
      if (reply === "asks") {
        const payload = { questions: [{ id: "answer", question: "Which one?" }] };
        await send(engine, {
          type: "thread.request",
          request: { requestId: "r1", threadId, kind: "user-input", payload },
        });
        await send(engine, { type: "thread.status", threadId, status: "waiting", providerTurnId: "t1" });
        return;
      }
      await send(engine, {
        type: "thread.message",
        message: { messageId: stableId(`${threadId}:a`), threadId, turnId: "t1", role: "assistant", text: reply },
      });
      await send(engine, { type: "thread.status", threadId, status: "idle", providerTurnId: "t1" });
    })();
  });
  cleanup.push(off);
}

async function setup({
  reply = '[[ask item="1"]]Keep it.[[/ask]]',
  providers = [found("vibe"), found("claude-code")],
  now = () => new Date(),
  timeoutMs = 2_000,
} = {}) {
  const engine = new Engine({ database: new Database({ path: ":memory:" }), environment });
  const folder = mkdtempSync(join(tmpdir(), "zli-judge-"));
  cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
  await send(engine, {
    type: "buddy.create",
    buddy: {
      buddyId: "b1",
      name: "Pip",
      color: "jade",
      role: "buddy",
      engine: { mode: "auto" },
      permissionMode: "full-access",
      maxActiveJobs: 2,
      handoffs: [],
    },
  });
  agent(engine, reply);
  const judge = new WatchJudge(engine, {
    homes: new BuddyHomes(engine, join(folder, BUDDY_HOMES_FOLDER)),
    providers: async () => providers,
    now,
    timeoutMs,
  });
  const ask = async (key = "one", signal = new AbortController().signal) => {
    const state = await engine.projection();
    const item = { itemId: stableId(key), threadId: stableId("chat"), title: "Search", kind: "question" as const };
    return judge.judge(
      state,
      state.buddies?.[0] as BuddyProjection,
      [{ item: { ...item, text: "asks: Keep?" }, mayAnswer: true }],
      signal,
    );
  };
  const decide = async (key = "one") => {
    const state = await engine.projection();
    const primary = state.buddies?.[0] as BuddyProjection;
    return judge.decide(state, primary, { key, text: "What is next?" }, new AbortController().signal);
  };
  const chats = async () => (await engine.projection()).threads.filter((thread) => thread.judging);
  /** Adds chats that count against a day's limit, like the one already there, without running them. */
  const seed = async (count: number, judging: true | "manage") => {
    const [first] = await chats();
    const worktree = (await engine.projection()).worktrees.find((entry) => entry.worktreeId === first?.worktreeId);
    for (let index = 0; index < count; index += 1) {
      const started = await send(engine, {
        type: "thread.start",
        threadId: stableId(`seed ${index}`),
        worktreeId: worktree?.worktreeId,
        cwd: worktree?.path,
        provider: "claude-code",
        permissionMode: "read-only",
        unattended: true,
        buddyChat: "b1",
        judging,
        shareWorktree: true,
      });
      expect(started.status).toBe("accepted");
    }
  };
  return { engine, ask, decide, chats, seed };
}

describe("WatchJudge", () => {
  it("asks in a chat of its own that can do nothing, and ends it", async () => {
    const { ask, chats, engine } = await setup();
    let stopped = false;
    cleanup.push(
      engine.subscribe(({ event }) => {
        if (event.type === "thread.stop.requested") stopped = true;
      }),
    );
    expect(await ask()).toEqual({ answers: [], asks: [{ item: "1", text: "Keep it." }], passes: [] });
    expect(await chats()).toMatchObject([
      { provider: "claude-code", permissionMode: "read-only", unattended: true, buddyChat: "b1", judging: true },
    ]);
    expect(stopped).toBe(true);
    // Primary's own conversation is left alone.
    expect((await engine.projection()).buddies?.[0]?.chatThreadId).toBeUndefined();
  });

  it("runs only on an agent that can start without tools", async () => {
    const { ask, chats } = await setup({ providers: [found("vibe"), found("droid"), found("cursor-agent")] });
    expect(await ask()).toBeUndefined();
    expect(await chats()).toEqual([]);
  });

  it("gives up when the agent fails, says nothing it can use, or takes too long", async () => {
    expect(await (await setup({ reply: "fail" })).ask()).toBeUndefined();
    expect(await (await setup({ reply: "I am not sure." })).ask()).toBeUndefined();
    const slow = await setup({ reply: "silent", timeoutMs: 50 });
    expect(await slow.ask()).toBeUndefined();
  });

  it("gives up at once when the agent asks something back, as nobody sees that chat", async () => {
    const { decide } = await setup({ reply: "asks", timeoutMs: 60_000 });
    expect(await decide()).toBeUndefined();
  });

  it("stops waiting when ZLI closes", async () => {
    const { ask } = await setup({ reply: "silent", timeoutMs: 60_000 });
    const closing = new AbortController();
    setTimeout(() => closing.abort(), 50);
    expect(await ask("one", closing.signal)).toBeUndefined();
  });

  it("starts 30 times a day at most, and clears away the chats of earlier days", async () => {
    let now = new Date();
    const { ask, chats, seed } = await setup({ now: () => now });
    expect(await ask("first")).toMatchObject({ asks: [{}] });
    await seed(28, true);
    expect(await ask("thirtieth")).toMatchObject({ asks: [{}] });
    expect(await ask("one more")).toBe("limit");
    expect(await chats()).toHaveLength(30);
    now = new Date(now.getTime() + 25 * 60 * 60_000);
    expect(await ask("tomorrow")).toMatchObject({ asks: [{}] });
    expect((await chats()).length).toBeLessThanOrEqual(1);
  });

  it("gives back the words of a decision, with a limit of its own", async () => {
    const { ask, decide, chats, seed } = await setup({ reply: "[[next]]Go on.[[/next]]" });
    expect(await decide()).toBe("[[next]]Go on.[[/next]]");
    expect(await chats()).toMatchObject([{ judging: "manage", permissionMode: "read-only", unattended: true }]);
    await seed(58, "manage");
    expect(await decide("sixtieth")).toBe("[[next]]Go on.[[/next]]");
    expect(await decide("one more")).toBe("limit");
    expect(await ask()).toBeUndefined();
    expect(await chats()).toHaveLength(61);
  });
});
