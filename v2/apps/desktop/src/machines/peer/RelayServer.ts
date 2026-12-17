import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";

import {
  equalBytes,
  hashSecret,
  RELAY_PATH,
  type RelayFromServerMessage,
  RelayToServerMessage,
  toBase64Url,
  utf8Encode,
} from "@zli-v2/remote-protocol";
import { type RawData, WebSocket, WebSocketServer } from "ws";

import { AttemptLimiter } from "../../remote/AttemptLimiter.js";

const MAX_PAYLOAD_BYTES = 10 * 1024 * 1024;
const MAX_BUFFERED_BYTES = 32 * 1024 * 1024;
const MAX_ROOMS = 256;
const MAX_SESSIONS_PER_ROOM = 16;
const HEARTBEAT_MS = 30_000;
const REGISTER_TIMEOUT_MS = 10_000;

export interface RelayServerOptions {
  host?: string;
  port?: number;
  now?: () => number;
  log?: (message: string, detail?: Record<string, unknown>) => void;
}

type PeerSession = {
  sessionId: string;
  socket: WebSocket;
};

type Room = {
  roomId: string;
  hostTokenHash: Uint8Array;
  hostSocket: WebSocket;
  sessions: Map<string, PeerSession>;
};

/**
 * Blind end-to-end encrypted WebSocket relay for ZLI-to-ZLI peer sharing across NATs/internet.
 *
 * Security invariant: the relay ONLY routes opaque payloads between a host room and joined peer sessions.
 * All X25519 handshakes, invitation pre-shared secrets, credentials, project metadata, and runtime frames
 * stay end-to-end encrypted with Noise-KK + ChaCha20-Poly1305 between the two ZLI desktops.
 */
export class RelayServer {
  readonly #options: RelayServerOptions;
  readonly #limiter: AttemptLimiter;
  readonly #rooms = new Map<string, Room>();
  #httpServer: Server | undefined;
  #wss: WebSocketServer | undefined;
  #heartbeat: NodeJS.Timeout | undefined;
  #port = 0;

  constructor(options: RelayServerOptions = {}) {
    this.#options = options;
    this.#limiter = new AttemptLimiter(60, 60_000, options.now);
  }

  get port(): number {
    return this.#port;
  }

  get roomCount(): number {
    return this.#rooms.size;
  }

  url(host?: string): string {
    const bindHost = host ?? this.#options.host ?? "127.0.0.1";
    const displayHost = bindHost === "0.0.0.0" ? "127.0.0.1" : bindHost;
    return `ws://${displayHost}:${this.#port}${RELAY_PATH}`;
  }

  async start(): Promise<number> {
    if (this.#httpServer) throw new Error("Relay server is already running.");
    const host = this.#options.host ?? "127.0.0.1";
    const requestedPort = this.#options.port ?? 47_325;

    const httpServer = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, rooms: this.#rooms.size }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });

    const wss = new WebSocketServer({
      server: httpServer,
      path: RELAY_PATH,
      maxPayload: MAX_PAYLOAD_BYTES,
      perMessageDeflate: false,
      clientTracking: true,
    });

    wss.on("connection", (socket, request) => this.#accept(socket, request));
    wss.on("error", (error) => this.#options.log?.("relay websocket error", { error: String(error) }));

    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(requestedPort, host, () => {
        httpServer.off("error", reject);
        resolve();
      });
    });

    const address = httpServer.address();
    this.#port = typeof address === "object" && address ? address.port : requestedPort;
    this.#httpServer = httpServer;
    this.#wss = wss;

    this.#heartbeat = setInterval(() => {
      for (const socket of wss.clients) {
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

    return this.#port;
  }

  async stop(): Promise<void> {
    if (this.#heartbeat) clearInterval(this.#heartbeat);
    this.#heartbeat = undefined;
    for (const room of [...this.#rooms.values()]) {
      this.#teardownRoom(room, 1001);
    }
    this.#rooms.clear();
    const wss = this.#wss;
    const httpServer = this.#httpServer;
    this.#wss = undefined;
    this.#httpServer = undefined;
    if (wss) {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  }

  #accept(socket: WebSocket, request: IncomingMessage): void {
    const address = request.socket.remoteAddress ?? "unknown";
    (socket as WebSocket & { zliAlive?: boolean }).zliAlive = true;
    socket.on("pong", () => {
      (socket as WebSocket & { zliAlive?: boolean }).zliAlive = true;
    });

    if (!this.#limiter.allow(address)) {
      this.#send(socket, {
        type: "relay.error",
        code: "rate-limited",
        message: "Too many relay connection attempts. Try again in a minute.",
      });
      socket.close(4029);
      return;
    }

    let role: "init" | "host" | "peer" = "init";
    let attachedRoom: Room | undefined;
    let peerSessionId: string | undefined;

    const registerTimer = setTimeout(() => {
      if (role === "init") {
        this.#send(socket, {
          type: "relay.error",
          code: "bad-request",
          message: "Timed out waiting for relay registration.",
        });
        socket.close(4000);
      }
    }, REGISTER_TIMEOUT_MS);

    socket.on("message", (data, isBinary) => {
      if (isBinary) {
        socket.close(4000);
        return;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(rawText(data));
      } catch {
        this.#send(socket, { type: "relay.error", code: "bad-request", message: "Invalid relay JSON frame." });
        socket.close(4000);
        return;
      }
      const parsed = RelayToServerMessage.safeParse(raw);
      if (!parsed.success) {
        this.#send(socket, { type: "relay.error", code: "bad-request", message: "Invalid relay message." });
        socket.close(4000);
        return;
      }
      const msg = parsed.data;

      if (role === "init") {
        clearTimeout(registerTimer);
        if (msg.type === "relay.host") {
          const tokenHash = hashSecret(utf8Encode(msg.hostToken));
          const existing = this.#rooms.get(msg.roomId);
          if (existing) {
            if (!equalBytes(existing.hostTokenHash, tokenHash)) {
              this.#send(socket, {
                type: "relay.error",
                code: "room-taken",
                message: "That relay room is already in use by another host.",
              });
              socket.close(4003);
              return;
            }
            this.#teardownRoom(existing, 1001);
          } else if (this.#rooms.size >= MAX_ROOMS) {
            this.#send(socket, {
              type: "relay.error",
              code: "session-limit",
              message: "Relay room limit reached.",
            });
            socket.close(1013);
            return;
          }
          const room: Room = {
            roomId: msg.roomId,
            hostTokenHash: tokenHash,
            hostSocket: socket,
            sessions: new Map(),
          };
          this.#rooms.set(msg.roomId, room);
          role = "host";
          attachedRoom = room;
          this.#send(socket, { type: "relay.registered", roomId: msg.roomId });
          this.#options.log?.("relay host registered", { roomCount: this.#rooms.size });
          return;
        }

