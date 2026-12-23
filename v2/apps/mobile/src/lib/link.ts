import { RuntimeClient, type TerminalClientMessage } from "@zli-v2/client-runtime";
import type {
  ChatSwitchAction,
  ChatSwitchAnswer,
  ChatSwitchSummary,
  RpcResponse,
  RuntimeProjection,
} from "@zli-v2/contracts";
import {
  type ClientControl,
  type CreateWebSocket,
  credentialBytes,
  failureMessage,
  fromBase64Url,
  keyPairFromSecret,
  openRemoteSession,
  type RandomBytes,
  type RemoteCloseInfo,
  RemoteConnectError,
  type RemoteFailure,
  type RemoteSession,
  type RemoteTransport,
  remoteUrl,
} from "@zli-v2/remote-protocol";

import { hostsToTry, type StoredPairing, samePairing, withReady } from "./pairingRecord.js";
import type { PushRegistration } from "./push.js";

/**
 * The gateway answers the runtime hello itself and never forwards it, so the phone holds no runtime
 * token. RuntimeClient still requires a non-empty one.
 */
const PHONE_TOKEN = "paired-phone";

const RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 20_000, 30_000];
const RATE_LIMIT_DELAY_MS = 60_000;
const HELLO_TIMEOUT_MS = 10_000;
const SWITCH_TIMEOUT_MS = 15_000;
/** A connection that drops sooner than this counts as a failed attempt, so a flapping desktop backs off. */
const STABLE_CONNECTION_MS = 5_000;

export type LinkState =
  | { kind: "connecting"; attempt: number }
  | { kind: "online"; host: string }
  | { kind: "offline"; failure: RemoteFailure; message: string; retryAt: number }
  /** The desktop forgot this phone or could not prove its identity. Only pairing again helps. */
  | { kind: "blocked"; message: string }
  | { kind: "paused" };

export type LinkSnapshot = {
  readonly state: LinkState;
  /** The last projection seen. It stays while reconnecting so screens keep their content. */
  readonly projection: RuntimeProjection | undefined;
  /** Agent switches waiting on the desktop. Undefined when it is too old to take one from a phone. */
  readonly switches: readonly ChatSwitchSummary[] | undefined;
  /** Goes up with every new connection, so screens know to attach terminals again. */
  readonly generation: number;
  readonly pairing: StoredPairing;
};

export type LinkOptions = {
  pairing: StoredPairing;
  random: RandomBytes;
  createSocket: CreateWebSocket;
  newId: () => string;
  onPairingChange?: (pairing: StoredPairing) => void;
  now?: () => number;
  openSession?: typeof openRemoteSession;
  /**
   * Where the desktop can push alerts while the phone is not connected. Undefined when this build
   * cannot receive push notifications, and then nothing is sent.
   */
  pushRegistration?: () => Promise<PushRegistration | undefined>;
};

type Attempt =
  | { kind: "online"; closed: Promise<RemoteCloseInfo | undefined>; openedAt: number }
  | { kind: "failed"; failure: RemoteFailure }
  | { kind: "blocked"; message: string }
  | { kind: "stopped" };

const blockingFailures = new Set<RemoteFailure>(["not-paired", "handshake"]);

/** Keeps one encrypted connection to the paired desktop alive and exposes the runtime through it. */
export class RemoteLink {
  readonly #options: LinkOptions;
  readonly #listeners = new Set<() => void>();
  readonly #terminalListeners = new Set<(message: TerminalClientMessage) => void>();
  readonly #now: () => number;
  #snapshot: LinkSnapshot;
  #client: RuntimeClient | undefined;
  /** The current connection, when its desktop takes push and away messages. */
  #controls: RemoteTransport | undefined;
  /** The current connection, when its desktop takes agent switches. */
  #switching: RemoteTransport | undefined;
  readonly #answers = new Map<string, (answer: ChatSwitchAnswer) => void>();
  #away = false;
  #endConnection: (() => void) | undefined;
  #wake: (() => void) | undefined;
  #running = false;
  #loop: Promise<void> | undefined;

