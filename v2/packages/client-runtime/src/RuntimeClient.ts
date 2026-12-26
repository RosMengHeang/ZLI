import type {
  TerminalAttachSnapshot as TerminalAttachSnapshotValue,
  TerminalStreamMessage as TerminalStreamMessageValue,
} from "@zli-v2/contracts";
import {
  ClientWireMessage,
  type EnvironmentDescriptor,
  EnvironmentId,
  RpcRequest,
  type RpcResponse,
  type RuntimeProjection,
  ServerWireMessage,
  TerminalId,
} from "@zli-v2/contracts";

import { type ProjectionListener, ProjectionStore } from "./ProjectionStore.js";

export interface RuntimeTransport {
  send(message: unknown): void;
  close(): void;
  onMessage(listener: (message: unknown) => void): () => void;
  onClose(listener: () => void): () => void;
  /** The other side answers `thread.steps`, so quiet chats' steps can be left out as with `parkedSteps`. */
  readonly parkedSteps?: boolean;
}

export type TerminalClientMessage =
  | { kind: "snapshot"; snapshot: TerminalAttachSnapshotValue }
  | { kind: "stream"; message: TerminalStreamMessageValue };

const DEFAULT_RECONNECT_DELAYS_MS = [100, 500, 1_000, 2_000] as const;
const MAX_RECONNECT_DELAY_MS = 5_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
const PROJECTION_FETCH_TIMEOUT_MS = 15_000;

/** Commands whose server-side work legitimately runs for minutes (clones, pushes, worktree setup, CLI updates). */
const LONG_RUNNING_COMMANDS = new Set([
  "project.clone",
  "project.publish",
  "machine.move.describe",
  "machine.move.describe-folder",
  "machine.move.pack",
  "machine.move.pack-folder",
  "machine.move.open-folder",
  "machine.move.prepare",
  "machine.move.depart",
  "machine.move.activate",
  "worktree.create",
  "worktree.import",
  "worktree.retry",
  "worktree.setup",
  "providers.update",
  "plugins.install",
  "skills.install",
  "review.commit",
  "review.merge",
  "review.git.pull",
  "review.pr.push",
  "review.pr.merge",
  "goal.merge",
]);

export interface RuntimeClientOptions {
  readonly token: string;
  readonly environmentId: string;
  readonly connectTransport: () => Promise<RuntimeTransport>;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly reconnectDelaysMs?: readonly number[];
  readonly handshakeTimeoutMs?: number;
  readonly commandTimeoutMs?: number;
  /** Leaves quiet chats' steps out of the projection. Whoever shows such a chat reads them with `thread.steps`. */
  readonly parkedSteps?: boolean;
}

interface PendingCommand {
  readonly resolve: (response: RpcResponse) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout> | undefined;
}

interface Handshake {
  readonly promise: Promise<EnvironmentDescriptor>;
  readonly resolve: (descriptor: EnvironmentDescriptor) => void;
  readonly reject: (error: Error) => void;
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

export class RuntimeClient {
  readonly #environmentId;
  readonly #token;
  readonly #connectTransport;
  readonly #sleep;
  readonly #reconnectDelaysMs;
  readonly #keepReconnecting;
  readonly #handshakeTimeoutMs;
  readonly #commandTimeoutMs;
  readonly #parkedSteps;
  readonly #store = new ProjectionStore();
  readonly #terminalListeners = new Set<(message: TerminalClientMessage) => void>();
  readonly #connectionListeners = new Set<(connected: boolean) => void>();
  #connected = false;
  readonly #pending = new Map<string, PendingCommand>();
  /** Last sequence seen per attached terminal, so streams can resume after a reconnect. */
  readonly #terminalAttachments = new Map<string, number>();
  readonly #awaitingTerminalSnapshot = new Set<string>();
  #transport: RuntimeTransport | undefined;
  #removeMessageListener: (() => void) | undefined;
  #removeCloseListener: (() => void) | undefined;
  #handshake: Handshake | undefined;
  #closed = false;
  #reconnecting = false;
  #projectionFetchInFlight = false;
  #projectionFetchTimer: ReturnType<typeof setTimeout> | undefined;
  #descriptor: EnvironmentDescriptor | undefined;
  /** The stream this connection belongs to, and the one the held projection came from. */
  #stream: string | undefined;
  #heldStream: string | undefined;

