import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BUDDY_HOMES_FOLDER,
  CommandId,
  type EnvironmentDescriptor,
  EnvironmentId,
  type ProviderDiscovery,
  type RuntimeCommand,
  type RuntimeProjection,
} from "@zli-v2/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Database } from "../db/Database.js";
import { Engine } from "../orchestration/Engine.js";
import { BuddyChatReactor } from "./BuddyChatReactor.js";
import type { BuddyHomes } from "./homes.js";
import { Lanes } from "./lanes.js";
import { RecentLookup } from "./recentLookup.js";
import { stableId, TaskReactor } from "./TaskReactor.js";

const environment: EnvironmentDescriptor = {
  environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000004"),
  label: "Lanes",
  protocolVersion: 1,
  capabilities: {},
};
const providers: ProviderDiscovery[] = [
  {
    provider: "claude-code",
    displayName: "Claude Code",
    status: "found",
    path: "claude",
    models: [{ id: "claude-sonnet-5-5", label: "Sonnet" }],
  },
];

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

let counter = 0;
async function setup() {
  const database = new Database({ path: ":memory:" });
  const engine = new Engine({ database, environment });
  const folder = mkdtempSync(join(tmpdir(), "zli-lanes-"));
  cleanup.push(
    () => rmSync(folder, { recursive: true, force: true }),
    () => database.close(),
  );
  const send = (command: unknown) => {
    counter += 1;
    return engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse(stableId(`lanes-test:${counter}`)),
      command: command as RuntimeCommand,
    });
  };
  const projectId = (await send({ type: "project.register", path: folder })).result?.projectId as string;
  for (const [buddyId, name] of [
    ["b1", "Builder"],
    ["b2", "Tester"],
  ])
    await send({
      type: "buddy.create",
      buddy: {
        buddyId,
        name,
        color: "sky",
        role: "buddy",
        engine: { mode: "auto" },
        permissionMode: "full-access",
        maxActiveJobs: 2,
        handoffs: [],
      },
    });
  const queued = (state: RuntimeProjection, buddyId: string) => {
    const threadId = state.buddies?.find((buddy) => buddy.buddyId === buddyId)?.chatThreadId;
    return (state.queuedMessages ?? []).filter((message) => message.threadId === threadId);
  };
  return { engine, projectId, folder, send, queued };
}

/** A folder that never opens for one buddy, as on a disk that hangs. The others get the project's checkout. */
function homesStuckFor(engine: Engine, stuck: string): BuddyHomes {
  return {
    home: async (state: RuntimeProjection, buddy: { buddyId: string }) => {
      if (buddy.buddyId === stuck) return new Promise(() => undefined);
      const worktreeId = stableId(`home:${buddy.buddyId}`);
      const project = state.projects[0];
      await engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(stableId(`import:${buddy.buddyId}`)),
        command: {
          type: "worktree.import",
          worktreeId,
          projectId: project?.projectId,
          path: project?.path,
          branch: "HEAD",
        } as RuntimeCommand,
      });
      await engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(stableId(`home-set:${buddy.buddyId}`)),
        command: { type: "buddy.home", buddyId: buddy.buddyId, worktreeId, path: project?.path } as RuntimeCommand,
      });
      return (await engine.projection()).worktrees.find((worktree) => worktree.worktreeId === worktreeId);
    },
  } as unknown as BuddyHomes;
}

describe("Lanes", () => {
  it("keeps one key's work in order and runs it once more for any number of asks meanwhile", async () => {
    const log: string[] = [];
    const lanes = new Lanes(
      async (key) => {
        log.push(`${key} in`);
        await new Promise((resolve) => setTimeout(resolve, 5));
        log.push(`${key} out`);
        if (key === "bad") throw new Error("failed");
      },
      () => log.push("error"),
    );
    lanes.run("a");
    lanes.run("a");
    lanes.run("a");
    await lanes.idle();
    expect(log).toEqual(["a in", "a out", "a in", "a out"]);
    lanes.run("bad");
    await lanes.idle();
    expect(log.at(-1)).toBe("error");
    expect(lanes.busy).toBe(false);
  });
});

describe("RecentLookup", () => {
  afterEach(() => vi.useRealTimers());

  it("does not wait again for a slow lookup while the last answer is recent, and still renews it", async () => {
    vi.useFakeTimers();
    let answer = "first";
    const lookup = new RecentLookup(
      () => new Promise<string>((resolve) => setTimeout(resolve, 3_000, answer)),
      "nothing",
    );
    const first = lookup.get();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await first).toBe("first");
    answer = "second";
    const kept = lookup.get();
    await vi.advanceTimersByTimeAsync(200);
    expect(await kept).toBe("first");
    await vi.advanceTimersByTimeAsync(3_000);
    const renewed = lookup.get();
    await vi.advanceTimersByTimeAsync(200);
    expect(await renewed).toBe("second");
    // An old answer is not used: this waits for a new one.
    await vi.advanceTimersByTimeAsync(16 * 60_000);
    answer = "third";
    const late = lookup.get();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await late).toBe("third");
  });
});

