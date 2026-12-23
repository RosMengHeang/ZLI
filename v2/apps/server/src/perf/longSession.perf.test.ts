import { appendFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import {
  CommandId,
  EnvironmentId,
  type RuntimeEventEnvelope,
  RuntimeProjection,
  type ThreadMessageProjection,
} from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { Database } from "../db/Database.js";
import { Engine, type ProjectEvent } from "../orchestration/Engine.js";
import { createEmptyProjection, projectEvent } from "../orchestration/projector.js";

/*
 * Long-session costs measured without a window: 10 chats with long histories, one of them streaming.
 * Run from apps/server with ZLI_PERF=1 vitest run src/perf/longSession.perf.test.ts. Numbers print as JSON lines.
 */
const enabled = process.env.ZLI_PERF === "1";
const CHATS = Number(process.env.ZLI_PERF_CHATS ?? 10);
const PER_CHAT = Number(process.env.ZLI_PERF_MESSAGES ?? 1_000);
const DELTAS = Number(process.env.ZLI_PERF_DELTAS ?? 400);

const environment = {
  environmentId: EnvironmentId.parse("00000000-0000-4000-8000-00000000be01"),
  label: "Long session bench",
  protocolVersion: 1 as const,
  capabilities: { structuredProviders: true, eventReplay: true },
};

const paragraph =
  "The change moves the retry into the queue worker, so a dropped socket no longer loses the turn. `pnpm test` passes. ";

function message(threadId: string, index: number): ThreadMessageProjection {
  const user = index % 2 === 0;
  return {
    messageId: `${threadId}-m${index}`,
    threadId,
    role: user ? "user" : "assistant",
    ...(user ? {} : { turnId: `${threadId}-turn${index}` }),
    text: user ? `Question ${index}: why does the build fail?` : paragraph.repeat(1 + (index % 6)),
  } as ThreadMessageProjection;
}

const chatId = (chat: number) => `00000000-0000-4000-8000-c${String(chat).padStart(11, "0")}`;

function thread(threadId: string) {
  return {
    threadId,
    worktreeId: "00000000-0000-4000-8000-00000000be02",
    provider: "claude-code",
    status: "working",
    capabilities: {},
  } as never;
}

function seeded(): RuntimeProjection {
  const threads = Array.from({ length: CHATS }, (_, chat) => chatId(chat));
  const messages: ThreadMessageProjection[] = [];
  for (let index = 0; index < PER_CHAT; index += 1) for (const id of threads) messages.push(message(id, index));
  return { ...createEmptyProjection(environment), threads: threads.map(thread), messages };
}

function envelope(sequence: number, event: unknown): RuntimeEventEnvelope {
  return {
    protocolVersion: 1,
    eventId: `00000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`,
    sequence,
    occurredAt: "2026-12-01T00:00:00.000Z",
    environmentId: environment.environmentId,
    event,
  } as unknown as RuntimeEventEnvelope;
}

function delta(threadId: string, turn: number, piece: number): ThreadMessageProjection {
  return {
    messageId: `${threadId}-live${turn}-${piece}`,
    threadId,
    turnId: `${threadId}-live${turn}`,
    role: "assistant",
    text: "token ",
  } as ThreadMessageProjection;
}

function stats(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
  return { n: samples.length, p50: +at(0.5).toFixed(3), p95: +at(0.95).toFixed(3), max: +at(1).toFixed(3) };
}

/** Prints one JSON line per measurement, and appends it to ZLI_PERF_OUT when set. */
function report(name: string, value: unknown) {
  const line = JSON.stringify({ bench: name, chats: CHATS, perChat: PER_CHAT, ...(value as object) });
  process.stdout.write(`${line}\n`);
  if (process.env.ZLI_PERF_OUT) appendFileSync(process.env.ZLI_PERF_OUT, `${line}\n`);
}

describe.skipIf(!enabled)("long session costs", () => {
  it("server projector, per streamed token", () => {
    let projection = seeded();
    let sequence = projection.lastSequence;
    const samples: number[] = [];
    for (let piece = 0; piece < DELTAS; piece += 1) {
      const event = { type: "thread.message.appended", message: delta(chatId(0), 0, piece) };
      const started = performance.now();
      projection = projectEvent(projection, envelope(++sequence, event));
      samples.push(performance.now() - started);
    }
    report("projector.delta", stats(samples));
  });

  it("server projector, per new message", () => {
    let projection = seeded();
    let sequence = projection.lastSequence;
    const samples: number[] = [];
    for (let index = 0; index < DELTAS; index += 1) {
      const event = { type: "thread.message.appended", message: message(chatId(0), PER_CHAT + index) };
      const started = performance.now();
      projection = projectEvent(projection, envelope(++sequence, event));
      samples.push(performance.now() - started);
    }
    report("projector.newMessage", stats(samples));
  });

  it("snapshot a client loads on connect", () => {
    const projection = seeded();
    let started = performance.now();
    const json = JSON.stringify(projection);
    const stringify = performance.now() - started;
    started = performance.now();
    const parsed = RuntimeProjection.parse(JSON.parse(json));
    const parse = performance.now() - started;
    expect(parsed.messages?.length).toBe(CHATS * PER_CHAT);
    report("snapshot", { bytes: json.length, stringifyMs: +stringify.toFixed(1), parseMs: +parse.toFixed(1) });
  });

  it("engine commit, per streamed token, with snapshots", async () => {
    const database = new Database({ path: ":memory:" });
    const seed = seeded();
    // The first event plants the seeded chats, as if they had been there all along.
    const withSeed: ProjectEvent = (projection, entry) =>
      entry.sequence === 1
        ? { ...projectEvent(projection, entry), threads: seed.threads, messages: seed.messages }
        : projectEvent(projection, entry);
    const engine = new Engine({ database, environment, projectEvent: withSeed });
    await engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse("40000000-0000-4000-8000-000000000001"),
      command: { type: "project.register", path: "C:\\workspace\\bench" },
    });
    await engine.flushProjection();
    const samples: number[] = [];
    for (let piece = 0; piece < DELTAS; piece += 1) {
      const started = performance.now();
      await engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(`40000000-0000-4000-8000-${String(piece + 2).padStart(12, "0")}`),
        command: { type: "thread.message", message: delta(chatId(0), 0, piece) },
      } as never);
      samples.push(performance.now() - started);
    }
    report("engine.delta", stats(samples));
    const started = performance.now();
    await engine.flushProjection();
    report("engine.flush", { ms: +(performance.now() - started).toFixed(1) });
    const reopen = performance.now();
    await new Engine({ database, environment }).projection();
    report("engine.reopen", { ms: +(performance.now() - reopen).toFixed(1) });
    database.close();
  });
});

