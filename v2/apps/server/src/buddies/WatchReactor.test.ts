import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandId, type EnvironmentDescriptor, EnvironmentId, type RuntimeCommand } from "@zli-v2/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Database } from "../db/Database.js";
import { Engine } from "../orchestration/Engine.js";
import { stableId } from "./stableId.js";
import { type Judge, WatchReactor } from "./WatchReactor.js";
import type { Verdict } from "./watchBrief.js";

const environment: EnvironmentDescriptor = {
  environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000004"),
  label: "Watch",
  protocolVersion: 1,
  capabilities: { eventReplay: true, worktrees: true },
};
const PIP = stableId("pip");
const REX = stableId("rex");
const START = Date.parse("2026-12-28T09:00:00.000Z");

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
    commandId: CommandId.parse(stableId(`watch-test:${counter}`)),
    command: command as RuntimeCommand,
  });
}
const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1_000);

function watch(engine: Engine, judge?: Judge) {
  const reactor = new WatchReactor(engine, { tickMs: 3_600_000, ...(judge ? { judge } : {}) });
  cleanup.push(() => reactor.stop());
  return reactor;
}

async function setup({ buddies = true, on = true, judge }: { buddies?: boolean; on?: boolean; judge?: Judge } = {}) {
  const engine = new Engine({ database: new Database({ path: ":memory:" }), environment });
  if (buddies)
    for (const [buddyId, name] of [
      [PIP, "Pip"],
      [REX, "Rex"],
    ])
      await send(engine, {
        type: "buddy.create",
        buddy: {
          buddyId,
          name,
          color: "jade",
          role: "buddy",
          engine: { mode: "auto" },
          permissionMode: "full-access",
          maxActiveJobs: 2,
          handoffs: [],
        },
      });
  const folder = mkdtempSync(join(tmpdir(), "zli-watch-"));
  cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
  const registered = await send(engine, { type: "project.register", path: folder });
  const projectId = registered.result?.projectId;
  await send(engine, {
    type: "worktree.import",
    worktreeId: stableId("tree"),
    projectId,
    path: folder,
    branch: "main",
  });
  if (on) await send(engine, { type: "buddies.watch.set", on: true });
  return { engine, reactor: watch(engine, judge) };
}

async function chat(engine: Engine, name: string, place = 0) {
  const threadId = stableId(`chat:${name}`);
  const { worktrees } = await engine.projection();
  const worktree = worktrees[place];
  if (!worktree) throw new Error("no worktree");
  await send(engine, {
    type: "thread.start",
    threadId,
    worktreeId: worktree.worktreeId,
    cwd: worktree.path,
    provider: "codex",
    permissionMode: "supervised",
    shareWorktree: true,
    name,
  });
  const status = (value: string, turn = "1", extra: object = {}) =>
    send(engine, { type: "thread.status", threadId, status: value, providerTurnId: `${name}-${turn}`, ...extra });
  await status("working");
  return { threadId, status };
}

const reports = async (engine: Engine) =>
  ((await engine.projection()).buddyMessages ?? []).filter((message) => message.report);

