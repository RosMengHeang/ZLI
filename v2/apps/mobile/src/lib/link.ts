import { RuntimeClient, type TerminalClientMessage } from "@zli-v2/client-runtime";
import {
  type ChatSwitchAction,
  type ChatSwitchAnswer,
  type ChatSwitchSummary,
  type RpcResponse,
  type RuntimeProjection,
  ThreadId,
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
  type ServerControl,
} from "@zli-v2/remote-protocol";

import { hostsToTry, type StoredPairing, samePairing, withReady } from "./pairingRecord.js";
import type { PushRegistration } from "./push.js";
import {
  blockingRouteFailures,
  LAN_OPEN_TIMEOUT_MS,
  RELAY_UNREACHABLE_MESSAGE,
  RouteFailure,
  type RouteKind,
  raceRoutes,
} from "./routes.js";

/**
 * The gateway answers the runtime hello itself and never forwards it, so the phone holds no runtime
 * token. RuntimeClient still requires a non-empty one.
 */
const PHONE_TOKEN = "paired-phone";

const RETRY_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 20_000, 30_000];
const RATE_LIMIT_DELAY_MS = 60_000;
const HELLO_TIMEOUT_MS = 10_000;
const SWITCH_TIMEOUT_MS = 15_000;
/** The screen is redrawn for new events at most this often. */
const PROJECTION_INTERVAL_MS = 100;
/** A connection that drops sooner than this counts as a failed attempt, so a flapping desktop backs off. */
const STABLE_CONNECTION_MS = 5_000;
/** While online over the relay, how often the phone checks whether the desktop is on its network again. */
const LAN_PROBE_MS = 60_000;
/*
 * The relay cuts a session whose phone has said nothing for a minute, so a phone that only watches sends a sealed
 * keepalive this often. One frame per 25 s is about 3 500 a day per phone, against the room's 150 000.
 */
const KEEPALIVE_MS = 25_000;

export type LinkState =
  | { kind: "connecting"; attempt: number }
  /** `host` is the LAN address that answered; a relay connection has none. */
  | { kind: "online"; host?: string }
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
  /** How the current connection was made, so screens can say "away from home". */
  readonly route: RouteKind | undefined;
  /** Features the connected desktop advertised in gateway.ready. */
  readonly capabilities: { readonly browser: boolean; readonly previewTunnel: boolean };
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
  /** How often to look for the desktop on the LAN while online over the relay. Tests shorten it. */
  lanProbeMs?: number;
  /** How often to send a keepalive over the relay. Tests shorten it. */
  keepaliveMs?: number;
};

type Online = {
  kind: "online";
  closed: Promise<RemoteCloseInfo | undefined>;
  openedAt: number;
  route: RouteKind;
  /** Closes this connection without it counting as a drop. */
  end: () => void;
};

type Attempt =
  | Online
  | { kind: "failed"; failure: RemoteFailure; message?: string }
  | { kind: "blocked"; message: string }
  | { kind: "stopped" };

const blockingFailures = new Set<RemoteFailure>(["not-paired", "handshake"]);

/** Keeps one encrypted connection to the paired desktop alive and exposes the runtime through it. */
export class RemoteLink {
  readonly #options: LinkOptions;
  readonly #listeners = new Set<() => void>();
  readonly #terminalListeners = new Set<(message: TerminalClientMessage) => void>();
  readonly #controlListeners = new Set<(message: ServerControl) => void>();
  readonly #now: () => number;
  #snapshot: LinkSnapshot;
  #client: RuntimeClient | undefined;
  #transport: RemoteTransport | undefined;
  /** The current connection, when its desktop takes push and away messages. */
  #controls: RemoteTransport | undefined;
  /** The current connection, when its desktop takes agent switches. */
  #switching: RemoteTransport | undefined;
  readonly #answers = new Map<string, (answer: ChatSwitchAnswer) => void>();
  #away = false;
  /** The current connection, when its desktop sends the light feed. */
  #slim: RemoteTransport | undefined;
  /** The chat on screen, and the chats whose steps this connection already has. */
  #viewed: ThreadId | undefined;
  #loaded = new Set<string>();
  /** A projection newer than the snapshot, waiting for PROJECTION_INTERVAL_MS to pass. */
  #nextProjection: RuntimeProjection | undefined;
  #projectionTimer: ReturnType<typeof setTimeout> | undefined;
  #projectionAt = Number.NEGATIVE_INFINITY;
  #endConnection: (() => void) | undefined;
  /** Aborts the route race in flight, for `pause`. */
  #stopRace: AbortController | undefined;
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
      route: undefined,
      capabilities: { browser: false, previewTunnel: false },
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

