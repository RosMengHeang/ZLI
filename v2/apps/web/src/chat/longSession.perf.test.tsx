// @vitest-environment jsdom

import { ProjectionStore } from "@zli-v2/client-runtime";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  RuntimeEventEnvelope,
  type RuntimeProjection,
  type ThreadMessageProjection,
  type ThreadProjection,
} from "@zli-v2/contracts";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { describe, it } from "vitest";

import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import { entriesForThread } from "../runtime/runtimeStore.js";
import { ChatView } from "./ChatView.js";

/*
 * What a long chat costs the renderer, with ten long chats loaded: opening one, a streamed token, every chat
 * streaming at once, a typed key, stopping, drawing older rows, reading older history, and switching. jsdom has
 * no layout or paint, so these count React and DOM work only; a browser adds its own on top. Each step is timed
 * until React has committed and run the effects that follow.
 *
 * Run from apps/web: ZLI_PERF=1 pnpm vitest run -c vitest.perf.config.ts
 * ZLI_PERF_CHATS, ZLI_PERF_MESSAGES and ZLI_PERF_ROUNDS change the sizes; ZLI_PERF_OUT=<file> appends the
 * results as JSON lines; ZLI_PERF_PROFILE=<file> writes a CPU profile of the streaming rounds.
 */

/** The web package has no Node types; these are the few Node pieces the measurements use. */
type NodeFs = { appendFileSync(path: string, text: string): void; writeFileSync(path: string, text: string): void };
type Profiler = { connect(): void; disconnect(): void; post(method: string): Promise<{ profile?: unknown }> };
const env = import.meta.env as Record<string, string | undefined>;
const nodeImport = (name: string) => import(/* @vite-ignore */ name);
const afterTask = () =>
  new Promise((resolve) =>
    (globalThis as unknown as { setImmediate(next: () => void): void }).setImmediate(() => resolve(undefined)),
  );

const enabled = env.ZLI_PERF === "1";
const CHATS = Number(env.ZLI_PERF_CHATS ?? 10);
const PER_CHAT = Number(env.ZLI_PERF_MESSAGES ?? 1_000);
const ROUNDS = Number(env.ZLI_PERF_ROUNDS ?? 40);

const projectId = ProjectId.parse("00000000-0000-4000-8000-000000000010");
const worktreeId = "00000000-0000-4000-8000-000000000011";
const environmentId = EnvironmentId.parse("00000000-0000-4000-8000-000000000001");
const chatId = (chat: number) => `00000000-0000-4000-8000-c${String(chat).padStart(11, "0")}`;

const reply = [
  "The retry now lives in the queue worker, so a dropped socket no longer loses the turn.",
  "",
  "```ts",
  "export function retry(attempt: number): number {",
  "  return Math.min(30_000, 2 ** attempt * 100);",
  "}",
  "```",
  "",
  "- `pnpm test` passes",
  "- The **flaky** reconnect test is fixed in `src/socket.ts`",
].join("\n");

function message(threadId: string, index: number): ThreadMessageProjection {
  const user = index % 2 === 0;
  return {
    messageId: `${threadId}-m${index}`,
    threadId,
    role: user ? "user" : "assistant",
    turnId: `${threadId}-turn${Math.floor(index / 2)}`,
    text: user ? `Why does the build fail on step ${index}?` : reply,
  } as ThreadMessageProjection;
}

function thread(threadId: string): ThreadProjection {
  return { threadId, worktreeId, provider: "droid", status: "working", capabilities: {} } as ThreadProjection;
}

function seeded(): RuntimeProjection {
  const ids = Array.from({ length: CHATS }, (_, chat) => chatId(chat));
  const messages: ThreadMessageProjection[] = [];
  for (let index = 0; index < PER_CHAT; index += 1) for (const id of ids) messages.push(message(id, index));
  return {
    environment: { environmentId, label: "Local", protocolVersion: 1, capabilities: {} },
    projects: [{ projectId, path: "C:/repo", name: "repo" }],
    worktrees: [
      { worktreeId, projectId, path: "C:/repo", branch: "main", status: "ready" },
    ] as RuntimeProjection["worktrees"],
    threads: ids.map(thread),
    terminals: [],
    browserTabs: [],
    attention: [],
    lastSequence: 1,
    providers: [{ provider: "droid", displayName: "Droid", status: "found", path: "droid" }],
    messages,
  };
}

