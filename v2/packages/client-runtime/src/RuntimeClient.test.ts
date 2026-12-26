import { describe, expect, it, vi } from "vitest";

import { RuntimeProjection } from "@zli-v2/contracts";

import { RuntimeClient, type RuntimeTransport } from "./RuntimeClient.js";

const environmentId = "30000000-0000-4000-8000-000000000001";
const projectId = "40000000-0000-4000-8000-000000000001";
const commandId = "10000000-0000-4000-8000-000000000001";

function isCommandMessage(message: unknown): boolean {
  return typeof message === "object" && message !== null && "type" in message && message.type === "command";
}

class FakeTransport implements RuntimeTransport {
  readonly sent: unknown[] = [];
  #messageListeners = new Set<(message: unknown) => void>();
  #closeListeners = new Set<() => void>();

  send(message: unknown): void {
    this.sent.push(message);
  }

  close(): void {}

  onMessage(listener: (message: unknown) => void): () => void {
    this.#messageListeners.add(listener);
    return () => this.#messageListeners.delete(listener);
  }

  onClose(listener: () => void): () => void {
    this.#closeListeners.add(listener);
    return () => this.#closeListeners.delete(listener);
  }

  receive(message: unknown): void {
    for (const listener of this.#messageListeners) listener(message);
  }

  disconnect(): void {
    for (const listener of this.#closeListeners) listener();
  }
}

function projection(lastSequence = 0): RuntimeProjection {
  return RuntimeProjection.parse({
    environment: {
      environmentId,
      label: "Local",
      protocolVersion: 1,
      capabilities: { worktrees: true },
    },
    projects: [],
    worktrees: [],
    threads: [],
    terminals: [],
    browserTabs: [],
    attention: [],
    lastSequence,
  });
}

async function connectedClient() {
  const transport = new FakeTransport();
  const connecting = RuntimeClient.connect({
    token: "test-token",
    environmentId,
    connectTransport: async () => transport,
    sleep: async () => {},
  });
  await vi.waitFor(() => expect(transport.sent).toHaveLength(1));
  expect(transport.sent[0]).toEqual({
    type: "hello",
    protocolVersion: 1,
    token: "test-token",
    environmentId,
  });
  transport.receive({
    type: "hello",
    protocolVersion: 1,
    environment: projection().environment,
  });
  return { client: await connecting, transport };
}

describe("RuntimeClient", () => {
  it("correlates a command response without replaying the command", async () => {
    const { client, transport } = await connectedClient();

    const pending = client.command({
      protocolVersion: 1,
      commandId,
      command: { type: "project.register", path: "C:/work/example" },
    });
    transport.receive({
      type: "response",
      response: { commandId, accepted: true, result: { projectId } },
    });

    await expect(pending).resolves.toEqual({ commandId, accepted: true, result: { projectId } });
    expect(transport.sent.filter(isCommandMessage)).toHaveLength(1);
  });

  it("requests a fresh projection when an event sequence has a gap", async () => {
    const { client, transport } = await connectedClient();
    transport.receive({ type: "projection", projection: projection(3) });

    transport.receive({
      type: "event",
      envelope: {
        protocolVersion: 1,
        sequence: 5,
        eventId: "20000000-0000-4000-8000-000000000005",
        occurredAt: "2026-09-21T00:00:00.000Z",
        event: { type: "project.registered", project: { projectId, path: "C:/work", name: "work" } },
      },
    });

    expect(transport.sent.at(-1)).toEqual({ type: "projection.get" });
    expect(client.projection()?.lastSequence).toBe(3);
  });

  it("ignores duplicate events already represented by the projection", async () => {
    const { client, transport } = await connectedClient();
    transport.receive({ type: "projection", projection: projection(3) });
    const listener = vi.fn();
    const unsubscribe = client.subscribe(listener);

    transport.receive({
      type: "event",
      envelope: {
        protocolVersion: 1,
        sequence: 3,
        eventId: "20000000-0000-4000-8000-000000000003",
        occurredAt: "2026-09-21T00:00:00.000Z",
        event: { type: "project.registered", project: { projectId, path: "C:/work", name: "work" } },
      },
    });

    expect(listener).not.toHaveBeenCalled();
    unsubscribe();
  });

  it("rejects a handshake from a different environment", async () => {
    const transport = new FakeTransport();
    const connecting = RuntimeClient.connect({
      token: "test-token",
      environmentId,
      connectTransport: async () => transport,
    });
    await vi.waitFor(() => expect(transport.sent).toHaveLength(1));
    transport.receive({
      type: "hello",
      protocolVersion: 1,
      environment: { ...projection().environment, environmentId: "30000000-0000-4000-8000-000000000099" },
    });

    await expect(connecting).rejects.toThrow("environment mismatch");
  });

  it("reconnects subscriptions from the last committed sequence", async () => {
    const first = new FakeTransport();
    const second = new FakeTransport();
    const transports = [first, second];
    const clientPromise = RuntimeClient.connect({
      token: "test-token",
      environmentId,
      connectTransport: async () => {
        const next = transports.shift();
        if (!next) throw new Error("No fake transport left for reconnect.");
        return next;
      },
      sleep: async () => {},
    });
    await vi.waitFor(() => expect(first.sent).toHaveLength(1));
    first.receive({ type: "hello", protocolVersion: 1, environment: projection().environment });
    const client = await clientPromise;
    first.receive({ type: "projection", projection: projection(7) });

    first.disconnect();
    await vi.waitFor(() => expect(second.sent).toHaveLength(1));
    second.receive({ type: "hello", protocolVersion: 1, environment: projection().environment });
    await vi.waitFor(() => expect(second.sent).toContainEqual({ type: "subscribe", afterSequence: 7 }));

    expect(client.projection()?.lastSequence).toBe(7);
  });

  it("says when the background service is lost and when it is reached again", async () => {
    const first = new FakeTransport();
    const second = new FakeTransport();
    const transports = [first, second];
    const clientPromise = RuntimeClient.connect({
      token: "test-token",
      environmentId,
      connectTransport: async () => {
        const next = transports.shift();
        if (!next) throw new Error("No fake transport left for reconnect.");
        return next;
      },
      sleep: async () => {},
    });
    await vi.waitFor(() => expect(first.sent).toHaveLength(1));
    first.receive({ type: "hello", protocolVersion: 1, environment: projection().environment });
    const client = await clientPromise;
    expect(client.connected()).toBe(true);
    const heard: boolean[] = [];
    client.subscribeConnection((connected) => heard.push(connected));

    first.disconnect();
    expect(client.connected()).toBe(false);
    await vi.waitFor(() => expect(second.sent).toHaveLength(1));
    // Reached, but not until the new connection has shaken hands.
    expect(heard).toEqual([false]);
    second.receive({ type: "hello", protocolVersion: 1, environment: projection().environment });
    await vi.waitFor(() => expect(heard).toEqual([false, true]));
    expect(client.connected()).toBe(true);
  });

  it("rejects malformed handshake messages", async () => {
    const transport = new FakeTransport();
    const connecting = RuntimeClient.connect({
      token: "test-token",
      environmentId,
      connectTransport: async () => transport,
    });
    await vi.waitFor(() => expect(transport.sent).toHaveLength(1));

    transport.receive({ type: "hello", protocolVersion: 99, environment: {} });

    await expect(connecting).rejects.toThrow("invalid server message");
  });

  it("fails in-flight commands on disconnect instead of replaying them", async () => {
    const { client, transport } = await connectedClient();
    const pending = client.command({
      protocolVersion: 1,
      commandId,
      command: { type: "project.register", path: "C:/work/example" },
    });

    transport.disconnect();

    await expect(pending).rejects.toThrow("connection closed before command completed");
    expect(transport.sent.filter(isCommandMessage)).toHaveLength(1);
    client.close();
  });

  it("attaches terminal streams and forwards validated snapshots and output", async () => {
    const { client, transport } = await connectedClient();
    const terminalId = "50000000-0000-4000-8000-000000000001";
    const messages: unknown[] = [];
    const unsubscribe = client.subscribeTerminal((message) => messages.push(message));
    client.attachTerminal(terminalId, 4);
    expect(transport.sent.at(-1)).toEqual({ type: "terminal.attach", terminalId, afterSequence: 4 });
    transport.receive({
      type: "terminal.snapshot",
      snapshot: { terminalId, chunks: [], nextSequence: 4, truncated: false },
    });
    transport.receive({
      type: "terminal.stream",
      message: { kind: "chunk", chunk: { terminalId, sequence: 5, bytesBase64: "aGk=" } },
    });
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ kind: "snapshot", snapshot: { nextSequence: 4 } });
    expect(messages[1]).toMatchObject({ kind: "stream", message: { kind: "chunk" } });
    unsubscribe();
    client.close();
  });

  it("re-attaches terminal streams from the last seen sequence after a reconnect", async () => {
    const first = new FakeTransport();
    const second = new FakeTransport();
    const transports = [first, second];
    const connecting = RuntimeClient.connect({
      token: "test-token",
      environmentId,
      connectTransport: async () => {
        const next = transports.shift();
        if (!next) throw new Error("no transport");
        return next;
      },
      sleep: async () => {},
    });
    await vi.waitFor(() => expect(first.sent).toHaveLength(1));
    first.receive({ type: "hello", protocolVersion: 1, environment: projection().environment });
    const client = await connecting;
    const terminalId = "50000000-0000-4000-8000-000000000002";
    client.attachTerminal(terminalId, 0);
    first.receive({
      type: "terminal.snapshot",
      snapshot: { terminalId, chunks: [], nextSequence: 3, truncated: false },
    });
    first.receive({
      type: "terminal.stream",
      message: { kind: "chunk", chunk: { terminalId, sequence: 4, bytesBase64: "aGk=" } },
    });

    first.disconnect();
    await vi.waitFor(() => expect(second.sent).toHaveLength(1));
    second.receive({ type: "hello", protocolVersion: 1, environment: projection().environment });

    await vi.waitFor(() =>
      expect(second.sent).toContainEqual({ type: "terminal.attach", terminalId, afterSequence: 4 }),
    );
    client.close();
  });

  it("resumes on the stream its projection came from, and not again after a message it cannot read", async () => {
    const transports: FakeTransport[] = [];
    const connecting = RuntimeClient.connect({
      token: "test-token",
      environmentId,
      connectTransport: async () => {
        const next = new FakeTransport();
        transports.push(next);
        return next;
      },
      sleep: async () => {},
    });
    const connection = async (n: number, stream: string) => {
      await vi.waitFor(() => expect(transports[n]?.sent).toHaveLength(1));
      const transport = transports[n] as FakeTransport;
      transport.receive({ type: "hello", protocolVersion: 1, environment: projection().environment, stream });
      await vi.waitFor(() => expect(transport.sent).toHaveLength(2));
      return { transport, subscribe: transport.sent[1] };
    };
    const first = await connection(0, "a");
    const client = await connecting;
    expect(first.subscribe).toEqual({ type: "subscribe", afterSequence: 0 });
    first.transport.receive({ type: "projection", projection: projection(3) });

    first.transport.disconnect();
    const second = await connection(1, "b");
    expect(second.subscribe).toEqual({ type: "subscribe", afterSequence: 3 });
    // Cut before its projection came: what is held is still from "a".
    second.transport.disconnect();
    const third = await connection(2, "b");
    expect(third.subscribe).toEqual({ type: "subscribe", afterSequence: 3 });
    third.transport.receive({ type: "projection", projection: projection(4) });
    third.transport.disconnect();
    const fourth = await connection(3, "b");
    expect(fourth.subscribe).toEqual({ type: "subscribe", afterSequence: 4, resume: true });
    fourth.transport.receive({ type: "event", envelope: { event: { type: "from.a.newer.runtime" } } });
    fourth.transport.disconnect();
    expect((await connection(4, "b")).subscribe).toEqual({ type: "subscribe", afterSequence: 4 });
    client.close();
  });
});
