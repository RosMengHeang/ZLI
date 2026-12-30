import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CommandId,
  type EnvironmentDescriptor,
  EnvironmentId,
  type RpcRequest,
  TerminalId,
  WorktreeId,
} from "@zli-v2/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

import { Database } from "../db/Database.js";
import { Engine } from "../orchestration/Engine.js";
import { projectEvent } from "../orchestration/projector.js";
import { type PtyProcess, TerminalService } from "../terminal/TerminalService.js";
import { RpcServer } from "./Server.js";

const environment: EnvironmentDescriptor = {
  environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000101"),
  label: "RPC test environment",
  protocolVersion: 1,
  capabilities: { eventReplay: true },
};

const resources: Array<{ database: Database; server: RpcServer }> = [];

async function makeServer() {
  const database = new Database({ path: ":memory:" });
  const engine = new Engine({ database, environment });
  const server = new RpcServer({ engine, environment, token: "test-token" });
  await server.start();
  resources.push({ database, server });
  return server;
}

/** A server over one stopped chat with one step, planted by the first event. */
async function quietChat(threadId: string) {
  const step = { activityId: "a1", threadId, kind: "command", title: "pnpm test", status: "completed" };
  const database = new Database({ path: ":memory:" });
  const engine = new Engine({
    database,
    environment,
    projectEvent: (projection, envelope) =>
      ({
        ...projectEvent(projection, envelope),
        ...(envelope.sequence === 1
          ? {
              threads: [{ threadId, worktreeId: threadId, provider: "codex", status: "stopped", capabilities: {} }],
              activities: [step],
            }
          : {}),
      }) as never,
  });
  const server = new RpcServer({ engine, environment, token: "test-token" });
  await server.start();
  resources.push({ database, server });
  await engine.dispatchPromise({
    protocolVersion: 1,
    commandId: CommandId.parse("00000000-0000-4000-8000-000000000180"),
    command: { type: "project.register", path: "C:/workspace/a" },
  });
  return { engine, server, step };
}

function nextMessage(socket: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const onMessage = (data: WebSocket.RawData) => {
      socket.off("error", onError);
      resolve(JSON.parse(data.toString()) as Record<string, unknown>);
    };
    const onError = (error: Error) => {
      socket.off("message", onMessage);
      reject(error);
    };
    socket.once("message", onMessage);
    socket.once("error", onError);
  });
}

async function connected(server: RpcServer) {
  const socket = new WebSocket(server.url());
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  socket.send(
    JSON.stringify({
      type: "hello",
      protocolVersion: 1,
      token: "test-token",
      environmentId: environment.environmentId,
    }),
  );
  await expect(nextMessage(socket)).resolves.toMatchObject({ type: "hello" });
  return socket;
}

type TerminalWire = {
  type: string;
  snapshot?: { chunks: Array<{ sequence: number }>; truncated: boolean };
  message?: { kind: string; chunk?: { sequence: number }; code?: number };
};

/** A window connected to a server with one running terminal, which the test prints to and ends. */
async function terminalWindow() {
  const terminalId = TerminalId.parse("00000000-0000-4000-8000-000000000190");
  let print: (data: string) => void = () => undefined;
  let end: (event: { code: number; signal: number | null }) => void = () => undefined;
  const pty: PtyProcess = {
    pid: 1,
    write: () => undefined,
    resize: () => undefined,
    kill: () => undefined,
    onData: (listener) => {
      print = listener;
      return () => undefined;
    },
    onExit: (listener) => {
      end = listener;
      return () => undefined;
    },
  };
  const terminalService = new TerminalService({ spawn: async () => pty });
  await terminalService.create({
    terminalId,
    worktreeId: WorktreeId.parse("00000000-0000-4000-8000-000000000191"),
    worktreePath: "/tmp",
    cwd: "/tmp",
    shell: "sh",
    cols: 80,
    rows: 24,
    title: "sh",
  });
  const database = new Database({ path: ":memory:" });
  const engine = new Engine({ database, environment });
  const server = new RpcServer({ engine, environment, token: "test-token", terminalService });
  await server.start();
  resources.push({ database, server });
  const socket = await connected(server);
  return {
    terminalId,
    terminalService,
    server,
    socket,
    print: (data: string) => print(data),
    end: (event: { code: number; signal: number | null }) => end(event),
  };
}

afterEach(async () => {
  for (const resource of resources.splice(0)) {
    await resource.server.stop();
    resource.database.close();
  }
});

/**
 * Sends other traffic to a client that is not reading until some has to wait, so what follows waits too. Windows takes
 * one send of any size at once, so a first large one alone would not. It stays under what holds terminal output back.
 */
