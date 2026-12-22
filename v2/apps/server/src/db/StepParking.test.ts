import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CommandId,
  type EnvironmentDescriptor,
  EnvironmentId,
  type RuntimeProjection,
  type ThreadActivityProjection,
} from "@zli-v2/contracts";
import { describe, expect, it, onTestFinished } from "vitest";

import { Engine, type ProjectEvent } from "../orchestration/Engine.js";
import { projectEvent } from "../orchestration/projector.js";
import { Database } from "./Database.js";
import { ProjectionEntries } from "./ProjectionEntries.js";
import { parkableThreads, StepParking } from "./StepParking.js";

const environment: EnvironmentDescriptor = {
  environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000001"),
  label: "Parking",
  protocolVersion: 1,
  capabilities: { eventReplay: true },
};
const LONG_AGO = "2026-01-01T00:00:00.000Z";
const WORKTREE = "00000000-0000-4000-8000-00000000be02";
const chat = (n: number) => `00000000-0000-4000-8000-c${String(n).padStart(11, "0")}`;

function step(threadId: string, n: number, extra: Partial<ThreadActivityProjection> = {}): ThreadActivityProjection {
  return {
    activityId: `${threadId}:${n}`,
    threadId,
    turnId: "turn",
    kind: "command",
    title: `step ${n}`,
    detail: `output ${n} `.repeat(80),
    status: "completed",
    startedAt: LONG_AGO,
    completedAt: LONG_AGO,
    ...extra,
  } as ThreadActivityProjection;
}

/** Three quiet chats whose steps are interleaved, planted by the first event. */
const seeded: ProjectEvent = (projection, envelope) => {
  const next = projectEvent(projection, envelope);
  if (envelope.sequence !== 1) return next;
  return {
    ...next,
    worktrees: [
      {
        worktreeId: WORKTREE,
        projectId: next.projects[0]?.projectId,
        path: "/tmp/parking",
        branch: "main",
        kind: "checkout",
        status: "ready",
      },
    ] as never,
    threads: [0, 1, 2].map((n) => ({
      threadId: chat(n),
      worktreeId: WORKTREE,
      provider: "claude-code",
      status: "stopped",
      capabilities: {},
      updatedAt: LONG_AGO,
    })) as never,
    messages: [{ messageId: "m", threadId: chat(0), role: "user", text: "hi" }] as never,
    activities: Array.from({ length: 30 }, (_, n) => step(chat(n % 3), n)),
  };
};

let command = 0;
function send(engine: Engine, body: unknown) {
  command += 1;
  return engine.dispatchPromise({
    protocolVersion: 1,
    commandId: CommandId.parse(`70000000-0000-4000-8000-${String(command).padStart(12, "0")}`),
    command: body,
  } as never);
}