        if (msg.type === "relay.join") {
          const room = this.#rooms.get(msg.roomId);
          if (!room || room.hostSocket.readyState !== WebSocket.OPEN) {
            this.#send(socket, {
              type: "relay.error",
              code: "room-not-found",
              message: "The host computer is offline on this relay.",
            });
            socket.close(1013);
            return;
          }
          if (room.sessions.size >= MAX_SESSIONS_PER_ROOM) {
            this.#send(socket, {
              type: "relay.error",
              code: "session-limit",
              message: "Too many peer sessions are connected to this host.",
            });
            socket.close(1013);
            return;
          }
          const sessionId = toBase64Url(new Uint8Array(randomBytes(12)));
          room.sessions.set(sessionId, { sessionId, socket });
          role = "peer";
          attachedRoom = room;
          peerSessionId = sessionId;
          this.#send(socket, { type: "relay.joined", roomId: room.roomId, sessionId });
          this.#send(room.hostSocket, { type: "relay.peer.joined", sessionId });
          return;
        }

        this.#send(socket, { type: "relay.error", code: "bad-request", message: "Expected relay.host or relay.join." });
        socket.close(4000);
        return;
      }

      if (role === "host" && attachedRoom) {
        if (msg.type === "relay.data") {
          if (!msg.sessionId) return;
          const peer = attachedRoom.sessions.get(msg.sessionId);
          if (!peer) return;
          this.#send(peer.socket, {
            type: "relay.data",
            sessionId: msg.sessionId,
            encoding: msg.encoding,
            payload: msg.payload,
          });
          return;
        }
        if (msg.type === "relay.close") {
          const peer = attachedRoom.sessions.get(msg.sessionId);
          if (!peer) return;
          attachedRoom.sessions.delete(msg.sessionId);
          this.#send(peer.socket, {
            type: "relay.peer.closed",
            sessionId: msg.sessionId,
            ...(msg.code !== undefined ? { code: msg.code } : {}),
          });
          peer.socket.close(msg.code ?? 1000);
          return;
        }
        return;
      }

      if (role === "peer" && attachedRoom && peerSessionId) {
        if (msg.type === "relay.data") {
          this.#send(attachedRoom.hostSocket, {
            type: "relay.data",
            sessionId: peerSessionId,
            encoding: msg.encoding,
            payload: msg.payload,
          });
        }
      }
    });

    const cleanup = (code: number) => {
      clearTimeout(registerTimer);
      if (role === "host" && attachedRoom) {
        if (this.#rooms.get(attachedRoom.roomId) === attachedRoom) {
          this.#teardownRoom(attachedRoom, 1001);
        }
      } else if (role === "peer" && attachedRoom && peerSessionId) {
        if (attachedRoom.sessions.delete(peerSessionId)) {
          this.#send(attachedRoom.hostSocket, {
            type: "relay.peer.closed",
            sessionId: peerSessionId,
            code: validCloseCode(code),
          });
        }
      }
    };

    socket.on("close", (code) => cleanup(code));
    socket.on("error", () => cleanup(1006));
  }

  #teardownRoom(room: Room, code: number): void {
    if (this.#rooms.get(room.roomId) === room) {
      this.#rooms.delete(room.roomId);
    }
    for (const [sessionId, peer] of room.sessions) {
      this.#send(peer.socket, { type: "relay.peer.closed", sessionId, code });
      if (peer.socket.readyState === WebSocket.OPEN || peer.socket.readyState === WebSocket.CONNECTING) {
        peer.socket.close(code);
      }
    }
    room.sessions.clear();
    if (room.hostSocket.readyState === WebSocket.OPEN || room.hostSocket.readyState === WebSocket.CONNECTING) {
      room.hostSocket.close(code);
    }
  }

  #send(socket: WebSocket, message: RelayFromServerMessage): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
      socket.close(1013);
      return;
    }
    socket.send(JSON.stringify(message));
  }
}

function rawText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
}

function validCloseCode(code: number): number {
  return Number.isInteger(code) && code >= 1000 && code <= 4999 ? code : 1000;
}
