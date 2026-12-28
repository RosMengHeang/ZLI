import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandId, type EnvironmentDescriptor, EnvironmentId, type RuntimeCommand } from "@zli-v2/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Database } from "../db/Database.js";
import { Engine } from "../orchestration/Engine.js";
import { stableId } from "./stableId.js";
import { WatchReactor } from "./WatchReactor.js";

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

function watch(engine: Engine) {
  const reactor = new WatchReactor(engine, { tickMs: 3_600_000 });
  cleanup.push(() => reactor.stop());
  return reactor;
}

async function setup({ buddies = true, on = true } = {}) {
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
  return { engine, reactor: watch(engine) };
}

async function chat(engine: Engine, name: string) {
  const threadId = stableId(`chat:${name}`);
  const { worktrees } = await engine.projection();
  const worktree = worktrees[0];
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
        text: "- **Login fix** finished.\n- **Phone sync** failed: Network error",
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
