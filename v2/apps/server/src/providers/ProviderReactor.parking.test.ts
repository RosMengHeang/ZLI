import {
  CommandId,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type ThreadId as ThreadIdValue,
  WorktreeId,
} from "@zli-v2/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Database } from "../db/Database.js";
import { Engine } from "../orchestration/Engine.js";
import { ProviderReactor } from "./ProviderReactor.js";
import {
  type ProviderAdapter,
  type ProviderEvent,
  ProviderRegistry,
  ProviderService,
  type ProviderSession,
  type ProviderSessionStart,
  type ProviderTurnInput,
} from "./ProviderService.js";

const environment = {
  environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000a01"),
  label: "Parking test",
  protocolVersion: 1 as const,
  capabilities: { structuredProviders: true, eventReplay: true },
};
const worktreeId = WorktreeId.parse("00000000-0000-4000-8000-000000000a03");
const threadId = ThreadId.parse("00000000-0000-4000-8000-000000000a04");
const IDLE_STOP_MS = 30;
const AGENT_PID = 9001;

/** A provider whose sessions are processes: stopSession ends one, startSession starts another. */
class ProcessAdapter implements ProviderAdapter {
  readonly provider = "codex" as const;
  readonly capabilities = { structuredApproval: true, structuredUserInput: true };
  readonly listeners = new Set<(event: ProviderEvent) => void>();
  readonly startInputs: ProviderSessionStart[] = [];
  readonly turnInputs: ProviderTurnInput[] = [];
  running = false;
  stops = 0;
  turns = 0;

