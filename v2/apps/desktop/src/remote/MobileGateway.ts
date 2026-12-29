import { randomUUID } from "node:crypto";
import type { Duplex } from "node:stream";
import {
  type ChatSwitchAction,
  type ChatSwitchAnswer,
  type ChatSwitchSummary,
  ClientWireMessage,
  EnvironmentId,
  type MobileProposal,
  PhoneRunAction,
  type PhoneRunAnswer,
  type PhoneRunGroup,
  type RuntimeProjection,
  type ScratchAnswer,
  type ThreadActivityProjection,
  type ThreadId,
  ThreadStepsResult,
} from "@zli-v2/contracts";
import {
  acceptClientHello,
  ClientControl,
  ClientHello,
  checkMachineMessage,
  checkPhoneMessage,
  confirmationCode,
  equalBytes,
  fromBase64Url,
  HandshakeError,
  hashSecret,
  isControlType,
  MAX_PHONE_PROPOSALS,
  type ProposalAnswer,
  type RandomBytes,
  REMOTE_PATH,
  type RelayRoute,
  RemoteCloseCode,
  registeredPush,
  type SecureChannel,
  type ServerControl,
  type ServerUpdate,
  toBase64Url,
} from "@zli-v2/remote-protocol";
import { type RawData, WebSocket, WebSocketServer } from "ws";
import { AttemptLimiter } from "./AttemptLimiter.js";
import type { BrowserStreamHost, BrowserStreamSession } from "./BrowserStreamHost.js";
import type { PhoneUpstream } from "./MachineUpstream.js";
import type { MobileAccessStore } from "./MobileAccessStore.js";
import type { PairingWindow } from "./PairingWindow.js";
import { type PhoneDeviceHost, PhoneDevices } from "./PhoneDevices.js";
import { MACHINES_OFF, type OpenedMachine, type PhoneMachines } from "./PhoneMachines.js";
import { type DialLoopback, PreviewTunnelSession } from "./PreviewTunnelHost.js";
import { packJson, slimProjection } from "./slimFeed.js";
import { WINDOW_SILENT } from "./WindowRequests.js";

export type UpstreamTarget = { url: string; token: string; environmentId: string };

/**
 * Where a phone connection came from. A relay `client` is a key the relay derives from the phone's address; it is a
 * rate-limit key, not proof of who the phone is. The handshake does that.
 */
export type ConnectionOrigin = { route: "lan"; address: string } | { route: "relay"; client: string };

/**
 * A pairing waiting on the person at the desktop. `code` is the session's confirmation code, which the phone shows too.
 * `signal` aborts when the phone leaves or the wait runs out.
 */
export type PairingApprovalRequest = { deviceName: string; route: "lan" | "relay"; code: string; signal: AbortSignal };

export type GatewayProjection = Pick<RuntimeProjection, "projects" | "worktrees" | "reviews"> &
  Partial<Pick<RuntimeProjection, "activities" | "lastSequence" | "parkedThreads">>;

/** What agents ask to run, and the person's answers to it. */
export type PhoneProposals = {
  list(): readonly MobileProposal[];
  accept(proposalId: string): Promise<MobileProposal>;
  dismiss(proposalId: string): MobileProposal;
};

/** ZLI's own suggestions come from checks the person runs at the computer, so phones only get what agents ask for. */
function waitsOnPhone({ source, state }: MobileProposal): boolean {
  return source === "agent" && (state === "pending" || state === "failed");
}

export interface MobileGatewayOptions {
  devices?: () => PhoneDeviceHost | undefined;
  store: MobileAccessStore;
  pairing: PairingWindow;
  random: RandomBytes;
  /** Where the loopback runtime listens now, with its token. The runtime can restart on a new port. */
  upstream: () => Promise<UpstreamTarget>;
  /** The phone policy checks commands against these: projects, worktrees, and the files each review lists. */
  projection: () => GatewayProjection | undefined;
  /** The waiting agent switches, which the desktop window keeps and carries out. */
  switches?: {
    summary: () => ChatSwitchSummary[];
    act: (action: ChatSwitchAction) => Promise<ChatSwitchAnswer>;
  };
  /** Best-of runs, which the desktop window starts, lists and keeps. */
  runs?: {
    /** Undefined until the window has said which there are. */
    summary: () => PhoneRunGroup[] | undefined;
    act: (action: PhoneRunAction) => Promise<PhoneRunAnswer>;
    /** Whether any connected phone lists them. */
    follow: (following: boolean) => void;
  };
  /** The project for chats without a project, added when it is missing. */
  scratch?: () => Promise<ScratchAnswer>;
  /** Keeps a document a phone sent and resolves with its path. */
  saveFile?: (name: string, data: Buffer) => Promise<string>;
  /** Undefined until the desktop can hold proposals. */
  proposals?: () => PhoneProposals | undefined;
  /** Chats on the desktop's other machines. */
  machines?: PhoneMachines;
  desktopName: () => string;
  hosts: () => string[];
  /** Paired phones, live connections, or the open pairing code changed. */
  onChange: () => void;
  /**
   * Asks the person at the desktop to allow a pairing that came through the relay, where a leaked code could reach the
   * desktop from anywhere. Without it, relay pairings are refused.
   */
  approvePairing?: (request: PairingApprovalRequest) => Promise<boolean>;
  /** Where phones reach this desktop through the relay, or undefined while the relay is off. Sent in gateway.ready. */
  relayRoute?: () => RelayRoute | undefined;
  /** Makes a chat picture smaller before it goes to a phone. Without it, pictures go as they are. */
  shrinkAttachment?: (result: unknown) => unknown;
  /** Desktop browser tab streaming and control host. */
  browser?: BrowserStreamHost;
  /** Custom loopback dialer for tests. */
  dialLoopback?: DialLoopback;
  now?: () => number;
  log?: (message: string, detail?: Record<string, unknown>) => void;
  createUpstreamSocket?: (url: string) => WebSocket;
}

