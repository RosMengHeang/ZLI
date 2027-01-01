import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CommandId, EnvironmentId, MAX_MESSAGES_PER_THREAD, type ThreadMessageProjection } from "@zli-v2/contracts";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { Database } from "../db/Database.js";
import { Engine, type ProjectEvent } from "./Engine.js";
import { projectEvent } from "./projector.js";

const environment = {
  environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000c01"),
  label: "History test",
  protocolVersion: 1 as const,
  capabilities: { structuredProviders: true, eventReplay: true },
};
const threadId = "00000000-0000-4000-8000-000000000c02";
const otherId = "00000000-0000-4000-8000-000000000c03";

const databases: Database[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

let commands = 0;
const commandId = () => CommandId.parse(`50000000-0000-4000-8000-${String(++commands).padStart(12, "0")}`);

/** The first registered project plants two chats; a project at "C:\\remove" deletes the first chat. */
const withChats: ProjectEvent = (projection, envelope) => {
  const next = projectEvent(projection, envelope);
  if (envelope.event.type !== "project.registered") return next;
  if (envelope.event.project.path === "C:\\remove")
    return {
      ...next,
      threads: next.threads.filter((thread) => thread.threadId !== threadId),
      messages: (next.messages ?? []).filter((message) => message.threadId !== threadId),
    };
  if (next.threads.length > 0) return next;
  const thread = (id: string) => ({
    threadId: id,
    worktreeId: id,
    provider: "droid",
    status: "idle",
    capabilities: {},
  });
  return { ...next, threads: [thread(threadId), thread(otherId)] as never };
};

function makeEngine(database = new Database({ path: ":memory:" })) {
  if (!databases.includes(database)) databases.push(database);
  return new Engine({ database, environment, projectEvent: withChats });
}

async function register(engine: Engine, path: string) {
  await engine.dispatchPromise({
    protocolVersion: 1,
    commandId: commandId(),
    command: { type: "project.register", path },
  });
}

async function say(engine: Engine, id: string, index: number, text = `message ${index}`) {
  await engine.dispatchPromise({
    protocolVersion: 1,
    commandId: commandId(),
    command: {
      type: "thread.message",
      message: { messageId: `${id}-m${index}`, threadId: id, role: index % 2 ? "assistant" : "user", text },
    },
  } as never);
}

/** A chat 40 messages past the kept count, with the other chat talking in between. */
async function longChat(engine: Engine) {
  await register(engine, "C:\\workspace");
  for (let index = 0; index < MAX_MESSAGES_PER_THREAD + 40; index += 1) {
    await say(engine, threadId, index);
    if (index % 100 === 0) await say(engine, otherId, index);
  }
}

// Saying a thousand messages is slow, so the tests that only need such a chat get a copy of one.
let folder: string;
let copies = 0;
beforeAll(async () => {
  folder = mkdtempSync(join(tmpdir(), "zli-history-"));
  const database = new Database({ path: join(folder, "long.sqlite") });
  const engine = new Engine({ database, environment, projectEvent: withChats });
  await longChat(engine);
  await engine.flushProjection();
  database.close();
});
afterAll(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));

function longChatCopy(): Database {
  const path = join(folder, `${++copies}.sqlite`);
  copyFileSync(join(folder, "long.sqlite"), path);
  return new Database({ path });
}

const ids = (messages: readonly ThreadMessageProjection[]) => messages.map((message) => message.messageId);
const range = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, index) => `${threadId}-m${from + index}`);