/** The projection after a token lands in each of `threadIds`, one streaming reply per chat. */
function withTokens(
  projection: RuntimeProjection,
  threadIds: readonly string[],
  round: number,
  reply = "live",
): RuntimeProjection {
  const live = new Set(threadIds.map((id) => `${id}-${reply}`));
  const kept = (projection.messages ?? []).filter((entry) => !live.has(entry.messageId));
  const tokens = threadIds.map(
    (threadId) =>
      ({
        ...message(threadId, PER_CHAT + 1),
        messageId: `${threadId}-${reply}`,
        turnId: `${threadId}-${reply}-turn`,
        text: "token ".repeat(round + 1),
      }) as ThreadMessageProjection,
  );
  return { ...projection, messages: [...kept, ...tokens], lastSequence: projection.lastSequence + 1 };
}

/** Runs `work`, then waits for the effects React runs after the commit. */
async function settle(work: () => void): Promise<number> {
  const started = performance.now();
  flushSync(work);
  await afterTask();
  await afterTask();
  return performance.now() - started;
}

function stats(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
  return { n: samples.length, p50: +at(0.5).toFixed(2), p95: +at(0.95).toFixed(2), max: +at(1).toFixed(2) };
}

let out: NodeFs | undefined;

/** Prints one JSON line per measurement, and appends it to ZLI_PERF_OUT when set. */
function report(name: string, value: unknown) {
  const line = JSON.stringify({ bench: name, chats: CHATS, perChat: PER_CHAT, ...(value as object) });
  console.log(line);
  if (out && env.ZLI_PERF_OUT) out.appendFileSync(env.ZLI_PERF_OUT, `${line}\n`);
}

