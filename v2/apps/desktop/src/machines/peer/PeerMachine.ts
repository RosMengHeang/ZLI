import { randomBytes } from "node:crypto";

import type {
  ProjectionChange,
  RuntimeClient,
  RuntimeClientOptions,
  RuntimeTransport,
  TerminalClientMessage,
} from "@zli-v2/client-runtime";
import type {
  MachineLinkState,
  MachineProblem,
  MachineRuntimeState,
  MachineSummary,
  PeerGrant,
  PeerMachineMeta,
  RemoteMachineConfig,
  RpcResponse,
  RuntimeProjection,
} from "@zli-v2/contracts";
import {
  type CreateWebSocket,
  fromBase64Url,
  openPeerSession,
  PeerConnectError,
  type PeerConnectEndpoint,
  type PeerSession,
  peerLanUrl,
  type RandomBytes,
  type WebSocketLike,
} from "@zli-v2/remote-protocol";
import { WebSocket } from "ws";

import type { PeerSecretStore } from "./PeerSecretStore.js";

/** Placeholder token; the host PeerGateway authenticates the peer via Noise-KK + credential and injects the loopback token. */
const PEER_BRIDGE_TOKEN = "peer-bridge";

export type PeerMachineDeps = {
  secrets: PeerSecretStore;
  connectClient(options: RuntimeClientOptions): Promise<RuntimeClient>;
  onConfigUpdated?(config: RemoteMachineConfig): Promise<void>;
  reconnectDelaysMs?: readonly number[];
  lanTimeoutMs?: number;
  relayTimeoutMs?: number;
  random?: RandomBytes;
  createSocket?: CreateWebSocket;
};

type State = {
  link: MachineLinkState;
  runtime: MachineRuntimeState;
  problem: MachineProblem | undefined;
};

export function defaultCreateWebSocket(url: string): WebSocketLike {
  return new WebSocket(url) as unknown as WebSocketLike;
}

/**
 * A paired ZLI desktop peer reached directly over LAN or through a blind E2E encrypted relay.
 * Mirrors RemoteMachine's lifecycle so MachineSwitcher treats it uniformly while honoring peer-specific
 * revocation and live grant updates from the host.
 */
export class PeerMachine {
  readonly kind = "peer" as const;
  readonly managed = false;

  #config: RemoteMachineConfig;
  #state: State = { link: "idle", runtime: "unknown", problem: undefined };
  #client: RuntimeClient | undefined;
  #generation = 0;
  #environmentId: string | undefined;
  #lastProjection: RuntimeProjection | undefined;
  #unsubscribeClient: (() => void) | undefined;
  #unsubscribeSession: (() => void) | undefined;
  #pendingInitialSession: PeerSession | undefined;

  readonly #listeners = new Set<() => void>();
  readonly #projectionListeners = new Set<(projection: RuntimeProjection, change: ProjectionChange) => void>();
  readonly #terminalListeners = new Set<(message: TerminalClientMessage) => void>();

  constructor(
    config: RemoteMachineConfig,
    private readonly deps: PeerMachineDeps,
  ) {
    if (!config.peer) throw new Error("PeerMachine requires peer metadata.");
    this.#config = config;
  }

  get config(): RemoteMachineConfig {
    return this.#config;
  }