  constructor(options: LinkOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#snapshot = {
      state: { kind: "paused" },
      projection: undefined,
      switches: undefined,
      generation: 0,
      pairing: options.pairing,
    };
  }

  getSnapshot = (): LinkSnapshot => this.#snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  subscribeTerminal(listener: (message: TerminalClientMessage) => void): () => void {
    this.#terminalListeners.add(listener);
    return () => this.#terminalListeners.delete(listener);
  }

  start(): void {
    if (this.#snapshot.state.kind === "blocked") return;
    if (this.#running) {
      this.retryNow();
      return;
    }
    this.#running = true;
    const previous = this.#loop ?? Promise.resolve();
    this.#loop = previous.then(() => this.#run());
  }

  /** Closes the connection, for when the app goes to the background. `start` opens it again. */
  pause(): void {
    if (!this.#running) return;
    this.#running = false;
    this.#endConnection?.();
    this.#wake?.();
    if (this.#snapshot.state.kind !== "blocked") this.#update({ state: { kind: "paused" } });
  }

  /** Skips the wait before the next attempt. */
  retryNow(): void {
    this.#wake?.();
  }

  /** Resolves when the connection loop has wound down after `pause`. */
  async settled(): Promise<void> {
    await this.#loop;
  }

  async command(command: Record<string, unknown> & { type: string }): Promise<RpcResponse> {
    const client = this.#client;
    if (!client || this.#snapshot.state.kind !== "online") {
      throw new Error("Not connected to the desktop.");
    }
    return client.command({ protocolVersion: 1, commandId: this.#options.newId(), command });
  }

  /**
   * Makes, changes or drops a waiting agent switch. The desktop keeps it and carries it out, so it happens with the
   * phone put away too.
   */
  switchAgent(request: ChatSwitchAction): Promise<ChatSwitchAnswer> {
    const transport = this.#switching;
    if (!transport || this.#snapshot.state.kind !== "online")
      return Promise.resolve({ error: "Not connected to the desktop." });
    return new Promise((resolve) => {
      const requestId = this.#options.newId();
      const finish = (answer: ChatSwitchAnswer) => {
        clearTimeout(timer);
        this.#answers.delete(requestId);
        resolve(answer);
      };
      const timer = setTimeout(() => finish({ error: "The desktop did not answer." }), SWITCH_TIMEOUT_MS);
      this.#answers.set(requestId, finish);
      this.#sendControl(transport, { type: "gateway.switch", requestId, request });
    });
  }

  attachTerminal(terminalId: string, afterSequence = 0): void {
    this.#client?.attachTerminal(terminalId, afterSequence);
  }

  /**
   * Tells the desktop the app left the screen and will be suspended, so it pushes alerts instead of
   * waiting to notice the connection went quiet. Kept for later connections until it changes.
   */
  setAway(away: boolean): void {
    if (this.#away === away) return;
    this.#away = away;
    if (this.#controls) this.#sendControl(this.#controls, { type: "gateway.away", away });
  }

  /** Sends the push token again, for when notification permission may have changed. */
  refreshPush(): void {
    if (this.#controls) void this.#sendPush(this.#controls);
  }

  #sendControl(transport: RemoteTransport, message: ClientControl): void {
    try {
      transport.send(message);
    } catch {
      // A closing connection; the next one sends its own.
    }
  }

  async #sendPush(transport: RemoteTransport): Promise<void> {
    const register = this.#options.pushRegistration;
    if (!register) return;
    let registration: PushRegistration | undefined;
    try {
      registration = await register();
    } catch {
      // Push is optional; the app works the same without it.
      return;
    }
    if (registration && this.#controls === transport) {
      this.#sendControl(transport, { type: "gateway.push", ...registration });
    }
  }

  #update(patch: Partial<LinkSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...patch };
    for (const listener of this.#listeners) listener();
  }

  async #run(): Promise<void> {
    let attempt = 0;
    while (this.#running) {
      this.#update({ state: { kind: "connecting", attempt } });
      const result = await this.#connectOnce();
      if (result.kind === "stopped" || !this.#running) break;
      if (result.kind === "blocked") {
        this.#block(result.message);
        break;
      }
      let failure: RemoteFailure;
      if (result.kind === "online") {
        const info = await result.closed;
        if (!this.#running) break;
        if (info && blockingFailures.has(info.failure)) {
          this.#block(failureMessage(info.failure));
          break;
        }
        const stable = this.#now() - result.openedAt >= STABLE_CONNECTION_MS;
        attempt = stable ? 0 : attempt + 1;
        if (stable) continue;
        failure = info?.failure ?? "network";
      } else {
        attempt += 1;
        failure = result.failure;
      }
      const delay =
        failure === "rate-limited"
          ? RATE_LIMIT_DELAY_MS
          : (RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length) - 1] ?? 1_000);
      this.#update({
        state: { kind: "offline", failure, message: failureMessage(failure), retryAt: this.#now() + delay },
      });
      await this.#sleep(delay);
    }
  }

  #block(message: string): void {
    this.#running = false;
    this.#update({ state: { kind: "blocked", message } });
  }

  #sleep(milliseconds: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (this.#wake === done) this.#wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, milliseconds);
      this.#wake = done;
    });
  }

  async #connectOnce(): Promise<Attempt> {
    const pairing = this.#snapshot.pairing;
    const open = this.#options.openSession ?? openRemoteSession;
    let lastFailure: RemoteFailure = "network";
    for (const host of hostsToTry(pairing)) {
      if (!this.#running) return { kind: "stopped" };
      let session: RemoteSession;
      try {
        session = await open({
          url: remoteUrl(host, pairing.port),
          serverPublicKey: fromBase64Url(pairing.desktopKey),
          clientStatic: keyPairFromSecret(fromBase64Url(pairing.phoneSecret)),
          target: { mode: "resume", deviceId: pairing.deviceId, credential: credentialBytes(pairing.credential) },
          random: this.#options.random,
          createSocket: this.#options.createSocket,
          timeoutMs: 8_000,
        });
      } catch (error) {
        if (!(error instanceof RemoteConnectError)) throw error;
        if (blockingFailures.has(error.failure)) return { kind: "blocked", message: error.message };
        if (error.failure === "rate-limited") return { kind: "failed", failure: "rate-limited" };
        lastFailure = error.failure;
        continue;
      }
      if (!this.#running) {
        session.transport.close();
        return { kind: "stopped" };
      }
      const online = await this.#adopt(session, host);
      if (online) return online;
      lastFailure = "protocol";
    }
    return { kind: "failed", failure: lastFailure };
  }

  /** Runs the runtime handshake over a fresh session and makes it the current connection. */
  async #adopt(session: RemoteSession, host: string): Promise<Attempt | undefined> {
    let resolveClosed!: (info: RemoteCloseInfo | undefined) => void;
    const closed = new Promise<RemoteCloseInfo | undefined>((resolve) => {
      resolveClosed = resolve;
    });
    session.transport.onClose((info) => resolveClosed(info));
    this.#endConnection = () => {
      resolveClosed(undefined);
      session.transport.close();
    };

    let client: RuntimeClient;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      client = await Promise.race([
        RuntimeClient.connect({
          token: PHONE_TOKEN,
          environmentId: session.ready.environmentId,
          connectTransport: async () => session.transport,
          // Each connection gets its own client; this link decides when and where to reconnect.
          reconnectDelaysMs: [],
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("runtime hello timed out")), HELLO_TIMEOUT_MS);
        }),
        closed.then(() => Promise.reject(new Error("closed during runtime hello"))),
      ]);
    } catch {
      session.transport.close();
      this.#endConnection = undefined;
      return undefined;
    } finally {
      clearTimeout(timer);
    }

    this.#client = client;
    const current = client.projection();
    if (current) this.#update({ projection: current });
    const stopProjection = client.subscribe((projection) => this.#update({ projection }));
    const stopTerminal = client.subscribeTerminal((message) => {
      for (const listener of this.#terminalListeners) listener(message);
    });
    const pairing = withReady(this.#snapshot.pairing, session.ready, host);
    const pairingChanged = !samePairing(pairing, this.#snapshot.pairing);
    this.#update({ state: { kind: "online", host }, generation: this.#snapshot.generation + 1, pairing });
    if (pairingChanged) this.#options.onPairingChange?.(pairing);
    const stopUpdates = session.transport.onUpdate((update) => {
      if (update.type === "gateway.switches") this.#update({ switches: update.switches });
      else this.#answers.get(update.requestId)?.(update.answer);
    });
    if (session.ready.switches) {
      this.#switching = session.transport;
      this.#sendControl(session.transport, { type: "gateway.switches.follow" });
    } else if (this.#snapshot.switches) this.#update({ switches: undefined });
    if (session.ready.push) {
      this.#controls = session.transport;
      if (this.#away) this.#sendControl(session.transport, { type: "gateway.away", away: true });
      void this.#sendPush(session.transport);
    }

    return {
      kind: "online",
      openedAt: this.#now(),
      closed: closed.then((info) => {
        stopProjection();
        stopTerminal();
        stopUpdates();
        if (this.#switching === session.transport) this.#switching = undefined;
        for (const answer of [...this.#answers.values()]) answer({ error: "The connection to the desktop was lost." });
        client.close();
        if (this.#client === client) this.#client = undefined;
        if (this.#controls === session.transport) this.#controls = undefined;
        this.#endConnection = undefined;
        return info;
      }),
    };
  }
}