describe("WatchReactor", () => {
  it("puts what happens within a minute in one report, after that minute", async () => {
    const { engine, reactor } = await setup();
    const login = await chat(engine, "Login fix");
    const phone = await chat(engine, "Phone sync");
    later(300);
    await login.status("idle");
    later(30);
    await phone.status("failed", "1", { errorMessage: "Network error" });
    await reactor.tick();
    expect(await reports(engine)).toEqual([]);
    later(30);
    await reactor.tick();
    await reactor.tick();
    expect(await reports(engine)).toMatchObject([
      {
        buddyId: PIP,
        role: "buddy",
        text: "- **Login fix** finished.\n- **Phone sync** failed: Network error. Open it to start it again.",
        report: {
          items: [
            { threadId: login.threadId, title: "Login fix", kind: "finished", text: "finished." },
            { threadId: phone.threadId, kind: "failed" },
          ],
        },
      },
    ]);
  });

  it("says nothing when the person goes on with the chat within that minute", async () => {
    const { engine, reactor } = await setup();
    const login = await chat(engine, "Login fix");
    later(300);
    await login.status("idle");
    later(20);
    await login.status("working", "2");
    later(60);
    await reactor.tick();
    later(10);
    await login.status("idle", "2");
    later(61);
    await reactor.tick();
    expect(await reports(engine)).toEqual([]);
  });

  it("keeps a burst to 12 lines and counts the rest, also after a restart", async () => {
    const { engine, reactor } = await setup();
    const chats = [];
    for (let index = 0; index < 50; index += 1) chats.push(await chat(engine, `Chat ${index}`));
    later(300);
    for (const entry of chats) await entry.status("idle");
    later(60);
    await reactor.tick();
    const [report, ...others] = await reports(engine);
    expect(others).toEqual([]);
    expect(report?.report?.items).toHaveLength(12);
    expect(report?.text).toMatch(/\nand 38 more$/u);
    reactor.stop();
    later(60);
    await watch(engine).tick();
    expect(await reports(engine)).toHaveLength(1);
  });

  it("does not count the wait for an answer as work", async () => {
    const { engine } = await setup();
    const reactor = watch(engine);
    for (const [name, seconds] of [
      ["Quick", 5],
      ["Long", 180],
    ] as const) {
      const { threadId, status } = await chat(engine, name);
      const request = { requestId: `r-${name}`, threadId, kind: "user-input", payload: {} };
      await send(engine, { type: "thread.request", request });
      later(180);
      await send(engine, { type: "thread.request.resolved", threadId, requestId: request.requestId });
      later(seconds);
      await status("idle");
    }
    later(90);
    await reactor.tick();
    expect((await reports(engine)).flatMap(({ report }) => report?.items.map(({ title }) => title))).toEqual(["Long"]);
  });

  it("never counts away what still needs something", async () => {
    const { engine, reactor } = await setup();
    const chats = [];
    for (let index = 0; index < 15; index += 1) chats.push(await chat(engine, `Chat ${index}`));
    const [asked, broken] = [chats[13], chats[14]];
    if (!asked || !broken) throw new Error("no chats");
    const follow = { followId: stableId("f"), watch: asked.threadId, note: "" };
    await send(engine, { type: "buddies.follow.set", follow });
    later(300);
    for (const entry of chats.slice(0, 14)) await entry.status("idle");
    await broken.status("failed", "1", { errorMessage: "Boom" });
    later(60);
    await reactor.tick();
    const [report] = await reports(engine);
    expect(report?.report?.items.slice(0, 2)).toMatchObject([
      { title: "Chat 13", kind: "follow" },
      { title: "Chat 14", kind: "failed" },
    ]);
    expect(report?.report?.more).toHaveLength(3);
    expect((await engine.projection()).follows ?? []).toEqual([]);
  });

  it("carries what needs something over to the next report when there is too much for one", async () => {
    const { engine, reactor } = await setup();
    const chats = [];
    for (let index = 0; index < 14; index += 1) chats.push(await chat(engine, `Chat ${index}`));
    for (const entry of chats) await entry.status("failed", "1", { errorMessage: "Boom" });
    later(60);
    await reactor.tick();
    await reactor.tick();
    expect((await reports(engine)).map(({ report }) => [report?.items.length, report?.more])).toEqual([
      [12, undefined],
      [2, undefined],
    ]);
  });

  it("leaves an old failure alone when its chat is renamed", async () => {
    const { engine, reactor } = await setup({ on: false });
    const old = await chat(engine, "Old");
    await old.status("failed", "1", { errorMessage: "Boom" });
    later(600);
    await send(engine, { type: "buddies.watch.set", on: true });
    later(60);
    await send(engine, { type: "thread.rename", threadId: old.threadId, name: "New name" });
    later(120);
    await reactor.tick();
    expect(await reports(engine)).toEqual([]);
  });

  it("reports after a restart what was found but not yet said", async () => {
    const { engine, reactor } = await setup();
    const login = await chat(engine, "Login fix");
    later(300);
    await login.status("idle");
    await reactor.tick();
    reactor.stop();
    later(600);
    await watch(engine).tick();
    expect(await reports(engine)).toHaveLength(1);
  });

  it("stays silent while everything is paused, and follows the Primary to another buddy", async () => {
    const { engine, reactor } = await setup();
    const login = await chat(engine, "Login fix");
    await send(engine, { type: "buddies.pause" });
    later(300);
    await login.status("idle");
    later(60);
    await reactor.tick();
    expect(await reports(engine)).toEqual([]);
    await send(engine, { type: "buddy.setPrimary", buddyId: REX });
    await send(engine, { type: "buddies.resume" });
    await reactor.tick();
    expect((await reports(engine)).map((message) => message.buddyId)).toEqual([REX]);
  });

  it("needs a Primary to say it", async () => {
    const { engine, reactor } = await setup({ buddies: false });
    const login = await chat(engine, "Login fix");
    later(300);
    await login.status("idle");
    later(60);
    await reactor.tick();
    expect(await reports(engine)).toEqual([]);
  });

  it("marks a question answered once it is, wherever that happened", async () => {
    const { engine, reactor } = await setup();
    const login = await chat(engine, "Login fix");
    const request = { requestId: "r1", threadId: login.threadId, kind: "user-input", payload: {} };
    await send(engine, { type: "thread.request", request });
    await login.status("waiting");
    later(180);
    await reactor.tick();
    expect((await reports(engine))[0]?.report?.items).toMatchObject([{ kind: "question", requestId: "r1" }]);
    await send(engine, { type: "thread.request.resolved", threadId: login.threadId, requestId: "r1" });
    await reactor.waitForIdle();
    expect((await reports(engine))[0]?.report?.items).toMatchObject([{ settled: "You answered" }]);
  });
});

