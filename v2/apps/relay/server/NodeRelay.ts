import { createServer, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

import { type RawData, WebSocket, WebSocketServer } from "ws";

import {
  type BudgetState,
  DEFAULT_LIMITS,
  newSessionId,
  type PipeSocket,
  RelayRoom,
  type RoomLimits,
  utcDay,
} from "../src/RelayRoom.js";
import { addressKey, parseRoute, rateLimitKey } from "../src/routes.js";

const UPGRADES_PER_MINUTE = 30;
/** Each open socket costs memory, so strangers cannot take more than this many between them. */
const MAX_SOCKETS = 2_000;
/** A side that stopped reading would otherwise have its whole stream held in memory. */
const MAX_BUFFERED_BYTES = 32 * 1024 * 1024;
/** Own servers do not bill per frame, so this only stops one room from running away. */
const ROOM_FRAMES_PER_DAY = 5_000_000;
const PONG = JSON.stringify({ type: "pong" });

export interface NodeRelayOptions {
  host: string;
  port: number;
  /** Take the client's address from X-Forwarded-For. Only right behind a proxy that sets it, such as Caddy. */
  trustProxy?: boolean;
  limits?: Partial<RoomLimits>;
  upgradesPerMinute?: number;
  now?: () => number;
}

/** The relay as one Node process: the same RelayRoom the Cloudflare Worker runs, with its sockets served by ws. */
export class NodeRelay {
  readonly #options: NodeRelayOptions;
  readonly #limits: RoomLimits;
  readonly #now: () => number;
  readonly #rooms = new Map<string, { room: RelayRoom; sockets: number }>();
  /** Today's frame counts. They outlive their rooms, so leaving and coming back does not start a new day. */
  readonly #budgets = new Map<string, BudgetState>();
  #upgrades = { minute: 0, counts: new Map<string, number>() };
  readonly #http = createServer((request, response) => {
    const healthy = request.method === "GET" && request.url === "/health";
    response.writeHead(healthy ? 200 : 404, { "content-type": "text/plain" });
    response.end(healthy ? "ok" : "Not found");
  });
  readonly #server: WebSocketServer;

  constructor(options: NodeRelayOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#limits = { ...DEFAULT_LIMITS, messagesPerDay: ROOM_FRAMES_PER_DAY, ...options.limits };
    this.#server = new WebSocketServer({
      noServer: true,
      maxPayload: this.#limits.maxFrameBytes,
      // The frames are encrypted, so compressing them only costs time.
      perMessageDeflate: false,
    });
    this.#http.on("upgrade", (request, socket, head) => this.#upgrade(request, socket, head));
  }

  get roomCount(): number {
    return this.#rooms.size;
  }

  async start(): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      this.#http.once("error", reject);
      this.#http.listen(this.#options.port, this.#options.host, () => {
        this.#http.off("error", reject);
        resolve();
      });
    });
    const address = this.#http.address();
    return typeof address === "object" && address ? address.port : this.#options.port;
  }

  async stop(): Promise<void> {
    const closed = new Promise<void>((resolve) => this.#http.close(() => resolve()));
    for (const socket of this.#server.clients) socket.terminate();
    await closed;
  }

  #upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on("error", () => socket.destroy());
    const refuse = (status: string) =>
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    const address = this.#addressOf(request);
    if (!this.#allow(address)) return void refuse("429 Too Many Requests");
    const route = parseRoute((request.url ?? "/").split("?")[0] ?? "/");
    if (!route) return void refuse("404 Not Found");
    if (this.#server.clients.size >= MAX_SOCKETS) return void refuse("503 Service Unavailable");
    this.#server.handleUpgrade(request, socket, head, (ws) => {
      // Frames can arrive while the key is hashed, so the socket waits until its listeners are on.
      ws.pause();
      void addressKey(address).then((client) => {
        this.#join(ws, route, client);
        ws.resume();
      });
    });
  }

  #join(ws: WebSocket, route: NonNullable<ReturnType<typeof parseRoute>>, client: string): void {
    const held = this.#hold(route.room);
    const { room } = held;
    const pipe = pipeFor(ws);
    ws.on("error", () => ws.terminate());
    ws.on("close", () => {
      held.sockets -= 1;
      if (held.sockets === 0) this.#rooms.delete(route.room);
    });
    if (route.role === "control") {
      room.controlConnected(pipe);
      ws.on("message", (data, isBinary) => {
        const frame = toFrame(data, isBinary);
        const wasHost = room.isHost(pipe);
        room.hostControl(pipe, frame);
        // Only a ping leaves a claimed socket claimed without an answer of its own.
        if (wasHost && room.isHost(pipe) && isPing(frame)) pipe.send(PONG);
      });
      ws.on("close", () => room.hostControlClosed(pipe));
      return;
    }
    const role = route.role;
    const session = route.session ?? newSessionId();
    ws.on("message", (data, isBinary) => room.onFrame(role, session, toFrame(data, isBinary), pipe));
    ws.on("close", (code, reason) => room.onClose(role, session, pipe, code, reason.toString()));
    if (role === "phone") room.phoneConnected(pipe, client, session);
    else room.sessionHostConnected(session, pipe);
  }

  #hold(id: string) {
    let held = this.#rooms.get(id);
    if (!held) {
      const store = { load: () => this.#budgets.get(id), save: (state: BudgetState) => this.#saveBudget(id, state) };
      held = { room: new RelayRoom(id, this.#limits, undefined, store), sockets: 0 };
      this.#rooms.set(id, held);
    }
    held.sockets += 1;
    return held;
  }

  #saveBudget(id: string, state: BudgetState): void {
    if (!this.#budgets.has(id)) {
      const today = utcDay(this.#now());
      for (const [key, budget] of this.#budgets) if (budget.day !== today) this.#budgets.delete(key);
    }
    this.#budgets.set(id, state);
  }

  #addressOf(request: IncomingMessage): string {
    const forwarded = this.#options.trustProxy ? request.headers["x-forwarded-for"] : undefined;
    // The proxy adds the address it saw at the end; anything before that came from the client.
    const last = (Array.isArray(forwarded) ? forwarded.join(",") : forwarded)?.split(",").at(-1)?.trim();
    return last || request.socket.remoteAddress || "unknown";
  }

  #allow(address: string): boolean {
    const minute = Math.floor(this.#now() / 60_000);
    if (this.#upgrades.minute !== minute) this.#upgrades = { minute, counts: new Map() };
    const key = rateLimitKey(address);
    const count = (this.#upgrades.counts.get(key) ?? 0) + 1;
    this.#upgrades.counts.set(key, count);
    return count <= (this.#options.upgradesPerMinute ?? UPGRADES_PER_MINUTE);
  }
}

function pipeFor(ws: WebSocket): PipeSocket {
  return {
    send(data) {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (ws.bufferedAmount > MAX_BUFFERED_BYTES) ws.terminate();
      else ws.send(data);
    },
    close(code, reason) {
      ws.close(code, reason);
    },
  };
}

function toFrame(data: RawData, isBinary: boolean): string | ArrayBuffer {
  const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (!isBinary) return bytes.toString("utf8");
  return new Uint8Array(bytes).buffer;
}

function isPing(frame: string | ArrayBuffer): boolean {
  return typeof frame === "string" && frame.includes('"ping"');
}
