import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandId, type EnvironmentDescriptor, EnvironmentId, type RuntimeCommand } from "@zli-v2/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Database } from "../db/Database.js";
import { Engine } from "../orchestration/Engine.js";
import { ManageReactor, type ManageReactorOptions } from "./ManageReactor.js";
import { stableId } from "./stableId.js";
import { WatchReactor } from "./WatchReactor.js";

const environment: EnvironmentDescriptor = {
  environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000006"),
  label: "Manage",
  protocolVersion: 1,
  capabilities: { eventReplay: true, worktrees: true },
};
const PIP = stableId("pip");
const LOGIN = stableId("chat:Login fix");
const START = Date.parse("2026-12-29T09:00:00.000Z");

const cleanup: Array<() => void> = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
});
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
  vi.useRealTimers();
});

let counter = 0;
function send(engine: Engine, command: Record<string, unknown>) {
  counter += 1;
  return engine.dispatchPromise({
    protocolVersion: 1,
    commandId: CommandId.parse(stableId(`manage-test:${counter}`)),
    command: command as RuntimeCommand,
  });
}
const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1_000);

function manage(engine: Engine, options: Partial<ManageReactorOptions> & Pick<ManageReactorOptions, "decide">) {
  const reactor = new ManageReactor(engine, { tickMs: 3_600_000, ...options });
  cleanup.push(() => reactor.stop());
  return reactor;
}

/** One chat, "Login fix", with a session, and a Primary called Pip. */
async function setup(...replies: (string | undefined)[]) {
  const engine = new Engine({ database: new Database({ path: ":memory:" }), environment });
  await send(engine, {
    type: "buddy.create",
    buddy: {
      buddyId: PIP,
      name: "Pip",
      color: "jade",
      role: "buddy",
      engine: { mode: "auto" },
      permissionMode: "full-access",
      maxActiveJobs: 2,
      handoffs: [],
    },
  });
  const folder = mkdtempSync(join(tmpdir(), "zli-manage-"));
  cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
  const registered = await send(engine, { type: "project.register", path: folder });
  const worktreeId = stableId("tree");
  const projectId = registered.result?.projectId;
  await send(engine, { type: "worktree.import", worktreeId, projectId, path: folder, branch: "main" });
  await send(engine, {
    type: "thread.start",
    threadId: LOGIN,
    worktreeId,
    cwd: folder,
    provider: "codex",
    permissionMode: "supervised",
    shareWorktree: true,
    name: "Login fix",
    // The app starts every chat under a session, which its later agents keep.
    sessionId: LOGIN,
  });
  await send(engine, { type: "thread.provider-session", threadId: LOGIN, providerSessionId: "s" });
  // What goes out to the agent is written down as the provider does it.
  cleanup.push(
    engine.subscribe(({ event }) => {
      if (event.type !== "thread.send.requested") return;
      const { threadId, text, queueId } = event;
      const message = { messageId: stableId(`sent:${queueId}`), threadId, role: "user", text, queueId };
      void send(engine, { type: "thread.message", message });
    }),
  );
  const briefs: string[] = [];
  const options = {
    decide: async (_state: unknown, _primary: unknown, ask: { text: string }) => {
      briefs.push(ask.text);
      return replies.length > 1 ? replies.shift() : replies[0];
    },
  };
  return { engine, briefs, options, reactor: manage(engine, options) };
}

const status = (engine: Engine, value: string, turn = "1", extra: object = {}) =>
  send(engine, { type: "thread.status", threadId: LOGIN, status: value, providerTurnId: turn, ...extra });
/** A turn of the chat, with these steps in it. */
async function work(engine: Engine, turn: string, steps: object[] = []) {
  await status(engine, "working", turn);
  for (const [index, step] of steps.entries()) {
    later(1);
    await send(engine, {
      type: "thread.activity",
      activity: { activityId: `${turn}-${index}`, threadId: LOGIN, title: "step", status: "completed", ...step },
    });
  }
  later(1);
  await status(engine, "idle", turn);
}
const EDIT = { kind: "file-edit", files: ["src/login.ts"] };
const TEST = { kind: "command", command: "pnpm test", detail: "12 passed" };