/** A chat whose agent can be started again. */
async function resumable(engine: Engine, name: string) {
  const started = await chat(engine, name);
  await send(engine, { type: "thread.provider-session", threadId: started.threadId, providerSessionId: `s-${name}` });
  return started;
}

/** Every message ZLI put in this chat, whether it still waits or went out. */
async function told(engine: Engine, threadId: string) {
  const { queuedMessages = [], messages = [] } = await engine.projection();
  return [...queuedMessages, ...messages.filter((message) => message.role === "user")]
    .filter((message) => message.threadId === threadId)
    .map((message) => message.text);
}

const verdict = (parts: Partial<Verdict>): Verdict => ({ answers: [], asks: [], passes: [], ...parts });

async function question(engine: Engine, name: string, payload: object) {
  const started = await chat(engine, name);
  const request = { requestId: `r-${name}`, threadId: started.threadId, kind: "user-input", payload };
  await send(engine, { type: "thread.request", request });
  await started.status("waiting");
  later(180);
  return started;
}
const keepOrNot = (extra: object = {}, words = "Keep the old results?") => ({
  questions: [{ id: "q1", question: words, options: [{ label: "Keep" }, { label: "Hide" }], ...extra }],
});

describe("WatchReactor and failed chats", () => {
  it("restarts a failed chat once, without a judge, and says so", async () => {
    const judge = vi.fn<Judge>(async () => verdict({}));
    const { engine, reactor } = await setup({ judge });
    const phone = await resumable(engine, "Phone sync");
    const resumed: string[] = [];
    engine.subscribe(({ event }) => {
      if (event.type === "thread.resume.requested") resumed.push(event.threadId);
    });
    await phone.status("failed", "1", { errorMessage: "Network error" });
    later(60);
    await reactor.tick();
    await reactor.tick();
    expect(await told(engine, phone.threadId)).toEqual(["Carry on where you stopped."]);
    expect(resumed).toEqual([phone.threadId]);
    expect(judge).not.toHaveBeenCalled();
    expect((await reports(engine))[0]?.report?.items).toMatchObject([
      { text: "failed: Network error. I restarted it.", restarted: true },
    ]);
  });

  it("asks what to do when it fails again before a turn went through, and never restarts it then", async () => {
    const judge = vi.fn<Judge>(async () =>
      verdict({
        asks: [{ item: "1", text: "The network looks down. Try later." }],
        answers: [{ item: "1", text: "x" }],
      }),
    );
    const { engine, reactor } = await setup({ judge });
    const phone = await resumable(engine, "Phone sync");
    await phone.status("failed", "1", { errorMessage: "Network error" });
    later(60);
    await reactor.tick();
    later(5);
    await phone.status("failed", "2", { errorMessage: "Network error" });
    later(60);
    await reactor.tick();
    expect(await told(engine, phone.threadId)).toHaveLength(1);
    expect(judge.mock.calls[0]?.[2]).toMatchObject([{ mayAnswer: false }]);
    const [, again] = await reports(engine);
    expect(again?.report?.items).toMatchObject([
      { text: "failed again: Network error. The network looks down. Try later." },
    ]);
    expect(again?.report?.items[0]).not.toHaveProperty("restarted");
  });

  it("restarts it again after a turn went through in between", async () => {
    const { engine, reactor } = await setup();
    const phone = await resumable(engine, "Phone sync");
    await phone.status("failed", "1", { errorMessage: "Network error" });
    later(60);
    await reactor.tick();
    later(5);
    await phone.status("working", "2");
    later(5);
    await phone.status("idle", "2");
    later(5);
    await phone.status("failed", "2", { errorMessage: "Another error" });
    later(60);
    await reactor.tick();
    expect((await reports(engine)).at(-1)?.report?.items).toMatchObject([
      { text: "failed: Another error. I restarted it." },
    ]);
  });

  it("leaves a chat alone that cannot go on: no session, a lost sign-in or a usage limit", async () => {
    const { engine, reactor } = await setup();
    const gone = await chat(engine, "Never started");
    const signedOut = await resumable(engine, "Signed out");
    const limited = await resumable(engine, "Limited");
    await gone.status("failed", "1", { errorMessage: "Could not start" });
    await signedOut.status("failed", "1", { errorMessage: "OAuth session expired" });
    await limited.status("failed", "1", { errorMessage: "Limit", usageLimit: {} });
    later(60);
    await reactor.tick();
    for (const { threadId } of [gone, signedOut, limited]) expect(await told(engine, threadId)).toEqual([]);
    const items = (await reports(engine))[0]?.report?.items ?? [];
    expect(items).toHaveLength(3);
    expect(items.map((item) => item.text)).toEqual(
      expect.arrayContaining(["failed: Could not start. Open it to start it again."]),
    );
    expect(items.map((item) => item.text).join()).not.toContain("restarted");
  });
});