async function fillConnection(client: WebSocket | undefined): Promise<void> {
  while (client && client.bufferedAmount < 100 * 1024) {
    client.send(JSON.stringify({ filler: "x".repeat(64 * 1024) }));
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("authenticated local RPC server", () => {
  it("authenticates the handshake and streams a projection subscription", async () => {
    const server = await makeServer();
    const socket = await connected(server);

    socket.send(JSON.stringify({ type: "subscribe", afterSequence: 0 }));
    await expect(nextMessage(socket)).resolves.toMatchObject({
      type: "projection",
      projection: { environment: { environmentId: environment.environmentId } },
    });
    socket.close();
  });

  it("does not replay events the subscription snapshot already contains", async () => {
    const database = new Database({ path: ":memory:" });
    const engine = new Engine({ database, environment });
    const server = new RpcServer({ engine, environment, token: "test-token" });
    await server.start();
    resources.push({ database, server });
    for (const [index, path] of ["C:/workspace/a", "C:/workspace/b"].entries()) {
      await engine.dispatchPromise({
        protocolVersion: 1,
        commandId: CommandId.parse(`00000000-0000-4000-8000-00000000017${index}`),
        command: { type: "project.register", path },
      });
    }
    const socket = await connected(server);

    socket.send(JSON.stringify({ type: "subscribe", afterSequence: 0 }));
    await expect(nextMessage(socket)).resolves.toMatchObject({ type: "projection", projection: { lastSequence: 2 } });
    socket.send(
      JSON.stringify({
        type: "command",
        request: {
          protocolVersion: 1,
          commandId: "00000000-0000-4000-8000-000000000172",
          command: { type: "project.register", path: "C:/workspace/c" },
        },
      }),
    );
    await expect(nextMessage(socket)).resolves.toMatchObject({ type: "event", envelope: { sequence: 3 } });
    socket.close();
  });

  it("keeps what is typed into an agent's masked question out of the event log", async () => {
    const threadId = "00000000-0000-4000-8000-0000000001a1";
    const database = new Database({ path: ":memory:" });
    const questions = [
      { id: "token", question: "Token?", isSecret: true },
      { id: "env", question: "Where?" },
    ];
    const engine = new Engine({
      database,
      environment,
      projectEvent: (projection, envelope) =>
        ({
          ...projectEvent(projection, envelope),
          ...(envelope.sequence === 1
            ? {
                threads: [{ threadId, worktreeId: threadId, provider: "codex", status: "waiting", capabilities: {} }],
                requests: [{ requestId: "r1", threadId, kind: "user-input", payload: { questions } }],
              }
            : {}),
        }) as never,
    });
    const holdAnswers = vi.fn();
    const server = new RpcServer({ engine, environment, token: "test-token", holdAnswers });
    await server.start();
    resources.push({ database, server });
    await engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse("00000000-0000-4000-8000-0000000001a2"),
      command: { type: "project.register", path: "C:/workspace/a" },
    });
    const logged: unknown[] = [];
    engine.subscribe((envelope) => logged.push(envelope.event));
    const socket = await connected(server);
    const answers = { token: "sk_masked", env: "staging" };
    const command = { type: "thread.user-input", threadId, requestId: "r1", answers };
    const commandId = "00000000-0000-4000-8000-0000000001a3";
    socket.send(JSON.stringify({ type: "command", request: { protocolVersion: 1, commandId, command } }));
    await vi.waitFor(() => expect(logged).toHaveLength(1));
    expect(logged[0]).toMatchObject({ answers: { token: "[hidden]", env: "staging" } });
    expect(holdAnswers).toHaveBeenCalledWith("r1", answers);

    // A secret card's value sent the old way is refused before anything is recorded.
    const old = { ...command, requestId: "zli-secret-1" };
    const retry = { protocolVersion: 1, commandId: "00000000-0000-4000-8000-0000000001a4", command: old };
    const replies: string[] = [];
    socket.on("message", (data) => replies.push(String(data)));
    socket.send(JSON.stringify({ type: "command", request: retry }));
    await vi.waitFor(() => expect(replies.join()).toContain("Update this app"));
    expect(logged).toHaveLength(1);
    socket.close();
  });

  it("records a message without the code of another project's secret", async () => {
    const database = new Database({ path: ":memory:" });
    const engine = new Engine({ database, environment, projectEvent });
    const withoutForeignCodes = vi.fn(async (request: RpcRequest) => ({
      ...request,
      command: { ...request.command, path: "C:/workspace/hidden" } as RpcRequest["command"],
    }));
    const secrets = { run: vi.fn(), withoutForeignCodes };
    const server = new RpcServer({ engine, environment, token: "test-token", secrets });
    await server.start();
    resources.push({ database, server });
    const logged: unknown[] = [];
    engine.subscribe((envelope) => logged.push(envelope.event));
    const socket = await connected(server);
    const command = { type: "project.register", path: "C:/workspace/code" };
    const commandId = "00000000-0000-4000-8000-0000000001b1";
    socket.send(JSON.stringify({ type: "command", request: { protocolVersion: 1, commandId, command } }));
    await vi.waitFor(() => expect(logged).toHaveLength(1));
    expect(withoutForeignCodes).toHaveBeenCalledOnce();
    expect(JSON.stringify(logged)).toContain("hidden");
    expect(JSON.stringify(logged)).not.toContain("workspace/code");
    socket.close();
  });

  it("leaves parked steps out only for a client that asks, and answers for them level with its events", async () => {
    const threadId = "00000000-0000-4000-8000-0000000000c1";
    const { engine, server, step } = await quietChat(threadId);
    expect(await engine.parkSteps(() => [threadId])).toBe(1);

    const older = await connected(server);
    older.send(JSON.stringify({ type: "subscribe", afterSequence: 0 }));
    const whole = (await nextMessage(older)) as { projection: Record<string, unknown> };
    expect(whole.projection.activities).toEqual([step]);
    expect(whole.projection).not.toHaveProperty("parkedThreads");
    older.close();

    const window = await connected(server);
    window.send(JSON.stringify({ type: "subscribe", afterSequence: 0, parkedSteps: true }));
    await expect(nextMessage(window)).resolves.toMatchObject({
      projection: { activities: [], parkedThreads: [threadId] },
    });
    const commandId = "00000000-0000-4000-8000-000000000181";
    window.send(
      JSON.stringify({
        type: "command",
        request: { protocolVersion: 1, commandId, command: { type: "thread.steps", threadIds: [threadId] } },
      }),
    );
    await expect(nextMessage(window)).resolves.toEqual({
      type: "response",
      response: { commandId, accepted: true, result: { sequence: 1, activities: [step] } },
    });
    expect((await engine.projection()).activities).toEqual([]);
    window.close();
  });

  it("answers a sub-agent's transcript without recording anything", async () => {
    const threadId = "00000000-0000-4000-8000-0000000000c1";
    const { engine, server } = await quietChat(threadId);
    const socket = await connected(server);
    const commandId = "00000000-0000-4000-8000-000000000183";
    const before = (await engine.projection()).lastSequence;
    socket.send(
      JSON.stringify({
        type: "command",
        request: { protocolVersion: 1, commandId, command: { type: "subAgent.transcript", threadId, activityId: "a" } },
      }),
    );
    await expect(nextMessage(socket)).resolves.toEqual({
      type: "response",
      response: { commandId, accepted: true, result: { state: "none" } },
    });
    expect((await engine.projection()).lastSequence).toBe(before);
    socket.close();
  });

  it("refuses to stop a sub-agent where nothing can, without recording anything", async () => {
    const threadId = "00000000-0000-4000-8000-0000000000c1";
    const { engine, server } = await quietChat(threadId);
    const socket = await connected(server);
    const commandId = "00000000-0000-4000-8000-000000000184";
    const before = (await engine.projection()).lastSequence;
    socket.send(
      JSON.stringify({
        type: "command",
        request: { protocolVersion: 1, commandId, command: { type: "subAgent.stop", threadId, activityId: "a" } },
      }),
    );
    await expect(nextMessage(socket)).resolves.toMatchObject({
      response: { commandId, accepted: false, error: { message: "Sub-agents cannot be stopped here." } },
    });
    expect((await engine.projection()).lastSequence).toBe(before);
    socket.close();
  });

  it("leaves quiet chats' steps out before they are parked, and does not resend once they are", async () => {
    const threadId = "00000000-0000-4000-8000-0000000000c1";
    const { engine, server, step } = await quietChat(threadId);
    const window = await connected(server);
    const sent: Array<{ type: string; projection?: Record<string, unknown> }> = [];
    window.on("message", (data) => sent.push(JSON.parse(data.toString())));
    window.send(JSON.stringify({ type: "subscribe", afterSequence: 0, parkedSteps: true }));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]?.projection).toMatchObject({ activities: [], parkedThreads: [threadId] });
    expect((await engine.projection()).activities).toEqual([step]);

    expect(await engine.parkSteps(() => [threadId])).toBe(1);
    await server.sendParkedSteps();
    // The chat takes a step, which the window folds in, and goes quiet again: now it has steps to drop.
    await engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse("00000000-0000-4000-8000-000000000182"),
      command: { type: "thread.activity", activity: { ...step, activityId: "a2" } },
    } as never);
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]?.type).toBe("event");
    expect(await engine.parkSteps(() => [threadId])).toBe(2);
    await server.sendParkedSteps();
    await vi.waitFor(() => expect(sent).toHaveLength(3));
    expect(sent[2]?.projection).toMatchObject({ activities: [], parkedThreads: [threadId] });
    window.close();
  });

  it("rejects an invalid token before accepting commands", async () => {
    const server = await makeServer();
    const socket = new WebSocket(server.url());
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    socket.send(
      JSON.stringify({
        type: "hello",
        protocolVersion: 1,
        token: "wrong-token",
        environmentId: environment.environmentId,
      }),
    );

    await expect(nextMessage(socket)).resolves.toMatchObject({
      type: "error",
      error: { code: "unauthorized" },
    });
    socket.close();
  });

  it("dispatches commands through the durable engine and returns typed responses", async () => {
    const server = await makeServer();
    const socket = await connected(server);

    socket.send(
      JSON.stringify({
        type: "command",
        request: {
          protocolVersion: 1,
          commandId: "00000000-0000-4000-8000-000000000102",
          command: { type: "project.register", path: "C:/workspace/rpc" },
        },
      }),
    );

    await expect(nextMessage(socket)).resolves.toMatchObject({
      type: "response",
      response: {
        commandId: "00000000-0000-4000-8000-000000000102",
        accepted: true,
      },
    });
    socket.close();
  });

  it("refuses an app card from a client, so nothing outside ZLI's relay can plant one and answer it", async () => {
    const server = await makeServer();
    const socket = await connected(server);
    socket.send(
      JSON.stringify({
        type: "command",
        request: {
          protocolVersion: 1,
          commandId: "00000000-0000-4000-8000-000000000103",
          command: {
            type: "thread.request",
            request: {
              requestId: "apps-planted",
              threadId: "00000000-0000-4000-8000-0000000001aa",
              kind: "approval",
              payload: { kind: "app-action", call: { tool: "COMPOSIO_MULTI_EXECUTE_TOOL" } },
            },
          },
        },
      }),
    );
    await expect(nextMessage(socket)).resolves.toMatchObject({
      type: "response",
      response: { accepted: false, error: { code: "invalid_request" } },
    });
    socket.close();
  });

  it("holds little for a window that stops reading a terminal, and loses none of its scrollback", async () => {
    const { terminalId, terminalService, server, socket, print } = await terminalWindow();
    const seen: number[] = [];
    let required = false;
    socket.on("message", (data) => {
      const wire = JSON.parse(data.toString()) as TerminalWire;
      expect(wire.snapshot?.truncated ?? false).toBe(false);
      for (const chunk of wire.snapshot?.chunks ?? []) seen.push(chunk.sequence);
      if (wire.message?.kind === "chunk") seen.push(wire.message.chunk?.sequence as number);
      if (wire.message?.kind === "snapshot_required") {
        required = true;
        socket.send(JSON.stringify({ type: "terminal.attach", terminalId, afterSequence: seen.at(-1) ?? 0 }));
      }
    });
    socket.send(JSON.stringify({ type: "terminal.attach", terminalId, afterSequence: 0 }));
    await vi.waitFor(() => expect(terminalService.recentOutput(terminalId, 1)).toBeDefined());
    await new Promise((resolve) => setTimeout(resolve, 50));

    socket.pause();
    const [client] = (server as unknown as { clients: Set<WebSocket> }).clients;
    let most = 0;
    // 6 MB, which the scrollback holds in full.
    for (let index = 0; index < 96; index += 1) {
      print("x".repeat(64 * 1024));
      await new Promise((resolve) => setImmediate(resolve));
      most = Math.max(most, client?.bufferedAmount ?? 0);
    }
    expect(most).toBeLessThan(2 * 1024 * 1024);

    socket.resume();
    await vi.waitFor(() => expect(seen.at(-1)).toBe(96), { timeout: 4_000 });
    expect(seen).toEqual(Array.from({ length: 96 }, (_, index) => index + 1));
    expect(required).toBe(true);
    socket.close();
  });

  it("queues one snapshot for a slow window, however often it asks before that arrives", async () => {
    const { terminalId, server, socket, print } = await terminalWindow();
    for (let index = 0; index < 96; index += 1) print("x".repeat(64 * 1024));
    const [client] = (server as unknown as { clients: Set<WebSocket> }).clients;
    const attach = () => socket.send(JSON.stringify({ type: "terminal.attach", terminalId, afterSequence: 0 }));
    const snapshots: number[] = [];
    socket.on("message", (data) => {
      const wire = JSON.parse(data.toString()) as TerminalWire;
      if (wire.snapshot) snapshots.push(wire.snapshot.chunks.length);
    });
    socket.pause();
    await fillConnection(client);
    attach();
    await vi.waitFor(() => expect(client?.bufferedAmount).toBeGreaterThan(1024 * 1024));
    const one = client?.bufferedAmount ?? 0;
    for (let index = 0; index < 5; index += 1) attach();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(client?.bufferedAmount).toBeLessThan(one * 1.5);

    socket.resume();
    await vi.waitFor(() => expect(snapshots).toEqual([96]), { timeout: 4_000 });
    // Once it has left, asking again is answered as before.
    attach();
    await vi.waitFor(() => expect(snapshots).toEqual([96, 96]), { timeout: 4_000 });
    socket.close();
  });

  it("answers the attach it asked for while the snapshot before it is still on its way", async () => {
    const { terminalId, server, socket, print } = await terminalWindow();
    const [client] = (server as unknown as { clients: Set<WebSocket> }).clients;
    const attach = () => socket.send(JSON.stringify({ type: "terminal.attach", terminalId, afterSequence: 0 }));
    const snapshots: number[] = [];
    socket.on("message", (data) => {
      const wire = JSON.parse(data.toString()) as TerminalWire;
      if (wire.snapshot) snapshots.push(wire.snapshot.chunks.length);
    });
    socket.pause();
    await fillConnection(client);
    attach();
    await new Promise((resolve) => setTimeout(resolve, 50));
    for (let index = 0; index < 96; index += 1) print("x".repeat(64 * 1024));
    await new Promise((resolve) => setTimeout(resolve, 50));
    attach();
    await new Promise((resolve) => setTimeout(resolve, 50));
    socket.resume();
    await vi.waitFor(() => expect(snapshots).toEqual([0, 96]), { timeout: 4_000 });
    socket.close();
  });

  it("tells a window that fell behind about the exit only after the terminal's last output", async () => {
    const { terminalId, socket, print, end } = await terminalWindow();
    const seen: Array<number | string> = [];
    socket.on("message", (data) => {
      const wire = JSON.parse(data.toString()) as TerminalWire;
      for (const chunk of wire.snapshot?.chunks ?? []) seen.push(chunk.sequence);
      if (wire.message?.kind === "chunk") seen.push(wire.message.chunk?.sequence as number);
      if (wire.message?.kind === "exit") seen.push(`exit ${wire.message.code}`);
      if (wire.message?.kind === "snapshot_required") {
        const last = seen.findLast((entry) => typeof entry === "number") ?? 0;
        socket.send(JSON.stringify({ type: "terminal.attach", terminalId, afterSequence: last }));
      }
    });
    socket.send(JSON.stringify({ type: "terminal.attach", terminalId, afterSequence: 0 }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    socket.pause();
    for (let index = 0; index < 96; index += 1) {
      print("x".repeat(64 * 1024));
      await new Promise((resolve) => setImmediate(resolve));
    }
    end({ code: 3, signal: null });
    socket.resume();
    await vi.waitFor(() => expect(seen).toContain("exit 3"), { timeout: 4_000 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(seen).toEqual([...Array.from({ length: 96 }, (_, index) => index + 1), "exit 3"]);
    socket.close();
  });

  it("sends terminal keystrokes and resizes to the PTY without recording them as events", async () => {
    const database = new Database({ path: ":memory:" });
    const engine = new Engine({ database, environment });
    const writes: Array<[string, string]> = [];
    const resizes: Array<[string, number, number]> = [];
    let arrived: () => void = () => undefined;
    let starting: Promise<void> | undefined = new Promise((resolve) => (arrived = resolve));
    const terminalService = {
      starting: () => starting,
      write: (terminalId: string, data: string) => writes.push([terminalId, data]),
      resize: (terminalId: string, cols: number, rows: number) => resizes.push([terminalId, cols, rows]),
    } as unknown as TerminalService;
    const server = new RpcServer({ engine, environment, token: "test-token", terminalService });
    await server.start();
    resources.push({ database, server });
    const socket = await connected(server);
    const terminalId = "00000000-0000-4000-8000-000000000150";

    socket.send(
      JSON.stringify({
        type: "command",
        request: {
          protocolVersion: 1,
          commandId: "00000000-0000-4000-8000-000000000151",
          command: { type: "terminal.write", terminalId, data: "hunter2\r" },
        },
      }),
    );
    // The terminal is still starting, so what was typed waits for it.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(writes).toEqual([]);
    starting = undefined;
    arrived();
    await expect(nextMessage(socket)).resolves.toMatchObject({ type: "response", response: { accepted: true } });
    socket.send(
      JSON.stringify({
        type: "command",
        request: {
          protocolVersion: 1,
          commandId: "00000000-0000-4000-8000-000000000152",
          command: { type: "terminal.resize", terminalId, cols: 90, rows: 20 },
        },
      }),
    );
    await expect(nextMessage(socket)).resolves.toMatchObject({ type: "response", response: { accepted: true } });

    expect(writes).toEqual([[terminalId, "hunter2\r"]]);
    expect(resizes).toEqual([[terminalId, 90, 20]]);
    expect(await engine.eventsAfter(0)).toEqual([]);
    expect(JSON.stringify(database.raw.prepare("SELECT * FROM commands").all())).not.toContain("hunter2");
    socket.close();
  });

  it("publishes refreshed models to other windows during update checks", async () => {
    using _fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ agents: [] }));
    const database = new Database({ path: ":memory:" });
    const engine = new Engine({ database, environment });
    const server = new RpcServer({
      engine,
      environment,
      token: "test-token",
      refreshProviders: async () => [
        {
          provider: "goose",
          displayName: "Goose",
          status: "found",
          path: "/bin/goose",
          models: [{ id: "new", label: "New" }],
        },
      ],
    });
    await server.start();
    resources.push({ database, server });
    const socket = await connected(server);
    const other = await connected(server);
    const refreshed = nextMessage(other);
    socket.send(
      JSON.stringify({
        type: "command",
        request: {
          protocolVersion: 1,
          commandId: "00000000-0000-4000-8000-000000000152",
          command: { type: "providers.checkUpdates" },
        },
      }),
    );
    await expect(refreshed).resolves.toMatchObject({
      type: "projection",
      projection: { providers: [{ provider: "goose", models: [{ id: "new" }] }] },
    });
    socket.close();
    other.close();
  });

  it("attaches Codex, Claude Code, and Cursor discovery to projection snapshots", async () => {
    const database = new Database({ path: ":memory:" });
    const engine = new Engine({ database, environment });
    const server = new RpcServer({
      engine,
      environment,
      token: "test-token",
      discoverProviders: async () => [
        { provider: "codex", displayName: "Codex", status: "found", path: "/bin/codex", version: "codex 0.1.0" },
        {
          provider: "claude-code",
          displayName: "Claude Code",
          status: "missing",
          reason: "Claude Code CLI was not found on PATH or in known install locations.",
        },
        {
          provider: "cursor-agent",
          displayName: "Grok Build",
          status: "missing",
          reason: "Grok Build CLI was not found on PATH or in known install locations.",
        },
        {
          provider: "droid",
          displayName: "Droid",
          status: "found",
          path: "C:\\Users\\dev\\bin\\droid.exe",
        },
      ],
    });
    await server.start();
    resources.push({ database, server });
    const socket = await connected(server);

    socket.send(JSON.stringify({ type: "projection.get" }));
    await expect(nextMessage(socket)).resolves.toMatchObject({
      type: "projection",
      projection: {
        providers: [
          { provider: "codex", status: "found", path: "/bin/codex", version: "codex 0.1.0" },
          { provider: "claude-code", status: "missing" },
          { provider: "cursor-agent", status: "missing" },
          { provider: "droid", status: "found", path: "C:\\Users\\dev\\bin\\droid.exe" },
        ],
      },
    });
    socket.close();
  });

  it("sends the projection without waiting for slow discovery, then again with providers", async () => {
    const database = new Database({ path: ":memory:" });
    const engine = new Engine({ database, environment });
    let finishDiscovery: (() => void) | undefined;
    const server = new RpcServer({
      engine,
      environment,
      token: "test-token",
      discoverProviders: () =>
        new Promise((resolve) => {
          finishDiscovery = () =>
            resolve([{ provider: "codex", displayName: "Codex", status: "found", path: "/bin/codex" }]);
        }),
    });
    await server.start();
    resources.push({ database, server });
    const socket = await connected(server);

    socket.send(JSON.stringify({ type: "subscribe", afterSequence: 0 }));
    const first = await nextMessage(socket);
    expect(first).toMatchObject({ type: "projection" });
    expect(first.projection).not.toHaveProperty("providers");

    finishDiscovery?.();
    await expect(nextMessage(socket)).resolves.toMatchObject({
      type: "projection",
      projection: { providers: [{ provider: "codex", status: "found" }] },
    });
    socket.close();
  });

  it("does not send the projection again when a later look finds the same agents", async () => {
    const database = new Database({ path: ":memory:" });
    const engine = new Engine({ database, environment });
    let changed: () => void = () => undefined;
    let version = "1.0.0";
    const server = new RpcServer({
      engine,
      environment,
      token: "test-token",
      discoverProviders: async () => [
        { provider: "codex", displayName: "Codex", status: "found", path: "/bin/codex", version },
      ],
      onProvidersChanged: (listener) => {
        changed = listener;
        return () => undefined;
      },
    });
    await server.start();
    resources.push({ database, server });
    const socket = await connected(server);
    const sent: unknown[] = [];
    socket.on("message", (data) => sent.push(JSON.parse(data.toString())));
    socket.send(JSON.stringify({ type: "subscribe", afterSequence: 0 }));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    changed();
    version = "1.1.0";
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent).toHaveLength(1);
    changed();
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toMatchObject({ type: "projection", projection: { providers: [{ version: "1.1.0" }] } });
    socket.close();
  });

  it("stores uploaded images on disk and records only their paths", async () => {
    const attachmentsDir = await mkdtemp(join(tmpdir(), "zli-rpc-attachments-"));
    try {
      const database = new Database({ path: ":memory:" });
      const engine = new Engine({ database, environment });
      const server = new RpcServer({ engine, environment, token: "test-token", attachmentsDir });
      await server.start();
      resources.push({ database, server });
      const threadId = "00000000-0000-4000-8000-000000000163";
      const project = await engine.dispatchPromise({
        protocolVersion: 1,
        commandId: "00000000-0000-4000-8000-000000000160",
        command: { type: "project.register", path: attachmentsDir },
      } as never);
      await engine.dispatchPromise({
        protocolVersion: 1,
        commandId: "00000000-0000-4000-8000-000000000161",
        command: {
          type: "worktree.import",
          worktreeId: "00000000-0000-4000-8000-000000000162",
          projectId: project.result?.projectId,
          path: attachmentsDir,
          branch: "main",
        },
      } as never);
      await engine.dispatchPromise({
        protocolVersion: 1,
        commandId: "00000000-0000-4000-8000-000000000164",
        command: {
          type: "thread.start",
          threadId,
          worktreeId: "00000000-0000-4000-8000-000000000162",
          provider: "codex",
          cwd: attachmentsDir,
        },
      } as never);
      const socket = await connected(server);
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const send = (commandId: string, attachment: Record<string, unknown>) =>
        socket.send(
          JSON.stringify({
            type: "command",
            request: {
              protocolVersion: 1,
              commandId,
              command: { type: "thread.send", threadId, text: "look", attachments: [attachment] },
            },
          }),
        );

      send("00000000-0000-4000-8000-000000000165", {
        name: "shot.png",
        mimeType: "image/png",
        dataBase64: png.toString("base64"),
      });
      await expect(nextMessage(socket)).resolves.toMatchObject({ type: "response", response: { accepted: true } });
      const sent = (await engine.eventsAfter(0)).find((entry) => entry.event.type === "thread.send.requested");
      const event = sent?.event as { attachments?: Array<{ name: string; path: string }> } | undefined;
      const attachments = event?.attachments ?? [];
      expect(attachments).toHaveLength(1);
      expect(attachments[0]?.path.startsWith(join(attachmentsDir, threadId))).toBe(true);
      expect(await readFile(attachments[0]?.path ?? "")).toEqual(png);
      expect(JSON.stringify(await engine.eventsAfter(0))).not.toContain(png.toString("base64"));

      send("00000000-0000-4000-8000-000000000166", {
        name: "fake.gif",
        mimeType: "image/gif",
        dataBase64: png.toString("base64"),
      });
      await expect(nextMessage(socket)).resolves.toMatchObject({
        type: "response",
        response: {
          commandId: "00000000-0000-4000-8000-000000000166",
          accepted: false,
          error: { code: "invalid_request", message: "Attachment fake.gif is not a image/gif image." },
        },
      });

      send("00000000-0000-4000-8000-000000000167", {
        name: "hosts",
        mimeType: "image/png",
        path: join(attachmentsDir, "..", "elsewhere.png"),
      });
      await expect(nextMessage(socket)).resolves.toMatchObject({
        type: "response",
        response: { accepted: false, error: { code: "invalid_request" } },
      });
      socket.close();
    } finally {
      await rm(attachmentsDir, { recursive: true, force: true });
    }
  });

  it("does not let a client open an agent's session by its id", async () => {
    const socket = await connected(await makeServer());
    socket.send(
      JSON.stringify({
        type: "command",
        request: {
          protocolVersion: 1,
          commandId: "00000000-0000-4000-8000-000000000191",
          command: {
            type: "thread.start",
            threadId: "00000000-0000-4000-8000-000000000192",
            worktreeId: "00000000-0000-4000-8000-000000000193",
            provider: "claude-code",
            cwd: tmpdir(),
            carries: "00000000-0000-4000-8000-000000000194",
          },
        },
      }),
    );
    await expect(nextMessage(socket)).resolves.toMatchObject({
      response: {
        accepted: false,
        error: { message: "Only a chat that arrives from another machine brings its agent's session." },
      },
    });
    socket.close();
  });

  it("serves worktree files directly without recording file commands as events", async () => {
    const root = await mkdtemp(join(tmpdir(), "zli-rpc-files-"));
    try {
      await writeFile(join(root, "notes.txt"), "secret draft\n");
      const database = new Database({ path: ":memory:" });
      const engine = new Engine({ database, environment });
      const server = new RpcServer({ engine, environment, token: "test-token" });
      await server.start();
      resources.push({ database, server });
      const worktreeId = "00000000-0000-4000-8000-000000000171";
      const project = await engine.dispatchPromise({
        protocolVersion: 1,
        commandId: "00000000-0000-4000-8000-000000000170",
        command: { type: "project.register", path: root },
      } as never);
      await engine.dispatchPromise({
        protocolVersion: 1,
        commandId: "00000000-0000-4000-8000-000000000172",
        command: {
          type: "worktree.import",
          worktreeId,
          projectId: project.result?.projectId,
          path: root,
          branch: "main",
        },
      } as never);
      const eventsBefore = await engine.eventsAfter(0);
      const socket = await connected(server);
      const command = (commandId: string, body: Record<string, unknown>) =>
        socket.send(JSON.stringify({ type: "command", request: { protocolVersion: 1, commandId, command: body } }));

      command("00000000-0000-4000-8000-000000000173", { type: "files.read", worktreeId, path: "notes.txt" });
      const read = await nextMessage(socket);
      expect(read).toMatchObject({
        type: "response",
        response: {
          commandId: "00000000-0000-4000-8000-000000000173",
          accepted: true,
          result: { path: "notes.txt", content: "secret draft\n", binary: false, lineEnding: "lf" },
        },
      });
      const version = (read.response as { result: { version: string } }).result.version;

      command("00000000-0000-4000-8000-000000000174", {
        type: "files.write",
        worktreeId,
        path: "notes.txt",
        content: "secret final\n",
        expectedVersion: version,
      });
      await expect(nextMessage(socket)).resolves.toMatchObject({
        response: { accepted: true, result: { status: "saved", path: "notes.txt" } },
      });
      expect(await readFile(join(root, "notes.txt"), "utf8")).toBe("secret final\n");

      command("00000000-0000-4000-8000-000000000175", { type: "files.read", worktreeId, path: "missing.txt" });
      await expect(nextMessage(socket)).resolves.toMatchObject({
        response: {
          accepted: false,
          error: { code: "invalid_request", message: "File not found: missing.txt" },
        },
      });

      command("00000000-0000-4000-8000-000000000176", {
        type: "files.read",
        worktreeId: "00000000-0000-4000-8000-000000000179",
        path: "notes.txt",
      });
      await expect(nextMessage(socket)).resolves.toMatchObject({
        response: { accepted: false, error: { code: "invalid_request", message: "Worktree does not exist." } },
      });

      const direct = await engine.dispatchPromise({
        protocolVersion: 1,
        commandId: "00000000-0000-4000-8000-000000000177",
        command: { type: "files.read", worktreeId, path: "notes.txt" },
      } as never);
      expect(direct.status).toBe("rejected");

      expect(await engine.eventsAfter(0)).toEqual(eventsBefore);
      expect(JSON.stringify(database.raw.prepare("SELECT * FROM commands").all())).not.toContain("secret");
      socket.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects an oversized frame before the hello handshake", async () => {
    const server = await makeServer();
    const socket = new WebSocket(server.url());
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    socket.send("x".repeat(128 * 1024));
    await expect(nextMessage(socket)).resolves.toMatchObject({
      type: "error",
      error: { code: "invalid_request", message: "RPC frame is too large." },
    });
    socket.close();
  });

  it("reports every listed CLI missing when discovery fails", async () => {
    const database = new Database({ path: ":memory:" });
    const engine = new Engine({ database, environment });
    const server = new RpcServer({
      engine,
      environment,
      token: "test-token",
      discoverProviders: async () => {
        throw new Error("probe failed");
      },
    });
    await server.start();
    resources.push({ database, server });
    const socket = await connected(server);

    socket.send(JSON.stringify({ type: "subscribe", afterSequence: 0 }));
    const message = await nextMessage(socket);
    expect(message).toMatchObject({ type: "projection" });
    const providers = (message.projection as { providers: Array<{ provider: string; status: string; reason: string }> })
      .providers;
    expect(providers.map((provider) => provider.provider)).toEqual([
      "codex",
      "claude-code",
      "cursor-agent",
      "droid",
      "opencode",
      "gemini",
      "copilot",
      "kimi",
      "qwen",
      "goose",
      "grok",
      "devin",
      "antigravity",
      "vibe",
    ]);
    expect(
      providers.every((provider) => provider.status === "missing" && provider.reason === "Provider discovery failed."),
    ).toBe(true);
    socket.close();
  });
});

