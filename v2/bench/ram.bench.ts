import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { test } from "@playwright/test";

import { Database } from "../apps/server/src/db/Database.js";
import {
  closeApp,
  closeDesktop,
  createGitFixture,
  launchDesktop,
  stopDesktopDaemon,
} from "../tests/e2e/desktop-fixtures.js";
import { sampleTree } from "./processes.js";

/**
 * How much memory ZLI itself holds, without any agent CLI: a new install, and one with months of ended chats.
 * Each is measured at rest and while one chat streams. Results go to bench/results/ram-<label>.json.
 *
 *   ZLI_BENCH_RAM=1 ZLI_BENCH_LABEL=after pnpm bench
 */
const LABEL = process.env.ZLI_BENCH_LABEL ?? "run";
const CHATS = Number(process.env.ZLI_BENCH_CHATS ?? 120);
const STEPS_PER_CHAT = Number(process.env.ZLI_BENCH_STEPS ?? 230);
const SETTLE_MS = 12_000;
const STREAM_MS = 20_000;

type Row = Record<string, number>;

test("memory with and without chat history", async () => {
  const [empty, history] = await Promise.all([measure(0), measure(CHATS)]);
  const results = {
    label: LABEL,
    platform: process.platform,
    chats: CHATS,
    stepsPerChat: STEPS_PER_CHAT,
    empty,
    history,
  };
  const folder = join(import.meta.dirname, "results");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, `ram-${LABEL}.json`), `${JSON.stringify(results, null, 2)}\n`, "utf8");
  console.log(JSON.stringify(results, null, 2));
});

async function measure(chats: number): Promise<Record<string, Row>> {
  const { root, repo } = await createGitFixture();
  const liveThread = seed(join(root, "runtime.sqlite"), repo, Math.max(chats, 1), chats === 0 ? 0 : STEPS_PER_CHAT);
  // The first launch can convert older data once, so the one measured is the second.
  const first = await launchDesktop(repo, root);
  await wait(3_000);
  await closeApp(first);
  await stopDesktopDaemon(root);
  const fixture = await launchDesktop(repo, root);
  try {
    const pid = fixture.app.process().pid;
    const sample = async () => rowOf(await sampleTree(pid ? [pid] : [], root));
    await wait(SETTLE_MS);
    const rest = await sample();
    const streaming = fixture.page.evaluate(
      async ({ threadId, ms }) => {
        const until = Date.now() + ms;
        const detail = "output line\n".repeat(80);
        let sent = 0;
        while (Date.now() < until) {
          sent += 1;
          const activity = {
            activityId: `live-${sent >> 3}`,
            threadId,
            turnId: "live",
            kind: "command",
            title: "npm test",
          };
          const text = "Some streamed words. ";
          const command =
            sent % 2 === 0
              ? { type: "thread.activity", activity: { ...activity, status: "running", detail: `${sent}\n${detail}` } }
              : {
                  type: "thread.message",
                  message: { messageId: crypto.randomUUID(), threadId, turnId: "live", role: "assistant", text },
                };
          await window.zli?.runtime.dispatch({ protocolVersion: 1, commandId: crypto.randomUUID(), command } as never);
          await new Promise((resolve) => setTimeout(resolve, 60));
        }
        return sent;
      },
      { threadId: liveThread, ms: STREAM_MS },
    );
    const during: Row[] = [];
    let running = true;
    const events = streaming.finally(() => {
      running = false;
    });
    while (running) {
      during.push(await sample());
      await wait(1_000);
    }
    const sent = await events;
    await wait(SETTLE_MS);
    const after = await sample();
    const peak = during.reduce((best, row) => ((row.total ?? 0) > (best.total ?? 0) ? row : best));
    const cpu = ((after.cpuMs ?? 0) - (rest.cpuMs ?? 0)) / 1000;
    return { rest, peak, after, load: { eventsSent: sent, cpuSeconds: Math.round(cpu * 10) / 10 } };
  } finally {
    await closeDesktop(fixture);
  }
}