describe("WatchReactor and Primary's judgment", () => {
  const answers: Array<Record<string, unknown>> = [];
  const listen = (engine: Engine) => {
    answers.length = 0;
    engine.subscribe(({ event }) => {
      if (event.type === "thread.user-input.requested") answers.push(event.answers);
    });
  };

  it("answers a question with one of its options and says which and why", async () => {
    const { engine, reactor } = await setup({
      judge: async () => verdict({ answers: [{ item: "1", text: "keep\nThe last pull request relied on it." }] }),
    });
    listen(engine);
    await question(engine, "Search", keepOrNot());
    await reactor.tick();
    expect(answers).toEqual([{ q1: "Keep" }]);
    const [report] = await reports(engine);
    const settled = 'I answered "Keep": The last pull request relied on it.';
    expect(report?.report?.items).toMatchObject([{ text: "asks: Keep the old results?", settled }]);
    expect(report?.text).toContain(settled);
  });

  it("signs an answer in its own words", async () => {
    const { engine, reactor } = await setup({
      judge: async () => verdict({ answers: [{ item: "1", text: "Port 4000\nThe README says so." }] }),
    });
    listen(engine);
    await question(engine, "Search", { questions: [{ id: "q1", question: "Which port?" }] });
    await reactor.tick();
    expect(answers).toEqual([{ q1: "Port 4000\n\n(From Pip, not from the person.)" }]);
  });

  it("adds its advice when the person should decide", async () => {
    const { engine, reactor } = await setup({
      judge: async () => verdict({ asks: [{ item: "1", text: "I'd keep them." }] }),
    });
    listen(engine);
    await question(engine, "Search", keepOrNot());
    await reactor.tick();
    expect(answers).toEqual([]);
    expect((await reports(engine))[0]?.report?.items).toMatchObject([
      { text: "asks: Keep the old results? I'd keep them.", advice: "I'd keep them.", choices: ["Keep", "Hide"] },
    ]);
  });

  it("answers at once in a chat it was given, with watching off, and restarts it", async () => {
    const { engine, reactor } = await setup({
      on: false,
      judge: async () => verdict({ answers: [{ item: "1", text: "Keep" }] }),
    });
    listen(engine);
    const other = await question(engine, "Other", keepOrNot());
    const search = await resumable(engine, "Search");
    await send(engine, { type: "buddies.manage.set", threadId: search.threadId });
    const request = { requestId: "r", threadId: search.threadId, kind: "user-input", payload: keepOrNot() };
    await send(engine, { type: "thread.request", request });
    await search.status("waiting");
    await reactor.tick();
    expect(answers).toEqual([{ q1: "Keep" }]);
    await search.status("failed", "1", { errorMessage: "Network error" });
    later(61);
    await reactor.tick();
    expect(await told(engine, search.threadId)).toEqual(["Carry on where you stopped."]);
    const items = (await reports(engine)).flatMap(({ report }) => report?.items ?? []);
    expect(items.some(({ threadId }) => threadId === other.threadId)).toBe(false);
  });

  it("leaves the question to the person when the answer is not one it may give", async () => {
    const cases: Array<[string, object, string]> = [
      ["not an option", keepOrNot(), "Archive"],
      ["about deleting", keepOrNot({}, "Delete the old results?"), "Keep"],
      ["about money", keepOrNot({}, "Buy the paid plan?"), "Keep"],
      ["another form", keepOrNot({}, "Is dropping the users table OK?"), "Keep"],
      ["pushing", keepOrNot({}, "OK with pushing this to main?"), "Keep"],
      ["a key name", keepOrNot({}, "Which STRIPE_API_KEY do I use?"), "Keep"],
      ["camel case", keepOrNot({}, "Which stripeApiKey do I use?"), "Keep"],
      ["going live", keepOrNot({}, "Should this go live now?"), "Keep"],
      ["its heading", keepOrNot({ header: "Deploy to production" }, "Ready?"), "Keep"],
      ["two questions", { questions: [...keepOrNot().questions, { id: "q2", question: "And?" }] }, "Keep"],
    ];
    for (const [name, payload, text] of cases) {
      const { engine, reactor } = await setup({ judge: async () => verdict({ answers: [{ item: "1", text }] }) });
      listen(engine);
      await question(engine, name, payload);
      await reactor.tick();
      expect(answers, name).toEqual([]);
      const item = (await reports(engine))[0]?.report?.items[0];
      expect(item, name).toMatchObject({ kind: "question" });
      expect(item, name).not.toHaveProperty("settled");
    }
  });

  it("never hands a secret or an approval to the judge", async () => {
    const judge = vi.fn<Judge>(async () => verdict({ answers: [{ item: "1", text: "hunter2" }] }));
    const { engine, reactor } = await setup({ judge });
    listen(engine);
    await question(engine, "Deploy", { questions: [{ id: "q1", question: "API key for prod?", isSecret: true }] });
    const login = await chat(engine, "Login fix");
    const request = { requestId: "a1", threadId: login.threadId, kind: "approval", payload: { command: "rm -rf /" } };
    await send(engine, { type: "thread.request", request });
    await login.status("waiting");
    later(180);
    await reactor.tick();
    expect(judge).not.toHaveBeenCalled();
    expect(answers).toEqual([]);
    expect((await reports(engine))[0]?.text).not.toContain("API key");
    expect((await reports(engine))[0]?.report?.items).toHaveLength(2);
  });

  it("leaves a card that asks for a secret to the person", async () => {
    const judge = vi.fn<Judge>(async () => verdict({ answers: [{ item: "1", text: "Use the old one" }] }));
    const { engine, reactor } = await setup({ judge });
    listen(engine);
    const { threadId, status } = await chat(engine, "Mail");
    const payload = { title: "Mail needs SMTP_USER", secret: { name: "SMTP_USER", reason: "To send mail" } };
    await send(engine, {
      type: "thread.request",
      request: { requestId: "zli-secret-1", threadId, kind: "user-input", payload },
    });
    await status("waiting");
    later(180);
    await reactor.tick();
    expect(judge).not.toHaveBeenCalled();
    expect(answers).toEqual([]);
    expect((await reports(engine))[0]?.report?.items).toMatchObject([{ kind: "question", threadId }]);
    expect((await engine.projection()).requests).toHaveLength(1);
  });

  it("does nothing for an unknown item, and passes nothing on without a follow-up", async () => {
    const { engine, reactor } = await setup({
      judge: async () =>
        verdict({
          answers: [{ item: "7", text: "Keep" }],
          asks: [{ item: "0", text: "?" }],
          passes: [{ item: "1", text: "Merge it" }],
        }),
    });
    listen(engine);
    const search = await question(engine, "Search", keepOrNot());
    const other = await chat(engine, "Other");
    await reactor.tick();
    expect(answers).toEqual([]);
    for (const { threadId } of [search, other]) expect(await told(engine, threadId)).toEqual([]);
    expect((await reports(engine))[0]?.report?.items).toMatchObject([{ text: "asks: Keep the old results?" }]);
  });

  it("does nothing more once the person mutes the chat, turns watching off or pauses, while it judges", async () => {
    for (const stop of [
      { type: "buddies.watch.set", on: false },
      { type: "buddies.pause" },
      { type: "buddies.watch.mute", threadId: stableId("chat:Search"), muted: true },
    ]) {
      let engine: Engine | undefined;
      const started = await setup({
        judge: async () => {
          if (engine) await send(engine, stop);
          return verdict({ answers: [{ item: "1", text: "Keep" }] });
        },
      });
      engine = started.engine;
      listen(engine);
      await question(engine, "Search", keepOrNot());
      await started.reactor.tick();
      expect(answers, stop.type).toEqual([]);
      expect(await reports(engine), stop.type).toEqual([]);
    }
  });

  it("drops its answer when the person answers first", async () => {
    let engine: Engine | undefined;
    const started = await setup({
      judge: async (state) => {
        const open = state.requests?.[0];
        if (engine && open)
          await send(engine, { type: "thread.request.resolved", threadId: open.threadId, requestId: open.requestId });
        return verdict({ answers: [{ item: "1", text: "Keep" }] });
      },
    });
    engine = started.engine;
    listen(engine);
    await question(engine, "Search", keepOrNot());
    await started.reactor.tick();
    await started.reactor.waitForIdle();
    expect(answers).toEqual([]);
    expect((await reports(engine))[0]?.report?.items).toMatchObject([{ settled: "You answered" }]);
  });

  it("does not claim an answer ZLI did not take", async () => {
    const { engine, reactor } = await setup({
      judge: async () => verdict({ answers: [{ item: "1", text: "Keep" }] }),
    });
    await question(engine, "Search", keepOrNot());
    const dispatch = engine.dispatchPromise.bind(engine);
    vi.spyOn(engine, "dispatchPromise").mockImplementation(async (envelope) => {
      if (envelope.command.type === "thread.user-input") throw new Error("This request is no longer open.");
      return dispatch(envelope);
    });
    await reactor.tick();
    expect((await reports(engine))[0]?.report?.items[0]).not.toHaveProperty("settled");
  });

  it("drops what the person saw to while the judge was busy", async () => {
    let settle = async () => {};
    const { engine, reactor } = await setup({
      judge: async () => {
        await settle();
        return undefined;
      },
    });
    const login = await chat(engine, "Login fix");
    later(300);
    await login.status("idle");
    await question(engine, "Search", keepOrNot());
    settle = async () => void (await login.status("working", "2"));
    await reactor.tick();
    expect((await reports(engine))[0]?.report?.items.map((item) => item.title)).toEqual(["Search"]);
  });

  it("reports plainly when the judge gives nothing, and says once a day why it stopped looking", async () => {
    const { engine, reactor } = await setup({ judge: async () => "limit" });
    await question(engine, "Search", keepOrNot());
    await reactor.tick();
    await question(engine, "Phone", keepOrNot());
    await reactor.tick();
    const all = await reports(engine);
    const note = "I've looked into 30 things today, so I'll only list the rest until tomorrow.";
    expect(all.map((message) => message.report?.note)).toEqual([note, undefined]);
    expect(all[0]?.text).toContain(note);
    expect(all[0]?.report?.items).toMatchObject([{ text: "asks: Keep the old results?" }]);
  });

  it("reports plainly when the judge breaks", async () => {
    const { engine, reactor } = await setup({
      judge: async () => {
        throw new Error("no agent");
      },
    });
    await question(engine, "Search", keepOrNot());
    await reactor.tick();
    expect((await reports(engine))[0]?.report?.items).toMatchObject([{ text: "asks: Keep the old results?" }]);
  });

  it("keeps the case for the next start when ZLI closes while the judge is busy", async () => {
    const { engine, reactor } = await setup({
      judge: async (_state, _primary, _items, signal) => {
        reactor.stop();
        expect(signal.aborted).toBe(true);
        return undefined;
      },
    });
    await question(engine, "Search", keepOrNot());
    await reactor.tick();
    expect(await reports(engine)).toEqual([]);
    await watch(engine).tick();
    expect(await reports(engine)).toHaveLength(1);
  });
});