  async startSession(input: ProviderSessionStart): Promise<ProviderSession> {
    this.startInputs.push(input);
    this.running = true;
    const providerSessionId = input.resumeSessionId ?? `conv-${this.startInputs.length}`;
    return { threadId: input.threadId, provider: this.provider, cwd: input.cwd, status: "idle", providerSessionId };
  }
  async sendTurn(input: ProviderTurnInput): Promise<{ turnId: string }> {
    if (!this.running) throw new Error("No process to send to");
    this.turnInputs.push(input);
    this.turns += 1;
    return { turnId: `turn-${this.turns}` };
  }
  async interruptTurn(): Promise<void> {}
  async respondToRequest(): Promise<void> {}
  async respondToUserInput(): Promise<void> {}
  async stopSession(): Promise<void> {
    if (!this.running) throw new Error("No process to stop");
    this.running = false;
    this.stops += 1;
  }
  listSessions(): ReadonlyArray<ProviderSession> {
    return [];
  }
  hasSession(): boolean {
    return this.running;
  }
  async processId(_input: { threadId: ThreadIdValue }): Promise<number | undefined> {
    return AGENT_PID;
  }
  async readThread(input: { threadId: ThreadIdValue }) {
    return { threadId: input.threadId, turns: [] };
  }
  async rollbackThread(input: { threadId: ThreadIdValue }) {
    return { threadId: input.threadId, turns: [] };
  }
  async stopAll(): Promise<void> {
    this.running = false;
  }
  subscribe(listener: (event: ProviderEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(event: ProviderEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

const databases: Database[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

async function setup(
  idleStopMs = IDLE_STOP_MS,
  failedStopMs?: number,
  options: ConstructorParameters<typeof ProviderReactor>[3] = {},
) {
  const database = new Database({ path: ":memory:" });
  databases.push(database);
  const engine = new Engine({ database, environment });
  const adapter = new ProcessAdapter();
  const service = new ProviderService(new ProviderRegistry([adapter]));
  const reactor = new ProviderReactor(engine, service, undefined, {
    idleStopMs,
    ...(failedStopMs ? { failedStopMs } : {}),
    ...options,
  });
  let sequence = 0;
  const dispatch = (command: Parameters<Engine["dispatchPromise"]>[0]["command"]) => {
    sequence += 1;
    return engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse(`20000000-0000-4000-8000-0000000a${String(sequence).padStart(4, "0")}`),
      command,
    });
  };
  const thread = async () => (await engine.projection()).threads.find((entry) => entry.threadId === threadId);
  await dispatch({ type: "project.register", path: "C:\\workspace\\park" });
  const project = (await engine.projection()).projects[0];
  if (!project) throw new Error("Expected the registered project.");
  await dispatch({
    type: "worktree.create",
    worktreeId,
    projectId: ProjectId.parse(project.projectId),
    path: "C:\\workspace\\park-tree",
    workspaceRoot: "C:\\workspace",
    branch: "feature/park",
  });
  await dispatch({
    type: "thread.start",
    threadId,
    worktreeId,
    provider: "codex",
    cwd: "C:\\workspace\\park-tree",
    name: "Parker",
  });
  await reactor.waitForIdle();
  /** Sends one message and lets the turn finish, leaving the agent idle. */
  const turn = async (text: string) => {
    await dispatch({ type: "thread.send", threadId, text });
    await reactor.waitForIdle();
    adapter.emit({ type: "turn.completed", threadId, turnId: `turn-${adapter.turns}`, status: "completed" });
    await reactor.waitForIdle();
  };
  const idleLongEnough = async () => {
    await new Promise((resolve) => setTimeout(resolve, IDLE_STOP_MS * 4));
    await reactor.waitForIdle();
  };
  const done = async () => {
    reactor.stop();
    await service.stopAll();
    service.dispose();
  };
  return { engine, adapter, reactor, dispatch, thread, turn, idleLongEnough, done };
}

describe("ProviderReactor idle stop", () => {
  it("ends an idle agent's process and keeps the chat idle with its name", async () => {
    const { adapter, thread, turn, idleLongEnough, done } = await setup();
    await turn("hi");
    expect(adapter.running).toBe(true);

    await idleLongEnough();
    expect(adapter.running).toBe(false);
    expect(adapter.stops).toBe(1);
    expect(await thread()).toMatchObject({ status: "idle", name: "Parker", providerSessionId: "conv-1" });
    await done();
  });

  it("keeps an idle agent whose dev server still runs until that ends, unless the person stops the chat", async () => {
    const agent = { pid: AGENT_PID, ppid: 1, pgid: AGENT_PID, commandLine: "codex app-server" };
    const devServer = { pid: 9002, ppid: AGENT_PID, pgid: 9002, commandLine: "sh -c 'npm run dev'" };
    let list = [agent, devServer];
    const leftRunning = { processes: async () => list, listeners: async () => new Map() };
    const start = async () => {
      const context = await setup(IDLE_STOP_MS, undefined, { leftRunning });
      await context.dispatch({ type: "thread.send", threadId, text: "start the dev server" });
      await context.reactor.waitForIdle();
      context.adapter.emit({
        type: "activity",
        threadId,
        turnId: "turn-1",
        activity: { activityId: "s1", kind: "command", title: "npm run dev", status: "completed", background: true },
      });
      context.adapter.emit({ type: "turn.completed", threadId, turnId: "turn-1", status: "completed" });
      await context.reactor.waitForIdle();
      return context;
    };
    const first = await start();
    await first.idleLongEnough();
    expect(first.adapter.running).toBe(true);
    list = [agent];
    // The list read for the last check is shared for two seconds.
    await vi.waitFor(() => expect(first.adapter.running).toBe(false), 4_000);
    await first.done();

    list = [agent, devServer];
    const second = await start();
    await second.dispatch({ type: "thread.stop", threadId });
    await second.reactor.waitForIdle();
    expect(second.adapter.running).toBe(false);
    await second.done();
  });

  it("parks an agent in the end when what it left running can never be read", async () => {
    let reads = 0;
    const processes = async () => {
      reads += 1;
      throw new Error("ps failed");
    };
    const context = await setup(IDLE_STOP_MS, undefined, {
      leftRunning: { processes, listeners: async () => new Map() },
    });
    await context.dispatch({ type: "thread.send", threadId, text: "hi" });
    await context.reactor.waitForIdle();
    context.adapter.emit({
      type: "activity",
      threadId,
      turnId: "turn-1",
      activity: { activityId: "s1", kind: "command", title: "npm run dev", status: "completed", background: true },
    });
    context.adapter.emit({ type: "turn.completed", threadId, turnId: "turn-1", status: "completed" });
    await vi.waitFor(() => expect(context.adapter.running).toBe(false), 2_000);
    expect(reads).toBe(3);
    await context.done();
  });

  it("starts the process again on the same conversation for the next message", async () => {
    const { adapter, dispatch, reactor, thread, turn, idleLongEnough, done } = await setup();
    await turn("hi");
    await idleLongEnough();
    expect(adapter.running).toBe(false);

    await dispatch({ type: "thread.send", threadId, text: "again" });
    await reactor.waitForIdle();
    expect(adapter.running).toBe(true);
    expect(adapter.startInputs.map((input) => input.resumeSessionId)).toEqual([undefined, "conv-1"]);
    expect(adapter.turnInputs.map((input) => input.text)).toEqual(["hi", "again"]);
    expect((await thread())?.status).toBe("working");
    await done();
  });

  it("marks a parked agent stopped when the person stops it", async () => {
    const { adapter, dispatch, reactor, thread, turn, idleLongEnough, done } = await setup();
    await turn("hi");
    await idleLongEnough();

    await dispatch({ type: "thread.stop", threadId });
    await reactor.waitForIdle();
    expect((await thread())?.status).toBe("stopped");
    expect(adapter.stops).toBe(1);
    await done();
  });

  it("keeps a working agent's process however long the turn runs", async () => {
    const { adapter, dispatch, reactor, idleLongEnough, done } = await setup();
    await dispatch({ type: "thread.send", threadId, text: "long job" });
    await reactor.waitForIdle();
    await idleLongEnough();
    expect(adapter.running).toBe(true);
    await done();
  });

  it("keeps every process when idle stop is off", async () => {
    const { adapter, turn, idleLongEnough, done } = await setup(0);
    await turn("hi");
    await idleLongEnough();
    expect(adapter.running).toBe(true);
    await done();
  });
});

/** Three chats each take one turn and go idle; resolves which still have their process. */
async function threeIdleAgents(
  options: ConstructorParameters<typeof ProviderReactor>[3],
  settleMs = 0,
  /** What a command in every chat printed. */
  printed?: string,
) {
  const database = new Database({ path: ":memory:" });
  databases.push(database);
  const engine = new Engine({ database, environment });
  const adapters = new Map<string, boolean>();
  const adapter = new (class extends ProcessAdapter {
    override async startSession(input: ProviderSessionStart): Promise<ProviderSession> {
      adapters.set(input.threadId, true);
      return super.startSession(input);
    }
    override async stopSession(input?: { threadId: ThreadIdValue }): Promise<void> {
      if (input) adapters.set(input.threadId, false);
      this.stops += 1;
    }
    override hasSession(input?: { threadId: ThreadIdValue }): boolean {
      return input ? adapters.get(input.threadId) === true : false;
    }
    /** 9001, 9002 and 9003, in the order the chats start. */
    override async processId(input: { threadId: ThreadIdValue }): Promise<number | undefined> {
      return AGENT_PID + [...adapters.keys()].indexOf(input.threadId);
    }
  })();
  const service = new ProviderService(new ProviderRegistry([adapter]));
  const reactor = new ProviderReactor(engine, service, undefined, options);
  let sequence = 0;
  const dispatch = (command: Parameters<Engine["dispatchPromise"]>[0]["command"]) => {
    sequence += 1;
    return engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse(`40000000-0000-4000-8000-0000000a${String(sequence).padStart(4, "0")}`),
      command,
    });
  };
  await dispatch({ type: "project.register", path: "C:workspacewarm" });
  const project = (await engine.projection()).projects[0];
  if (!project) throw new Error("Expected the registered project.");
  await dispatch({
    type: "worktree.create",
    worktreeId,
    projectId: ProjectId.parse(project.projectId),
    path: "C:workspacewarm-tree",
    workspaceRoot: "C:workspace",
    branch: "feature/warm",
  });
  const ids = [1, 2, 3].map((index) => ThreadId.parse(`00000000-0000-4000-8000-000000000b1${index}`));
  for (const [index, id] of ids.entries()) {
    await dispatch({
      type: "thread.start",
      threadId: id,
      worktreeId,
      provider: "codex",
      cwd: "C:workspacewarm-tree",
      name: `Warm${index + 1}`,
      shareWorktree: true,
    });
    await reactor.waitForIdle();
    await dispatch({ type: "thread.send", threadId: id, text: "hi" });
    await reactor.waitForIdle();
    if (printed) {
      const activity = {
        activityId: "s1",
        kind: "command",
        title: "Run",
        detail: printed,
        status: "completed",
      } as const;
      adapter.emit({ type: "activity", threadId: id, turnId: `turn-${adapter.turns}`, activity });
    }
    adapter.emit({ type: "turn.completed", threadId: id, turnId: `turn-${adapter.turns}`, status: "completed" });
    await reactor.waitForIdle();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await new Promise((resolve) => setTimeout(resolve, settleMs));
  await reactor.waitForIdle();
  const running = ids.map((id) => adapters.get(id));
  const statuses = (await engine.projection()).threads.map((thread) => thread.status);
  reactor.stop();
  service.dispose();
  return { running, statuses };
}

describe("ProviderReactor warm limit", () => {
  it("gives back the process of the agent idle longest once more agents are idle than the limit", async () => {
    const { running, statuses } = await threeIdleAgents({ idleStopMs: 0, maxWarmAgents: 2 });
    expect(running).toEqual([false, true, true]);
    expect(statuses).toEqual(["idle", "idle", "idle"]);
  });

  it("keeps only the agent whose own server listens on a port that every chat printed", async () => {
    let lookups = 0;
    const leftRunning = {
      processes: async () => [
        ...[9001, 9002, 9003].map((pid) => ({ pid, ppid: 1, pgid: pid, commandLine: "codex app-server" })),
        // Started with `&`: its shell ended, so only the group says which agent it belongs to.
        { pid: 9100, ppid: 1, pgid: 9002, commandLine: "node vite" },
      ],
      listeners: async () => {
        lookups += 1;
        return new Map([[5173, new Set([9100])]]);
      },
    };
    const options = { idleStopMs: 60_000, maxWarmAgents: 0, memoryLow: () => true, memorySweepMs: 40, leftRunning };
    const { running } = await threeIdleAgents(options, 120, "  Local:   http://localhost:5173/");
    // The third is the one used last, which a low-memory sweep keeps anyway.
    expect(running.slice(0, 2)).toEqual([false, true]);
    expect(lookups).toBe(1);
  });

  it("keeps only the agent used last running while the machine is short of memory", async () => {
    const options = { idleStopMs: 60_000, maxWarmAgents: 0, memoryLow: () => true, memorySweepMs: 5 };
    const { running, statuses } = await threeIdleAgents(options, 40);
    expect(running).toEqual([false, false, true]);
    expect(statuses).toEqual(["idle", "idle", "idle"]);
  });

  it("leaves idle agents running while memory is plentiful", async () => {
    const options = { idleStopMs: 60_000, maxWarmAgents: 0, memoryLow: () => false, memorySweepMs: 5 };
    const { running } = await threeIdleAgents(options, 40);
    expect(running).toEqual([true, true, true]);
  });
});

describe("ProviderReactor failed chats", () => {
  const failTurn = async ({ adapter, dispatch, reactor }: Awaited<ReturnType<typeof setup>>) => {
    await dispatch({ type: "thread.send", threadId, text: "hi" });
    await reactor.waitForIdle();
    adapter.emit({ type: "provider.error", threadId, message: "API error" });
    await reactor.waitForIdle();
  };

  it("ends a failed agent's process and keeps its error on the chat", async () => {
    const context = await setup();
    await failTurn(context);
    expect(context.adapter.running).toBe(true);

    await context.idleLongEnough();
    expect(context.adapter.running).toBe(false);
    expect(context.adapter.stops).toBe(1);
    expect(await context.thread()).toMatchObject({ status: "failed", providerSessionId: "conv-1" });
    expect((await context.thread())?.errorMessage).toContain("API error");
    await context.done();
  });

  it("resumes the same conversation when a message follows", async () => {
    const context = await setup();
    await failTurn(context);
    await context.idleLongEnough();

    await context.dispatch({ type: "thread.send", threadId, text: "again" });
    await context.reactor.waitForIdle();
    expect(context.adapter.running).toBe(true);
    expect(context.adapter.startInputs.map((input) => input.resumeSessionId)).toEqual([undefined, "conv-1"]);
    expect(context.adapter.turnInputs.map((input) => input.text)).toEqual(["hi", "again"]);
    await context.done();
  });

  it("leaves the new process alone when a message arrives before the old one is ended", async () => {
    const context = await setup();
    await failTurn(context);
    await context.dispatch({ type: "thread.send", threadId, text: "again" });
    await context.reactor.waitForIdle();
    await context.idleLongEnough();
    expect(context.adapter.running).toBe(true);
    expect((await context.thread())?.status).toBe("working");
    await context.done();
  });

  it("ends a failed agent's process while messages wait in its queue", async () => {
    const context = await setup();
    await context.dispatch({ type: "thread.send", threadId, text: "hi" });
    await context.reactor.waitForIdle();
    await context.dispatch({ type: "thread.queue", threadId, queueId: "queued-1", text: "next" });
    context.adapter.emit({ type: "provider.error", threadId, message: "API error" });
    await context.reactor.waitForIdle();
    await context.idleLongEnough();
    expect(context.adapter.running).toBe(false);
    expect((await context.engine.projection()).queuedMessages).toHaveLength(1);

    await context.dispatch({ type: "thread.wake", threadId });
    await context.reactor.waitForIdle();
    expect(context.adapter.running).toBe(true);
    expect(context.adapter.turnInputs.map((input) => input.text)).toEqual(["hi", "next"]);
    await context.done();
  });

  it("keeps the process while the agent still reports work", async () => {
    const context = await setup(200);
    await failTurn(context);
    for (let step = 0; step < 6; step += 1) {
      await new Promise((resolve) => setTimeout(resolve, 60));
      context.adapter.emit({ type: "assistant.delta", threadId, turnId: "turn-1", text: "still here" });
    }
    await context.reactor.waitForIdle();
    expect(context.adapter.running).toBe(true);
    await context.done();
  });

  it("gives a failed agent that left a command running the full idle time", async () => {
    const context = await setup(600, IDLE_STOP_MS);
    await context.dispatch({ type: "thread.send", threadId, text: "hi" });
    await context.reactor.waitForIdle();
    context.adapter.emit({
      type: "activity",
      threadId,
      turnId: "turn-1",
      activity: { activityId: "step-1", kind: "command", title: "npm run dev", status: "completed", background: true },
    });
    await context.reactor.waitForIdle();
    expect((await context.engine.projection()).activities?.[0]?.background).toBe(true);
    context.adapter.emit({ type: "provider.error", threadId, message: "API error" });
    await context.reactor.waitForIdle();

    await context.idleLongEnough();
    expect(context.adapter.running).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 900));
    await context.reactor.waitForIdle();
    expect(context.adapter.running).toBe(false);
    await context.done();
  });
});