/** Private memory per process in MB: what only that process holds, so shared pages are not counted twice. */
function rowOf(sample: Awaited<ReturnType<typeof sampleTree>>): Row {
  const row: Row = { total: Math.round(sample.privateMb), workingSet: Math.round(sample.workingSetMb) };
  for (const entry of sample.processes) {
    const type = /--type=([\w-]+)/u.exec(entry.commandLine)?.[1];
    const script = /([\w-]+)\.js/u.exec(entry.commandLine)?.[1];
    const key = type ?? script ?? entry.name;
    row[key] = (row[key] ?? 0) + Math.round(entry.privateBytes / 1048576);
  }
  row.cpuMs = Math.round(sample.cpuMs);
  return row;
}

/** Fills a new database with ended chats shaped like real ones and returns the newest chat's id. */
function seed(path: string, repo: string, chats: number, steps: number): string {
  const environmentId = randomUUID();
  const projectId = randomUUID();
  const worktreeId = randomUUID();
  const now = new Date().toISOString();
  const threads: Array<Record<string, unknown>> = [];
  const messages: unknown[] = [];
  const activities: unknown[] = [];
  for (let chat = 0; chat < chats; chat += 1) {
    const threadId = randomUUID();
    // One chat after another over the last four weeks, the newest just now.
    const at = new Date(Date.now() - ((chats - 1 - chat) / chats) * 28 * 86_400_000).toISOString();
    threads.push({
      threadId,
      worktreeId,
      provider: "codex",
      status: "stopped",
      capabilities: {},
      sessionId: randomUUID(),
      createdAt: at,
      updatedAt: at,
    });
    messages.push({ messageId: randomUUID(), threadId, role: "user", text: `Chat ${chat}`, createdAt: at });
    for (let step = 0; step < steps; step += 1) {
      const turnId = `turn-${step >> 5}`;
      if (step % 20 === 0)
        messages.push({
          messageId: randomUUID(),
          threadId,
          turnId: `${turnId}-${step}`,
          role: "assistant",
          text: `Reply ${chat}.${step} `.repeat(90),
          createdAt: at,
        });
      activities.push({
        activityId: `${threadId}:${randomUUID()}`,
        threadId,
        turnId,
        kind: "command",
        title: `Run step ${chat}.${step}`,
        status: "completed",
        command: `node scripts/step.js --chat ${chat} --step ${step}`,
        detail: `${chat}.${step} output → `.repeat(60),
        input: [{ key: "command", value: `node step ${chat}.${step} `.repeat(12) }],
        startedAt: at,
        completedAt: at,
      });
    }
  }
  const projection = {
    environment: {
      environmentId,
      label: "Benchmark",
      protocolVersion: 1,
      capabilities: { structuredProviders: true, eventReplay: true },
    },
    projects: [{ projectId, name: "bench", path: repo }],
    worktrees: [{ worktreeId, projectId, path: repo, branch: "main", status: "ready" }],
    threads,
    messages,
    activities,
    terminals: [],
    browserTabs: [],
    attention: [],
    lastSequence: 1,
  };
  const database = new Database({ path });
  try {
    database.execute("DELETE FROM projection_rebuilds");
    const ready = {
      protocolVersion: 1,
      sequence: 1,
      eventId: randomUUID(),
      occurredAt: now,
      event: { type: "runtime.reactor.failed", reactor: "bench", message: "Seeded history." },
    };
    database.execute(
      "INSERT INTO events (sequence, event_id, command_id, event_type, event_version, event_json, occurred_at) VALUES (1, ?, NULL, ?, 1, ?, ?)",
      [ready.eventId, ready.event.type, JSON.stringify(ready), now],
    );
    const json = JSON.stringify(projection);
    console.log(`seeded ${chats} chats, ${(json.length / 1e6).toFixed(1)} MB`);
    database.execute("INSERT INTO projection_state (projection_id, revision, projection_json) VALUES (1, 1, ?)", [
      json,
    ]);
  } finally {
    database.close();
  }
  return String(threads.at(-1)?.threadId);
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
