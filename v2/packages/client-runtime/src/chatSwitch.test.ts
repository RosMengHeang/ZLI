import type { ChatSwitch, RuntimeProjection, ThreadProjection, ThreadQueuedMessage } from "@zli-v2/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ChatSwitches,
  type ChatSwitchHost,
  ChatSwitchRunner,
  CONTINUE_TEXT,
  heldText,
  latestThread,
  SETTLE_MS,
} from "./chatSwitch.js";

const worktreeId = "w1";
const thread = (over: Partial<Record<keyof ThreadProjection, unknown>> = {}) =>
  ({
    threadId: "old",
    worktreeId,
    provider: "claude-code",
    status: "working",
    capabilities: {},
    permissionMode: "read-only",
    sessionId: "s1",
    ...over,
  }) as unknown as ThreadProjection;
const queued = (queueId: string, over: Partial<ThreadQueuedMessage> = {}) =>
  ({ queueId, threadId: "old", text: queueId, ...over }) as ThreadQueuedMessage;

type Command = Record<string, unknown> & { type: string };

/** A runtime that stops and starts threads the way the server reports them. */
function runtime(over: Partial<RuntimeProjection> = {}, starts: "idle" | "failed" | "refused" = "idle") {
  let projection = {
    projects: [],
    terminals: [],
    worktrees: [{ worktreeId, projectId: "p1", path: "/repo", branch: "main", status: "ready" }],
    threads: [thread()],
    providers: [
      { provider: "claude-code", displayName: "Claude Code", status: "found", path: "claude" },
      { provider: "codex", displayName: "Codex", status: "found", path: "codex" },
    ],
    messages: [{ messageId: "m1", threadId: "old", role: "user", text: "Fix login" }],
    ...over,
  } as unknown as RuntimeProjection;
  const listeners = new Set<() => void>();
  const sent: Command[] = [];
  const change = (next: Partial<RuntimeProjection>) => {
    projection = { ...projection, ...next };
    for (const listener of [...listeners]) listener();
  };
  const setThread = (threadId: string, next: Partial<Record<keyof ThreadProjection, unknown>>) =>
    change({
      threads: projection.threads.map((entry) =>
        entry.threadId === threadId ? ({ ...entry, ...next } as ThreadProjection) : entry,
      ),
    });
  let id = 0;
  const host = {
    projection: () => projection,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    newId: () => {
      id += 1;
      return `id${id}`;
    },
    send: async (command: Command) => {
      sent.push(command);
      if (command.type === "thread.stop") setThread("old", { status: "stopped" });
      if (command.type === "thread.queue.remove")
        change({ queuedMessages: projection.queuedMessages?.filter((entry) => entry.queueId !== command.queueId) });
      if (command.type === "thread.start") {
        if (starts === "refused") return "No room for another agent.";
        const { type: _type, ...started } = command;
        change({ threads: [...projection.threads, thread({ ...started, status: "starting" })] });
        setTimeout(
          () =>
            setThread(String(command.threadId), {
              status: starts,
              ...(starts === "failed" ? { errorMessage: "Boom" } : {}),
            }),
          10,
        );
      }
      return undefined;
    },
    context: async (threadId: string) => `Handoff of ${threadId}`,
    readFile: vi.fn(
      async (_threadId: string, file: { path: string }): Promise<string | undefined> => `bytes:${file.path}`,
    ),
    onSwitched: vi.fn(),
    onFailed: vi.fn(),
  } satisfies ChatSwitchHost;
  return { host, sent, change, setThread, types: () => sent.map((command) => command.type) };
}

const change = (over: Partial<ChatSwitch> = {}): ChatSwitch => ({
  threadId: "old",
  provider: "codex",
  label: "Codex",
  ...over,
});

let stop: (() => void) | undefined;
function run(fake: ReturnType<typeof runtime>, switches = new ChatSwitches()) {
  stop = new ChatSwitchRunner(switches, fake.host).start();
  return switches;
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  stop?.();
  vi.useRealTimers();
});
const settle = () => vi.advanceTimersByTimeAsync(SETTLE_MS + 100);