describe("older messages", () => {
  it("keeps the messages a long chat drops from the projection, and reads them back a page at a time", async () => {
    const engine = makeEngine();
    await longChat(engine);
    const kept = (await engine.projection()).messages?.filter((message) => message.threadId === threadId) ?? [];
    expect(kept).toHaveLength(MAX_MESSAGES_PER_THREAD);
    expect(kept[0]?.messageId).toBe(`${threadId}-m40`);

    const newest = await engine.history({ threadIds: [threadId], limit: 25 });
    expect(ids(newest.messages)).toEqual(range(15, 40));
    expect(newest).toMatchObject({ more: true, lost: false });
    const rest = await engine.history({ threadIds: [threadId], before: newest.messages[0]?.messageId, limit: 25 });
    expect(ids(rest.messages)).toEqual(range(0, 15));
    expect(rest).toMatchObject({ more: false, lost: false });
    // Asking from a kept message gives the stored ones just before it.
    const fromKept = await engine.history({ threadIds: [threadId], before: `${threadId}-m40`, limit: 5 });
    expect(ids(fromKept.messages)).toEqual(range(35, 40));
  });

  it("reads the whole conversation in the order it was said, across chats and after a restart", async () => {
    const database = longChatCopy();

    const reopened = makeEngine(database);
    const all = await reopened.history({ threadIds: [threadId, otherId], window: true });
    expect(all.messages.filter((message) => message.threadId === threadId).map((message) => message.messageId)).toEqual(
      range(0, MAX_MESSAGES_PER_THREAD + 40),
    );
    // The other chat's first message came right after this chat's first.
    expect(ids(all.messages).slice(0, 3)).toEqual([`${threadId}-m0`, `${otherId}-m0`, `${threadId}-m1`]);
    expect(all).toMatchObject({ more: false, lost: false });
  });

  it("forgets a deleted chat's stored messages", async () => {
    const engine = makeEngine(longChatCopy());
    await engine.history({ threadIds: [threadId], limit: 1 });
    await register(engine, "C:\\remove");
    const after = await engine.history({ threadIds: [threadId], window: true });
    expect(after.messages).toEqual([]);
  });

  it("rebuilds a chat's older messages from the event log when they were dropped before they could be stored", async () => {
    const engine = makeEngine(longChatCopy());
    await engine.history({ threadIds: [threadId], limit: 1 });
    // As if this chat passed the kept count on a version that dropped what fell out of it.
    engine.database.execute("DELETE FROM message_archive");
    engine.database.execute("INSERT INTO message_history_gaps (thread_id, state) VALUES (?, 'unknown')", [threadId]);

    const rebuilt = await engine.history({ threadIds: [threadId], limit: 100 });
    expect(ids(rebuilt.messages)).toEqual(range(0, 40));
    expect(rebuilt).toMatchObject({ more: false, lost: false });
    const gaps = engine.database.raw.prepare("SELECT COUNT(*) AS n FROM message_history_gaps").get() as { n: number };
    expect(gaps.n).toBe(0);
  });

  it("says the oldest messages are lost when the event log no longer has them", async () => {
    const engine = makeEngine(longChatCopy());
    await engine.history({ threadIds: [threadId], limit: 1 });
    engine.database.execute("DELETE FROM message_archive");
    engine.database.execute("INSERT INTO message_history_gaps (thread_id, state) VALUES (?, 'unknown')", [threadId]);
    // The log was trimmed to keep a shorter history: its first 21 events are gone, this chat's first 19
    // messages among them (the other chat's first message is event 3).
    engine.database.execute("DELETE FROM events WHERE sequence <= 21");

    const page = await engine.history({ threadIds: [threadId], limit: 100 });
    expect(ids(page.messages)).toEqual(range(19, 40));
    expect(page).toMatchObject({ more: false, lost: true });
  });

  it("joins streamed text into one reply when rebuilding, as the projection does", async () => {
    const engine = makeEngine();
    await register(engine, "C:\\workspace");
    const piece = (index: number, text: string) =>
      engine.dispatchPromise({
        protocolVersion: 1,
        commandId: commandId(),
        command: {
          type: "thread.message",
          message: { messageId: `p${index}`, threadId, role: "assistant", turnId: "turn-1", text },
        },
      } as never);
    await say(engine, threadId, 0);
    await piece(1, "Hel");
    await piece(2, "lo.");
    for (let index = 3; index < MAX_MESSAGES_PER_THREAD + 5; index += 1) await say(engine, threadId, index * 2);
    await engine.history({ threadIds: [threadId], limit: 1 });
    engine.database.execute("DELETE FROM message_archive");
    engine.database.execute("INSERT INTO message_history_gaps (thread_id, state) VALUES (?, 'unknown')", [threadId]);

    const rebuilt = await engine.history({ threadIds: [threadId], limit: 10 });
    expect(rebuilt.messages.map((message) => message.text).slice(0, 2)).toEqual(["message 0", "Hello."]);
  });
});