function openFile() {
  const directory = mkdtempSync(join(tmpdir(), "zli-parking-"));
  const open: Database[] = [];
  onTestFinished(() => {
    for (const database of open) if (database.raw.isOpen) database.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return () => {
    const database = new Database({ path: join(directory, "runtime.sqlite") });
    open.push(database);
    return { database, engine: new Engine({ database, environment, projectEvent: seeded }) };
  };
}

async function start() {
  const reopen = openFile();
  const opened = reopen();
  await send(opened.engine, { type: "project.register", path: "/tmp/parking" });
  await opened.engine.flushProjection();
  const before = await opened.engine.projection();
  return { ...opened, reopen, before };
}

const parkAll = (engine: Engine) => engine.parkSteps((projection) => parkableThreads(projection, Date.now(), 10));
const stepsOf = (projection: Pick<RuntimeProjection, "activities">, threadId: string) =>
  (projection.activities ?? []).filter((entry) => entry.threadId === threadId);
const whole = async (engine: Engine) => JSON.parse((await engine.projectionJson()).json) as RuntimeProjection;

async function expectSameHistory(engine: Engine, before: RuntimeProjection) {
  const all = await whole(engine);
  expect(all.activities).toHaveLength(before.activities?.length ?? 0);
  expect(all.messages).toEqual(before.messages);
  for (const n of [0, 1, 2]) {
    expect(stepsOf(all, chat(n))).toEqual(stepsOf(before, chat(n)));
    expect((await engine.threadSteps([chat(n)])).activities).toEqual(stepsOf(before, chat(n)));
  }
}

/**
 * Reads the database as versions from before parking do: every entry row, with no look at the parking tables.
 * `change` is what that version adds, saved the way it saves.
 */
function asVersionWithoutParking(database: Database, change?: (projection: RuntimeProjection) => RuntimeProjection) {
  const row = database.raw.prepare("SELECT snapshot_json FROM projection_snapshot").get() as { snapshot_json: string };
  const entries = new ProjectionEntries(database);
  const projection = entries.load(JSON.parse(row.snapshot_json) as RuntimeProjection);
  if (!change) return projection;
  const next = change(projection);
  database.transaction(() => {
    database.execute("UPDATE projection_snapshot SET revision = ?, snapshot_json = ?", [
      next.lastSequence,
      JSON.stringify(entries.save(next)),
    ]);
    const envelope = {
      protocolVersion: 1,
      sequence: next.lastSequence,
      eventId: "00000000-0000-4000-8000-0000000000ee",
      occurredAt: LONG_AGO,
      event: { type: "runtime.ready" },
    };
    database.execute(
      "INSERT INTO events (sequence, event_id, command_id, event_type, event_version, event_json, occurred_at) VALUES (?, ?, NULL, 'runtime.ready', 1, ?, ?)",
      [next.lastSequence, envelope.eventId, JSON.stringify(envelope), LONG_AGO],
    );
  });
  return next;
}

describe("parked tool steps", () => {
  it("leaves quiet chats' steps on disk, across a restart, with the same history to read", async () => {
    const { database, engine, reopen, before } = await start();
    expect(await parkAll(engine)).toBe(30);
    expect((await engine.projection()).activities).toEqual([]);
    await expectSameHistory(engine, before);
    database.close();

    const again = reopen();
    expect((await again.engine.projection()).activities).toEqual([]);
    expect((await again.engine.projectionAndParked()).parkedThreads.sort()).toEqual([chat(0), chat(1), chat(2)]);
    await expectSameHistory(again.engine, before);
  });

  it("brings a chat's steps back, in order, when it takes a new one", async () => {
    const { database, engine, reopen, before } = await start();
    await parkAll(engine);
    await send(engine, { type: "thread.activity", activity: step(chat(1), 100) });
    const expected = [...stepsOf(before, chat(1)).map((entry) => entry.activityId), `${chat(1)}:100`];
    const ids = (projection: RuntimeProjection) => (projection.activities ?? []).map((entry) => entry.activityId);
    expect(ids(await engine.projection())).toEqual(expected);
    // Stopped without a save: the event is replayed onto the parked chat.
    const crashed = reopen();
    expect(ids(await crashed.engine.projection())).toEqual(expected);
    crashed.database.close();
    await engine.flushProjection();
    database.close();

    const again = reopen();
    expect(ids(await again.engine.projection())).toEqual(expected);
    expect((await again.engine.projectionAndParked()).parkedThreads.sort()).toEqual([chat(0), chat(2)]);
    expect(stepsOf(await whole(again.engine), chat(0))).toEqual(stepsOf(before, chat(0)));
  });

  it("parks nothing when the write fails halfway, and loses no step", async () => {
    const { database, engine, reopen, before } = await start();
    // Gone with this connection, so the reopened database can park again.
    database.raw.exec(
      "CREATE TEMP TRIGGER killed BEFORE INSERT ON main.parked_steps WHEN (SELECT COUNT(*) FROM main.parked_steps) = 1 BEGIN SELECT RAISE(ABORT, 'killed'); END",
    );
    await expect(parkAll(engine)).rejects.toThrow("killed");
    expect((await engine.projection()).activities).toHaveLength(30);
    database.close();

    const again = reopen();
    expect((await again.engine.projectionAndParked()).parkedThreads).toEqual([]);
    await expectSameHistory(again.engine, before);
    expect(await parkAll(again.engine)).toBe(30);
    await expectSameHistory(again.engine, before);
  });

  it("shows every step in a version without parking, and what it adds when this version returns", async () => {
    const { database, engine, reopen, before } = await start();
    await parkAll(engine);
    await engine.flushProjection();
    expect(asVersionWithoutParking(database).activities).toEqual(before.activities);
    const full = database.raw.prepare("SELECT projection_json FROM projection_state").get() as {
      projection_json: string;
    };
    const oldest = JSON.parse(full.projection_json) as RuntimeProjection;
    for (const n of [0, 1, 2]) expect(stepsOf(oldest, chat(n))).toEqual(stepsOf(before, chat(n)));

    const added = asVersionWithoutParking(database, (projection) => ({
      ...projection,
      activities: [...(projection.activities ?? []), step(chat(1), 200)],
      lastSequence: projection.lastSequence + 1,
    }));
    database.close();

    const again = reopen();
    expect((await again.engine.projection()).activities).toEqual(added.activities);
    expect(await parkAll(again.engine)).toBe(31);
    await expectSameHistory(again.engine, added);
  });

  it("deletes a parked chat's steps with the chat", async () => {
    const { database, engine, before } = await start();
    await parkAll(engine);
    await send(engine, { type: "session.delete", sessionId: chat(1) });
    expect(stepsOf(await whole(engine), chat(1))).toEqual([]);
    expect((await engine.threadSteps([chat(1)])).activities).toEqual([]);
    await engine.flushProjection();
    const rows = database.raw
      .prepare("SELECT entry_id FROM projection_entries WHERE list = 'activities'")
      .all() as Array<{ entry_id: string }>;
    expect(rows).toHaveLength(20);
    expect(rows.some((row) => row.entry_id.startsWith(chat(1)))).toBe(false);
    expect((await engine.projectionAndParked()).parkedThreads.sort()).toEqual([chat(0), chat(2)]);
    expect(stepsOf(await whole(engine), chat(2))).toEqual(stepsOf(before, chat(2)));
  });

  it("continues a parked chat's failed sub-agent task, which is looked up among its steps", async () => {
    const { engine } = await start();
    const task = step(chat(1), 100, { subAgent: "Check the docs", status: "failed", originPromptId: "prompt-1" });
    await send(engine, { type: "thread.activity", activity: task });
    expect(await engine.parkSteps(() => [chat(1)])).toBe(11);
    const receipt = await send(engine, {
      type: "thread.start",
      threadId: chat(7),
      worktreeId: WORKTREE,
      provider: "claude-code",
      cwd: "/tmp/parking",
      permissionMode: "read-only",
      startedBy: chat(1),
      nativeTaskId: task.activityId,
      shareWorktree: true,
    });
    expect(receipt.error).toBeUndefined();
    expect((await engine.projection()).threads.at(-1)).toMatchObject({
      threadId: chat(7),
      nativeTaskId: task.activityId,
      originPromptId: "prompt-1",
    });
  });

  it("keeps parked chats' steps when their worktree or project goes, as it keeps the chats", async () => {
    for (const command of [
      { type: "worktree.removed", worktreeId: WORKTREE },
      { type: "project.archive", projectId: undefined as string | undefined },
    ]) {
      const { database, engine, reopen, before } = await start();
      await parkAll(engine);
      const receipt = await send(
        engine,
        command.type === "project.archive" ? { ...command, projectId: before.projects[0]?.projectId } : command,
      );
      expect(receipt.status).toBe("accepted");
      expect((await engine.projection()).worktrees).toEqual([]);
      await expectSameHistory(engine, before);
      await engine.flushProjection();
      database.close();
      await expectSameHistory(reopen().engine, before);
    }
  });

  it("keeps chats that are working, changed lately, or have a running step", () => {
    const now = Date.parse("2026-01-02T00:00:00.000Z");
    const thread = (n: number, extra: object) => ({ threadId: chat(n), status: "idle", updatedAt: LONG_AGO, ...extra });
    const projection = {
      threads: [
        thread(0, {}),
        thread(1, { status: "working" }),
        thread(2, { updatedAt: "2026-01-01T23:59:00.000Z" }),
        thread(3, {}),
        thread(4, {}),
      ],
      activities: [
        ...[0, 1, 2, 3].map((n) => step(chat(n), n)),
        step(chat(3), 9, { status: "running", subAgent: "helper" }),
      ],
    } as unknown as RuntimeProjection;
    expect(parkableThreads(projection, now, 10)).toEqual([chat(0)]);
  });

  it("reports once a sweep has parked every quiet chat", async () => {
    const { engine } = await start();
    const parked: number[] = [];
    const parking = new StepParking(engine, { onParked: (steps) => parked.push(steps) });
    expect(await parking.runBatch()).toBe(true);
    expect(await parking.runBatch()).toBe(true);
    expect(await parking.runBatch()).toBe(false);
    expect(await parking.runBatch()).toBe(false);
    expect(parked).toEqual([30]);
  });
});