  updateConfig(next: RemoteMachineConfig): void {
    this.#config = next;
    for (const listener of this.#listeners) listener();
  }

  summary(): MachineSummary {
    return {
      machineId: this.#config.machineId,
      kind: "peer",
      label: this.#config.label,
      host: this.#config.host,
      ...(this.#config.peer ? { peer: this.#config.peer } : {}),
      link: this.#state.link,
      runtime: this.#state.runtime,
      ...(this.#state.problem ? { problem: this.#state.problem } : {}),
    };
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  projection(): RuntimeProjection | undefined {
    return this.#client?.projection() ?? this.#lastProjection;
  }

  viewable(): boolean {
    return this.#state.link === "connected" || this.projection() !== undefined;
  }

  subscribe(listener: (projection: RuntimeProjection, change: ProjectionChange) => void): () => void {
    this.#projectionListeners.add(listener);
    return () => this.#projectionListeners.delete(listener);
  }

  subscribeTerminal(listener: (message: TerminalClientMessage) => void): () => void {
    this.#terminalListeners.add(listener);
    return () => this.#terminalListeners.delete(listener);
  }

  command(request: unknown): Promise<RpcResponse> {
    const client = this.#client;
    if (!client || this.#state.link !== "connected") {
      return Promise.reject(new Error(`Not connected to ${this.#config.label}. Reconnect to keep working there.`));
    }
    return client.command(request);
  }

  attachTerminal(terminalId: string, afterSequence: number): void {
    const client = this.#client;
    if (!client || this.#state.link !== "connected") throw new Error(`Not connected to ${this.#config.label}.`);
    if (this.#config.peer?.grant.mode !== "full") {
      throw new Error("Terminals require trusted full-control access on the host.");
    }
    client.attachTerminal(terminalId, afterSequence);
  }

  /** Adopts a live encrypted session that just completed pairing + host approval without re-handshaking. */
  async adoptSession(session: PeerSession): Promise<void> {
    this.#pendingInitialSession = session;
    await this.connect();
  }

  async connect(): Promise<void> {
    this.#closeClient();
    const generation = ++this.#generation;
    this.#set({ link: "connecting", problem: undefined });

    let firstSession: PeerSession;
    if (this.#pendingInitialSession) {
      firstSession = this.#pendingInitialSession;
      this.#pendingInitialSession = undefined;
    } else {
      try {
        firstSession = await this.#openResumeSession(generation);
      } catch (error) {
        if (generation === this.#generation) this.#handleConnectFailure(error);
        throw error;
      }
    }

    if (generation !== this.#generation) {
      firstSession.transport.close();
      return;
    }

    const environmentId = firstSession.ready.environmentId;
    if (this.#environmentId && this.#environmentId !== environmentId) {
      this.#lastProjection = undefined;
    }
    this.#environmentId = environmentId;
    this.#applyReady(firstSession);

    let consumedFirst = false;
    let client: RuntimeClient;
    try {
      client = await this.deps.connectClient({
        token: PEER_BRIDGE_TOKEN,
        environmentId,
        reconnectDelaysMs: this.deps.reconnectDelaysMs ?? [1_000, 3_000, 8_000],
        connectTransport: async () => {
          if (generation !== this.#generation) throw new Error("This connection was replaced.");
          if (!consumedFirst) {
            consumedFirst = true;
            return this.#adaptSession(generation, firstSession);
          }
          this.#set({ link: "connecting" });
          const resumed = await this.#openResumeSession(generation);
          if (generation !== this.#generation) {
            resumed.transport.close();
            throw new Error("This connection was replaced.");
          }
          if (resumed.ready.environmentId !== environmentId) {
            this.#lastProjection = undefined;
          }
          this.#applyReady(resumed);
          return this.#adaptSession(generation, resumed);
        },
      });
    } catch (error) {
      if (generation === this.#generation) this.#handleConnectFailure(error);
      throw error;
    }

    if (generation !== this.#generation) {
      client.close();
      return;
    }

    this.#client = client;
    const offProjection = client.subscribe((projection, change) => {
      if (generation !== this.#generation) return;
      this.#lastProjection = projection;
      for (const listener of this.#projectionListeners) listener(projection, change);
    });
    const offTerminal = client.subscribeTerminal((message) => {
      if (generation !== this.#generation) return;
      for (const listener of this.#terminalListeners) listener(message);
    });
    this.#unsubscribeClient = () => {
      offProjection();
      offTerminal();
    };
    const initial = client.projection();
    if (initial) {
      this.#lastProjection = initial;
      for (const listener of this.#projectionListeners) listener(initial, { kind: "replace" });
    }
  }

  disconnect(): void {
    this.#generation += 1;
    this.#pendingInitialSession?.transport.close();
    this.#pendingInitialSession = undefined;
    this.#closeClient();
    this.#set({ link: "idle" });
  }

  dispose(): void {
    this.disconnect();
    this.#listeners.clear();
    this.#projectionListeners.clear();
    this.#terminalListeners.clear();
  }

  #adaptSession(generation: number, session: PeerSession): RuntimeTransport {
    this.#unsubscribeSession?.();
    const offGrant = session.onGrantUpdated((grant) => {
      if (generation !== this.#generation) return;
      this.#applyGrant(grant);
    });
    const offRevoked = session.onRevoked((reason) => {
      if (generation !== this.#generation) return;
      this.#markRevoked(reason);
    });
    const offClose = session.transport.onClose((info) => {
      if (generation !== this.#generation) return;
      if (info.failure === "not-paired") {
        this.#markRevoked("Access was revoked by the host computer. Request a new invitation to reconnect.");
        return;
      }
      if (this.#state.link === "connected" || this.#state.link === "connecting") {
        this.#set({
          link: "disconnected",
          problem: { code: "unreachable", message: "The connection to the host computer dropped." },
        });
      }
    });
    this.#unsubscribeSession = () => {
      offGrant();
      offRevoked();
      offClose();
    };
    this.#set({ link: "connected", runtime: "running", problem: undefined });
    return {
      send: (message) => session.transport.send(message),
      close: () => session.transport.close(),
      onMessage: (listener) => session.transport.onMessage(listener),
      onClose: (listener) => session.transport.onClose(() => listener()),
      ...(session.ready.steps ? { parkedSteps: true } : {}),
    };
  }

  async #openResumeSession(generation: number): Promise<PeerSession> {
    const meta = this.#config.peer;
    if (!meta) throw new Error("Missing peer metadata.");
    const credential = await this.deps.secrets.getCredential(meta.peerId);
    if (!credential) {
      throw new PeerConnectError(
        "not-paired",
        "The saved credential for this computer is missing. Remove it and join again with a new invitation.",
      );
    }
    const clientStatic = await this.deps.secrets.keyPair();
    const serverPublicKey = fromBase64Url(meta.serverPublicKey);
    const random = this.deps.random ?? ((len: number) => new Uint8Array(randomBytes(len)));
    const createSocket = this.deps.createSocket ?? defaultCreateWebSocket;

    const endpoints = buildResumeEndpoints(meta);
    if (endpoints.length === 0) {
      throw new PeerConnectError("network", "No LAN address or relay is saved for this host.");
    }

    let lastError: unknown;
    for (const endpoint of endpoints) {
      if (generation !== this.#generation) throw new Error("This connection was replaced.");
      try {
        return await openPeerSession({
          endpoint,
          serverPublicKey,
          clientStatic,
          target: { mode: "resume", peerId: meta.peerId, credential },
          random,
          createSocket,
          timeoutMs: endpoint.kind === "lan" ? (this.deps.lanTimeoutMs ?? 3_500) : (this.deps.relayTimeoutMs ?? 12_000),
        });
      } catch (error) {
        lastError = error;
        // Stop immediately on authoritative host rejections — retrying other endpoints won't help.
        if (
          error instanceof PeerConnectError &&
          (error.failure === "not-paired" ||
            error.failure === "handshake" ||
            error.failure === "rejected" ||
            error.failure === "rate-limited")
        ) {
          throw error;
        }
      }
    }
    throw lastError ?? new PeerConnectError("network", "Could not reach the host computer.");
  }

  #applyReady(session: PeerSession): void {
    const current = this.#config.peer;
    if (!current) return;
    const nextPeer: PeerMachineMeta = {
      ...current,
      hostName: session.ready.hostName,
      hostPlatform: session.ready.hostPlatform,
      hosts: session.ready.hosts.length > 0 ? session.ready.hosts : current.hosts,
      ...(session.ready.port ? { port: session.ready.port } : current.port ? { port: current.port } : {}),
      ...(session.ready.relayUrl ? { relayUrl: session.ready.relayUrl } : {}),
      ...(session.ready.relayRoom ? { relayRoom: session.ready.relayRoom } : {}),
      grant: session.ready.grant,
      lastTransport: session.via,
    };
    const nextConfig: RemoteMachineConfig = { ...this.#config, peer: nextPeer };
    this.#config = nextConfig;
    void this.deps.onConfigUpdated?.(nextConfig).catch(() => undefined);
    for (const listener of this.#listeners) listener();
  }

  #applyGrant(grant: PeerGrant): void {
    const current = this.#config.peer;
    if (!current) return;
    const nextConfig: RemoteMachineConfig = {
      ...this.#config,
      peer: { ...current, grant },
    };
    this.#config = nextConfig;
    void this.deps.onConfigUpdated?.(nextConfig).catch(() => undefined);
    for (const listener of this.#listeners) listener();
  }

  #markRevoked(reason: string): void {
    this.#generation += 1;
    this.#closeClient();
    this.#lastProjection = undefined;
    this.#set({
      link: "failed",
      runtime: "unknown",
      problem: { code: "revoked", message: reason },
    });
  }

  #handleConnectFailure(error: unknown): void {
    if (error instanceof PeerConnectError) {
      if (error.failure === "not-paired") {
        this.#markRevoked(error.message);
        return;
      }
      const code: MachineProblem["code"] =
        error.failure === "rejected"
          ? "approval-declined"
          : error.failure === "handshake"
            ? "host-key-changed"
            : error.failure === "network" || error.failure === "timeout" || error.failure === "unavailable"
              ? "unreachable"
              : "other";
      this.#set({ link: "failed", problem: { code, message: error.message } });
      return;
    }
    this.#set({
      link: "failed",
      problem: {
        code: "other",
        message: error instanceof Error ? error.message : String(error),
      },
    });
  }

  #closeClient(): void {
    this.#unsubscribeSession?.();
    this.#unsubscribeSession = undefined;
    this.#unsubscribeClient?.();
    this.#unsubscribeClient = undefined;
    const client = this.#client;
    this.#client = undefined;
    if (client) {
      this.#lastProjection = client.projection() ?? this.#lastProjection;
      client.close();
    }
  }

  #set(next: Partial<State>): void {
    const merged: State = {
      link: next.link ?? this.#state.link,
      runtime: next.runtime ?? this.#state.runtime,
      problem: "problem" in next ? next.problem : this.#state.problem,
    };
    if (
      merged.link === this.#state.link &&
      merged.runtime === this.#state.runtime &&
      merged.problem === this.#state.problem
    ) {
      return;
    }
    this.#state = merged;
    for (const listener of this.#listeners) listener();
  }
}

export function buildResumeEndpoints(
  meta: Pick<PeerMachineMeta, "hosts" | "port" | "relayUrl" | "relayRoom">,
): PeerConnectEndpoint[] {
  const endpoints: PeerConnectEndpoint[] = [];
  if (meta.port) {
    for (const host of meta.hosts) {
      endpoints.push({ kind: "lan", url: peerLanUrl(host, meta.port) });
    }
  }
  if (meta.relayUrl && meta.relayRoom) {
    endpoints.push({ kind: "relay", url: meta.relayUrl, roomId: meta.relayRoom });
  }
  return endpoints;
}