/** The first port tried, so a phone paired once finds the desktop again after a restart. */
export const DEFAULT_MOBILE_PORT = 47_321;
const HANDSHAKE_TIMEOUT_MS = 10_000;
/** How long a relay pairing waits for the person to allow it. Shorter than the phone's wait, so the refusal reaches it. */
export const PAIRING_APPROVAL_WAIT_MS = 120_000;
/** The relay closes a connection that is quiet for a minute, so a pairing that waits says so again before that. */
const APPROVAL_REPEAT_MS = 20_000;
const HEARTBEAT_MS = 30_000;
/** Room for a message with a few photos; the phone shrinks each one before it sends. */
const MAX_PHONE_FRAME_BYTES = 8 * 1024 * 1024;
/** Handshake and pairing messages are small, so only a paired, open connection gets the large frame limit. */
const MAX_HANDSHAKE_FRAME_BYTES = 64 * 1024;
/** Frame settings for every phone socket: the LAN server listens with them, and relay sockets must be dialed with them. */
export const PHONE_SOCKET_OPTIONS = { maxPayload: MAX_PHONE_FRAME_BYTES, perMessageDeflate: false } as const;
const STEPS_WAIT_MS = 2_000;
const STEPS_POLL_MS = 20;
const MAX_BUFFERED_BYTES = 32 * 1024 * 1024;
/** With this much waiting, about a frame of a browser page, the next frame waits so the phone does not fall behind. */
const MAX_BROWSER_BUFFERED_BYTES = 128 * 1024;
const MAX_UNAUTHENTICATED = 16;
/** Relay connections share this smaller part of MAX_UNAUTHENTICATED, so strangers online cannot crowd out the LAN. */
const MAX_UNAUTHENTICATED_RELAY = 4;
const MAX_CONNECTIONS_PER_DEVICE = 4;
/** What a phone sends on a connection to another machine. The rest belongs to this computer. */
const MACHINE_CONTROLS: ReadonlySet<ClientControl["type"]> = new Set([
  "gateway.slim",
  "gateway.steps",
  "gateway.keepalive",
]);
const RELAY_CLIENT_KEY = /^[A-Za-z0-9_-]{1,64}$/u;
/**
 * All the bytes a connection may send before it is paired and open. The frame limit is checked only once a whole frame
 * has arrived, and the server takes frames up to MAX_PHONE_FRAME_BYTES, so without this anyone on the network could make
 * the desktop hold 8 MB for each of its unpaired connections.
 */
const MAX_HANDSHAKE_BYTES = 4 * MAX_HANDSHAKE_FRAME_BYTES;

/** The most chats one `thread.steps` may name. */
const MAX_STEP_READ_CHATS = 50;

type ProjectionWire = { type: "projection"; projection: RuntimeProjection };

type Phase = "hello" | "handshake" | "control" | "upstream" | "open" | "closed";

/**
 * The LAN endpoint phones connect to. It never exposes the runtime itself: each phone gets its own
 * loopback connection to the runtime, opened by the gateway with the runtime token after the phone
 * proves it is paired, and every message the phone sends passes the phone allowlist first.
 */
export class MobileGateway {
  readonly #options: MobileGatewayOptions;
  readonly #limiter: AttemptLimiter;
  readonly #byDevice = new Map<string, Set<(code: number) => void>>();
  readonly #everyone = new Set<(code: number) => void>();
  /** Connections whose app said it left the screen. They stay open but show no alerts. */
  readonly #away = new Set<(code: number) => void>();
  /** Connections that asked to see waiting agent switches. Phones made before them never do. */
  readonly #followers = new Set<(message: ServerUpdate) => void>();
  /** Connections that asked to see best-of runs. */
  readonly #runFollowers = new Set<(message: ServerUpdate) => void>();
  /** Connections that asked to see what agents want to run. */
  readonly #proposalFollowers = new Set<(message: ServerUpdate) => void>();
  /** Sockets the desktop dialed out to the relay. The server does not list them, so the heartbeat and stop use this. */
  readonly #relaySockets = new Set<WebSocket>();
  readonly #tunnels = new Set<PreviewTunnelSession>();
  /** Each phone's connection to another machine, at most one. */
  readonly #machineLinks = new Map<string, (code: number) => void>();
  #server: WebSocketServer | undefined;
  #heartbeat: NodeJS.Timeout | undefined;
  #unauthenticated = 0;
  #unauthenticatedRelay = 0;

  constructor(options: MobileGatewayOptions) {
    this.#options = options;
    this.#limiter = new AttemptLimiter(20, 60_000, options.now);
  }

  get listening(): boolean {
    return this.#server !== undefined;
  }

