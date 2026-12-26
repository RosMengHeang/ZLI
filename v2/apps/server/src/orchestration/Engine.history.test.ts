import { CommandId, EnvironmentId, type ProjectId, type RuntimeCommand, WorktreeId } from "@zli-v2/contracts";
import { afterEach, describe, expect, it } from "vitest";

import { Database } from "../db/Database.js";
import { HistoryRetention, KEPT_EVENT_TYPES } from "../db/HistoryRetention.js";
import { Engine } from "./Engine.js";

const environment = {
  environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000b01"),
  label: "History test",
  protocolVersion: 1 as const,
  capabilities: { structuredProviders: true, eventReplay: true },
};

const databases: Database[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

async function engineWithProjects(count: number) {
  const database = new Database({ path: ":memory:" });
  databases.push(database);
  const engine = new Engine({ database, environment });
  for (let index = 1; index <= count; index += 1) {
    await engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse(`30000000-0000-4000-8000-${String(index).padStart(12, "0")}`),
      command: { type: "project.register", path: `C:\\workspace\\p${index}` },
    });
  }
  const count_ = () => (database.raw.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
  const receipts = () => (database.raw.prepare("SELECT COUNT(*) AS n FROM commands").get() as { n: number }).n;
  return { database, engine, events: count_, receipts };
}

describe("Engine history", () => {
  it("reads only the events of the asked types", async () => {
    const { engine } = await engineWithProjects(3);
    const registered = await engine.eventsOfTypes(["project.registered"]);
    expect(registered).toHaveLength(3);
    expect(registered.every((envelope) => envelope.event.type === "project.registered")).toBe(true);
    expect(await engine.eventsOfTypes([])).toEqual([]);
  });

  it("trims old events and receipts but keeps the newest event and the chosen types", async () => {
    const { engine, events, receipts } = await engineWithProjects(5);
    const before = events();
    expect(before).toBeGreaterThanOrEqual(5);
    const projects = (await engine.projection()).projects.length;

    // Everything is older than a cutoff in the future.
    const removed = await engine.trimHistory(new Date(Date.now() + 60_000), []);
    expect(removed.events).toBe(before - 1);
    expect(events()).toBe(1);
    expect(receipts()).toBeLessThan(5);
    // The saved state still has every project, and new events still get the next sequence.
    expect((await engine.projection()).projects).toHaveLength(projects);
    await engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse("30000000-0000-4000-8000-000000000999"),
      command: { type: "project.register", path: "C:\\workspace\\after-trim" },
    });
    expect((await engine.projection()).projects).toHaveLength(projects + 1);
  });

  it("keeps event types reactors read back after a restart", async () => {
    const { engine, events } = await engineWithProjects(4);
    await engine.trimHistory(new Date(Date.now() + 60_000), ["project.registered"]);
    expect(events()).toBe((await engine.eventsOfTypes(["project.registered"])).length);
  });

  it("keeps where a merge ran, so a conflict older than a short history can still be aborted", async () => {
    const { engine } = await engineWithProjects(1);
    const worktreeId = WorktreeId.parse("00000000-0000-4000-8000-000000000b02");
    const projectId = (await engine.projection()).projects[0]?.projectId as ProjectId;
    const path = "C:\\workspace\\p1";
    for (const [index, command] of (
      [
        { type: "worktree.import", worktreeId, projectId, path, branch: "feature" },
        { type: "review.merge", worktreeId, targetRef: "main" },
        { type: "project.register", path: "C:\\workspace\\later" },
      ] as RuntimeCommand[]
    ).entries()) {
      const commandId = CommandId.parse(`30000000-0000-4000-8000-00000000010${index}`);
      expect((await engine.dispatchPromise({ protocolVersion: 1, commandId, command })).status).toBe("accepted");
    }
    await engine.trimHistory(new Date(Date.now() + 60_000), KEPT_EVENT_TYPES);
    expect((await engine.eventsOfTypes(["review.merge.requested"])).map(({ event }) => event)).toMatchObject([
      { worktreeId, targetRef: "main" },
    ]);
  });

  it("deletes nothing newer than the cutoff", async () => {
    const { engine, events } = await engineWithProjects(3);
    const before = events();
    const removed = await engine.trimHistory(new Date(Date.now() - 60_000), []);
    expect(removed).toEqual({ events: 0, receipts: 0 });
    expect(events()).toBe(before);
  });

  it("gives trimmed space back only once half the file is free, and works in memory again afterwards", async () => {
    const { database, engine } = await engineWithProjects(1);
    const pragma = (name: string) => Number(Object.values(database.raw.prepare(`PRAGMA ${name}`).get() ?? {})[0]);
    const pad = (rows: number, prefix: string) => {
      for (let index = 0; index < rows; index += 1)
        database.execute("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)", [
          `${prefix}${index}`,
          "x".repeat(4_000),
        ]);
    };
    const inFuture = new Date(Date.now() + 60_000);
    pad(200, "kept");
    pad(50, "freed");
    database.raw.exec("DELETE FROM schema_migrations WHERE id LIKE 'freed%'");
    const pages = pragma("page_count");
    await engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse("30000000-0000-4000-8000-000000000501"),
      command: { type: "project.register", path: "C:\\workspace\\second" },
    });
    expect((await engine.trimHistory(inFuture, [])).events).toBeGreaterThan(0);
    expect(pragma("page_count")).toBeGreaterThanOrEqual(pages);

    database.raw.exec("DELETE FROM schema_migrations WHERE id LIKE 'kept%'");
    await engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse("30000000-0000-4000-8000-000000000502"),
      command: { type: "project.register", path: "C:\\workspace\\third" },
    });
    expect((await engine.trimHistory(inFuture, [])).events).toBeGreaterThan(0);
    expect(pragma("page_count")).toBeLessThan(pages / 2);
    expect(pragma("temp_store")).toBe(2);
  });

  it("only trims when a shorter history is set", async () => {
    const { engine, events } = await engineWithProjects(3);
    let days: number | undefined;
    const later = Date.now() + 40 * 24 * 60 * 60_000;
    const retention = new HistoryRetention(
      engine,
      () => days,
      undefined,
      () => later,
    );
    expect(await retention.runOnce()).toBeUndefined();
    expect(events()).toBeGreaterThan(1);
    days = 30;
    expect((await retention.runOnce())?.events).toBeGreaterThan(0);
    expect(events()).toBe(1);
  });
});