const give = (engine: Engine, goal?: string) =>
  send(engine, { type: "buddies.manage.set", threadId: LOGIN, ...(goal ? { goal } : {}) });
async function told(engine: Engine) {
  const { queuedMessages = [], messages = [] } = await engine.projection();
  return [...messages.filter((message) => message.role === "user"), ...queuedMessages]
    .filter((message) => message.threadId === LOGIN)
    .map((message) => message.text);
}
const lines = async (engine: Engine) =>
  ((await engine.projection()).buddyMessages ?? []).flatMap((message) => message.report?.items ?? []);
const texts = async (engine: Engine) => (await lines(engine)).map((item) => item.text);
const managed = async (engine: Engine) => (await engine.projection()).managed ?? [];
const say = (words: string) => `From Pip, not from the person:\n\n${words}`;

describe("ManageReactor", () => {
  it("says it has the chat, with a way to take it back, and decides at once when it is idle", async () => {
    const { engine, reactor, briefs } = await setup("[[next]]Add a test for expired tokens.[[/next]]");
    await work(engine, "1");
    await give(engine, "Get it ready for review");
    await reactor.tick();
    expect(await lines(engine)).toMatchObject([
      {
        title: "Login fix",
        given: true,
        text: "is with me now. I'll run it until this is done: Get it ready for review",
      },
    ]);
    expect(briefs[0]).toContain("Get it ready for review");
    expect(await told(engine)).toEqual([say("Add a test for expired tokens.")]);
    expect(await managed(engine)).toMatchObject([{ step: "turn:1" }]);
    await reactor.tick();
    expect(briefs).toHaveLength(1);
    expect(await lines(engine)).toHaveLength(1);
  });

  it("waits for the turn to end, for an open question and for what the person queued", async () => {
    const { engine, reactor, briefs } = await setup("[[next]]Go on.[[/next]]");
    await status(engine, "working");
    await give(engine);
    await reactor.tick();
    const request = { requestId: "r", threadId: LOGIN, kind: "user-input", payload: {} };
    await send(engine, { type: "thread.request", request });
    await status(engine, "waiting");
    await reactor.tick();
    expect(briefs).toEqual([]);
    await send(engine, { type: "thread.request.resolved", threadId: LOGIN, requestId: "r" });
    await status(engine, "idle");
    await reactor.tick();
    expect(briefs).toHaveLength(1);
  });

  it("sends a message once, also when ZLI closed before it noted the step", async () => {
    const { engine, options } = await setup("[[next]]Go on.[[/next]]");
    await work(engine, "1");
    await give(engine);
    const dispatch = engine.dispatchPromise.bind(engine);
    const spy = vi.spyOn(engine, "dispatchPromise").mockImplementation((request) => {
      if (request.command.type === "buddies.manage.step") return Promise.reject(new Error("closed"));
      return dispatch(request);
    });
    const first = manage(engine, options);
    await first.tick();
    first.stop();
    spy.mockRestore();
    expect(await managed(engine)).not.toMatchObject([{ step: "turn:1" }]);
    await manage(engine, options).tick();
    expect(await told(engine)).toEqual([say("Go on.")]);
  });

  it("is done when a check passed after the last edit, says so with the proof and lets go", async () => {
    const { engine, reactor } = await setup("[[done]]Login works for expired tokens.[[/done]]");
    await work(engine, "1", [EDIT, TEST]);
    await give(engine);
    await reactor.tick();
    expect((await texts(engine)).at(-1)).toBe(
      "is done. Login works for expired tokens. pnpm test passed, 1 file changed.",
    );
    expect((await lines(engine)).at(-1)?.kind).toBe("follow");
    expect(await managed(engine)).toEqual([]);
    expect(await told(engine)).toEqual([]);
  });

  it("asks for a check once when none ran, then leaves it to the person as not checked", async () => {
    const { engine, reactor } = await setup("[[done]]Login works.[[/done]]");
    await work(engine, "1", [EDIT]);
    await give(engine);
    await reactor.tick();
    expect(await told(engine)).toEqual([say("Run the tests or checks for this change and show the result.")]);
    await work(engine, "2");
    await reactor.tick();
    expect(await told(engine)).toHaveLength(1);
    expect((await texts(engine)).at(-1)).toBe(
      "says it is finished, but no check ran since its last edit. Login works.",
    );
    expect(await managed(engine)).toMatchObject([{ step: "turn:2", waiting: expect.stringContaining("no check ran") }]);
  });

  it("never calls it done while the last check failed", async () => {
    const { engine, reactor } = await setup("[[done]]Login works.[[/done]]");
    const failed = { ...TEST, status: "failed", detail: "2 failed" };
    await work(engine, "1", [EDIT, failed]);
    await give(engine);
    await reactor.tick();
    expect(await told(engine)).toEqual([say("The last check failed: pnpm test. Fix that and run it again.")]);
    await work(engine, "2", [EDIT, failed]);
    await reactor.tick();
    expect((await texts(engine)).at(-1)).toBe(
      "says it is finished, but its last check failed: pnpm test. Login works.",
    );
    expect(await managed(engine)).toHaveLength(1);
  });

  it("holds a big step for the person, and goes on once they send it", async () => {
    const { engine, reactor, briefs } = await setup(
      "[[next]]Push the branch.[[/next]]",
      "[[ask]]Anything else?[[/ask]]",
    );
    await work(engine, "1");
    await give(engine);
    await reactor.tick();
    expect(await told(engine)).toEqual([]);
    const item = (await lines(engine)).at(-1);
    expect(item).toMatchObject({
      text: "needs your yes before I send it a message.",
      pass: { to: LOGIN, text: say("Push the branch.") },
    });
    const { buddyMessages = [] } = await engine.projection();
    const messageId = buddyMessages.at(-1)?.messageId;
    await send(engine, { type: "buddy.report.pass", messageId, itemId: item?.itemId, send: true });
    expect(await told(engine)).toEqual([say("Push the branch.")]);
    await work(engine, "2");
    await reactor.tick();
    expect(briefs).toHaveLength(2);
    expect((await texts(engine)).at(-1)).toBe("needs you: Anything else?");
  });

  it("leaves the chat with the person when they do not send the message, and says how it goes on", async () => {
    const { engine, reactor } = await setup("[[next]]Push the branch.[[/next]]");
    await work(engine, "1");
    await give(engine);
    await reactor.tick();
    const { buddyMessages = [] } = await engine.projection();
    const last = buddyMessages.at(-1);
    const itemId = last?.report?.items[0]?.itemId;
    await send(engine, { type: "buddy.report.pass", messageId: last?.messageId, itemId, send: false });
    expect(await managed(engine)).toMatchObject([
      { step: "turn:1", waiting: "You didn't send its next step. Write in the chat to go on, or take it back." },
    ]);
    expect(await told(engine)).toEqual([]);
  });

  it("runs a chat the person had stopped before they gave it", async () => {
    const { engine, reactor } = await setup("[[next]]Carry on with the login.[[/next]]");
    await status(engine, "working");
    await send(engine, { type: "thread.stop", threadId: LOGIN });
    await status(engine, "stopped");
    later(5);
    await give(engine, "Finish it");
    await reactor.tick();
    expect(await told(engine)).toEqual([say("Carry on with the login.")]);
  });

  it("brings the conversation along when the chat moved to another model, and reads each move once", async () => {
    const { engine, reactor, briefs } = await setup("[[ask]]Which port?[[/ask]]", "[[next]]Use port 80.[[/next]]");
    const first = { messageId: stableId("first"), threadId: LOGIN, role: "user", text: "Fix the login on port 8080" };
    await send(engine, { type: "thread.message", message: first });
    await work(engine, "1");
    await give(engine);
    const { threads } = await engine.projection();
    const { worktreeId } = threads[0] as { worktreeId: string };
    const move = async (from: string, name: string) => {
      later(5);
      const threadId = stableId(name);
      const start = { type: "thread.start", threadId, worktreeId, cwd: tmpdir(), provider: "claude-code" };
      await send(engine, {
        ...start,
        permissionMode: "supervised",
        shareWorktree: true,
        sessionId: LOGIN,
        continues: from,
      });
      await send(engine, { type: "thread.provider-session", threadId, providerSessionId: name });
      await send(engine, { type: "thread.status", threadId, status: "idle" });
      return threadId;
    };
    const second = await move(LOGIN, "second");
    await reactor.tick();
    await reactor.tick();
    expect(briefs).toHaveLength(1);
    const third = await move(second, "third");
    const seen: { threadId?: string; context?: string | undefined }[] = [];
    cleanup.push(
      engine.subscribe(({ event }) => {
        if (event.type === "thread.send.requested") seen.push(event);
      }),
    );
    await reactor.tick();
    await reactor.tick();
    expect(briefs).toHaveLength(2);
    expect(seen).toMatchObject([{ threadId: third, context: expect.stringContaining("Fix the login on port 8080") }]);
  });

  it("does not read a step again and again when it cannot be noted", async () => {
    const { engine, reactor, briefs } = await setup("[[ask]]Which port?[[/ask]]");
    await work(engine, "1");
    await give(engine);
    const dispatch = engine.dispatchPromise.bind(engine);
    vi.spyOn(engine, "dispatchPromise").mockImplementation((request) =>
      request.command.type === "buddies.manage.step" ? Promise.reject(new Error("no")) : dispatch(request),
    );
    await reactor.tick();
    await reactor.tick();
    expect(briefs).toHaveLength(1);
  });

  it("asks after 8 messages without the person, and starts counting again when they write", async () => {
    let step = 0;
    const decide = async () => {
      step += 1;
      return `[[next]]Write test ${step}.[[/next]]`;
    };
    const { engine, options } = await setup();
    const reactor = manage(engine, { ...options, decide });
    await give(engine);
    for (let turn = 1; turn <= 9; turn += 1) {
      await work(engine, `${turn}`);
      await reactor.tick();
    }
    expect(await told(engine)).toHaveLength(8);
    expect((await texts(engine)).at(-1)).toMatch(/^has had 8 messages from me without you\./u);
    await send(engine, { type: "thread.queue", threadId: LOGIN, queueId: "mine", text: "Go on" });
    await work(engine, "10");
    await reactor.tick();
    expect((await told(engine)).at(-1)).toBe(say("Write test 9."));
  });

  it("asks when it would say the same again", async () => {
    const { engine, reactor } = await setup("[[next]]Run the tests.[[/next]]");
    await work(engine, "1");
    await give(engine);
    await reactor.tick();
    await work(engine, "2");
    await reactor.tick();
    expect(await told(engine)).toHaveLength(1);
    expect((await texts(engine)).at(-1)).toBe('goes in circles. I would tell it again: "Run the tests."');
  });

  it("drops its decision when the person writes, takes it back, mutes it or pauses meanwhile", async () => {
    const meanwhile = [
      { type: "thread.queue", threadId: LOGIN, queueId: "mine", text: "Stop, use vitest" },
      { type: "buddies.manage.remove", threadId: LOGIN },
      { type: "buddies.manage.set", threadId: LOGIN, goal: "Another goal" },
      { type: "buddies.watch.mute", threadId: LOGIN, muted: true },
      { type: "buddies.pause" },
    ];
    for (const command of meanwhile) {
      const { engine, options } = await setup();
      await work(engine, "1");
      await give(engine);
      later(1);
      const reactor = manage(engine, {
        ...options,
        decide: async () => {
          await send(engine, command);
          return "[[next]]Go on.[[/next]]";
        },
      });
      await reactor.tick();
      expect((await told(engine)).join(), command.type).not.toContain("Go on.");
      expect((await managed(engine))[0]?.step, command.type).toBeUndefined();
      reactor.stop();
    }
  });

  it("asks a second time when nothing usable came, then leaves it to the person", async () => {
    const { engine, reactor, briefs } = await setup(undefined, "I am not sure.");
    await work(engine, "1");
    await give(engine);
    await reactor.tick();
    expect(briefs).toHaveLength(2);
    expect((await texts(engine)).at(-1)).toBe(
      "needs you: I couldn't decide what is next. Write in the chat, or take it back.",
    );
  });

  it("says once a day that it decided often enough, and goes on the next day", async () => {
    const replies = ["limit", "[[next]]Go on.[[/next]]"];
    const { engine, reactor, briefs } = await setup(...replies);
    await work(engine, "1");
    await give(engine);
    await reactor.tick();
    await reactor.tick();
    expect(briefs).toHaveLength(1);
    expect((await texts(engine)).at(-1)).toBe(
      "waits until tomorrow. I've decided 60 steps today, which is my limit for a day.",
    );
    later(24 * 60 * 60);
    await reactor.tick();
    expect(await told(engine)).toEqual([say("Go on.")]);
  });

  it("leaves a chat the person stopped, and one whose agent has to sign in", async () => {
    const { engine, reactor, briefs } = await setup("[[next]]Go on.[[/next]]");
    await give(engine);
    await status(engine, "working");
    await send(engine, { type: "thread.stop", threadId: LOGIN });
    await status(engine, "stopped");
    await reactor.tick();
    expect(briefs).toEqual([]);

    const other = await setup("[[next]]Go on.[[/next]]");
    await status(other.engine, "failed", "1", { errorMessage: "Please run /login" });
    later(1);
    await give(other.engine);
    await other.reactor.tick();
    expect(other.briefs).toEqual([]);
    expect((await texts(other.engine)).at(-1)).toBe("needs you: its agent has to sign in again. Open it to sign in.");
  });

  it("starts a chat that had failed before it was given", async () => {
    const { engine, reactor } = await setup("[[next]]Carry on with the login.[[/next]]");
    await status(engine, "failed", "1", { errorMessage: "Network error" });
    later(1);
    await give(engine);
    await reactor.tick();
    expect(await told(engine)).toEqual([say("Carry on with the login.")]);
  });

  it("waits while a helper of the chat works and while its changes are being saved", async () => {
    const { engine, options, briefs } = await setup("[[next]]Go on.[[/next]]");
    await work(engine, "1");
    await give(engine);
    let saving = true;
    const reactor = manage(engine, { ...options, saving: () => saving });
    await reactor.tick();
    expect(briefs).toEqual([]);
    saving = false;
    const [worktree] = (await engine.projection()).worktrees;
    const helper = stableId("helper");
    await send(engine, {
      type: "thread.start",
      threadId: helper,
      worktreeId: worktree?.worktreeId,
      cwd: worktree?.path,
      provider: "codex",
      permissionMode: "supervised",
      shareWorktree: true,
      startedBy: LOGIN,
    });
    await send(engine, { type: "thread.status", threadId: helper, status: "working", providerTurnId: "h" });
    await reactor.tick();
    expect(briefs).toEqual([]);
    await send(engine, { type: "thread.status", threadId: helper, status: "idle", providerTurnId: "h" });
    await reactor.tick();
    expect(briefs).toHaveLength(1);
  });

  it("lets a finished chat's follow-up run after it is really done, and is not told of it twice", async () => {
    const run = async (withFollow: boolean) => {
      const { engine, reactor } = await setup("[[done]]Login works.[[/done]]");
      await send(engine, { type: "buddies.watch.set", on: true });
      const watch = new WatchReactor(engine, { tickMs: 3_600_000 });
      cleanup.push(() => watch.stop());
      await give(engine);
      const follow = { followId: "f", watch: LOGIN, note: "" };
      if (withFollow) await send(engine, { type: "buddies.follow.set", follow });
      later(1);
      await status(engine, "working");
      later(300);
      await status(engine, "idle");
      later(61);
      await watch.tick();
      expect((await engine.projection()).follows ?? []).toHaveLength(withFollow ? 1 : 0);
      await reactor.tick();
      await watch.tick();
      return engine;
    };
    expect((await texts(await run(false))).filter((text) => /^finished|^is done/u.test(text))).toEqual([
      "is done. Login works.",
    ]);
    expect((await (await run(true)).projection()).follows).toEqual([]);
  });
});
