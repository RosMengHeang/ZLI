import type { IncomingMessage } from "node:http";

import {
  ClientWireMessage,
  EnvironmentId,
  type PeerGrant,
  type PeerHostPlatform,
  type PeerTransportKind,
  type PendingPeerApproval,
  type RuntimeProjection,
} from "@zli-v2/contracts";
import {
  acceptClientHello,
  askCode,
  askCommit,
  checkPeerMessage,
  ClientHello,
  decodePeerFrame,
  encodePeerFrame,
  equalBytes,
  filterServerMessageForGrant,
  fromBase64Url,
  HandshakeError,
  hashSecret,
  isPeerControlType,
  keyFingerprint,
  PEER_ASK_ID,
  PEER_ASK_SECRET,
  PEER_PATH,
  PeerClientControl,
  PeerCloseCode,
  type PeerServerControl,
  type RandomBytes,
  RelayFromServerMessage,
  type SecureChannel,
  toBase64Url,
} from "@zli-v2/remote-protocol";
import { type RawData, WebSocket, WebSocketServer } from "ws";

import { AttemptLimiter } from "../../remote/AttemptLimiter.js";
import type { UpstreamTarget } from "../../remote/MobileGateway.js";
import type { PairingWindow } from "../../remote/PairingWindow.js";
import type { PeerHostStore } from "./PeerHostStore.js";

export const DEFAULT_PEER_PORT = 47_322;

const HANDSHAKE_TIMEOUT_MS = 10_000;
const APPROVAL_TIMEOUT_MS = 120_000;
const HEARTBEAT_MS = 30_000;
const MAX_PEER_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_HANDSHAKE_FRAME_BYTES = 64 * 1024;
const MAX_BUFFERED_BYTES = 32 * 1024 * 1024;
const MAX_UNAUTHENTICATED = 16;
const MAX_CONNECTIONS_PER_PEER = 4;
/** Asks shown at once. More would bury the one the person started. */
const MAX_ASKS = 3;
const RELAY_RECONNECT_DELAYS_MS = [1_500, 4_000, 10_000, 25_000];

export interface PeerGatewayOptions {
  store: PeerHostStore;
  invites: PairingWindow;
  random: RandomBytes;
  upstream: () => Promise<UpstreamTarget>;
  projection: () => RuntimeProjection | undefined;
  hostName: () => string;
  hostPlatform: PeerHostPlatform;
  hosts: () => string[];
  onChange: () => void;
  now?: () => number;
  log?: (message: string, detail?: Record<string, unknown>) => void;
  createUpstreamSocket?: (url: string) => WebSocket;
  createRelaySocket?: (url: string) => WebSocket;
}

type Phase = "hello" | "handshake" | "control" | "pending-approval" | "upstream" | "open" | "closed";

interface PeerLink {
  readonly via: PeerTransportKind;
  readonly address: string;
  sendText(text: string): void;
  sendBinary(bytes: Uint8Array): void;
  close(code: number): void;
  onMessage(handler: (kind: "text" | "binary", payload: string | Uint8Array, byteLength: number) => void): void;
  onClose(handler: () => void): void;
}

type ActivePeerConnection = {
  via: PeerTransportKind;
  close: (code: number) => void;
  sendGrantUpdated: (grant: PeerGrant) => void;
  sendRevoked: (reason: string) => void;
};

type PendingEntry = {
  summary: PendingPeerApproval;
  approve: (grant: PeerGrant) => Promise<void>;
  reject: (reason: string) => void;
};

/**
 * Host-side ZLI-to-ZLI peer sharing gateway.
 *
 * Accepts Noise-KK end-to-end encrypted sessions from other ZLI desktops over LAN (`/peer`) and/or a
 * blind E2E relay (`/relay`), requires explicit host approval with project selection & permission grant
 * before issuing a peer credential, and enforces every peer's grant on both outbound projections/events
 * and inbound RPC/terminal commands.
 */