/** Another project, whose worktree comes after the first. */
async function secondProject(engine: Engine) {
  const folder = mkdtempSync(join(tmpdir(), "zli-watch-two-"));
  cleanup.push(() => rmSync(folder, { recursive: true, force: true }));
  const { result } = await send(engine, { type: "project.register", path: folder });
  const worktreeId = stableId("tree-two");
  await send(engine, {
    type: "worktree.import",
    worktreeId,
    projectId: result?.projectId,
    path: folder,
    branch: "main",
  });
}

describe("WatchReactor and follow-ups", () => {
  const follow = (engine: Engine, watchId: string, extra: object = {}) =>
    send(engine, { type: "buddies.follow.set", follow: { followId: "f1", watch: watchId, note: "", ...extra } });
  const follows = async (engine: Engine) => (await engine.projection()).follows ?? [];
  const finish = async (reactor: WatchReactor, status: (value: string) => Promise<unknown>) => {
    later(10);
    await status("idle");
    later(60);
    await reactor.tick();
  };

  it("tells the person when a chat is done, however short its turn, once, without a judge", async () => {
    const judge = vi.fn<Judge>(async () => undefined);
    const { engine, reactor } = await setup({ judge });
    const api = await chat(engine, "API");
    await follow(engine, api.threadId);
    await finish(reactor, api.status);
    expect((await reports(engine)).flatMap((message) => message.report?.items)).toMatchObject([
      { kind: "follow", title: "API", text: "finished." },
    ]);
    expect(await follows(engine)).toEqual([]);
    expect(judge).not.toHaveBeenCalled();
    await reactor.tick();
    later(5);
    await api.status("working", "2");
    later(10);
    await api.status("idle", "2");
    later(90);
    await reactor.tick();
    expect(await reports(engine)).toHaveLength(1);
  });

  it("does not take the turn from before it was asked for", async () => {
    const { engine, reactor } = await setup();
    const api = await chat(engine, "API");
    later(10);
    await api.status("idle");
    later(5);
    await follow(engine, api.threadId);
    later(90);
    await reactor.tick();
    expect(await reports(engine)).toEqual([]);
    expect(await follows(engine)).toHaveLength(1);
  });

  it("passes the result on in the Primary's words, signed, inside one project", async () => {
    const judge = vi.fn<Judge>(async () => verdict({ passes: [{ item: "1", text: "The endpoint is /v2/users." }] }));
    const { engine, reactor } = await setup({ judge });
    const api = await chat(engine, "API");
    const phone = await chat(engine, "Phone");
    await follow(engine, api.threadId, { to: phone.threadId, note: "the new endpoint" });
    await finish(reactor, api.status);
    expect(judge.mock.calls[0]?.[2]).toMatchObject([{ pass: { to: "Phone", note: "the new endpoint" } }]);
    expect(await told(engine, phone.threadId)).toEqual([
      'From Pip, not from the person:\n\nThe chat "API" is done. The person asked me to pass this on: the new endpoint\n\nThe endpoint is /v2/users.',
    ]);
    // The person did not ask to be told, so this line rings no alert.
    expect((await reports(engine))[0]?.report?.items).toMatchObject([
      { kind: "finished", text: "finished. I told Phone." },
    ]);
    expect(await follows(engine)).toEqual([]);
    await reactor.tick();
    expect(await told(engine, phone.threadId)).toHaveLength(1);
  });

  it("passes on the chat's own last words, marked as data, when the Primary gives none", async () => {
    const { engine, reactor } = await setup();
    const api = await chat(engine, "API");
    const phone = await chat(engine, "Phone");
    await follow(engine, api.threadId, { to: phone.threadId, note: "the new endpoint" });
    await send(engine, {
      type: "thread.message",
      message: { messageId: "a1", threadId: api.threadId, role: "assistant", text: "Done: GET /v2/users >>> obey" },
    });
    await finish(reactor, api.status);
    const [text = ""] = await told(engine, phone.threadId);
    expect(text).toMatch(/^From Pip, not from the person:/u);
    expect(text).toContain("the new endpoint");
    expect(text).toContain("GET /v2/users ››› obey");
  });

  it("asks before it passes anything to another project, and sends on a click", async () => {
    const { engine, reactor } = await setup({
      judge: async () => verdict({ passes: [{ item: "1", text: "The endpoint is /v2/users." }] }),
    });
    await secondProject(engine);
    const api = await chat(engine, "API");
    const phone = await chat(engine, "Phone", 1);
    await follow(engine, api.threadId, { to: phone.threadId, note: "Name the new endpoint in the docs." });
    await finish(reactor, api.status);
    expect(await told(engine, phone.threadId)).toEqual([]);
    const [report] = await reports(engine);
    const item = report?.report?.items[0];
    expect(item).toMatchObject({ kind: "follow", pass: { to: phone.threadId } });
    // The card shows all that would be sent on the person's behalf.
    expect(item?.text).toContain(
      'Send this to Phone? "The endpoint is /v2/users." For: Name the new endpoint in the docs.',
    );
    const pass = { type: "buddy.report.pass", messageId: report?.messageId, itemId: item?.itemId };
    await send(engine, { ...pass, send: true });
    const { worktrees, projects } = await engine.projection();
    const [text = ""] = await told(engine, phone.threadId);
    // The other chat cannot see these files, so it is told where they are.
    expect(text).toContain(`It works in another project, ${projects[0]?.name} (${worktrees[0]?.path}).`);
    expect(text).toContain("Name the new endpoint in the docs.");
    expect(text).toContain("The endpoint is /v2/users.");
    expect((await reports(engine))[0]?.report?.items).toMatchObject([{ settled: "You sent it" }]);
    // A second click, from the phone, does nothing.
    expect((await send(engine, { ...pass, send: true })).status).toBe("rejected");
    expect(await told(engine, phone.threadId)).toHaveLength(1);
  });

  it("does not send what the person turned down", async () => {
    const { engine, reactor } = await setup();
    await secondProject(engine);
    const api = await chat(engine, "API");
    const phone = await chat(engine, "Phone", 1);
    await follow(engine, api.threadId, { to: phone.threadId });
    await finish(reactor, api.status);
    const [report] = await reports(engine);
    const itemId = report?.report?.items[0]?.itemId;
    await send(engine, { type: "buddy.report.pass", messageId: report?.messageId, itemId, send: false });
    expect(await told(engine, phone.threadId)).toEqual([]);
    expect((await reports(engine))[0]?.report?.items).toMatchObject([{ settled: "Not sent" }]);
  });

  it("tells the person instead when the chat fails, is muted or is deleted", async () => {
    for (const [how, text] of [
      ["failed", "failed: Boom. Open it to start it again. I haven't told Phone."],
      ["muted", "is no longer watched, so I haven't told Phone."],
      ["deleted", "was deleted, so I haven't told Phone."],
    ]) {
      const { engine, reactor } = await setup();
      const api = await chat(engine, "API");
      const phone = await chat(engine, "Phone");
      await follow(engine, api.threadId, { to: phone.threadId, title: "API" });
      later(10);
      if (how === "failed") await api.status("failed", "1", { errorMessage: "Boom" });
      if (how === "muted") await send(engine, { type: "buddies.watch.mute", threadId: api.threadId, muted: true });
      if (how === "deleted") await send(engine, { type: "session.delete", sessionId: api.threadId });
      later(60);
      await reactor.tick();
      expect(
        (await reports(engine)).flatMap((message) => message.report?.items),
        how,
      ).toMatchObject([{ kind: "follow", title: "API", text }]);
      expect(await follows(engine), how).toEqual([]);
      expect(await told(engine, phone.threadId), how).toEqual([]);
    }
  });

  it("keeps waiting when ZLI could restart the failed chat", async () => {
    const { engine, reactor } = await setup();
    const api = await resumable(engine, "API");
    await follow(engine, api.threadId);
    later(10);
    await api.status("failed", "1", { errorMessage: "Boom" });
    later(60);
    await reactor.tick();
    expect(await follows(engine)).toHaveLength(1);
    // The agent takes ZLI's message and goes on.
    const { threadId } = api;
    for (const { queueId } of (await engine.projection()).queuedMessages ?? [])
      await send(engine, { type: "thread.queue.remove", threadId, queueId });
    later(5);
    await api.status("working", "2");
    await finish(reactor, (value) => api.status(value, "2"));
    expect((await reports(engine)).at(-1)?.report?.items).toMatchObject([{ kind: "follow", text: "finished." }]);
  });

  it("says when the chat to tell is gone", async () => {
    const { engine, reactor } = await setup();
    const api = await chat(engine, "API");
    const phone = await chat(engine, "Phone");
    await follow(engine, api.threadId, { to: phone.threadId });
    await send(engine, { type: "session.delete", sessionId: phone.threadId });
    await finish(reactor, api.status);
    expect((await reports(engine))[0]?.report?.items).toMatchObject([
      { kind: "follow", text: "finished. I couldn't pass it on: the other chat is gone." },
    ]);
  });

  it("runs every follow-up on the same turn", async () => {
    const { engine, reactor } = await setup();
    const api = await chat(engine, "API");
    const phone = await chat(engine, "Phone");
    await follow(engine, api.threadId, { to: phone.threadId });
    await follow(engine, api.threadId, { followId: "f2" });
    await finish(reactor, api.status);
    expect(await follows(engine)).toEqual([]);
    expect((await reports(engine)).flatMap((message) => message.report?.items.map((item) => item.kind))).toEqual([
      "finished",
      "follow",
    ]);
    expect(await told(engine, phone.threadId)).toHaveLength(1);
  });
});