describe("buddies side by side", () => {
  it("answers one buddy while another's folder never opens", async () => {
    const { engine, send, queued } = await setup();
    const reactor = new BuddyChatReactor(engine, {
      providers: async () => providers,
      homes: homesStuckFor(engine, "b1"),
    });
    cleanup.push(() => reactor.stop());
    await send({ type: "buddy.chat.send", buddyId: "b1", messageId: "m1", text: "hello" });
    await send({ type: "buddy.chat.send", buddyId: "b2", messageId: "m2", text: "hi there" });
    await vi.waitFor(async () => expect(queued(await engine.projection(), "b2")).toHaveLength(1), { timeout: 10_000 });
    expect(queued(await engine.projection(), "b1")).toHaveLength(0);
  });

  it("starts one buddy's job while another's folder never opens", async () => {
    const { engine, projectId, folder, send } = await setup();
    const reactor = new TaskReactor(engine, { providers: async () => providers, homes: homesStuckFor(engine, "b1") });
    cleanup.push(() => reactor.stop());
    const homes = await send({ type: "project.register", path: join(folder, BUDDY_HOMES_FOLDER) });
    const assign = (taskId: string, buddyId: string, where: string | undefined) =>
      send({
        type: "task.assign",
        task: { taskId, buddyId, projectId: where, kind: "job", goal: `Do ${taskId}`, origin: { kind: "chat" } },
      });
    // A web job runs in its buddy's own folder.
    await assign("j1", "b1", homes.result?.projectId);
    await vi.waitFor(async () => expect((await engine.projection()).tasks?.[0]?.status).toBe("preparing"));
    await assign("j2", "b2", projectId);
    await vi.waitFor(
      async () =>
        expect((await engine.projection()).worktrees.map((worktree) => worktree.worktreeId)).toEqual([
          stableId("buddy-worktree:j2"),
        ]),
      { timeout: 10_000 },
    );
  });

  it("sends each message and starts each chat once, however often it looks", async () => {
    const { engine, send, queued } = await setup();
    const reactors = [1, 2].map(
      () => new BuddyChatReactor(engine, { providers: async () => providers, checkEveryMs: 5 }),
    );
    cleanup.push(() => {
      for (const reactor of reactors) reactor.stop();
    });
    await Promise.all(
      ["b1", "b2"].flatMap((buddyId) =>
        [1, 2].map((n) =>
          send({ type: "buddy.chat.send", buddyId, messageId: `${buddyId}-${n}`, text: `question ${n}` }),
        ),
      ),
    );
    const looks = vi.spyOn(engine, "projection");
    await vi.waitFor(() => expect(looks.mock.calls.length).toBeGreaterThan(30), { timeout: 10_000 });
    for (const reactor of reactors) await reactor.waitForIdle();
    const state = await engine.projection();
    expect(await engine.eventsOfTypes(["thread.start.requested"])).toHaveLength(2);
    expect(queued(state, "b1").map((message) => message.text)).toEqual(["question 1", "question 2"]);
    expect(queued(state, "b2").map((message) => message.text)).toEqual(["question 1", "question 2"]);
    expect(await engine.eventsOfTypes(["thread.queued"])).toHaveLength(4);
  });

  it("does not look again for words that are still being written, in any chat", async () => {
    const { engine, send, queued } = await setup();
    const reactor = new BuddyChatReactor(engine, { providers: async () => providers });
    const tasks = new TaskReactor(engine, { providers: async () => providers });
    cleanup.push(
      () => reactor.stop(),
      () => tasks.stop(),
    );
    await send({ type: "buddy.chat.send", buddyId: "b1", messageId: "m1", text: "hello" });
    await reactor.waitForIdle();
    const [message] = queued(await engine.projection(), "b1");
    const threadId = message?.threadId as string;
    await send({ type: "thread.queue.remove", threadId, queueId: message?.queueId });
    await send({ type: "thread.message", message: { messageId: "u1", threadId, role: "user", text: "hello" } });
    await send({ type: "thread.status", threadId, status: "working" });
    await reactor.waitForIdle();
    await tasks.waitForIdle();
    const reads = vi.spyOn(engine, "projection");
    const say = (text: string) =>
      send({ type: "thread.message", message: { messageId: "a1", threadId, role: "assistant", text, turnId: "turn" } });
    for (const word of ["Hi", " there", ". How", " are you?"]) await say(word);
    await reactor.waitForIdle();
    await tasks.waitForIdle();
    expect(reads).not.toHaveBeenCalled();
    reads.mockRestore();
    // A step ends the words before it, so they go out as a line. Later steps do not send that line again.
    const step = (activityId: string, textOffset: number) =>
      send({
        type: "thread.activity",
        activity: { activityId, threadId, turnId: "turn", kind: "command", title: "ls", status: "running", textOffset },
      });
    await step("s1", "Hi there. How are you?".length);
    await say("Looking.");
    await reactor.waitForIdle();
    expect((await engine.projection()).buddyMessages?.at(-1)?.text).toBe("Hi there. How are you?");
    await step("s2", "Hi there. How are you?Looking.".length);
    await reactor.waitForIdle();
    const sends = vi.spyOn(engine, "dispatchPromise");
    await say("Done.");
    await reactor.waitForIdle();
    // The words themselves, and the one new line.
    expect(sends.mock.calls.map(([request]) => request.command.type)).toEqual(["thread.message", "buddy.chat.reply"]);
    await send({ type: "thread.status", threadId, status: "idle" });
    await reactor.waitForIdle();
    expect((await engine.projection()).buddyMessages?.at(-1)?.text).toBe("Done.");
  });
});