  connectedDeviceIds(): Set<string> {
    return new Set([...this.#byDevice].filter(([, closers]) => closers.size > 0).map(([deviceId]) => deviceId));
  }

  /** Phones with a connection whose app is on screen or kept running, which show their own alerts. */
  attentiveDeviceIds(): Set<string> {
    return new Set(
      [...this.#byDevice]
        .filter(([, closers]) => [...closers].some((close) => !this.#away.has(close)))
        .map(([deviceId]) => deviceId),
    );
  }

  /** Listens on every interface. Falls back to a free port when the preferred one is taken. */
  async start(options: { port: number; host?: string }): Promise<number> {
    if (this.#server) throw new Error("Phone access is already listening.");
    const host = options.host ?? "0.0.0.0";
    let server: WebSocketServer;
    try {
      server = await listen(host, options.port);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || options.port === 0) throw error;
      server = await listen(host, 0);
    }
    this.#server = server;
    server.on("connection", (socket, request) =>
      this.#accept(socket, { route: "lan", address: request.socket.remoteAddress ?? "unknown" }, request.socket),
    );
    server.on("error", (error) => this.#options.log?.("phone gateway error", { error: String(error) }));
    this.#heartbeat = setInterval(() => {
      for (const socket of [...server.clients, ...this.#relaySockets]) {
        const tracked = socket as WebSocket & { zliAlive?: boolean };
        if (tracked.zliAlive === false) {
          socket.terminate();
          continue;
        }
        tracked.zliAlive = false;
        socket.ping();
      }
    }, HEARTBEAT_MS);
    this.#heartbeat.unref?.();
    const address = server.address();
    return typeof address === "object" && address ? address.port : options.port;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    this.#server = undefined;
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    this.#heartbeat = undefined;
    for (const close of [...this.#everyone]) close(1001);
    for (const socket of [...this.#relaySockets]) socket.terminate();
    this.#relaySockets.clear();
    if (server) {
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    // Closing a phone's connection records when it was last seen; quitting must not cut that write short.
    await this.#options.store.settled();
  }

  /** Closes a phone's live connections. Removing it from the store is the caller's job. */
  disconnect(deviceId: string): void {
    for (const close of [...(this.#byDevice.get(deviceId) ?? [])]) close(RemoteCloseCode.notPaired);
  }

  /** Tells the phones that show waiting agent switches what they are now. */
  publishSwitches(switches: ChatSwitchSummary[]): void {
    for (const send of [...this.#followers]) send({ type: "gateway.switches", switches });
  }

  /** Tells the phones that show what agents want to run how it stands now. */
  publishProposals(): void {
    if (this.#proposalFollowers.size === 0) return;
    const update = this.#proposals();
    for (const send of [...this.#proposalFollowers]) send(update);
  }

  #proposals(): ServerUpdate {
    const waiting = (this.#options.proposals?.()?.list() ?? []).filter(waitsOnPhone);
    return { type: "gateway.proposals", proposals: waiting.slice(-MAX_PHONE_PROPOSALS) };
  }

  async #answerProposal(proposalId: string, answer: "run" | "dismiss"): Promise<ProposalAnswer> {
    const proposals = this.#options.proposals?.();
    // The phone may only answer what it is shown.
    if (!proposals?.list().some((entry) => entry.proposalId === proposalId && waitsOnPhone(entry)))
      return { error: "This was already answered." };
    try {
      return { proposal: answer === "run" ? await proposals.accept(proposalId) : proposals.dismiss(proposalId) };
    } catch (error) {
      return { error: (error instanceof Error && error.message.slice(0, 500)) || "The computer could not do this." };
    }
  }

  /** Tells the phones that list best-of runs what they are now. */
  publishRuns(groups: PhoneRunGroup[]): void {
    for (const send of [...this.#runFollowers]) send({ type: "gateway.runs", groups });
  }

  /** Has every phone connect again, so each one learns what the desktop offers now. */
  reconnectPhones(): void {
    for (const closers of [...this.#byDevice.values()]) {
      for (const close of [...closers]) close(RemoteCloseCode.tryAgain);
    }
  }

  /** Closes all active loopback preview tunnels across connected phones. */
  disablePreviewTunnels(): void {
    for (const tunnel of this.#tunnels) tunnel.disableAll();
  }

  /**
   * Takes a phone connection that did not come through the LAN server, such as one the relay handed over. Create the
   * socket with PHONE_SOCKET_OPTIONS: the gateway can only check a frame once it has arrived whole, so the frame cap has
   * to be set on the socket itself.
   */
  accept(socket: WebSocket, origin: ConnectionOrigin): void {
    // The gateway owns the socket from here. A refused one can still fail late, and an unheard error would throw.
    socket.on("error", () => undefined);
    // A heartbeat ping on a socket that is still connecting would throw.
    if (socket.readyState !== WebSocket.OPEN) {
      socket.terminate();
      return;
    }
    if (!this.#server) {
      socket.close(RemoteCloseCode.tryAgain);
      return;
    }
    // A compressed frame can inflate far past what the frame cap saw on the wire.
    if (socket.extensions.includes("permessage-deflate")) {
      socket.close(RemoteCloseCode.protocol);
      // The peer may never answer the close, and a refused socket should not linger.
      socket.terminate();
      return;
    }
    this.#accept(socket, origin);
  }

  /**
   * `raw` is the network socket under a LAN connection, counted as bytes arrive. A relay socket has none the gateway
   * owns, so its frames are checked whole on arrival instead.
   */
  #accept(socket: WebSocket, origin: ConnectionOrigin, raw?: Duplex): void {
    const options = this.#options;
    const relay = origin.route === "relay";
    const limitKey = relay
      ? `relay:${RELAY_CLIENT_KEY.test(origin.client) ? origin.client : "invalid"}`
      : origin.address;
    // Kept for the life of the connection, so the phone policy can tell a relayed phone from one on the LAN.
    const route = origin.route;
    const peer = relay ? { route, client: limitKey } : { route, address: origin.address };
    (socket as WebSocket & { zliAlive?: boolean }).zliAlive = true;
    socket.on("pong", () => {
      (socket as WebSocket & { zliAlive?: boolean }).zliAlive = true;
    });
    if (relay) {
      // Tracked until the socket is gone, refused or not, so stop() can cut it off instead of waiting on the close.
      this.#relaySockets.add(socket);
      socket.once("close", () => this.#relaySockets.delete(socket));
    }
    if (!this.#limiter.allow(limitKey)) {
      options.log?.("phone connection refused: too many attempts", peer);
      socket.close(RemoteCloseCode.rateLimited);
      return;
    }
    if (
      this.#unauthenticated >= MAX_UNAUTHENTICATED ||
      (relay && this.#unauthenticatedRelay >= MAX_UNAUTHENTICATED_RELAY)
    ) {
      socket.close(RemoteCloseCode.tryAgain);
      return;
    }

    let phase: Phase = "hello";
    let channel: SecureChannel | undefined;
    let hello: ClientHello | undefined;
    let deviceId: string | undefined;
    let viewer: PhoneDevices | undefined;
    let upstream: PhoneUpstream | undefined;
    /** Set once this connection is one to another machine. */
    let machine: OpenedMachine | undefined;
    let greeted = false;
    let unfollowMachines: (() => void) | undefined;
    let upstreamHello: unknown;
    /** The chats whose steps this phone gets, once it asked for the light feed. */
    let slimThreads: Set<string> | undefined;
    /** The last event sequence this phone was sent, alone or inside a projection. Only kept on the light feed. */
    let forwarded = 0;
    /** Commands reading a chat's picture, whose answers are made smaller on their way to the phone. */
    const imageReads = new Set<string>();
    /** Reads of a quiet chat's steps this gateway sent for the phone, by command id. */
    const stepReads = new Map<string, ThreadId>();
    /** The runtime leaves quiet chats' steps out of this phone's projections and names those chats instead. */
    let lean = false;
    /** Projections asked of the runtime that have not come yet. */
    let projectionsAsked = 0;
    /** The last event sequence and agents the runtime sent on the light feed. */
    let arrived = 0;
    let arrivedProviders: string | undefined;
    /** A projection waiting for the steps of quiet chats this phone opened, and what the runtime sent after it. */
    let held:
      | { read: string; threads: ThreadId[]; wire: ProjectionWire; after: unknown[]; timer: NodeJS.Timeout }
      | undefined;
    /** Reads whose projection no longer waits for them. */
    const droppedReads = new Set<string>();
    let environmentId: string | undefined;
    let approval: AbortController | undefined;
    let browserSession: BrowserStreamSession | undefined;
    let tunnelSession!: PreviewTunnelSession;
    let approvalRepeat: NodeJS.Timeout | undefined;
    let counted = true;
    this.#unauthenticated += 1;
    if (relay) this.#unauthenticatedRelay += 1;
    const uncount = () => {
      if (!counted) return;
      counted = false;
      this.#unauthenticated -= 1;
      if (relay) this.#unauthenticatedRelay -= 1;
    };

    const close = (code: number) => {
      if (phase === "closed") return;
      phase = "closed";
      viewer?.close();
      clearTimeout(timer);
      clearInterval(approvalRepeat);
      clearTimeout(held?.timer);
      held = undefined;
      approval?.abort();
      uncount();
      this.#relaySockets.delete(socket);
      this.#everyone.delete(close);
      this.#away.delete(close);
      this.#followers.delete(sendSealed);
      this.#proposalFollowers.delete(sendSealed);
      unfollowMachines?.();
      if (deviceId && this.#machineLinks.get(deviceId) === close) this.#machineLinks.delete(deviceId);
      if (this.#runFollowers.delete(sendSealed)) options.runs?.follow(this.#runFollowers.size > 0);
      if (deviceId) {
        const closers = this.#byDevice.get(deviceId);
        closers?.delete(close);
        if (closers?.size === 0) this.#byDevice.delete(deviceId);
        void options.store
          .touchDevice(deviceId, new Date(options.now?.() ?? Date.now()).toISOString())
          .catch(() => undefined)
          .finally(options.onChange);
      }
      browserSession?.dispose();
      browserSession = undefined;
      this.#tunnels.delete(tunnelSession);
      tunnelSession?.dispose();
      upstream?.close();
      upstream = undefined;
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close(code);
    };
    this.#everyone.add(close);
    let timer = setTimeout(() => close(RemoteCloseCode.handshake), HANDSHAKE_TIMEOUT_MS);

    const sendSealed = (message: unknown) => {
      if (!channel || socket.readyState !== WebSocket.OPEN) return;
      if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
        // A phone that stopped reading would otherwise hold the whole event stream in memory.
        close(RemoteCloseCode.tryAgain);
        return;
      }
      socket.send(slimThreads ? channel.seal(packJson(message)) : channel.sealJson(message));
    };
    browserSession = options.browser?.createSession(
      (msg) => sendSealed(msg),
      () => socket.bufferedAmount > MAX_BROWSER_BUFFERED_BYTES,
    );
    tunnelSession = new PreviewTunnelSession({
      send: (msg) => sendSealed(msg),
      isEnabled: () => options.store.previewTunnel,
      waitingBytes: () => socket.bufferedAmount,
      ...(options.dialLoopback ? { dial: options.dialLoopback } : {}),
    });
    this.#tunnels.add(tunnelSession);

    const projectionHere = () => (machine ? machine.projection() : options.projection());

    const leaveMachine = (message: string) => {
      sendSealed({ type: "gateway.machine.closed", message } satisfies ServerUpdate);
      close(RemoteCloseCode.tryAgain);
    };

    /** Passes on a runtime message, cut down for a phone on the light feed. */
    const forward = (message: unknown) => {
      const wire = message as {
        type?: unknown;
        projection?: RuntimeProjection;
        envelope?: { sequence?: number };
        response?: { commandId?: string; accepted?: boolean; result?: unknown };
      };
      const stepsOf = wire.type === "response" ? stepReads.get(wire.response?.commandId ?? "") : undefined;
      if (stepsOf) {
        stepReads.delete(wire.response?.commandId ?? "");
        const read = ThreadStepsResult.safeParse(wire.response?.result);
        // The runtime answers on the connection the phone's events come from, so these steps are level with them.
        if (read.success) return sendSealed({ type: "gateway.steps", threadId: stepsOf, ...read.data });
        if (lean) return askForEverything();
        return upstream?.send(JSON.stringify({ type: "projection.get" }));
      }
      if (wire.type === "response" && imageReads.delete(wire.response?.commandId ?? "") && wire.response?.accepted) {
        const result = options.shrinkAttachment?.(wire.response.result) ?? wire.response.result;
        return sendSealed({ ...wire, response: { ...wire.response, result } });
      }
      if (!slimThreads) return sendSealed(message);
      if (wire.type === "projection" && wire.projection) {
        forwarded = Math.max(forwarded, wire.projection.lastSequence);
        return sendSealed({ ...wire, projection: slimProjection(wire.projection, slimThreads) });
      }
      if (wire.type === "event") forwarded = Math.max(forwarded, wire.envelope?.sequence ?? 0);
      sendSealed(message);
    };

    /** Subscribes again without leaving steps out, for when the ones this phone needs cannot be read apart. */
    const askForEverything = () => {
      lean = false;
      if (upstream?.readyState === WebSocket.OPEN)
        upstream.send(JSON.stringify({ type: "subscribe", afterSequence: forwarded }));
    };

    /** Takes a runtime message in order. A projection without the steps of an open chat waits for them here. */
    const receive = (message: unknown) => {
      const wire = message as {
        type?: unknown;
        projection?: RuntimeProjection;
        envelope?: { sequence?: number };
        response?: { commandId?: string; accepted?: boolean; result?: unknown };
      };
      if (slimThreads && wire.type === "projection" && wire.projection?.parkedThreads) {
        return receiveLean({ type: "projection", projection: wire.projection }, slimThreads);
      }
      if (wire.type === "event") arrived = Math.max(arrived, wire.envelope?.sequence ?? 0);
      const answers = wire.type === "response" ? wire.response?.commandId : undefined;
      if (answers !== undefined && droppedReads.delete(answers)) return;
      if (!held) return forward(message);
      if (answers !== held.read) {
        held.after.push(message);
        return;
      }
      release(wire.response?.result);
    };

    /** Sends the held projection and what came after it, with the steps read for it or, without any, asks for all. */
    const release = (result: unknown) => {
      if (!held) return;
      const { wire: waiting, threads, after, timer } = held;
      clearTimeout(timer);
      held = undefined;
      const read = ThreadStepsResult.safeParse(result);
      // Later events add to a step's text, so steps from after some only fit once the phone has those events.
      const level = read.success && read.data.sequence === waiting.projection.lastSequence;
      forward(level ? withSteps(waiting, read.data.activities) : waiting);
      for (const next of after) forward(next);
      if (!read.success) return askForEverything();
      if (level) return;
      for (const threadId of threads) {
        const activities = read.data.activities.filter((activity) => activity.threadId === threadId);
        sendSealed({ type: "gateway.steps", threadId, sequence: read.data.sequence, activities });
      }
    };

    const receiveLean = (wire: ProjectionWire, opened: ReadonlySet<string>) => {
      const { lastSequence, parkedThreads = [] } = wire.projection;
      const providers = JSON.stringify(wire.projection.providers);
      const asked = projectionsAsked > 0;
      if (asked) projectionsAsked -= 1;
      // The runtime sends one whenever chats go quiet. A phone has nothing to drop then, so it is spared the data.
      else if (lastSequence <= arrived && providers === arrivedProviders) return;
      lean = true;
      arrived = Math.max(arrived, lastSequence);
      arrivedProviders = providers;
      const after = (held?.after ?? []).filter((message) => {
        const event = message as { type?: unknown; envelope?: { sequence?: number } };
        return event.type !== "event" || (event.envelope?.sequence ?? 0) > lastSequence;
      });
      if (held) {
        clearTimeout(held.timer);
        droppedReads.add(held.read);
        held = undefined;
      }
      const threads = parkedThreads.filter((threadId) => opened.has(threadId));
      if (threads.length === 0 || threads.length > MAX_STEP_READ_CHATS || upstream?.readyState !== WebSocket.OPEN) {
        forward(wire);
        for (const message of after) forward(message);
        if (threads.length > 0) askForEverything();
        return;
      }
      const read = randomUUID();
      const timer = setTimeout(() => {
        droppedReads.add(read);
        release(undefined);
      }, STEPS_WAIT_MS);
      held = { read, threads, wire, after, timer };
      const command = { type: "thread.steps", threadIds: threads };
      upstream.send(JSON.stringify({ type: "command", request: { protocolVersion: 1, commandId: read, command } }));
    };

    /**
     * Sends a chat's steps from the desktop's own projection. That projection has its own connection to the runtime, so
     * it can trail what this phone already got; the phone can only take steps that are level with it or ahead.
     */
    const sendSteps = async (threadId: ThreadId) => {
      // The desktop's own projection leaves out the steps of chats that went quiet, so the runtime is asked for them.
      // On a lean feed it always is: its answer keeps its place behind a projection still held here.
      if ((lean || projectionHere()?.parkedThreads?.includes(threadId)) && upstream?.readyState === WebSocket.OPEN) {
        const commandId = randomUUID();
        stepReads.set(commandId, threadId);
        const command = { type: "thread.steps", threadIds: [threadId] };
        upstream.send(JSON.stringify({ type: "command", request: { protocolVersion: 1, commandId, command } }));
        return;
      }
      for (let waited = 0; waited < STEPS_WAIT_MS; waited += STEPS_POLL_MS) {
        if (phase !== "open") return;
        const projection = projectionHere();
        if (projection?.lastSequence !== undefined && projection.lastSequence >= forwarded) {
          const steps: ServerControl = {
            type: "gateway.steps",
            threadId,
            sequence: projection.lastSequence,
            activities: (projection.activities ?? []).filter((activity) => activity.threadId === threadId),
          };
          return sendSealed(steps);
        }
        await new Promise((resolve) => setTimeout(resolve, STEPS_POLL_MS));
      }
      // A fresh projection includes the chat's steps, since the chat is in slimThreads by now.
      if (upstream?.readyState === WebSocket.OPEN) upstream.send(JSON.stringify({ type: "projection.get" }));
    };

    const onHello = async (data: RawData, isBinary: boolean) => {
      if (isBinary) return close(RemoteCloseCode.protocol);
      let parsed: ClientHello;
      try {
        parsed = ClientHello.parse(JSON.parse(rawText(data)));
      } catch {
        return close(RemoteCloseCode.protocol);
      }
      let psk: Uint8Array | undefined;
      if (parsed.mode === "pair") {
        psk = options.pairing.secretFor(parsed.pairingId);
        if (!psk) return close(RemoteCloseCode.pairingCode);
      } else {
        const device = options.store.device(parsed.deviceId);
        if (!device || device.publicKey !== parsed.clientStatic) return close(RemoteCloseCode.notPaired);
      }
      try {
        const accepted = acceptClientHello({
          hello: parsed,
          serverStatic: await options.store.keyPair(),
          psk,
          random: options.random,
        });
        if (phase !== "handshake") return;
        if (parsed.mode === "pair" && !options.pairing.consume(parsed.pairingId)) {
          return close(RemoteCloseCode.pairingCode);
        }
        if (parsed.mode === "pair") options.onChange();
        channel = accepted.channel;
        hello = parsed;
        phase = "control";
        socket.send(JSON.stringify(accepted.welcome));
      } catch (error) {
        if (!(error instanceof HandshakeError)) throw error;
        if (parsed.mode === "pair") options.pairing.recordFailure(parsed.pairingId);
        options.log?.("phone handshake failed", { ...peer, mode: parsed.mode });
        close(RemoteCloseCode.handshake);
      }
    };

    const isClosed = () => phase === "closed";

    /** Says why, sealed, before closing: the relay passes the close code on, but anyone on the path could fake that. */
    const deny = (reason: "refused" | "expired") => {
      if (phase === "closed") return;
      const denied: ServerControl = { type: "gateway.denied", reason };
      sendSealed(denied);
      close(RemoteCloseCode.pairingDenied);
    };

    /**
     * Holds a pairing until the person allows it. The connection stays unpaired meanwhile: it keeps its place in the
     * unpaired count and the small frame limit, and anything the phone sends but a keepalive closes it.
     */
    const approve = async (deviceName: string): Promise<boolean> => {
      const ask = options.approvePairing;
      if (!ask || !channel) return false;
      const code = confirmationCode(channel);
      const controller = new AbortController();
      approval = controller;
      // The approval wait replaces the handshake deadline.
      clearTimeout(timer);
      timer = setTimeout(() => deny("expired"), PAIRING_APPROVAL_WAIT_MS);
      const waiting: ServerControl = { type: "gateway.waiting", reason: "approval", keepalive: true };
      sendSealed(waiting);
      approvalRepeat = setInterval(() => sendSealed(waiting), APPROVAL_REPEAT_MS);
      const cancelled = new Promise<false>((resolve) =>
        controller.signal.addEventListener("abort", () => resolve(false), { once: true }),
      );
      try {
        const allowed = await Promise.race([ask({ deviceName, route, code, signal: controller.signal }), cancelled]);
        if (allowed !== true || controller.signal.aborted) return false;
        // Storing the phone gets the usual short deadline, not what is left of the approval wait.
        clearTimeout(timer);
        timer = setTimeout(() => close(RemoteCloseCode.handshake), HANDSHAKE_TIMEOUT_MS);
        return true;
      } catch {
        return false;
      } finally {
        clearInterval(approvalRepeat);
        approval = undefined;
      }
    };

    const onControl = async (message: unknown) => {
      const control = ClientControl.safeParse(message);
      if (!control.success || !hello) return close(RemoteCloseCode.protocol);
      if (hello.mode === "pair") {
        if (control.data.type !== "gateway.pair") return close(RemoteCloseCode.protocol);
        const name = cleanName(control.data.deviceName);
        if (relay && !(await approve(name))) return deny("refused");
        if (phase === "closed") return;
        const credential = options.random(32);
        const id = toBase64Url(options.random(16));
        await options.store.addDevice({
          deviceId: id,
          name,
          publicKey: hello.clientStatic,
          credentialHash: toBase64Url(hashSecret(credential)),
          pairedAt: new Date(options.now?.() ?? Date.now()).toISOString(),
        });
        // The phone left or the deadline passed while the phone was being stored; it never got its credential.
        // Read through a call: the check above narrowed `phase`, and the await may have changed it since.
        if (isClosed()) {
          await options.store.removeDevice(id).catch(() => undefined);
          options.onChange();
          return;
        }
        deviceId = id;
        sendSealed({ type: "gateway.paired", deviceId: id, credential: toBase64Url(credential) });
      } else {
        if (control.data.type !== "gateway.auth") return close(RemoteCloseCode.protocol);
        const device = options.store.device(hello.deviceId);
        const presented = hashSecret(fromBase64Url(control.data.credential));
        if (!device || !equalBytes(presented, fromBase64Url(device.credentialHash))) {
          options.log?.("phone credential rejected", peer);
          return close(RemoteCloseCode.notPaired);
        }
        deviceId = device.deviceId;
      }
      if (phase === "closed") return;
      const closers = this.#byDevice.get(deviceId) ?? new Set();
      if (closers.size >= MAX_CONNECTIONS_PER_DEVICE) {
        // The connection to another machine goes first, so the phone keeps the one to this computer.
        (this.#machineLinks.get(deviceId) ?? [...closers][0])?.(RemoteCloseCode.tryAgain);
      }
      closers.add(close);
      this.#byDevice.set(deviceId, closers);
      uncount();
      clearTimeout(timer);
      phase = "upstream";
      void options.store
        .touchDevice(deviceId, new Date(options.now?.() ?? Date.now()).toISOString(), route)
        .catch(() => undefined);
      options.onChange();
      connectUpstream();
    };

    const connectUpstream = () => {
      void options
        .upstream()
        .then((target) => {
          if (phase !== "upstream") return;
          environmentId = target.environmentId;
          const connection = (options.createUpstreamSocket ?? ((url) => new WebSocket(url)))(target.url);
          upstream = connection;
          connection.on("open", () =>
            connection.send(
              JSON.stringify({
                type: "hello",
                protocolVersion: 1,
                token: target.token,
                environmentId: target.environmentId,
              }),
            ),
          );
          connection.on("message", (data) => {
            if (upstream !== connection) return;
            let message: unknown;
            try {
              message = JSON.parse(rawText(data));
            } catch {
              return;
            }
            if (phase === "upstream") {
              if ((message as { type?: unknown } | null)?.type !== "hello") return close(RemoteCloseCode.tryAgain);
              upstreamHello = message;
              phase = "open";
              const ready: ServerControl = {
                type: "gateway.ready",
                desktopName: options.desktopName().slice(0, 80) || "ZLI desktop",
                environmentId: EnvironmentId.parse(target.environmentId),
                hosts: options.hosts(),
                port: this.#port(),
                push: true,
                switches: options.switches !== undefined,
                runs: options.runs !== undefined,
                scratch: options.scratch !== undefined,
                files: options.saveFile !== undefined,
                proposals: options.proposals !== undefined,
                prompts: options.switches !== undefined,
                ...(options.machines?.enabled ? { machines: true } : {}),
                keepalive: true,
                slim: true,
                ...(options.devices?.() ? { devices: true } : {}),
                browser: options.browser !== undefined,
                browserPhone: options.browser !== undefined,
                previewTunnel: options.store.previewTunnel,
                relay: options.relayRoute?.() ?? null,
              };
              sendSealed(ready);
              return;
            }
            receive(message);
          });
          connection.on("close", () => {
            if (upstream === connection) close(RemoteCloseCode.tryAgain);
          });
          connection.on("error", () => {
            if (upstream === connection) close(RemoteCloseCode.tryAgain);
          });
        })
        .catch(() => close(RemoteCloseCode.tryAgain));
    };

    const refuse = (commandId: string, reason: string) => {
      sendSealed({
        type: "response",
        response: { commandId, accepted: false, error: { code: "unauthorized", message: reason, retryable: false } },
      });
    };

    const onWire = async (message: unknown) => {
      const type = (message as { type?: unknown } | null)?.type;
      if (isControlType(type)) {
        const control = ClientControl.safeParse(message);
        if (!control.success || !deviceId) return close(RemoteCloseCode.protocol);
        const id = deviceId;
        if (machine && !MACHINE_CONTROLS.has(control.data.type)) return close(RemoteCloseCode.protocol);
        switch (control.data.type) {
          case "gateway.machines.follow":
            unfollowMachines ??= options.machines?.follow((machines) =>
              sendSealed({ type: "gateway.machines", machines } satisfies ServerUpdate),
            );
            return;
          case "gateway.machine.open": {
            // The runtime hello starts this computer's feed, and one connection never carries two.
            if (greeted) return close(RemoteCloseCode.protocol);
            const opened = options.machines?.open(control.data.machineId, {
              receive,
              lost: leaveMachine,
            }) ?? { error: MACHINES_OFF };
            if ("error" in opened) return leaveMachine(opened.error);
            const own = upstream;
            machine = opened;
            upstream = opened.upstream;
            own?.close();
            this.#machineLinks.get(id)?.(RemoteCloseCode.tryAgain);
            this.#machineLinks.set(id, close);
            // The phone keeps its other connection for alerts, so this one must not hold back a push.
            this.#away.add(close);
            return;
          }
          case "gateway.devices": {
            const host = options.devices?.();
            const phone = options.store.device(id);
            if (!host || !phone) return close(RemoteCloseCode.protocol);
            viewer ??= new PhoneDevices(
              host,
              phone.name,
              (event) => sendSealed({ type: "gateway.devices", event }),
              () => socket.bufferedAmount > 512 * 1024,
            );
            return viewer.receive(control.data.request);
          }
          case "gateway.unpair":
            await options.store.removeDevice(id).catch(() => undefined);
            this.disconnect(id);
            options.onChange();
            return;
          case "gateway.push": {
            const changed = await options.store.setPush(id, registeredPush(control.data)).catch(() => false);
            if (changed) options.onChange();
            return;
          }
          case "gateway.away":
            if (control.data.away) this.#away.add(close);
            else this.#away.delete(close);
            return;
          case "gateway.switches.follow":
            if (!options.switches) return;
            this.#followers.add(sendSealed);
            sendSealed({ type: "gateway.switches", switches: options.switches.summary() } satisfies ServerUpdate);
            return;
          case "gateway.switch": {
            const { requestId, request } = control.data;
            const answer = (await options.switches?.act(request).catch(() => undefined)) ?? {
              error: "ZLI on the computer did not answer. Try again in a moment.",
            };
            sendSealed({ type: "gateway.switch.answer", requestId, answer } satisfies ServerUpdate);
            return;
          }
          case "gateway.runs.follow": {
            if (!options.runs) return;
            this.#runFollowers.add(sendSealed);
            options.runs.follow(true);
            const groups = options.runs.summary();
            if (groups) sendSealed({ type: "gateway.runs", groups } satisfies ServerUpdate);
            return;
          }
          case "gateway.runs.start":
          case "gateway.runs.keep": {
            const { requestId, type: asked, ...request } = control.data;
            const action = PhoneRunAction.safeParse({
              action: asked === "gateway.runs.start" ? "start" : "keep",
              ...request,
            });
            const answer = action.success
              ? ((await options.runs?.act(action.data).catch(() => undefined)) ?? { error: WINDOW_SILENT })
              : { error: action.error.issues[0]?.message ?? "Those runs are not valid." };
            sendSealed({ type: "gateway.runs.answer", requestId, answer } satisfies ServerUpdate);
            return;
          }
          case "gateway.scratch.ensure": {
            const answer = (await options.scratch?.().catch(() => undefined)) ?? {
              error: "The folder for chats without a project could not be made.",
            };
            sendSealed({
              type: "gateway.scratch",
              requestId: control.data.requestId,
              answer,
            } satisfies ServerUpdate);
            return;
          }
          case "gateway.file.save": {
            const { requestId, name, dataBase64 } = control.data;
            const path = await options.saveFile?.(name, Buffer.from(dataBase64, "base64")).catch(() => undefined);
            sendSealed({
              type: "gateway.file.saved",
              requestId,
              answer: path ? { path } : { error: "The file could not be saved on the computer." },
            } satisfies ServerUpdate);
            return;
          }
          case "gateway.proposals.follow":
            if (!options.proposals) return;
            this.#proposalFollowers.add(sendSealed);
            sendSealed(this.#proposals());
            return;
          case "gateway.proposal.answer": {
            const { requestId, proposalId, answer } = control.data;
            sendSealed({
              type: "gateway.proposal.answered",
              requestId,
              answer: await this.#answerProposal(proposalId, answer),
            } satisfies ServerUpdate);
            return;
          }
          case "gateway.keepalive":
            // Its passing through the relay was the point.
            return;
          case "gateway.slim":
            slimThreads = new Set(control.data.threads);
            return;
          case "gateway.steps":
            if (!slimThreads) return close(RemoteCloseCode.protocol);
            slimThreads.add(control.data.threadId);
            return sendSteps(control.data.threadId);
          case "gateway.browser.list":
            browserSession?.list(control.data.worktreeId);
            return;
          case "gateway.browser.open":
            void browserSession?.open({
              worktreeId: control.data.worktreeId,
              ...(control.data.url ? { url: control.data.url } : {}),
              ...(control.data.profileId ? { profileId: control.data.profileId } : {}),
            });
            return;
          case "gateway.browser.close":
            void browserSession?.closeTab(control.data.browserTabId);
            return;
          case "gateway.browser.navigate":
            void browserSession?.navigate(control.data.browserTabId, control.data.url);
            return;
          case "gateway.browser.nav":
            void browserSession?.nav(control.data.browserTabId, control.data.action);
            return;
          case "gateway.browser.subscribe":
            void browserSession?.subscribe(control.data.browserTabId, {
              ...(control.data.maxWidth !== undefined ? { maxWidth: control.data.maxWidth } : {}),
              ...(control.data.maxHeight !== undefined ? { maxHeight: control.data.maxHeight } : {}),
              ...(control.data.quality !== undefined ? { quality: control.data.quality } : {}),
              ...(control.data.paced ? { paced: true } : {}),
            });
            return;
          case "gateway.browser.received":
            browserSession?.received(control.data.browserTabId);
            return;
          case "gateway.browser.fit":
            void browserSession?.fit(control.data.browserTabId, control.data.viewport);
            return;
          case "gateway.browser.unsubscribe":
            browserSession?.unsubscribe(control.data.browserTabId);
            return;
          case "gateway.browser.input":
            void browserSession?.input(control.data.browserTabId, control.data.event);
            return;
          case "gateway.tunnel.open":
            tunnelSession.open(control.data.streamId, control.data.port);
            return;
          case "gateway.tunnel.data":
            tunnelSession.write(control.data.streamId, control.data.data);
            return;
          case "gateway.tunnel.close":
            tunnelSession.close(control.data.streamId);
            return;
          default:
            return close(RemoteCloseCode.protocol);
        }
      }
      if (type === "hello") {
        const parsed = ClientWireMessage.safeParse(message);
        if (!parsed.success || parsed.data.type !== "hello" || parsed.data.environmentId !== environmentId) {
          return close(RemoteCloseCode.protocol);
        }
        greeted = true;
        sendSealed(upstreamHello);
        return;
      }
      // Read on every message, so changing the setting applies to sessions already open.
      const policy = () =>
        (machine ? checkMachineMessage : checkPhoneMessage)(message, projectionHere(), {
          route,
          remoteTerminalInput: options.store.relay.remoteTerminalInput,
        });
      const decision = policy();
      if (decision.kind === "invalid") return close(RemoteCloseCode.protocol);
      if (decision.kind === "reject") return refuse(decision.commandId, decision.reason);
      if (!deviceId || !options.store.device(deviceId)) return close(RemoteCloseCode.notPaired);
      if (upstream?.readyState !== WebSocket.OPEN) return;
      if (
        decision.message.type === "command" &&
        (decision.message.request.command.type === "thread.attachment.read" ||
          decision.message.request.command.type === "files.readData" ||
          decision.message.request.command.type === "files.readImage")
      ) {
        imageReads.add(decision.message.request.commandId);
      }
      const subscribes = decision.message.type === "subscribe";
      if (subscribes || decision.message.type === "projection.get") projectionsAsked += 1;
      upstream.send(
        JSON.stringify(slimThreads && subscribes ? { ...decision.message, parkedSteps: true } : decision.message),
      );
    };

    let handshakeBytes = 0;
    const tooMuchBeforePairing = () => {
      options.log?.("phone connection refused: too much data before pairing", peer);
      close(RemoteCloseCode.protocol);
      socket.terminate();
    };
    socket.on("message", (data, isBinary) => {
      if (phase === "closed") return;
      const bytes = frameBytes(data);
      // The LAN server enforces this as maxPayload; a socket the desktop dialed has no server, so it is checked here.
      if (bytes > MAX_PHONE_FRAME_BYTES) return close(RemoteCloseCode.protocol);
      if (phase !== "open" && bytes > MAX_HANDSHAKE_FRAME_BYTES) return close(RemoteCloseCode.protocol);
      if (!raw && phase !== "open") {
        handshakeBytes += bytes;
        if (handshakeBytes > MAX_HANDSHAKE_BYTES) return tooMuchBeforePairing();
      }
      if (phase === "hello") {
        phase = "handshake";
        void onHello(data, isBinary).catch(() => close(RemoteCloseCode.handshake));
        return;
      }
      if (phase === "handshake" || !isBinary || !channel) return close(RemoteCloseCode.protocol);
      let message: unknown;
      try {
        message = channel.openJson(rawBytes(data));
      } catch {
        return close(RemoteCloseCode.protocol);
      }
      if (phase === "control") {
        phase = "upstream";
        void onControl(message).catch(() => close(RemoteCloseCode.protocol));
        return;
      }
      // The phone answers each gateway.waiting so the relay sees it is still there. One can land just after Allow.
      if (relay && phase === "upstream" && (message as { type?: unknown } | null)?.type === "gateway.keepalive") return;
      if (phase !== "open") return close(RemoteCloseCode.protocol);
      void onWire(message).catch(() => close(RemoteCloseCode.protocol));
    });
    // Counted on the network socket, as bytes arrive, so a large frame from an unpaired connection is cut off early.
    if (raw) {
      const countHandshake = (chunk: Buffer) => {
        if (phase === "open" || phase === "closed") {
          raw.off("data", countHandshake);
          return;
        }
        handshakeBytes += chunk.length;
        if (handshakeBytes > MAX_HANDSHAKE_BYTES) {
          raw.off("data", countHandshake);
          tooMuchBeforePairing();
        }
      };
      raw.on("data", countHandshake);
    }
    socket.on("close", () => close(1000));
    socket.on("error", () => close(RemoteCloseCode.protocol));
  }

  #port(): number {
    const address = this.#server?.address();
    return typeof address === "object" && address ? address.port : 0;
  }
}

function listen(host: string, port: number): Promise<WebSocketServer> {
  return new Promise((resolve, reject) => {
    const server = new WebSocketServer({
      host,
      port,
      path: REMOTE_PATH,
      ...PHONE_SOCKET_OPTIONS,
      clientTracking: true,
    });
    server.once("listening", () => {
      server.off("error", reject);
      resolve(server);
    });
    server.once("error", reject);
  });
}

/** Puts quiet chats' steps back where a whole projection has them: ahead of the others. */
function withSteps(wire: ProjectionWire, steps: readonly ThreadActivityProjection[]): ProjectionWire {
  const activities = [...steps, ...(wire.projection.activities ?? [])];
  return { ...wire, projection: { ...wire.projection, activities } };
}

function rawBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function frameBytes(data: RawData): number {
  if (Array.isArray(data)) return data.reduce((total, chunk) => total + chunk.byteLength, 0);
  return data.byteLength;
}

function rawText(data: RawData): string {
  return Buffer.from(rawBytes(data)).toString("utf8");
}

/**
 * Phone names show in Settings, so control characters and extra spaces are dropped. So are direction controls, which
 * could reorder the words of the prompt that asks the person to allow a pairing. Other format characters stay, since
 * emoji need the zero-width joiner.
 */
function cleanName(name: string): string {
  const cleaned = name
    .replace(/\p{Cc}/gu, "")
    .replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu, "")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 60);
  return cleaned || "Phone";
}