export class PeerGateway {
  readonly #options: PeerGatewayOptions;
  readonly #limiter: AttemptLimiter;
  readonly #byPeer = new Map<string, Set<ActivePeerConnection>>();
  readonly #everyone = new Set<(code: number) => void>();
  readonly #pending = new Map<string, PendingEntry>();

  #server: WebSocketServer | undefined;
  #heartbeat: NodeJS.Timeout | undefined;
  #unauthenticated = 0;

  // Relay outbound tunnel state
  #relayUrl: string | undefined;
  #relaySocket: WebSocket | undefined;
  #relayState: "off" | "connecting" | "connected" | "error" = "off";
  #relayError: string | undefined;
  #relayReconnectTimer: NodeJS.Timeout | undefined;
  #relayAttempt = 0;
  #relayStopping = false;
  readonly #relaySessions = new Map<
    string,
    {
      onMessage?: (kind: "text" | "binary", payload: string | Uint8Array, byteLength: number) => void;
      onClose?: () => void;
    }
  >();

  constructor(options: PeerGatewayOptions) {
    this.#options = options;
    this.#limiter = new AttemptLimiter(25, 60_000, options.now);
  }

  get listening(): boolean {
    return this.#server !== undefined;
  }

  get relayState(): "off" | "connecting" | "connected" | "error" {
    return this.#relayState;
  }

  get relayError(): string | undefined {
    return this.#relayError;
  }

  port(): number | undefined {
    const address = this.#server?.address();
    return typeof address === "object" && address ? address.port : undefined;
  }

  connectedPeers(): Map<string, PeerTransportKind> {
    const result = new Map<string, PeerTransportKind>();
    for (const [peerId, connections] of this.#byPeer) {
      const first = [...connections][0];
      if (first) result.set(peerId, first.via);
    }
    return result;
  }