describe.skipIf(!enabled)("long chat rendering", () => {
  it("folds a streamed token into the store and finds each chat's messages", async () => {
    if (env.ZLI_PERF_OUT) out = (await nodeImport("node:fs")) as NodeFs;
    const store = new ProjectionStore();
    store.replaceValidated(seeded());
    let sequence = store.current()?.lastSequence ?? 0;
    const fold: number[] = [];
    const select: number[] = [];
    entriesForThread(store.current()?.messages, chatId(0));
    for (let round = 0; round < ROUNDS * 5; round += 1) {
      const envelope = RuntimeEventEnvelope.parse({
        protocolVersion: 1,
        eventId: `00000000-0000-4000-8000-${String(round + 10).padStart(12, "0")}`,
        sequence: ++sequence,
        occurredAt: "2026-12-01T00:00:00.000Z",
        environmentId,
        event: {
          type: "thread.message.appended",
          message: {
            messageId: `live-${round}`,
            threadId: chatId(0),
            turnId: "live",
            role: "assistant",
            text: "token ",
          },
        },
      });
      let started = performance.now();
      store.applyValidated(envelope);
      fold.push(performance.now() - started);
      started = performance.now();
      for (let chat = 0; chat < CHATS; chat += 1) entriesForThread(store.current()?.messages, chatId(chat));
      select.push(performance.now() - started);
    }
    report("store.foldToken", stats(fold));
    report("store.selectAllChats", stats(select));
  });

  it("opens, streams, takes typing, stops, shows older rows, and switches", async () => {
    if (env.ZLI_PERF_OUT) out = (await nodeImport("node:fs")) as NodeFs;
    let projection = seeded();
    let push: ((next: RuntimeProjection) => void) | undefined;
    const bridge = {
      runtime: {
        dispatch: async () => ({ commandId: CommandId.parse("00000000-0000-4000-8000-000000000099"), accepted: true }),
        getProjection: async () => projection,
        onProjection: (listener: (next: RuntimeProjection) => void) => {
          push = listener;
          return () => undefined;
        },
        attachTerminal: async () => ({ accepted: true }),
        onTerminal: () => () => undefined,
      },
    } as unknown as ZliBridge;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const view = (shown: ThreadProjection) => (
      <RuntimeProvider bridge={bridge}>
        <ChatView
          projection={projection}
          thread={shown}
          worktree={projection.worktrees[0]}
          onOpenDiff={() => undefined}
          onRestart={() => undefined}
          active
        />
      </RuntimeProvider>
    );
    const own = chatId(0);
    const ownThread = () => projection.threads.find((entry) => entry.threadId === own) as ThreadProjection;

    const opened = await settle(() => root.render(view(ownThread())));
    report("chat.open", { ms: +opened.toFixed(1), articles: container.querySelectorAll("article").length });
    // Code blocks load their highlighter on first use. Under vitest that import is slow and lands in the
    // next updates, unlike the bundled app; it is waited out so the rounds below time the chat itself.
    await new Promise((resolve) => setTimeout(resolve, 1_000));

    const profileTo = env.ZLI_PERF_PROFILE;
    const inspector: Profiler | undefined = profileTo
      ? new ((await nodeImport("node:inspector/promises")) as { Session: new () => Profiler }).Session()
      : undefined;
    if (inspector) {
      inspector.connect();
      await inspector.post("Profiler.enable");
      await inspector.post("Profiler.start");
    }
    const streamed: number[] = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      projection = withTokens(projection, [own], round);
      streamed.push(await settle(() => push?.(projection)));
    }
    report("chat.streamToken", stats(streamed));
    if (env.ZLI_PERF_SAMPLES) {
      report("chat.streamToken.samples", { samples: streamed.map((value) => +value.toFixed(1)) });
      const next: number[] = [];
      for (let round = 0; round < 10; round += 1) {
        projection = withTokens(projection, [own], round, "second");
        next.push(await settle(() => push?.(projection)));
      }
      report("chat.secondReply.samples", { samples: next.map((value) => +value.toFixed(1)) });
    }
    if (inspector && profileTo) {
      const { profile } = await inspector.post("Profiler.stop");
      ((await nodeImport("node:fs")) as NodeFs).writeFileSync(profileTo, JSON.stringify(profile));
      inspector.disconnect();
    }

    const elsewhere: number[] = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      projection = withTokens(projection, [chatId(1)], round);
      elsewhere.push(await settle(() => push?.(projection)));
    }
    report("chat.otherChatToken", stats(elsewhere));

    // Every chat streams at once: one token in each per update.
    const everyone = projection.threads.map((entry) => entry.threadId);
    const together: number[] = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      projection = withTokens(projection, everyone, ROUNDS + round);
      together.push(await settle(() => push?.(projection)));
    }
    report("chat.allChatsToken", stats(together));

    const textarea = container.querySelector<HTMLTextAreaElement>("textarea");
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    const typed: number[] = [];
    let text = "";
    for (let round = 0; round < ROUNDS; round += 1) {
      text += "a";
      typed.push(
        await settle(() => {
          setter?.call(textarea, text);
          textarea?.dispatchEvent(new Event("input", { bubbles: true }));
        }),
      );
    }
    report("chat.keystroke", stats(typed));

    // The agent stops mid-turn: the time until the chat shows it.
    const stopped = { ...ownThread(), status: "stopped" } as ThreadProjection;
    projection = {
      ...projection,
      threads: projection.threads.map((entry) => (entry.threadId === own ? stopped : entry)),
      lastSequence: projection.lastSequence + 1,
    };
    const stopMs = await settle(() => {
      push?.(projection);
      root.render(view(stopped));
    });
    report("chat.stopShown", { ms: +stopMs.toFixed(2) });

    // Scrolling up draws older rows a window at a time.
    const earlier: number[] = [];
    for (let round = 0; round < 5; round += 1) {
      const more = [...container.querySelectorAll("button")].find((button) =>
        button.textContent?.includes("Show earlier messages"),
      );
      if (!more) break;
      earlier.push(await settle(() => more.click()));
    }
    report("chat.showEarlierRows", stats(earlier));

    const switchProfile = env.ZLI_PERF_PROFILE_SWITCH;
    const switchInspector: Profiler | undefined = switchProfile
      ? new ((await nodeImport("node:inspector/promises")) as { Session: new () => Profiler }).Session()
      : undefined;
    if (switchInspector) {
      switchInspector.connect();
      await switchInspector.post("Profiler.enable");
      await switchInspector.post("Profiler.start");
    }
    const switched: number[] = [];
    for (let round = 0; round < Math.min(ROUNDS, 12); round += 1) {
      const target = projection.threads[(round % (CHATS - 1)) + 1] as ThreadProjection;
      switched.push(await settle(() => root.render(view(target))));
    }
    report("chat.switch", stats(switched));
    if (switchInspector && switchProfile) {
      const { profile } = await switchInspector.post("Profiler.stop");
      ((await nodeImport("node:fs")) as NodeFs).writeFileSync(switchProfile, JSON.stringify(profile));
      switchInspector.disconnect();
    }
    root.unmount();
  }, 600_000);

  it("scrolls a 10,000-message chat all the way up, then streams and takes typing", async () => {
    if (env.ZLI_PERF_OUT) out = (await nodeImport("node:fs")) as NodeFs;
    const STORED = Number(env.ZLI_PERF_STORED ?? 9_000);
    const own = chatId(0);
    // The runtime's stored messages, older than the ones the projection keeps.
    const stored = Array.from({ length: STORED }, (_, index) => ({
      ...message(own, index),
      messageId: `${own}-old${index}`,
      turnId: `${own}-old-turn${Math.floor(index / 2)}`,
    }));
    let projection = seeded();
    let push: ((next: RuntimeProjection) => void) | undefined;
    const reads: number[] = [];
    const bridge = {
      runtime: {
        dispatch: async (request: { command: { type: string; before?: string; limit?: number } }) => {
          const command = request.command;
          let result: unknown;
          if (command.type === "thread.history") {
            const started = performance.now();
            const at = stored.findIndex((entry) => entry.messageId === command.before);
            const end = at === -1 ? stored.length : at;
            const from = Math.max(0, end - (command.limit ?? end));
            result = { messages: stored.slice(from, end), more: from > 0, lost: false };
            reads.push(performance.now() - started);
          }
          return { commandId: CommandId.parse("00000000-0000-4000-8000-000000000099"), accepted: true, result };
        },
        getProjection: async () => projection,
        onProjection: (listener: (next: RuntimeProjection) => void) => {
          push = listener;
          return () => undefined;
        },
        attachTerminal: async () => ({ accepted: true }),
        onTerminal: () => () => undefined,
      },
    } as unknown as ZliBridge;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const shown = { ...thread(own), status: "idle" } as ThreadProjection;
    await settle(() =>
      root.render(
        <RuntimeProvider bridge={bridge}>
          <ChatView
            projection={projection}
            thread={shown}
            worktree={projection.worktrees[0]}
            onOpenDiff={() => undefined}
            onRestart={() => undefined}
            active
          />
        </RuntimeProvider>,
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 1_000));

    // Each step up: draw held rows, or read the next stored page and draw its first rows.
    const steps: number[] = [];
    for (let step = 0; step < 2_000; step += 1) {
      const more = [...container.querySelectorAll("button")].find(
        (button) => button.textContent === "Show earlier messages",
      );
      if (!more) break;
      const started = performance.now();
      flushSync(() => more.click());
      // A stored page arrives after the read resolves; wait until the button is back or the history ends.
      for (let wait = 0; wait < 50; wait += 1) {
        await afterTask();
        if (!container.querySelector("[aria-busy='true']")) break;
      }
      await afterTask();
      steps.push(performance.now() - started);
    }
    const articles = container.querySelectorAll("article").length;
    report("history.stepUp", { ...stats(steps), pages: reads.length, articles });

    const historyProfile = env.ZLI_PERF_PROFILE_HISTORY;
    const historyInspector: Profiler | undefined = historyProfile
      ? new ((await nodeImport("node:inspector/promises")) as { Session: new () => Profiler }).Session()
      : undefined;
    if (historyInspector) {
      historyInspector.connect();
      await historyInspector.post("Profiler.enable");
      await historyInspector.post("Profiler.start");
    }
    const streamed: number[] = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      projection = withTokens(projection, [own], round);
      streamed.push(await settle(() => push?.(projection)));
    }
    report("history.streamToken", stats(streamed));
    if (historyInspector && historyProfile) {
      const { profile } = await historyInspector.post("Profiler.stop");
      ((await nodeImport("node:fs")) as NodeFs).writeFileSync(historyProfile, JSON.stringify(profile));
      historyInspector.disconnect();
    }

    const textarea = container.querySelector<HTMLTextAreaElement>("textarea");
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    const typed: number[] = [];
    let text = "";
    for (let round = 0; round < ROUNDS; round += 1) {
      text += "a";
      typed.push(
        await settle(() => {
          setter?.call(textarea, text);
          textarea?.dispatchEvent(new Event("input", { bubbles: true }));
        }),
      );
    }
    report("history.keystroke", stats(typed));
    root.unmount();
  }, 1_800_000);
});