describe("ChatSwitchRunner", () => {
  it("waits for the reply, then moves the chat and sends nothing on its own", async () => {
    const fake = runtime();
    const switches = run(fake);
    switches.set(change({ model: "gpt-5", reasoningEffort: "high" }));
    await settle();
    expect(fake.sent).toEqual([]);
    fake.setThread("old", { status: "idle" });
    await settle();
    expect(fake.types()).toEqual(["thread.stop", "thread.start"]);
    expect(fake.sent[1]).toMatchObject({
      provider: "codex",
      model: "gpt-5",
      continues: "old",
      sessionId: "s1",
      permissionMode: "read-only",
    });
    expect(switches.get("old")).toBeUndefined();
    expect(switches.levelFor("id1")).toBe("high");
    expect(fake.host.onSwitched).toHaveBeenCalledOnce();
  });

  it("leaves a chat that moves to another machine with its agent, and keeps the held messages", async () => {
    const move = { moveId: "m", state: "waiting", machineId: "b", machineLabel: "Studio" };
    const fake = runtime();
    const switches = run(fake);
    switches.set(change({ held: [{ text: "Then add tests" }] }));
    fake.setThread("old", { status: "idle", move });
    await settle();
    expect(fake.sent).toEqual([]);
    expect(switches.get("old")).toMatchObject({
      failed: "This chat is moving to Studio.",
      held: [{ text: "Then add tests" }],
    });
    // The move was called off, so trying again works.
    fake.setThread("old", { move: undefined });
    switches.retry("old");
    await settle();
    expect(fake.types()).toEqual(["thread.stop", "thread.start", "thread.queue"]);

    const departed = runtime({ threads: [thread({ status: "stopped", move: { ...move, state: "departed" } })] });
    stop?.();
    const gone = run(departed);
    gone.set(change());
    await settle();
    expect(departed.sent).toEqual([]);
    expect(gone.get("old")).toBeUndefined();
  });

  it("keeps the name the person gave the chat, unless another agent took it", async () => {
    const named = runtime({ threads: [thread({ name: "Fix login", status: "idle" })] });
    run(named).set(change());
    await settle();
    expect(named.sent[1]).toMatchObject({ type: "thread.start", name: "Fix login" });
    stop?.();
    const other = thread({ threadId: "other", name: "Fix login", sessionId: "s2" });
    const taken = runtime({ threads: [thread({ name: "Fix login", status: "idle" }), other] });
    run(taken).set(change());
    await settle();
    expect(taken.sent[1]?.type).toBe("thread.start");
    expect(taken.sent[1]?.name).toBeUndefined();
  });

  it("keeps a sub-agent with its parent, and starts another agent on a level it has", async () => {
    const fake = runtime({
      threads: [thread({ status: "idle", startedBy: "parent", permissionMode: "supervised" })],
      providers: [{ provider: "cursor-agent", displayName: "Grok Build", status: "found", path: "grok" }],
    } as unknown as Partial<RuntimeProjection>);
    run(fake).set(change({ provider: "cursor-agent" }));
    await settle();
    expect(fake.sent[1]).toMatchObject({ type: "thread.start", startedBy: "parent", permissionMode: "read-only" });
  });

  it("waits for the agent's own running tasks", async () => {
    const step = { threadId: "old", kind: "tool", title: "Task", subAgent: { name: "Explore" } };
    const tasks = (status: string) => ({ activities: [{ ...step, status }] }) as unknown as Partial<RuntimeProjection>;
    const fake = runtime({ threads: [thread({ status: "idle" })], ...tasks("running") });
    run(fake).set(change());
    await settle();
    expect(fake.sent).toEqual([]);
    fake.change(tasks("completed"));
    await settle();
    expect(fake.types()).toEqual(["thread.stop", "thread.start"]);
  });

  it("does not switch in the instant between two queued messages", async () => {
    const fake = runtime({ queuedMessages: [queued("q1")] });
    const switches = run(fake);
    switches.set(change());
    fake.setThread("old", { status: "idle" });
    await settle();
    fake.change({ queuedMessages: [] });
    await vi.advanceTimersByTimeAsync(SETTLE_MS / 2);
    fake.setThread("old", { status: "working" });
    await settle();
    expect(fake.sent).toEqual([]);
  });

  it("stops the reply when asked to switch now and has the new agent carry on", async () => {
    const fake = runtime();
    const switches = run(fake);
    switches.set(change());
    switches.update("old", { now: true });
    await settle();
    expect(fake.types()).toEqual(["thread.stop", "thread.start", "thread.queue"]);
    expect(fake.sent[2]).toMatchObject({ threadId: "id1", text: CONTINUE_TEXT });
    expect(String(fake.sent[2]?.context)).toContain("Handoff of old");
  });

  it("moves queued messages in order, then the held text, with the handoff on the first only", async () => {
    const fake = runtime({ queuedMessages: [queued("one", { context: "room" }), queued("two")] });
    const switches = run(fake);
    switches.set(change());
    const file = { name: "b.png", mimeType: "image/png" as const, dataBase64: "QUJD" };
    switches.hold("old", { text: "three", files: [file] });
    switches.hold("old", { text: "four" });
    switches.update("old", { now: true });
    await settle();
    const messages = fake.sent.filter((command) => command.type === "thread.queue");
    expect(messages.map((command) => command.text)).toEqual(["one", "two", "three", "four"]);
    expect(messages[2]?.attachments).toEqual([file]);
    expect(messages[0]?.context).toBe("room\n\nHandoff of old");
    expect(messages[1]?.context).toBeUndefined();
    expect(fake.types().filter((type) => type === "thread.queue.remove")).toHaveLength(2);
  });

  it("sends the files of a queued message along, and fails without losing it when one is gone", async () => {
    const fake = runtime({
      queuedMessages: [queued("q1", { attachments: [{ name: "a.png", mimeType: "image/png", path: "/a.png" }] })],
    });
    fake.host.readFile.mockResolvedValueOnce(undefined);
    const switches = run(fake);
    switches.set(change({ now: true }));
    await settle();
    expect(fake.types()).toEqual(["thread.stop", "thread.start"]);
    expect(switches.get("old")?.failed).toContain("a.png");
    // The new agent runs already, so it shows the failed switch too, and trying again only sends it the message.
    expect(switches.get("id1")).toBe(switches.get("old"));
    switches.retry("id1");
    await settle();
    expect(fake.types()).toEqual(["thread.stop", "thread.start", "thread.queue", "thread.queue.remove"]);
    expect(fake.sent[2]).toMatchObject({
      text: "q1",
      attachments: [{ name: "a.png", mimeType: "image/png", dataBase64: "bytes:/a.png" }],
    });
    expect(switches.all()).toEqual([]);
  });

  it("checks the new agent before it stops the current one", async () => {
    const fake = runtime();
    const switches = run(fake);
    switches.set(change({ provider: "gemini", now: true }));
    await settle();
    expect(fake.sent).toEqual([]);
    expect(switches.get("old")?.failed).toContain("not installed or signed in");
  });

  it.each(["failed", "refused"] as const)("keeps the unsent text when the start is %s", async (starts) => {
    const fake = runtime({}, starts);
    const switches = run(fake);
    switches.set(change({ held: [{ text: "Then add tests" }], now: true }));
    await settle();
    expect(switches.get("old")).toMatchObject({
      failed: starts === "failed" ? "Boom" : "No room for another agent.",
      held: [{ text: "Then add tests" }],
    });
    // Nothing happens again until the person asks for it.
    const sent = fake.sent.length;
    fake.change({});
    await settle();
    expect(fake.sent).toHaveLength(sent);
    switches.retry("old");
    await settle();
    expect(fake.types().filter((type) => type === "thread.start")).toHaveLength(2);
    expect(fake.host.onFailed).toHaveBeenCalledTimes(starts === "failed" ? 2 : 0);
    expect(latestThread(fake.host.projection().threads, "old")?.threadId).toBe("old");
  });

  it("finishes a switch a restart interrupted instead of starting a second agent", async () => {
    let saved = "";
    const before = new ChatSwitches((json) => {
      saved = json;
    });
    before.set(change({ held: [{ text: "Go on" }], now: true, startedThreadId: "new" }));
    const fake = runtime({
      threads: [thread({ status: "stopped" }), thread({ threadId: "new", continues: "old", status: "idle" })],
    });
    const switches = new ChatSwitches();
    switches.load(saved);
    run(fake, switches);
    await settle();
    expect(fake.types()).toEqual(["thread.queue"]);
    expect(fake.sent[0]).toMatchObject({ threadId: "new", text: "Go on" });
  });

  it("drops the switch when another device moved the chat first, and keeps the text", async () => {
    const fake = runtime();
    const switches = run(fake);
    switches.set(change({ held: [{ text: "Go on" }] }));
    fake.change({
      threads: [thread({ status: "stopped" }), thread({ threadId: "other", continues: "old", status: "idle" })],
    });
    await settle();
    expect(fake.sent).toEqual([]);
    expect(switches.get("other")).toMatchObject({ held: [{ text: "Go on" }], failed: expect.any(String) });
    expect(switches.get("old")).toBeUndefined();
  });

  it("goes on when a cancel comes too late, and takes what is sent meanwhile", async () => {
    const fake = runtime();
    const switches = run(fake);
    switches.set(change({ now: true }));
    await vi.advanceTimersByTimeAsync(1);
    expect(switches.isRunning("old")).toBe(true);
    expect(switches.cancel("old")).toEqual([]);
    expect(switches.act({ action: "cancel", threadId: "old" }).error).toContain("already");
    // The chat shows the new agent's thread by now.
    expect(switches.hold("id1", { text: "Also this" })).toBe(true);
    await settle();
    expect(fake.sent.at(-1)).toMatchObject({ type: "thread.queue", threadId: "id1", text: "Also this" });
    expect(switches.hold("id1", { text: "Later" })).toBe(false);
  });

  it("keeps a failed switch with a chat that moved some other way", async () => {
    const fake = runtime({}, "refused");
    const switches = run(fake);
    switches.set(change({ held: [{ text: "Go on" }], now: true }));
    await settle();
    fake.change({
      threads: [thread({ status: "stopped" }), thread({ threadId: "other", continues: "old", status: "idle" })],
    });
    expect(switches.get("other")?.held).toEqual([{ text: "Go on" }]);
    fake.change({ threads: [] });
    expect(switches.all()).toEqual([]);
  });
});