  pendingApprovals(): PendingPeerApproval[] {
    return [...this.#pending.values()].map((entry) => ({ ...entry.summary }));
  }

  async start(options: { port: number; host?: string }): Promise<number> {
    if (this.#server) throw new Error("Desktop sharing is already listening.");
    const host = options.host ?? "0.0.0.0";
    let server: WebSocketServer;
    try {
      server = await listen(host, options.port);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || options.port === 0) throw error;
      server = await listen(host, 0);
    }
    this.#server = server;
    server.on("connection", (socket, request) => this.#acceptLan(socket, request));
    server.on("error", (error) => this.#options.log?.("peer gateway error", { error: String(error) }));
    this.#heartbeat = setInterval(() => {
      for (const socket of server.clients) {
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

  async startRelay(relayUrl: string): Promise<void> {
    this.stopRelay();
    this.#relayStopping = false;
    this.#relayUrl = relayUrl;
    this.#relayAttempt = 0;
    await this.#connectRelay();
  }

  stopRelay(): void {
    this.#relayStopping = true;
    this.#relayUrl = undefined;
    if (this.#relayReconnectTimer) {
      clearTimeout(this.#relayReconnectTimer);
      this.#relayReconnectTimer = undefined;
    }
    const socket = this.#relaySocket;
    this.#relaySocket = undefined;
    for (const [, session] of [...this.#relaySessions]) {
      session.onClose?.();
    }
    this.#relaySessions.clear();
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
      socket.close(1000);
    }
    if (this.#relayState !== "off" || this.#relayError !== undefined) {
      this.#relayState = "off";
      this.#relayError = undefined;
      this.#options.onChange();
    }
  }

  async stop(): Promise<void> {
    this.stopRelay();
    const server = this.#server;
    this.#server = undefined;
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    this.#heartbeat = undefined;
    for (const entry of [...this.#pending.values()]) {
      entry.reject("Sharing was turned off on the host.");
    }
    this.#pending.clear();
    for (const close of [...this.#everyone]) close(1001);
    if (server) {
      for (const socket of server.clients) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await this.#options.store.settled();
  }

  async approvePending(requestId: string, grant: PeerGrant): Promise<void> {
    const entry = this.#pending.get(requestId);
    if (!entry) throw new Error("That join request is no longer waiting.");
    this.#pending.delete(requestId);
    await entry.approve(grant);
    this.#options.onChange();
  }

  rejectPending(requestId: string, reason = "The host declined this connection request."): void {
    const entry = this.#pending.get(requestId);
    if (!entry) throw new Error("That join request is no longer waiting.");
    this.#pending.delete(requestId);
    entry.reject(reason);
    this.#options.onChange();
  }

  async updateGrant(peerId: string, grant: PeerGrant): Promise<void> {
    const updated = await this.#options.store.updateGrant(peerId, grant);
    if (!updated) throw new Error("That paired computer was not found.");
    for (const conn of [...(this.#byPeer.get(peerId) ?? [])]) {
      conn.sendGrantUpdated(grant);
    }
    this.#options.onChange();
  }

  async revokePeer(peerId: string, reason = "Access was revoked by the host computer."): Promise<void> {
    await this.#options.store.removePeer(peerId);
    for (const conn of [...(this.#byPeer.get(peerId) ?? [])]) {
      conn.sendRevoked(reason);
      conn.close(PeerCloseCode.notPaired);
    }
    this.#options.onChange();
  }

  async #connectRelay(): Promise<void> {
    const url = this.#relayUrl;
    if (!url || this.#relayStopping) return;
    this.#relayState = "connecting";
    this.#relayError = undefined;
    this.#options.onChange();

    const identity = await this.#options.store.relayIdentity();
    if (this.#relayStopping || this.#relayUrl !== url) return;

    const socket = (this.#options.createRelaySocket ?? ((target) => new WebSocket(target)))(url);
    this.#relaySocket = socket;

    socket.on("open", () => {
      if (this.#relaySocket !== socket) return;
      socket.send(
        JSON.stringify({
          type: "relay.host",
          roomId: identity.roomId,
          hostToken: identity.hostToken,
        }),
      );
    });

    socket.on("message", (data, isBinary) => {
      if (this.#relaySocket !== socket || isBinary) return;
      let msg: ReturnType<typeof RelayFromServerMessage.parse>;
      try {
        msg = RelayFromServerMessage.parse(JSON.parse(rawText(data)));
      } catch {
        return;
      }
      switch (msg.type) {
        case "relay.registered":
          this.#relayAttempt = 0;
          this.#relayState = "connected";
          this.#relayError = undefined;
          this.#options.onChange();
          return;
        case "relay.peer.joined":
          this.#acceptRelayPeer(socket, msg.sessionId);
          return;
        case "relay.data": {
          const session = this.#relaySessions.get(msg.sessionId);
          if (!session) return;
          if (msg.encoding === "utf8") {
            session.onMessage?.("text", msg.payload, Buffer.byteLength(msg.payload, "utf8"));
          } else {
            const bytes = decodePeerFrame(msg.payload);
            session.onMessage?.("binary", bytes, bytes.byteLength);
          }
          return;
        }
        case "relay.peer.closed": {
          const session = this.#relaySessions.get(msg.sessionId);
          this.#relaySessions.delete(msg.sessionId);
          session?.onClose?.();
          return;
        }
        case "relay.error":
          this.#relayState = "error";
          this.#relayError = msg.message;
          this.#options.onChange();
          return;
        default:
          return;
      }
    });

    const handleDisconnect = (reason?: string) => {
      if (this.#relaySocket !== socket) return;
      this.#relaySocket = undefined;
      for (const [, session] of [...this.#relaySessions]) {
        session.onClose?.();
      }
      this.#relaySessions.clear();
      if (this.#relayStopping || !this.#relayUrl) {
        this.#relayState = "off";
        this.#relayError = undefined;
        this.#options.onChange();
        return;
      }
      this.#relayState = "error";
      this.#relayError = reason || "Relay connection dropped. Retrying...";
      this.#options.onChange();
      const delay =
        RELAY_RECONNECT_DELAYS_MS[Math.min(this.#relayAttempt, RELAY_RECONNECT_DELAYS_MS.length - 1)] ?? 30_000;
      this.#relayAttempt += 1;
      this.#relayReconnectTimer = setTimeout(() => {
        this.#relayReconnectTimer = undefined;
        void this.#connectRelay().catch(() => undefined);
      }, delay);
      this.#relayReconnectTimer.unref?.();
    };

    socket.on("close", () => handleDisconnect());
    socket.on("error", (error) => handleDisconnect(error instanceof Error ? error.message : "Relay unreachable."));
  }

  #acceptRelayPeer(relaySocket: WebSocket, sessionId: string): void {
    const handlers: {
      onMessage?: (kind: "text" | "binary", payload: string | Uint8Array, byteLength: number) => void;
      onClose?: () => void;
    } = {};
    this.#relaySessions.set(sessionId, handlers);

    const link: PeerLink = {
      via: "relay",
      address: `relay:${sessionId}`,
      sendText: (text) => {
        if (relaySocket.readyState !== WebSocket.OPEN) return;
        relaySocket.send(JSON.stringify({ type: "relay.data", sessionId, encoding: "utf8", payload: text }));
      },
      sendBinary: (bytes) => {
        if (relaySocket.readyState !== WebSocket.OPEN) return;
        if (relaySocket.bufferedAmount > MAX_BUFFERED_BYTES) {
          link.close(PeerCloseCode.tryAgain);
          return;
        }
        relaySocket.send(
          JSON.stringify({
            type: "relay.data",
            sessionId,
            encoding: "base64",
            payload: encodePeerFrame(bytes),
          }),
        );
      },
      close: (code) => {
        if (!this.#relaySessions.delete(sessionId)) return;
        if (relaySocket.readyState === WebSocket.OPEN) {
          relaySocket.send(JSON.stringify({ type: "relay.close", sessionId, code }));
        }
      },
      onMessage: (handler) => {
        handlers.onMessage = handler;
      },
      onClose: (handler) => {
        handlers.onClose = handler;
      },
    };
    this.#acceptLink(link);
  }

  #acceptLan(socket: WebSocket, request: IncomingMessage): void {
    const address = request.socket.remoteAddress ?? "unknown";
    (socket as WebSocket & { zliAlive?: boolean }).zliAlive = true;
    socket.on("pong", () => {
      (socket as WebSocket & { zliAlive?: boolean }).zliAlive = true;
    });

    const link: PeerLink = {
      via: "lan",
      address,
      sendText: (text) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(text);
      },
      sendBinary: (bytes) => {
        if (socket.readyState !== WebSocket.OPEN) return;
        if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
          socket.close(PeerCloseCode.tryAgain);
          return;
        }
        socket.send(bytes);
      },
      close: (code) => {
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
          socket.close(code);
        }
      },
      onMessage: (handler) => {
        socket.on("message", (data, isBinary) => {
          const bytes = rawBytes(data);
          if (isBinary) handler("binary", bytes, bytes.byteLength);
          else handler("text", Buffer.from(bytes).toString("utf8"), bytes.byteLength);
        });
      },
      onClose: (handler) => {
        socket.on("close", () => handler());
        socket.on("error", () => handler());
      },
    };
    this.#acceptLink(link);
  }

  #acceptLink(link: PeerLink): void {
    const options = this.#options;
    if (!this.#limiter.allow(link.address)) {
      options.log?.("peer connection refused: rate limited", { via: link.via });
      link.close(PeerCloseCode.rateLimited);
      return;
    }
    if (this.#unauthenticated >= MAX_UNAUTHENTICATED) {
      link.close(PeerCloseCode.tryAgain);
      return;
    }

    let phase: Phase = "hello";
    let channel: SecureChannel | undefined;
    let hello: ClientHello | undefined;
    /** Set for a computer that asks without an invitation: what it promised, and this computer's half of the code. */
    let ask: { name: string; platform: PeerHostPlatform; commit: Uint8Array; nonce: Uint8Array } | undefined;
    let peerId: string | undefined;
    let grant: PeerGrant | undefined;
    let pendingRequestId: string | undefined;
    let upstream: WebSocket | undefined;
    let upstreamHello: unknown;
    let lastSent = 0;
    let environmentId: string | undefined;
    let activeConn: ActivePeerConnection | undefined;
    let counted = true;
    this.#unauthenticated += 1;

    const uncount = () => {
      if (!counted) return;
      counted = false;
      this.#unauthenticated -= 1;
    };

    let timer: NodeJS.Timeout | undefined = setTimeout(() => close(PeerCloseCode.handshake), HANDSHAKE_TIMEOUT_MS);
    const clearActiveTimer = () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const sendSealed = (message: unknown) => {
      if (!channel || phase === "closed") return;
      link.sendBinary(channel.sealJson(message));
    };

    const close = (code: number) => {
      if (phase === "closed") return;
      phase = "closed";
      clearActiveTimer();
      uncount();
      this.#everyone.delete(close);
      if (pendingRequestId && this.#pending.delete(pendingRequestId)) {
        options.onChange();
      }
      if (peerId && activeConn) {
        const connections = this.#byPeer.get(peerId);
        connections?.delete(activeConn);
        if (connections?.size === 0) this.#byPeer.delete(peerId);
        void options.store
          .touchPeer(peerId, new Date(options.now?.() ?? Date.now()).toISOString())
          .catch(() => undefined)
          .finally(options.onChange);
      }
      upstream?.close();
      upstream = undefined;
      link.close(code);
    };
    this.#everyone.add(close);

    const registerActivePeer = (id: string, activeGrant: PeerGrant) => {
      peerId = id;
      grant = activeGrant;
      const conn: ActivePeerConnection = {
        via: link.via,
        close,
        sendGrantUpdated: (nextGrant) => {
          grant = nextGrant;
          sendSealed({ type: "peer.grant.updated", grant: nextGrant } satisfies PeerServerControl);
          // From the runtime, which sends every step: the desktop's own projection leaves out quiet chats' steps.
          if (phase === "open" && upstream?.readyState === WebSocket.OPEN)
            upstream.send(JSON.stringify({ type: "projection.get" }));
        },
        sendRevoked: (reason) => {
          sendSealed({ type: "peer.revoked", reason } satisfies PeerServerControl);
        },
      };
      activeConn = conn;
      const connections = this.#byPeer.get(id) ?? new Set();
      if (connections.size >= MAX_CONNECTIONS_PER_PEER) {
        [...connections][0]?.close(PeerCloseCode.tryAgain);
      }
      connections.add(conn);
      this.#byPeer.set(id, connections);
      uncount();
      clearActiveTimer();
      phase = "upstream";
      void options.store.touchPeer(id, new Date(options.now?.() ?? Date.now()).toISOString()).catch(() => undefined);
      options.onChange();
      connectUpstream();
    };

    const connectUpstream = () => {
      void options
        .upstream()
        .then((target) => {
          if (phase !== "upstream" || !grant) return;
          environmentId = target.environmentId;
          const connection = (options.createUpstreamSocket ?? ((url) => new WebSocket(url)))(target.url);
          upstream = connection;
          connection.on("open", () => {
            connection.send(
              JSON.stringify({
                type: "hello",
                protocolVersion: 1,
                token: target.token,
                environmentId: target.environmentId,
              }),
            );
          });
          connection.on("message", (data) => {
            if (upstream !== connection || phase === "closed" || !grant) return;
            let message: unknown;
            try {
              message = JSON.parse(rawText(data));
            } catch {
              return;
            }
            if (phase === "upstream") {
              if ((message as { type?: unknown } | null)?.type !== "hello") return close(PeerCloseCode.tryAgain);
              upstreamHello = message;
              phase = "open";
              const port = this.port();
              const relayUrl = options.store.relayUrl;
              const relayRoom = options.store.relayRoom;
              const ready: PeerServerControl = {
                type: "peer.ready",
                hostName: options.hostName().slice(0, 80) || "ZLI desktop",
                hostPlatform: options.hostPlatform,
                environmentId: EnvironmentId.parse(target.environmentId),
                hosts: options.hosts(),
                ...(port ? { port } : {}),
                ...(relayUrl && relayRoom ? { relayUrl, relayRoom } : {}),
                grant,
                steps: true,
              };
              sendSealed(ready);
              return;
            }
            const filtered = filterServerMessageForGrant(message, grant, options.projection());
            if (filtered !== undefined) {
              lastSent = datedForPeer(filtered, lastSent);
              sendSealed(filtered);
            }
          });
          connection.on("close", () => {
            if (upstream === connection) close(PeerCloseCode.tryAgain);
          });
          connection.on("error", () => {
            if (upstream === connection) close(PeerCloseCode.tryAgain);
          });
        })
        .catch(() => close(PeerCloseCode.tryAgain));
    };

    const onHello = async (kind: "text" | "binary", payload: string | Uint8Array) => {
      if (kind !== "text" || typeof payload !== "string") return close(PeerCloseCode.protocol);
      let parsed: ClientHello;
      try {
        parsed = ClientHello.parse(JSON.parse(payload));
      } catch {
        return close(PeerCloseCode.protocol);
      }
      let psk: Uint8Array | undefined;
      const asking = parsed.mode === "pair" && parsed.pairingId === PEER_ASK_ID;
      if (asking) {
        // Someone on the internet could send these all day, so only a computer on this network may ask.
        if (link.via !== "lan") return close(PeerCloseCode.inviteInvalid);
        if ([...this.#pending.values()].filter((entry) => entry.summary.code).length >= MAX_ASKS)
          return close(PeerCloseCode.tryAgain);
        psk = PEER_ASK_SECRET;
      } else if (parsed.mode === "pair") {
        psk = options.invites.secretFor(parsed.pairingId);
        if (!psk) return close(PeerCloseCode.inviteInvalid);
      } else {
        const stored = options.store.peer(parsed.deviceId);
        if (!stored || stored.publicKey !== parsed.clientStatic) return close(PeerCloseCode.notPaired);
      }
      try {
        const accepted = acceptClientHello({
          hello: parsed,
          serverStatic: await options.store.keyPair(),
          psk,
          random: options.random,
        });
        if (phase !== "handshake") return;
        if (parsed.mode === "pair" && !asking && !options.invites.consume(parsed.pairingId)) {
          return close(PeerCloseCode.inviteInvalid);
        }
        if (parsed.mode === "pair") options.onChange();
        channel = accepted.channel;
        hello = parsed;
        phase = "control";
        link.sendText(JSON.stringify(accepted.welcome));
      } catch (error) {
        if (!(error instanceof HandshakeError)) throw error;
        if (parsed.mode === "pair" && !asking) options.invites.recordFailure(parsed.pairingId);
        options.log?.("peer handshake failed", { via: link.via, mode: parsed.mode });
        close(PeerCloseCode.handshake);
      }
    };

    const onControl = async (message: unknown) => {
      const control = PeerClientControl.safeParse(message);
      if (!control.success || !hello) return close(PeerCloseCode.protocol);

      if (hello.mode === "pair") {
        let code: string | undefined;
        let joining: { peerName: string; peerPlatform: PeerHostPlatform };
        if (hello.pairingId === PEER_ASK_ID) {
          if (!ask) {
            if (control.data.type !== "peer.ask") return close(PeerCloseCode.protocol);
            const { peerName: name, peerPlatform: platform, commit } = control.data;
            ask = { name, platform, commit: fromBase64Url(commit), nonce: options.random(32) };
            phase = "control";
            sendSealed({ type: "peer.code", nonce: toBase64Url(ask.nonce) } satisfies PeerServerControl);
            return;
          }
          if (control.data.type !== "peer.reveal" || !channel) return close(PeerCloseCode.protocol);
          const nonce = fromBase64Url(control.data.nonce);
          if (!equalBytes(askCommit(nonce), ask.commit)) return close(PeerCloseCode.protocol);
          code = askCode(channel, nonce, ask.nonce);
          joining = { peerName: ask.name, peerPlatform: ask.platform };
        } else {
          if (control.data.type !== "peer.join") return close(PeerCloseCode.protocol);
          joining = control.data;
        }
        const now = options.now?.() ?? Date.now();
        const requestId = toBase64Url(options.random(12));
        const peerName = cleanPeerName(joining.peerName);
        const { peerPlatform } = joining;
        const clientPublicKey = hello.clientStatic;
        const summary: PendingPeerApproval = {
          requestId,
          peerName,
          peerPlatform,
          fingerprint: keyFingerprint(clientPublicKey),
          via: link.via,
          ...(code ? { code } : {}),
          receivedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + APPROVAL_TIMEOUT_MS).toISOString(),
        };
        pendingRequestId = requestId;
        phase = "pending-approval";
        clearActiveTimer();
        timer = setTimeout(() => {
          if (phase !== "pending-approval") return;
          this.#pending.delete(requestId);
          sendSealed({
            type: "peer.rejected",
            reason: "The host did not respond to the approval request in time.",
          } satisfies PeerServerControl);
          close(PeerCloseCode.rejected);
          options.onChange();
        }, APPROVAL_TIMEOUT_MS);

        this.#pending.set(requestId, {
          summary,
          approve: async (approvedGrant) => {
            if (phase !== "pending-approval") return;
            const credential = options.random(32);
            const id = toBase64Url(options.random(16));
            await options.store.addPeer({
              peerId: id,
              name: peerName,
              platform: peerPlatform,
              publicKey: clientPublicKey,
              credentialHash: toBase64Url(hashSecret(credential)),
              grant: approvedGrant,
              pairedAt: new Date(options.now?.() ?? Date.now()).toISOString(),
            });
            if (phase !== "pending-approval") return;
            pendingRequestId = undefined;
            sendSealed({
              type: "peer.approved",
              peerId: id,
              credential: toBase64Url(credential),
              grant: approvedGrant,
            } satisfies PeerServerControl);
            registerActivePeer(id, approvedGrant);
          },
          reject: (reason) => {
            if (phase !== "pending-approval") return;
            pendingRequestId = undefined;
            sendSealed({ type: "peer.rejected", reason } satisfies PeerServerControl);
            close(PeerCloseCode.rejected);
          },
        });
        sendSealed({
          type: "peer.pending",
          message: `Waiting for ${options.hostName()} to approve access...`,
        } satisfies PeerServerControl);
        options.onChange();
        return;
      }

      if (control.data.type !== "peer.auth") return close(PeerCloseCode.protocol);
      const stored = options.store.peer(hello.deviceId);
      const presented = hashSecret(fromBase64Url(control.data.credential));
      if (!stored || !equalBytes(presented, fromBase64Url(stored.credentialHash))) {
        options.log?.("peer credential rejected", { via: link.via });
        return close(PeerCloseCode.notPaired);
      }
      if (phase === "closed") return;
      registerActivePeer(stored.peerId, stored.grant);
    };

    const onWire = async (message: unknown) => {
      const type = (message as { type?: unknown } | null)?.type;
      if (isPeerControlType(type)) {
        const control = PeerClientControl.safeParse(message);
        if (!control.success || !peerId) return close(PeerCloseCode.protocol);
        if (control.data.type === "peer.unpair") {
          const id = peerId;
          await options.store.removePeer(id).catch(() => undefined);
          for (const conn of [...(this.#byPeer.get(id) ?? [])]) {
            conn.close(PeerCloseCode.notPaired);
          }
          options.onChange();
          return;
        }
        return close(PeerCloseCode.protocol);
      }

      if (type === "hello") {
        const parsed = ClientWireMessage.safeParse(message);
        if (!parsed.success || parsed.data.type !== "hello" || parsed.data.environmentId !== environmentId) {
          return close(PeerCloseCode.protocol);
        }
        sendSealed(upstreamHello);
        return;
      }

      if (!grant) return close(PeerCloseCode.protocol);
      const decision = checkPeerMessage(message, grant, options.projection());
      if (decision.kind === "invalid") {
        options.log?.("peer wire message invalid", { peerId, reason: decision.reason });
        return close(PeerCloseCode.protocol);
      }
      if (decision.kind === "reject") {
        options.log?.("peer command refused", { peerId, reason: decision.reason });
        sendSealed({
          type: "response",
          response: {
            commandId: decision.commandId,
            accepted: false,
            error: { code: "unauthorized", message: decision.reason, retryable: false },
          },
        });
        return;
      }
      if (upstream?.readyState === WebSocket.OPEN) {
        upstream.send(JSON.stringify(decision.message));
      }
    };

    link.onMessage((kind, payload, byteLength) => {
      if (phase === "closed") return;
      if (phase !== "open" && byteLength > MAX_HANDSHAKE_FRAME_BYTES) return close(PeerCloseCode.protocol);
      if (phase === "hello") {
        phase = "handshake";
        void onHello(kind, payload).catch(() => close(PeerCloseCode.handshake));
        return;
      }
      if (phase === "handshake" || kind !== "binary" || !(payload instanceof Uint8Array) || !channel) {
        return close(PeerCloseCode.protocol);
      }
      let message: unknown;
      try {
        message = channel.openJson(payload);
      } catch {
        return close(PeerCloseCode.protocol);
      }
      if (phase === "control") {
        phase = "upstream";
        void onControl(message).catch(() => close(PeerCloseCode.protocol));
        return;
      }
      if (phase !== "open") return close(PeerCloseCode.protocol);
      void onWire(message).catch(() => close(PeerCloseCode.protocol));
    });

    link.onClose(() => close(1000));
  }
}

function listen(host: string, port: number): Promise<WebSocketServer> {
  return new Promise((resolve, reject) => {
    const server = new WebSocketServer({
      host,
      port,
      path: PEER_PATH,
      maxPayload: MAX_PEER_FRAME_BYTES,
      perMessageDeflate: false,
      clientTracking: true,
    });
    server.once("listening", () => {
      server.off("error", reject);
      resolve(server);
    });
    server.once("error", reject);
  });
}

function rawBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function rawText(data: RawData): string {
  return Buffer.from(rawBytes(data)).toString("utf8");
}

/**
 * The sequence of the last event the peer was sent, once `message` is. Steps come dated with the runtime's last event,
 * which the peer never gets when its grant hides it, so they are dated with the last one it did get.
 */
function datedForPeer(message: unknown, lastSent: number): number {
  const { envelope, projection, response } = message as {
    envelope?: { sequence: number };
    projection?: { lastSequence: number };
    response?: { result?: { sequence?: unknown; activities?: unknown } };
  };
  const steps = response?.result;
  if (steps?.activities && typeof steps.sequence === "number") steps.sequence = Math.min(steps.sequence, lastSent);
  return Math.max(lastSent, envelope?.sequence ?? projection?.lastSequence ?? 0);
}

function cleanPeerName(name: string): string {
  const cleaned = name
    .replace(/\p{Cc}/gu, "")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 60);
  return cleaned || "ZLI desktop";
}
