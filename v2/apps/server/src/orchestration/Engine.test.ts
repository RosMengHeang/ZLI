import {
  CommandId,
  type EnvironmentDescriptor,
  EnvironmentId,
  RuntimeEventEnvelope,
  type RuntimeProjection,
} from "@zli-v2/contracts";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { Database } from "../db/Database.js";
import { Engine, type EngineOptions, type ProjectEvent, StoredEventCompatibilityError } from "./Engine.js";
import { projectEvent } from "./projector.js";

const environment: EnvironmentDescriptor = {
  environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000001"),
  label: "Test environment",
  protocolVersion: 1,
  capabilities: {
    eventReplay: true,
  },
};

const databaseInstances: Database[] = [];

function makeEngine(options: Partial<EngineOptions> = {}) {
  const database = new Database({ path: ":memory:" });
  databaseInstances.push(database);
  return new Engine({
    database,
    environment,
    ...options,
  });
}

function registerRequest(commandId: string, path: string) {
  return {
    protocolVersion: 1 as const,
    commandId: CommandId.parse(commandId),
    command: {
      type: "project.register" as const,
      path,
    },
  };
}

afterEach(() => {
  for (const database of databaseInstances.splice(0)) {
    database.close();
  }
});

describe("durable environment engine", () => {
  it("exposes command dispatch as a lazy Effect", async () => {
    const engine = makeEngine();
    const dispatch = engine.dispatch(registerRequest("00000000-0000-4000-8000-000000000009", "C:\\workspace\\effect"));

    expect(await engine.eventsAfter(0)).toEqual([]);
    const receipt = await Effect.runPromise(dispatch);

    expect(receipt.status).toBe("accepted");
    expect((await engine.eventsAfter(0)).map((event) => event.event.type)).toEqual(["project.registered"]);
  });

  it("commits a receipt, event, and projection atomically", async () => {
    const engine = makeEngine();

    const receipt = await engine.dispatchPromise(
      registerRequest("00000000-0000-4000-8000-000000000010", "C:\\workspace\\alpha"),
    );

    expect(receipt).toMatchObject({
      commandId: "00000000-0000-4000-8000-000000000010",
      status: "accepted",
      firstSequence: 1,
      lastSequence: 1,
      eventTypes: ["project.registered"],
    });
    expect((await engine.eventsAfter(0)).map((event) => event.event.type)).toEqual(["project.registered"]);
    expect((await engine.projection()).projects).toHaveLength(1);
  });

  it("returns the original receipt for a duplicate command without replaying it", async () => {
    const engine = makeEngine();
    const request = registerRequest("00000000-0000-4000-8000-000000000011", "C:\\workspace\\alpha");

    const first = await engine.dispatchPromise(request);
    const duplicate = await engine.dispatchPromise(request);

    expect(duplicate).toEqual(first);
    expect(await engine.eventsAfter(0)).toHaveLength(1);
  });

  it("rejects reuse of a command id for a different intent", async () => {
    const engine = makeEngine();
    const commandId = "00000000-0000-4000-8000-000000000012";

    await engine.dispatchPromise(registerRequest(commandId, "C:\\workspace\\alpha"));
    const conflict = await engine.dispatchPromise(registerRequest(commandId, "C:\\workspace\\beta"));

    expect(conflict).toMatchObject({
      status: "rejected",
      error: { code: "command_id_conflict" },
    });
    expect(await engine.eventsAfter(0)).toHaveLength(1);
  });

  it("serializes concurrent commands and assigns monotonic event sequences", async () => {
    const engine = makeEngine();

    await Promise.all([
      engine.dispatchPromise(registerRequest("00000000-0000-4000-8000-000000000013", "C:\\workspace\\a")),
      engine.dispatchPromise(registerRequest("00000000-0000-4000-8000-000000000014", "C:\\workspace\\b")),
    ]);

    expect((await engine.eventsAfter(0)).map((event) => event.sequence)).toEqual([1, 2]);
    expect((await engine.projection()).projects).toHaveLength(2);
  });

  it("rolls back receipt, events, and projection when projection fails", async () => {
    const engine = makeEngine({
      projectEvent: () => {
        throw new Error("projection failed");
      },
    });

    await expect(
      engine.dispatchPromise(registerRequest("00000000-0000-4000-8000-000000000015", "C:\\workspace\\broken")),
    ).rejects.toThrow("projection failed");
    expect(await engine.eventsAfter(0)).toEqual([]);
    expect((await engine.projection()).projects).toEqual([]);
    expect(await engine.receipt("00000000-0000-4000-8000-000000000015")).toBeUndefined();
  });

  it("runs reactors after commit and records reactor failures as events", async () => {
    const engine = makeEngine({
      reactors: [
        async () => {
          expect((await engine.eventsAfter(0)).map((event) => event.event.type)).toEqual(["project.registered"]);
          throw new Error("reactor failed");
        },
      ],
    });

    const receipt = await engine.dispatchPromise(
      registerRequest("00000000-0000-4000-8000-000000000016", "C:\\workspace\\reactor"),
    );
    await engine.waitForReactors();

    expect(receipt.status).toBe("accepted");
    expect((await engine.eventsAfter(0)).map((event) => event.event.type)).toEqual([
      "project.registered",
      "runtime.reactor.failed",
    ]);
  });

  it("rebuilds the projection from the append-only event log", async () => {
    const engine = makeEngine();
    await engine.dispatchPromise(registerRequest("00000000-0000-4000-8000-000000000017", "C:\\workspace\\replay"));

    await engine.rebuildProjection();

    const projection = await engine.projection();
    expect(projection.projects).toHaveLength(1);
    expect(projection.lastSequence).toBe(1);
  });

  it("stores the projection periodically and replays newer events when it is loaded", async () => {
    const engine = makeEngine();
    const storedRevision = () =>
      (
        engine.database.raw.prepare("SELECT revision FROM projection_state WHERE projection_id = 1").get() as
          | { revision: number }
          | undefined
      )?.revision;
    await engine.dispatchPromise(registerRequest("00000000-0000-4000-8000-000000000021", "C:\\workspace\\one"));
    await engine.dispatchPromise(registerRequest("00000000-0000-4000-8000-000000000022", "C:\\workspace\\two"));

    expect(storedRevision()).toBeUndefined();
    const reopened = new Engine({ database: engine.database, environment });
    const replayed = await reopened.projection();
    expect(replayed.lastSequence).toBe(2);
    expect(replayed.projects.map((project) => project.path)).toEqual(["C:\\workspace\\one", "C:\\workspace\\two"]);

    await engine.flushProjection();
    expect(storedRevision()).toBe(2);
    expect(await new Engine({ database: engine.database, environment }).projection()).toEqual(replayed);
  });

  it("compresses long log entries written as text and reads them back unchanged", async () => {
    const engine = makeEngine({ recentPlainEvents: 0 });
    await engine.dispatchPromise(registerRequest("00000000-0000-4000-8000-000000000041", "C:workspacelong"));
    const [stored] = await engine.eventsAfter(0);
    // An unknown field pads the entry past the length that is compressed; parsing drops it again.
    const event = { ...stored, padding: "x".repeat(2000) };
    engine.database.execute("UPDATE events SET event_json = ? WHERE sequence = 1", [JSON.stringify(event)]);
    await engine.flushProjection();

    const first = await engine.compressStoredEvents(10);
    const second = await engine.compressStoredEvents(10);

    expect(first.rewritten).toBe(1);
    expect(first.savedBytes).toBeGreaterThan(0);
    expect(second.rewritten).toBe(0);
    expect(second.next).toBeUndefined();
    expect(await new Engine({ database: engine.database, environment }).eventsAfter(0)).toEqual([stored]);
  });

  it("stores messages and activities as rows instead of inside the snapshot", async () => {
    const engine = makeEngine();
    await engine.dispatchPromise(registerRequest("00000000-0000-4000-8000-000000000042", "C:workspace\rows"));
    await engine.flushProjection();
    const stored = JSON.parse(
      (
        engine.database.raw.prepare("SELECT snapshot_json FROM projection_snapshot WHERE snapshot_id = 1").get() as {
          snapshot_json: string;
        }
      ).snapshot_json,
    );
    const current = await engine.projection();
    expect(stored.storedEntryLists).toEqual(
      ["messages", "activities", "usage", "checkpoints"].filter((name) => name in current),
    );
    for (const name of stored.storedEntryLists) expect(stored[name]).toBeUndefined();
    expect(await new Engine({ database: engine.database, environment }).projection()).toEqual(current);
  });

  describe("a database an earlier version opens", () => {
    // Each registered project adds a chat message and a long tool step, like a real chat does.
    const withChat: ProjectEvent = (projection, envelope) => {
      const next = projectEvent(projection, envelope);
      if (envelope.event.type !== "project.registered") return next;
      const id = `${envelope.sequence}`;
      return {
        ...next,
        messages: [
          ...(next.messages ?? []),
          { messageId: `m${id}`, threadId: "t", role: "user", text: `message ${id}` } as never,
        ],
        activities: [
          ...(next.activities ?? []),
          {
            activityId: `a${id}`,
            threadId: "t",
            kind: "command",
            title: "npm test",
            status: "completed",
            detail: `output ${id} `.repeat(100),
          } as never,
        ],
      };
    };

    /** How a version before entry rows reads the database: the whole snapshot, then the events after it. */
    function readAsEarlierVersion(database: Database): RuntimeProjection {
      const row = database.raw
        .prepare("SELECT projection_json FROM projection_state WHERE projection_id = 1")
        .get() as {
        projection_json: string;
      };
      let projection = JSON.parse(row.projection_json) as RuntimeProjection;
      const events = database.raw
        .prepare("SELECT event_json FROM events WHERE sequence > ? ORDER BY sequence ASC")
        .all(projection.lastSequence) as Array<{ event_json: unknown }>;
      for (const { event_json } of events) {
        expect(typeof event_json).toBe("string");
        projection = withChat(projection, RuntimeEventEnvelope.parse(JSON.parse(event_json as string)));
      }
      return projection;
    }

    async function register(engine: Engine, count: number, from: number) {
      for (let index = 0; index < count; index += 1) {
        const n = String(from + index).padStart(12, "0");
        await engine.dispatchPromise(registerRequest(`00000000-0000-4000-8000-${n}`, `C:workspacep${from + index}`));
      }
    }

    it("shows every chat, with the snapshot it reads behind the newest events", async () => {
      const engine = makeEngine({ projectEvent: withChat, recentPlainEvents: 0 });
      await register(engine, 3, 1);
      await engine.flushProjection();
      // More than a snapshot's worth of events after the full snapshot, saved only as entry rows.
      await register(engine, 120, 100);
      // Long entries, so compression has something to do on both sides of the full snapshot.
      const rows = engine.database.raw.prepare("SELECT sequence, event_json FROM events").all() as Array<{
        sequence: number;
        event_json: string;
      }>;
      for (const row of rows) {
        const padded = { ...JSON.parse(row.event_json), padding: "x".repeat(1_000) };
        engine.database.execute("UPDATE events SET event_json = ? WHERE sequence = ?", [
          JSON.stringify(padded),
          row.sequence,
        ]);
      }
      const compressed = await engine.compressStoredEvents(1_000);

      const current = await engine.projection();
      const full = engine.database.raw.prepare("SELECT revision FROM projection_state").get() as { revision: number };
      expect(full.revision).toBeLessThan(current.lastSequence - 100);
      expect(compressed.rewritten).toBeGreaterThan(0);
      const earlier = readAsEarlierVersion(engine.database);
      expect(earlier.messages).toHaveLength(123);
      expect(earlier.messages).toEqual(current.messages);
      expect(earlier.activities).toEqual(current.activities);
      expect(earlier.projects).toEqual(current.projects);
    });

    it("needs no replay after the runtime stopped", async () => {
      const engine = makeEngine({ projectEvent: withChat });
      await register(engine, 5, 1);
      await engine.flushProjection();
      const row = engine.database.raw.prepare("SELECT revision FROM projection_state").get() as { revision: number };
      expect(row.revision).toBe((await engine.projection()).lastSequence);
      expect(readAsEarlierVersion(engine.database).messages).toHaveLength(5);
    });

    describe("when the runtime stops after a few more events in the same chat", () => {
      const threadId = "00000000-0000-4000-8000-0000000000a1";
      const worktreeId = "00000000-0000-4000-8000-0000000000a2";
      let commands = 0;
      const send = async (engine: Engine, command: Record<string, unknown>) => {
        commands += 1;
        const commandId = `10000000-0000-4000-8000-${String(commands).padStart(12, "0")}`;
        const receipt = await engine.dispatchPromise({ protocolVersion: 1, commandId, command } as never);
        expect(receipt.error).toBeUndefined();
      };
      const say = (engine: Engine, text: string) =>
        send(engine, { type: "thread.message", message: { messageId: `m-${text}`, threadId, role: "user", text } });
      const startChat = (engine: Engine, id: string) =>
        send(engine, {
          type: "thread.start",
          threadId: id,
          worktreeId,
          provider: "codex",
          cwd: "/repos/zli",
          shareWorktree: true,
        });
      const revision = (engine: Engine, table: "projection_state" | "projection_snapshot") =>
        (engine.database.raw.prepare(`SELECT revision FROM ${table}`).get() as { revision: number }).revision;
      const reopen = (engine: Engine) =>
        new Engine({ database: engine.database, environment, recentPlainEvents: 0, fullSnapshotMaxBehind: 20 });

      async function stopped(): Promise<Engine> {
        const engine = makeEngine({ recentPlainEvents: 0, fullSnapshotMaxBehind: 20 });
        await register(engine, 1, 1);
        const projectId = (await engine.projection()).projects[0]?.projectId;
        await send(engine, { type: "worktree.import", worktreeId, projectId, path: "/repos/zli", branch: "main" });
        await startChat(engine, threadId);
        await say(engine, "first");
        await engine.flushProjection();
        expect(revision(engine, "projection_state")).toBe((await engine.projection()).lastSequence);
        return engine;
      }

      it("leaves them for the earlier version to replay, as plain text", async () => {
        const engine = await stopped();
        const full = revision(engine, "projection_state");
        await say(engine, "x".repeat(2_000));
        await engine.flushProjection();

        const current = await engine.projection();
        expect(revision(engine, "projection_state")).toBe(full);
        expect(revision(engine, "projection_snapshot")).toBe(current.lastSequence);
        const reopened = reopen(engine);
        expect(await reopened.projection()).toEqual(current);
        await reopened.compressStoredEvents(1_000);
        await reopened.trimHistory(new Date(0), []);
        const earlier = readAsEarlierVersion(engine.database);
        expect(earlier.messages).toEqual(current.messages);
        expect(earlier.threads).toEqual(current.threads);
      });

      it("writes the whole snapshot again once short sessions add up", async () => {
        let engine = await stopped();
        const full = revision(engine, "projection_state");
        let behind = 0;
        for (let session = 0; session < 12; session += 1) {
          engine = reopen(engine);
          for (let n = 0; n < 5; n += 1) await say(engine, `${session}-${n}`);
          await engine.flushProjection();
          behind = (await engine.projection()).lastSequence - revision(engine, "projection_state");
          expect(behind).toBeLessThanOrEqual(20);
        }
        expect(revision(engine, "projection_state")).toBeGreaterThan(full);
        expect(readAsEarlierVersion(engine.database).messages).toHaveLength(61);
      });

      it("leaves a new chat to replay, but not an event the earlier version may refuse", async () => {
        const engine = await stopped();
        const full = revision(engine, "projection_state");
        await startChat(engine, "00000000-0000-4000-8000-0000000000a3");
        await engine.flushProjection();
        expect(revision(engine, "projection_state")).toBe(full);
        expect(readAsEarlierVersion(engine.database).threads).toHaveLength(2);

        const { projects } = await engine.projection();
        await send(engine, {
          type: "project.notes.set",
          projectId: projects[0]?.projectId,
          notes: { commands: "test" },
        });
        await engine.flushProjection();
        expect(revision(engine, "projection_state")).toBe((await engine.projection()).lastSequence);
      });

      it.each([false, true])("writes the whole snapshot when a turn's end closed a step (parked: %s)", async (park) => {
        const engine = await stopped();
        const activity = { activityId: "step", threadId, kind: "command", title: "npm test", status: "running" };
        await send(engine, { type: "thread.activity", activity });
        await engine.flushProjection();
        expect(revision(engine, "projection_state")).toBeLessThan((await engine.projection()).lastSequence);
        await send(engine, { type: "thread.status", threadId, status: "stopped" });
        if (park) expect(await engine.parkSteps(() => [threadId])).toBe(1);
        await engine.flushProjection();
        expect(revision(engine, "projection_state")).toBe((await engine.projection()).lastSequence);
      });

      it("keeps what the earlier version dropped once this version opens the database again", async () => {
        const engine = await stopped();
        const fork = "00000000-0000-4000-8000-0000000000a4";
        await send(engine, {
          type: "thread.start",
          threadId: fork,
          worktreeId,
          provider: "codex",
          cwd: "/repos/zli",
          shareWorktree: true,
          forkOf: threadId,
        });
        await engine.flushProjection();
        const current = await engine.projection();
        const { lastSequence } = current;
        // The earlier version titles the chat, without the fields it does not know, and saves its whole snapshot.
        const event = { type: "thread.titled" as const, threadId: fork as never, title: "Titled there" };
        const added = {
          protocolVersion: 1 as const,
          sequence: lastSequence + 1,
          eventId: "00000000-0000-4000-8000-0000000000ec",
          occurredAt: new Date().toISOString(),
          event,
        };
        engine.database.execute(
          "INSERT INTO events (sequence, event_id, command_id, event_type, event_version, event_json, occurred_at) VALUES (?, ?, NULL, ?, 1, ?, ?)",
          [added.sequence, added.eventId, event.type, JSON.stringify(added), added.occurredAt],
        );
        const theirs = {
          ...current,
          lastSequence: added.sequence,
          threads: current.threads.map(({ forkOf: _, ...thread }) => thread),
        };
        engine.database.execute("UPDATE projection_state SET revision = ?, projection_json = ?", [
          added.sequence,
          JSON.stringify(theirs),
        ]);
        const forkIn = async (from: Engine) =>
          (await from.projection()).threads.find((thread) => thread.threadId === fork);
        expect(await forkIn(reopen(engine))).toMatchObject({ forkOf: threadId, chatTitle: "Titled there" });

        // With part of the log trimmed there, only its snapshot has everything.
        engine.database.execute("DELETE FROM events WHERE sequence = ?", [lastSequence]);
        engine.database.execute("UPDATE projection_snapshot SET revision = ?", [lastSequence - 1]);
        expect(await forkIn(reopen(engine))).not.toHaveProperty("forkOf");
      });

      it("neither trims nor compresses events the last stored snapshot lacks", async () => {
        const engine = await stopped();
        const full = revision(engine, "projection_state");
        const plain = () =>
          engine.database.raw.prepare("SELECT typeof(event_json) AS kind FROM events WHERE sequence > ?").all(full);
        await say(engine, "y".repeat(2_000));
        await engine.flushProjection();
        engine.database.raw.exec(
          "CREATE TEMP TRIGGER full_disk BEFORE UPDATE ON main.projection_state BEGIN SELECT RAISE(ABORT, 'disk full'); END",
        );
        const future = new Date(Date.now() + 60_000);
        await expect(engine.trimHistory(future, [])).rejects.toThrow("disk full");
        await engine.compressStoredEvents(1_000);
        expect(plain()).toEqual([{ kind: "text" }]);
        expect(readAsEarlierVersion(engine.database).messages).toHaveLength(2);

        engine.database.raw.exec("DROP TRIGGER temp.full_disk");
        await engine.trimHistory(future, []);
        expect(readAsEarlierVersion(engine.database).messages).toHaveLength(2);
      });
    });

    it("picks up what the earlier version added when this version opens it again", async () => {
      const engine = makeEngine({ projectEvent: withChat });
      await register(engine, 3, 1);
      await engine.flushProjection();
      // The earlier version runs: it adds an event and writes its whole snapshot, leaving the entry rows behind.
      const earlier = await new Engine({ database: engine.database, environment, projectEvent: withChat }).projection();
      const added = {
        protocolVersion: 1 as const,
        sequence: earlier.lastSequence + 1,
        eventId: "00000000-0000-4000-8000-0000000000ee",
        occurredAt: new Date().toISOString(),
        event: {
          type: "project.registered" as const,
          project: { projectId: "00000000-0000-4000-8000-0000000000ef", path: "C:workspaceold", name: "old" },
        },
      };
      engine.database.execute(
        "INSERT INTO events (sequence, event_id, command_id, event_type, event_version, event_json, occurred_at) VALUES (?, ?, NULL, ?, 1, ?, ?)",
        [added.sequence, added.eventId, added.event.type, JSON.stringify(added), added.occurredAt],
      );
      const afterEarlier = withChat(earlier, RuntimeEventEnvelope.parse(added));
      engine.database.execute("UPDATE projection_state SET revision = ?, projection_json = ?", [
        afterEarlier.lastSequence,
        JSON.stringify(afterEarlier),
      ]);

      const reopened = new Engine({ database: engine.database, environment, projectEvent: withChat });
      const projection = await reopened.projection();
      expect(projection.messages).toHaveLength(4);
      expect(projection.projects.map((project) => project.name)).toContain("old");
      await reopened.flushProjection();
      expect(await new Engine({ database: engine.database, environment, projectEvent: withChat }).projection()).toEqual(
        projection,
      );
    });
  });

  it("replays the whole log once when a migration asks for a rebuild", async () => {
    const engine = makeEngine();
    await engine.dispatchPromise(registerRequest("00000000-0000-4000-8000-000000000031", "C:\\workspace\\one"));
    await engine.dispatchPromise(registerRequest("00000000-0000-4000-8000-000000000032", "C:\\workspace\\two"));
    await engine.flushProjection();
    const stored = JSON.parse(
      (
        engine.database.raw.prepare("SELECT projection_json FROM projection_state WHERE projection_id = 1").get() as {
          projection_json: string;
        }
      ).projection_json,
    );
    engine.database.execute("UPDATE projection_state SET projection_json = ? WHERE projection_id = 1", [
      JSON.stringify({ ...stored, projects: [] }),
    ]);
    engine.database.execute("INSERT INTO projection_rebuilds (reason, requested_at) VALUES ('test', 'now')");

    const reopened = await new Engine({ database: engine.database, environment }).projection();

    expect(reopened.projects.map((project) => project.path)).toEqual(["C:\\workspace\\one", "C:\\workspace\\two"]);
    expect(engine.database.raw.prepare("SELECT COUNT(*) AS count FROM projection_rebuilds").get()).toEqual({
      count: 0,
    });
  });

  it("keeps the stored projection when an old event no longer parses during a rebuild", async () => {
    const engine = makeEngine();
    await engine.dispatchPromise(registerRequest("00000000-0000-4000-8000-000000000033", "C:\\workspace\\kept"));
    await engine.flushProjection();
    const before = await engine.projection();
    engine.database.execute("UPDATE events SET event_json = ? WHERE sequence = 1", ["{broken"]);
    engine.database.execute("INSERT INTO projection_rebuilds (reason, requested_at) VALUES ('test', 'now')");

    const reopened = await new Engine({ database: engine.database, environment }).projection();

    expect(reopened).toEqual(before);
    expect(engine.database.raw.prepare("SELECT COUNT(*) AS count FROM projection_rebuilds").get()).toEqual({
      count: 0,
    });
  });

  it("stores the projection again once enough events accumulate", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    onTestFinished(() => now.mockRestore());
    const engine = makeEngine();
    for (let index = 0; index < 100; index += 1) {
      const suffix = String(100 + index).padStart(12, "0");
      await engine.dispatchPromise(registerRequest(`00000000-0000-4000-8000-${suffix}`, `C:\\workspace\\p${index}`));
    }

    const row = engine.database.raw.prepare("SELECT revision FROM projection_snapshot WHERE snapshot_id = 1").get() as
      | { revision: number }
      | undefined;
    expect(row?.revision).toBe(100);
  });

  it("reports incompatible stored events instead of silently dropping them", async () => {
    const engine = makeEngine();
    await engine.dispatchPromise(registerRequest("00000000-0000-4000-8000-000000000018", "C:\\workspace\\stored"));
    engine.database.execute("UPDATE events SET event_json = ? WHERE sequence = 1", ["{broken"]);

    await expect(engine.eventsAfter(0)).rejects.toBeInstanceOf(StoredEventCompatibilityError);
  });

  it("skips stored events of a type this build does not know, so newer data still opens", async () => {
    const engine = makeEngine();
    await engine.dispatchPromise(registerRequest("00000000-0000-4000-8000-000000000021", "C:workspace\newer"));
    engine.database.execute(
      "INSERT INTO events (sequence, event_id, command_id, event_type, event_version, event_json, occurred_at) VALUES (?, ?, NULL, ?, 1, ?, ?)",
      [
        2,
        "00000000-0000-4000-8000-000000000022",
        "later.feature.changed",
        JSON.stringify({
          protocolVersion: 1,
          sequence: 2,
          eventId: "00000000-0000-4000-8000-000000000022",
          occurredAt: new Date().toISOString(),
          event: { type: "later.feature.changed", detail: "from a newer build" },
        }),
        new Date().toISOString(),
      ],
    );

    const events = await engine.eventsAfter(0);
    expect(events.map((entry) => [entry.sequence, entry.event.type])).toEqual([
      [1, "project.registered"],
      [2, "runtime.event.unknown"],
    ]);
    await engine.rebuildProjection();
    expect((await engine.projection()).projects).toHaveLength(1);
    const next = await engine.dispatchPromise(
      registerRequest("00000000-0000-4000-8000-000000000023", "C:workspaceafter"),
    );
    expect(next).toMatchObject({ status: "accepted", firstSequence: 3 });
  });

  it("rejects a second project registration for the same path", async () => {
    const engine = makeEngine();
    await engine.dispatchPromise(registerRequest("00000000-0000-4000-8000-000000000019", "C:\\workspace\\same"));

    const duplicateProject = await engine.dispatchPromise(
      registerRequest("00000000-0000-4000-8000-000000000020", "C:\\workspace\\same"),
    );

    expect(duplicateProject).toMatchObject({
      status: "rejected",
      error: { code: "project_exists" },
    });
    expect((await engine.projection()).projects).toHaveLength(1);
  });
});