  private constructor(options: RuntimeClientOptions) {
    this.#environmentId = EnvironmentId.parse(options.environmentId);
    if (options.token.length === 0) throw new Error("runtime token is required");
    this.#token = options.token;
    this.#connectTransport = options.connectTransport;
    this.#sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    this.#reconnectDelaysMs = options.reconnectDelaysMs ?? DEFAULT_RECONNECT_DELAYS_MS;
    this.#keepReconnecting = options.reconnectDelaysMs === undefined;
    this.#handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
    this.#parkedSteps = options.parkedSteps === true;
    this.#commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  }

  static async connect(options: RuntimeClientOptions): Promise<RuntimeClient> {
    const client = new RuntimeClient(options);
    await client.#open();
    return client;
  }

  descriptor(): EnvironmentDescriptor | undefined {
    return this.#descriptor;
  }

  projection(): RuntimeProjection | undefined {
    return this.#store.current();
  }

  /** See ProjectionStore.replaceThreadActivities. */
  replaceThreadActivities(...args: Parameters<ProjectionStore["replaceThreadActivities"]>): void {
    this.#store.replaceThreadActivities(...args);
  }

  subscribe(listener: ProjectionListener): () => void {
    return this.#store.subscribe(listener);
  }

  /**
   * Whether the background service is reachable now, as it changes: false from the moment the connection drops
   * until a new one has shaken hands. While it is false, nothing new is heard from any agent, so a quiet chat
   * says nothing about the agent itself.
   */
  subscribeConnection(listener: (connected: boolean) => void): () => void {
    this.#connectionListeners.add(listener);
    return () => this.#connectionListeners.delete(listener);
  }

  connected(): boolean {
    return this.#connected;
  }

  #setConnected(connected: boolean): void {
    if (this.#connected === connected) return;
    this.#connected = connected;
    for (const listener of this.#connectionListeners) listener(connected);
  }

  subscribeTerminal(listener: (message: TerminalClientMessage) => void): () => void {
    this.#terminalListeners.add(listener);
    return () => this.#terminalListeners.delete(listener);
  }

  attachTerminal(terminalId: string, afterSequence = 0): void {
    const transport = this.#transport;
    if (!transport || this.#handshake !== undefined) throw new Error("runtime is not connected");
    this.#terminalAttachments.set(terminalId, afterSequence);
    transport.send(
      ClientWireMessage.parse({ type: "terminal.attach", terminalId: TerminalId.parse(terminalId), afterSequence }),
    );
  }

  command(input: unknown): Promise<RpcResponse> {
    const request = RpcRequest.parse(input);
    const transport = this.#transport;
    if (transport === undefined || this.#handshake !== undefined) {
      return Promise.reject(new Error("runtime is not connected"));
    }
    if (this.#pending.has(request.commandId)) {
      return Promise.reject(new Error(`command ${request.commandId} is already pending`));
    }

    const pending = deferred<RpcResponse>();
    const timeoutMs = LONG_RUNNING_COMMANDS.has(request.command.type) ? 0 : this.#commandTimeoutMs;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            const entry = this.#pending.get(request.commandId);
            if (!entry) return;
            this.#pending.delete(request.commandId);
            entry.reject(new Error(`command ${request.commandId} timed out`));
          }, timeoutMs)
        : undefined;
    this.#pending.set(request.commandId, { resolve: pending.resolve, reject: pending.reject, timer });
    transport.send({ type: "command", request });
    return pending.promise;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearProjectionFetch();
    this.#rejectPending(new Error("runtime client closed"));
    this.#detachListeners();
    this.#transport?.close();
    this.#transport = undefined;
  }

  async #open(): Promise<void> {
    if (this.#closed) throw new Error("runtime client is closed");
    const transport = await this.#connectTransport();
    if (this.#closed) {
      transport.close();
      return;
    }

    this.#detachListeners();
    this.#transport = transport;
    const nextHandshake = deferred<EnvironmentDescriptor>();
    this.#handshake = nextHandshake;
    this.#removeMessageListener = transport.onMessage((message) => this.#receive(transport, message));
    this.#removeCloseListener = transport.onClose(() => this.#disconnected(transport));
    transport.send(
      ClientWireMessage.parse({
        type: "hello",
        protocolVersion: 1,
        token: this.#token,
        environmentId: this.#environmentId,
      }),
    );

    const handshakeTimer = setTimeout(() => {
      if (this.#handshake !== nextHandshake) return;
      this.#handshake = undefined;
      nextHandshake.reject(new Error("runtime handshake timed out"));
      transport.close();
    }, this.#handshakeTimeoutMs);
    let descriptor: EnvironmentDescriptor;
    try {
      descriptor = await nextHandshake.promise;
    } finally {
      clearTimeout(handshakeTimer);
    }
    if (this.#transport !== transport || this.#closed) return;
    this.#descriptor = descriptor;
    this.#handshake = undefined;
    this.#setConnected(true);
    transport.send(
      ClientWireMessage.parse({
        type: "subscribe",
        afterSequence: this.#store.current()?.lastSequence ?? 0,
        ...(this.#parkedSteps || transport.parkedSteps ? { parkedSteps: true } : {}),
        ...(this.#stream !== undefined && this.#stream === this.#heldStream ? { resume: true } : {}),
      }),
    );
    if (this.#terminalAttachments.size > 0) void this.#reattachTerminals(transport);
  }

  async #reattachTerminals(transport: RuntimeTransport): Promise<void> {
    for (const terminalId of this.#terminalAttachments.keys()) this.#awaitingTerminalSnapshot.add(terminalId);
    // A restarted environment restores its terminals after it starts accepting connections,
    // so an attach can fail briefly. Retry until each terminal answers with a snapshot.
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (this.#transport !== transport || this.#closed || this.#awaitingTerminalSnapshot.size === 0) return;
      for (const terminalId of this.#awaitingTerminalSnapshot) {
        transport.send(
          ClientWireMessage.parse({
            type: "terminal.attach",
            terminalId: TerminalId.parse(terminalId),
            afterSequence: this.#terminalAttachments.get(terminalId) ?? 0,
          }),
        );
      }
      await this.#sleep(Math.min(1_000, 100 * 2 ** attempt));
    }
    this.#awaitingTerminalSnapshot.clear();
  }

  #receive(transport: RuntimeTransport, input: unknown): void {
    if (transport !== this.#transport || this.#closed) return;
    const decoded = ServerWireMessage.safeParse(input);
    if (!decoded.success) {
      const error = new Error("invalid server message");
      this.#handshake?.reject(error);
      this.#handshake = undefined;
      // Resuming would replay the same message.
      this.#heldStream = undefined;
      transport.close();
      return;
    }

    const message = decoded.data;
    switch (message.type) {
      case "hello":
        if (message.environment.environmentId !== this.#environmentId) {
          this.#handshake?.reject(new Error("environment mismatch"));
          this.#handshake = undefined;
          transport.close();
          return;
        }
        this.#stream = message.stream;
        this.#handshake?.resolve(message.environment);
        return;
      case "response": {
        const pending = this.#pending.get(message.response.commandId);
        if (pending === undefined) return;
        clearTimeout(pending.timer);
        this.#pending.delete(message.response.commandId);
        pending.resolve(message.response);
        return;
      }
      case "projection":
        this.#clearProjectionFetch();
        this.#heldStream = this.#stream;
        this.#store.replaceValidated(message.projection);
        return;
      case "resumed":
        if (message.providers) this.#store.setProviders(message.providers);
        if ((this.#store.current()?.lastSequence ?? 0) < message.lastSequence) this.#fetchProjection(transport);
        return;
      case "terminal.snapshot":
        this.#awaitingTerminalSnapshot.delete(message.snapshot.terminalId);
        if (this.#terminalAttachments.has(message.snapshot.terminalId)) {
          this.#terminalAttachments.set(message.snapshot.terminalId, message.snapshot.nextSequence);
        }
        for (const listener of this.#terminalListeners) listener({ kind: "snapshot", snapshot: message.snapshot });
        return;
      case "terminal.stream": {
        const stream = message.message;
        if (stream.kind === "chunk" && this.#terminalAttachments.has(stream.chunk.terminalId)) {
          this.#terminalAttachments.set(stream.chunk.terminalId, stream.chunk.sequence);
        } else if (stream.kind === "exit") {
          this.#terminalAttachments.delete(stream.terminalId);
          this.#awaitingTerminalSnapshot.delete(stream.terminalId);
        }
        for (const listener of this.#terminalListeners) listener({ kind: "stream", message: stream });
        return;
      }
      case "event":
        if (this.#store.applyValidated(message.envelope) === "gap") this.#fetchProjection(transport);
        return;
      case "error":
        this.#handshake?.reject(new Error(message.error.message));
        this.#handshake = undefined;
        return;
    }
  }

  #disconnected(transport: RuntimeTransport): void {
    if (transport !== this.#transport || this.#closed) return;
    this.#setConnected(false);
    const error = new Error("connection closed before command completed");
    this.#handshake?.reject(error);
    this.#handshake = undefined;
    this.#clearProjectionFetch();
    this.#rejectPending(error);
    this.#detachListeners();
    this.#transport = undefined;
    void this.#reconnect();
  }

  async #reconnect(): Promise<void> {
    if (this.#reconnecting || this.#closed) return;
    this.#reconnecting = true;
    try {
      for (let attempt = 0; ; attempt += 1) {
        if (this.#closed) return;
        const delay =
          attempt < this.#reconnectDelaysMs.length
            ? this.#reconnectDelaysMs[attempt]
            : this.#keepReconnecting
              ? MAX_RECONNECT_DELAY_MS
              : undefined;
        if (delay === undefined) return;
        await this.#sleep(delay);
        if (this.#closed) return;
        try {
          await this.#open();
          return;
        } catch {
          // Keep retrying with bounded backoff until closed. Commands are never replayed.
        }
      }
    } finally {
      this.#reconnecting = false;
    }
  }

  #fetchProjection(transport: RuntimeTransport): void {
    if (this.#projectionFetchInFlight) return;
    this.#projectionFetchInFlight = true;
    this.#projectionFetchTimer = setTimeout(() => {
      this.#projectionFetchInFlight = false;
      this.#projectionFetchTimer = undefined;
    }, PROJECTION_FETCH_TIMEOUT_MS);
    transport.send(ClientWireMessage.parse({ type: "projection.get" }));
  }

  #clearProjectionFetch(): void {
    this.#projectionFetchInFlight = false;
    if (this.#projectionFetchTimer !== undefined) {
      clearTimeout(this.#projectionFetchTimer);
      this.#projectionFetchTimer = undefined;
    }
  }

  #rejectPending(error: Error): void {
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
  }

  #detachListeners(): void {
    this.#removeMessageListener?.();
    this.#removeCloseListener?.();
    this.#removeMessageListener = undefined;
    this.#removeCloseListener = undefined;
  }
}