/*
 * Opt-in soak: 10 chats streaming for ZLI_SOAK_MS (8h is 28800000) into a file database, with a user
 * message after every reply so the histories pass the kept cap and spill into the archive. Each sample
 * window reports dispatch latency, an older-history read and the heap, so drift shows as a trend.
 * ZLI_SOAK_TOKENS_PER_S sets the pace per chat (default 30, 0 for as fast as possible).
 * From apps/server: ZLI_SOAK_MS=28800000 ZLI_SOAK_SAMPLE_MS=300000 ZLI_PERF_OUT=soak.jsonl
 *   node --expose-gc ../../node_modules/vitest/vitest.mjs run src/perf/longSession.perf.test.ts
 */
const SOAK_MS = Number(process.env.ZLI_SOAK_MS ?? 0);
const SOAK_SAMPLE_MS = Number(process.env.ZLI_SOAK_SAMPLE_MS ?? 60_000);
/** Tokens a second per chat; 0 streams as fast as commits allow. */
const SOAK_RATE = Number(process.env.ZLI_SOAK_TOKENS_PER_S ?? 30);
const SOAK_REPLY = 50;

describe.skipIf(!(SOAK_MS > 0))("long session soak", () => {
  it("keeps streaming latency, history reads and memory flat", { timeout: SOAK_MS + 600_000 }, async () => {
    const directory = mkdtempSync(join(tmpdir(), "zli-soak-"));
    const database = new Database({ path: join(directory, "soak.sqlite") });
    const seed = seeded();
    const withSeed: ProjectEvent = (projection, entry) =>
      entry.sequence === 1
        ? { ...projectEvent(projection, entry), threads: seed.threads, messages: seed.messages }
        : projectEvent(projection, entry);
    const engine = new Engine({ database, environment, projectEvent: withSeed });
    let command = 0;
    const dispatch = (body: unknown) => {
      command += 1;
      return engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(`50000000-0000-4000-8000-${String(command).padStart(12, "0")}`),
        command: body,
      } as never);
    };
    await dispatch({ type: "project.register", path: "C:\\workspace\\soak" });
    await engine.flushProjection();

    const threads = Array.from({ length: CHATS }, (_, chat) => chatId(chat));
    const ended = performance.now() + SOAK_MS;
    const windows: Array<{ p95: number; heapMb: number }> = [];
    let piece = 0;
    let turn = 0;
    while (performance.now() < ended) {
      const windowEnd = Math.min(ended, performance.now() + SOAK_SAMPLE_MS);
      const samples: number[] = [];
      while (performance.now() < windowEnd) {
        const tickStarted = performance.now();
        for (const threadId of threads) {
          const started = performance.now();
          await dispatch({ type: "thread.message", message: delta(threadId, turn, piece) });
          samples.push(performance.now() - started);
        }
        piece += 1;
        if (piece === SOAK_REPLY) {
          for (const threadId of threads)
            await dispatch({ type: "thread.message", message: message(threadId, PER_CHAT + turn * 2) });
          piece = 0;
          turn += 1;
        }
        // Lets the snapshot timer and anything else queued run, as the server would between tokens.
        const next = SOAK_RATE > 0 ? tickStarted + 1000 / SOAK_RATE - performance.now() : 0;
        await new Promise((resolve) => (next > 0 ? setTimeout(resolve, next) : setImmediate(resolve)));
      }
      const readStarted = performance.now();
      const page = await engine.history({ threadIds: [threads[0] as string], limit: 200 });
      const readMs = performance.now() - readStarted;
      globalThis.gc?.();
      const heapMb = +(process.memoryUsage().heapUsed / 1_048_576).toFixed(1);
      const window = stats(samples);
      windows.push({ p95: window.p95, heapMb });
      report("soak.window", {
        elapsedS: Math.round((SOAK_MS - (ended - performance.now())) / 1000),
        turns: turn,
        ...window,
        historyReadMs: +readMs.toFixed(1),
        historyPage: page.messages.length,
        heapMb,
        over50ms: samples.filter((sample) => sample > 50).length,
        walMb: +(
          (statSync(join(directory, "soak.sqlite-wal"), { throwIfNoEntry: false })?.size ?? 0) / 1_048_576
        ).toFixed(1),
        rssMb: +(process.memoryUsage().rss / 1_048_576).toFixed(1),
      });
    }
    await engine.flushProjection();
    database.close();
    rmSync(directory, { recursive: true, force: true });

    const first = windows[0];
    const last = windows.at(-1);
    report("soak.drift", { windows: windows.length, first, last });
    expect(windows.length).toBeGreaterThan(0);
  });
});