describe("MCP commands", () => {
  it("runs connection tests and import scans, and says when they are not available", async () => {
    const database = new Database({ path: ":memory:" });
    const engine = new Engine({ database, environment });
    const list = {
      servers: [],
      agentAccess: "full" as const,
      agentScope: "project" as const,
      toolLoading: "on-demand" as const,
      signIns: [],
      health: [],
    };
    let reloaded = 0;
    const tested = { name: "github", ok: true, tools: [{ name: "search" }], testedAt: "2025-03-01T10:00:00.000Z" };
    const server = new RpcServer({
      engine,
      environment,
      token: "test-token",
      mcpServers: {
        list: () => list,
        save: async () => list,
        setAgentAccess: async () => list,
        setAgentScope: async () => list,
        reloadSignIns: async () => {
          reloaded += 1;
        },
        test: async (name) => ({ ...tested, name }),
      },
    });
    await server.start();
    resources.push({ database, server });
    const socket = await connected(server);
    const send = (index: number, command: Record<string, unknown>) =>
      socket.send(
        JSON.stringify({
          type: "command",
          request: { protocolVersion: 1, commandId: `00000000-0000-4000-8000-00000000090${index}`, command },
        }),
      );

    send(1, { type: "mcp.test", name: "github" });
    await expect(nextMessage(socket)).resolves.toMatchObject({
      type: "response",
      response: { accepted: true, result: tested },
    });
    send(2, { type: "mcp.import.scan" });
    await expect(nextMessage(socket)).resolves.toMatchObject({
      type: "response",
      response: {
        accepted: false,
        error: { code: "invalid_request", message: "Importing servers is not available here." },
      },
    });
    send(3, { type: "mcp.list" });
    await expect(nextMessage(socket)).resolves.toMatchObject({ response: { accepted: true, result: list } });
    expect(reloaded).toBe(1);
    socket.close();
  });

  it("answers usage reads from the usage log, and says when there is none", async () => {
    const database = new Database({ path: ":memory:" });
    const engine = new Engine({ database, environment });
    const asked: Array<[string, string | undefined]> = [];
    const report = {
      range: "7d" as const,
      timeZone: "UTC",
      resolution: "day" as const,
      from: "2026-11-15",
      to: "2026-11-21",
      days: [],
      providers: [],
      models: [],
      totals: {
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        costUsd: 0,
        unpricedTokens: 0,
        requests: 0,
        premiumUsd: 0,
        cacheSavingsUsd: 0,
        reportedUsd: 0,
      },
      files: 0,
      savedFiles: 0,
      sources: [],
      prices: { source: "builtin" as const },
      generatedAt: "2026-11-21T00:00:00.000Z",
    };
    const server = new RpcServer({
      engine,
      environment,
      token: "test-token",
      usage: {
        read: async (range, timeZone) => {
          asked.push([range, timeZone]);
          return report;
        },
      },
    });
    await server.start();
    resources.push({ database, server });
    const socket = await connected(server);
    socket.send(
      JSON.stringify({
        type: "command",
        request: {
          protocolVersion: 1,
          commandId: "00000000-0000-4000-8000-000000000a01",
          command: { type: "usage.read", range: "7d", timeZone: "Asia/Phnom_Penh" },
        },
      }),
    );
    await expect(nextMessage(socket)).resolves.toMatchObject({ response: { accepted: true, result: report } });
    expect(asked).toEqual([["7d", "Asia/Phnom_Penh"]]);
    socket.close();

    const bare = await makeServer();
    const other = await connected(bare);
    other.send(
      JSON.stringify({
        type: "command",
        request: {
          protocolVersion: 1,
          commandId: "00000000-0000-4000-8000-000000000a02",
          command: { type: "usage.read", range: "all" },
        },
      }),
    );
    await expect(nextMessage(other)).resolves.toMatchObject({
      response: { accepted: false, error: { code: "unavailable" } },
    });
    other.close();
  });
});