describe("ChatSwitches", () => {
  it("keeps held text when the pick changes, and gives it back on cancel", () => {
    const switches = new ChatSwitches();
    switches.set(change());
    switches.hold("old", { text: "Go on" });
    switches.set(change({ provider: "gemini" }));
    expect(switches.get("old")).toMatchObject({ provider: "gemini", held: [{ text: "Go on" }] });
    expect(switches.cancel("old")).toEqual([{ text: "Go on" }]);
    expect(switches.get("old")).toBeUndefined();
  });

  it("shows phones no file bytes", () => {
    const switches = new ChatSwitches();
    const files = [{ name: "a.png", mimeType: "image/png" as const, dataBase64: "QUJD" }];
    switches.set(change({ accountId: "work", held: [{ text: "x".repeat(900), files }] }));
    const [summary] = switches.summary();
    expect(summary).toMatchObject({ running: false, accountId: "work", held: [{ files: 1 }] });
    expect(summary?.held[0]?.text.length).toBeLessThanOrEqual(501);
    expect(JSON.stringify(summary)).not.toMatch(/QUJD/u);
  });

  it("says what is held and whether it went out", () => {
    const held = [{ text: "One", files: 2 }, { text: "Two" }];
    expect(heldText(held, false)).toBe("Then sends: One (2 files) · Two");
    expect(heldText(held, true)).toBe("Not sent yet: One (2 files) · Two");
    expect(heldText([], false)).toBeUndefined();
  });

  it("skips saved data it cannot read", () => {
    const switches = new ChatSwitches();
    switches.load("not json");
    switches.load('[null, 1, {"threadId": "old"}]');
    expect(switches.all()).toEqual([]);
  });
});