  subscribeControl(listener: (message: ServerControl) => void): () => void {
    this.#controlListeners.add(listener);
    return () => this.#controlListeners.delete(listener);
  }

  sendControl(message: ClientControl): boolean {
    const transport = this.#transport;
    if (!transport || this.#snapshot.state.kind !== "online") return false;
    try {
      transport.send(message);
      return true;
    } catch {
      return false;
    }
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
    this.#stopRace?.abort();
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
    const response = await client.command({ protocolVersion: 1, commandId: this.#options.newId(), command });
    // What the command made is already in the projection, and the screen may go straight to it.
    if (this.#nextProjection) this.#update({});
    return explainRefusal(response);
  }

  async openDevices(signal: AbortSignal): Promise<RemoteTransport> {
    const pairing = this.#snapshot.pairing;
    const { session } = await raceRoutes({
      lanHosts: hostsToTry(pairing),
      port: pairing.port,
      relay: pairing.relay,
      lastRoute: pairing.lastRoute,
      signal,
      open: this.#opener(pairing),
    });
    if (signal.aborted || !session.ready.devices) {
      session.transport.close();
      throw new Error("Update ZLI Desktop to use Devices.");
    }
    signal.addEventListener("abort", () => session.transport.close(), { once: true });
    return session.transport;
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

  /** Loads a chat's tool steps when it opens. On the light feed the projection comes without them. */
  viewThread(threadId: string): void {
    const parsed = ThreadId.safeParse(threadId);
    if (!parsed.success) return;
    this.#viewed = parsed.data;
    if (!this.#slim || this.#loaded.has(parsed.data)) return;
    this.#loaded.add(parsed.data);
    this.#sendControl(this.#slim, { type: "gateway.steps", threadId: parsed.data });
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

  /** Busy agents send many events a second and each one redraws the screen, so they are shown in batches. */
  #showProjection(projection: RuntimeProjection): void {
    const wait = this.#projectionAt + PROJECTION_INTERVAL_MS - this.#now();
    if (wait <= 0 || wait > PROJECTION_INTERVAL_MS) {
      this.#update({ projection });
      return;
    }
    this.#nextProjection = projection;
    this.#projectionTimer ??= setTimeout(() => this.#update({}), wait);
  }

  #update(patch: Partial<LinkSnapshot>): void {
    const projection = patch.projection ?? this.#nextProjection;
    clearTimeout(this.#projectionTimer);
    this.#projectionTimer = undefined;
    this.#nextProjection = undefined;
    if (projection) this.#projectionAt = this.#now();
    this.#snapshot = { ...this.#snapshot, ...patch, ...(projection ? { projection } : {}) };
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
      let message: string | undefined;
      if (result.kind === "online") {
        let current = result;
        // Over the relay, a LAN session found in the background takes over, and the loop follows it.
        for (let next = await this.#probeLan(current); next; next = await this.#probeLan(current)) current = next;
        const info = await current.closed;
        if (!this.#running) break;
        const relayBlocked = info !== undefined && blockingFailures.has(info.failure) && current.route === "relay";
        if (info && blockingFailures.has(info.failure) && !relayBlocked) {
          this.#block(failureMessage(info.failure));
          break;
        }
        // A relay can close with any code, so its "not paired" is shown but never trusted.
        const stable = !relayBlocked && this.#now() - current.openedAt >= STABLE_CONNECTION_MS;
        attempt = stable ? 0 : attempt + 1;
        if (stable) continue;
        failure = info?.failure ?? "network";
      } else {
        attempt += 1;
        failure = result.failure;
        message = result.message;
      }
      const delay =
        failure === "rate-limited"
          ? RATE_LIMIT_DELAY_MS
          : (RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length) - 1] ?? 1_000);
      this.#update({
        state: { kind: "offline", failure, message: message ?? failureMessage(failure), retryAt: this.#now() + delay },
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
    const stop = new AbortController();
    this.#stopRace = stop;
    let won: Awaited<ReturnType<typeof raceRoutes>>;
    try {
      won = await raceRoutes({
        lanHosts: hostsToTry(pairing),
        port: pairing.port,
        relay: pairing.relay,
        lastRoute: pairing.lastRoute,
        signal: stop.signal,
        open: this.#opener(pairing),
      });
    } catch (error) {
      if (!this.#running) return { kind: "stopped" };
      if (!(error instanceof RemoteConnectError)) throw error;
      if (blockingRouteFailures.has(error.failure)) {
        // Only the LAN can prove this phone was forgotten; a relay can say anything, so keep retrying.
        if (error instanceof RouteFailure && error.route === "relay")
          return { kind: "failed", failure: error.failure, message: error.message };
        return { kind: "blocked", message: error.message };
      }
      if (error.failure === "rate-limited") return { kind: "failed", failure: "rate-limited" };
      // With a relay, "same network" advice would mislead: the phone tried the internet too.
      if (pairing.relay && (error.failure === "network" || error.failure === "timeout")) {
        return { kind: "failed", failure: error.failure, message: RELAY_UNREACHABLE_MESSAGE };
      }
      return { kind: "failed", failure: error.failure };
    } finally {
      if (this.#stopRace === stop) this.#stopRace = undefined;
    }
    if (!this.#running) {
      won.session.transport.close();
      return { kind: "stopped" };
    }
    // A runtime hello that fails after a win retries the whole race, not just the next host.
    const online = await this.#adopt(won.session, won.route, won.host);
    return online ?? { kind: "failed", failure: "protocol" };
  }

  /** Opens one resume session. A LAN socket gets a short deadline to open, so a dead address is passed over quickly. */
  #opener(pairing: StoredPairing): (url: string, signal: AbortSignal, route: RouteKind) => Promise<RemoteSession> {
    const open = this.#options.openSession ?? openRemoteSession;
    return (url, signal, route) =>
      open({
        url,
        serverPublicKey: fromBase64Url(pairing.desktopKey),
        clientStatic: keyPairFromSecret(fromBase64Url(pairing.phoneSecret)),
        target: { mode: "resume", deviceId: pairing.deviceId, credential: credentialBytes(pairing.credential) },
        random: this.#options.random,
        createSocket: this.#options.createSocket,
        timeoutMs: 8_000,
        ...(route === "lan" ? { openTimeoutMs: LAN_OPEN_TIMEOUT_MS } : {}),
        signal,
      });
  }

  /**
   * While `current` runs over the relay, tries the LAN hosts every LAN_PROBE_MS. When one answers, its session becomes
   * the connection and the relay one is closed. Resolves with the new connection, or undefined once `current` closes
   * or when it is not a relay connection.
   */
  async #probeLan(current: Online): Promise<Online | undefined> {
    if (current.route !== "relay") return undefined;
    let open = true;
    const stop = new AbortController();
    void current.closed.then(() => {
      open = false;
      stop.abort();
    });
    const probeMs = this.#options.lanProbeMs ?? LAN_PROBE_MS;
    while (open && this.#running) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        new Promise((resolve) => {
          timer = setTimeout(resolve, probeMs);
        }),
        current.closed,
      ]);
      clearTimeout(timer);
      if (!open || !this.#running) return undefined;
      const pairing = this.#snapshot.pairing;
      const lanHosts = hostsToTry(pairing);
      let won: Awaited<ReturnType<typeof raceRoutes>>;
      try {
        won = await raceRoutes({ lanHosts, port: pairing.port, signal: stop.signal, open: this.#opener(pairing) });
      } catch {
        // Still away from home; the relay connection carries on.
        continue;
      }
      if (!open || !this.#running) {
        won.session.transport.close();
        return undefined;
      }
      const next = await this.#adopt(won.session, "lan", won.host);
      if (!next) continue;
      current.end();
      return next;
    }
    return undefined;
  }

  /** Runs the runtime handshake over a fresh session and makes it the current connection. */
  async #adopt(session: RemoteSession, route: RouteKind, host: string | undefined): Promise<Online | undefined> {
    let resolveClosed!: (info: RemoteCloseInfo | undefined) => void;
    const closed = new Promise<RemoteCloseInfo | undefined>((resolve) => {
      resolveClosed = resolve;
    });
    session.transport.onClose((info) => resolveClosed(info));
    const end = () => {
      resolveClosed(undefined);
      session.transport.close();
    };
    // A connection being replaced stays up until this one is ready, so a pause meanwhile closes both.
    const previous = this.#endConnection;
    this.#endConnection = previous
      ? () => {
          previous();
          end();
        }
      : end;

    const slim = session.ready.slim === true;
    const loaded = new Set<string>(this.#viewed ? [this.#viewed] : []);
    // Goes ahead of the runtime hello, so the first projection is already the light one.
    if (slim) {
      this.#sendControl(session.transport, { type: "gateway.slim", threads: this.#viewed ? [this.#viewed] : [] });
    }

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
      this.#endConnection = previous;
      return undefined;
    } finally {
      clearTimeout(timer);
    }

    this.#client = client;
    this.#transport = session.transport;
    this.#endConnection = end;
    const current = client.projection();
    if (current) this.#update({ projection: current });
    const stopProjection = client.subscribe((projection, change) => {
      if (change.kind === "replace") this.#update({ projection });
      else this.#showProjection(projection);
    });
    session.transport.onControl?.((message) => {
      if (message.type === "gateway.steps") {
        client.replaceThreadActivities(message.threadId, message.sequence, message.activities);
      }
      for (const listener of this.#controlListeners) listener(message);
    });
    this.#slim = slim ? session.transport : undefined;
    this.#loaded = loaded;
    // The chat on screen may have changed while this connection was opening.
    if (this.#viewed) this.viewThread(this.#viewed);
    const stopTerminal = client.subscribeTerminal((message) => {
      for (const listener of this.#terminalListeners) listener(message);
    });
    const pairing = withReady(this.#snapshot.pairing, session.ready, host, route);
    const pairingChanged = !samePairing(pairing, this.#snapshot.pairing);
    this.#update({
      state: host === undefined ? { kind: "online" } : { kind: "online", host },
      generation: this.#snapshot.generation + 1,
      pairing,
      route,
      capabilities: {
        browser: session.ready.browser === true,
        previewTunnel: session.ready.previewTunnel === true,
      },
    });
    if (pairingChanged) this.#options.onPairingChange?.(pairing);
    // The connection this one replaces is closing; controls go to the new one or nowhere.
    this.#controls = undefined;
    const stopUpdates = session.transport.onUpdate?.((update) => {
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
    const keepalive =
      route === "relay" && session.ready.keepalive
        ? setInterval(
            () => this.#sendControl(session.transport, { type: "gateway.keepalive" }),
            this.#options.keepaliveMs ?? KEEPALIVE_MS,
          )
        : undefined;

    return {
      kind: "online",
      route,
      openedAt: this.#now(),
      end,
      closed: closed.then((info) => {
        clearInterval(keepalive);
        stopProjection();
        stopTerminal();
        stopUpdates?.();
        if (this.#switching === session.transport) this.#switching = undefined;
        for (const answer of [...this.#answers.values()]) answer({ error: "The connection to the desktop was lost." });
        client.close();
        if (this.#client === client) this.#client = undefined;
        if (this.#transport === session.transport) this.#transport = undefined;
        if (this.#controls === session.transport) this.#controls = undefined;
        if (this.#slim === session.transport) this.#slim = undefined;
        if (this.#endConnection === end) this.#endConnection = undefined;
        return info;
      }),
    };
  }
}

/**
 * A desktop without this app's newer features refuses the commands it does not let phones send, with
 * "Phones cannot send review.pr.status." That reads as a bug, so the phone says what fixes it.
 */
export function explainRefusal(response: RpcResponse): RpcResponse {
  if (response.accepted || response.error.code !== "unauthorized") return response;
  if (!/^Phones cannot send \S+\.$/u.test(response.error.message)) return response;
  return {
    ...response,
    error: {
      ...response.error,
      message: "Your desktop's ZLI does not support this yet. Update ZLI on the desktop when a new version is out.",
    },
  };
}
