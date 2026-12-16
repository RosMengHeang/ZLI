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
import { RelayMetrics } from "./RelayMetrics.js";

/**
 * New sockets a minute from one address. One person coming online takes three, and an office or a mobile carrier puts
 * many people behind one address, so this lets 200 of them in each minute.
 */
const UPGRADES_PER_MINUTE = 600;
/** Each open socket costs memory. A desktop with one phone takes three, so this is about 1,500 people. */
const MAX_SOCKETS = 4_500;
/** The share of the sockets one address may hold, so a stranger cannot keep everyone else out. */
const ADDRESS_SHARE = 1 / 4;
/** A side that stopped reading would otherwise have its whole stream held in memory. */
const MAX_BUFFERED_BYTES = 32 * 1024 * 1024;
/** The same for all sockets together. It has to stay well under the memory the process may use (see compose.yaml). */
const MAX_TOTAL_BUFFERED_BYTES = 256 * 1024 * 1024;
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
  maxSockets?: number;
  maxSocketsPerAddress?: number;
  maxBufferedBytes?: number;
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
  readonly #held = new Map<string, number>();
  readonly #maxSockets: number;
  readonly #maxPerAddress: number;
  readonly #outbox: Outbox;
  readonly #metrics = new RelayMetrics();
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
    this.#maxSockets = options.maxSockets ?? MAX_SOCKETS;
    this.#maxPerAddress = options.maxSocketsPerAddress ?? Math.ceil(this.#maxSockets * ADDRESS_SHARE);
    this.#outbox = new Outbox(options.maxBufferedBytes ?? MAX_TOTAL_BUFFERED_BYTES);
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

  takeMetrics() {
    return this.#metrics.take(this.#server.clients.size, this.#maxSockets);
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
    const refuse = (status: string) => {
      this.#metrics.refusedUpgrades += 1;
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    const address = this.#addressOf(request);
    if (!this.#allow(address)) return void refuse("429 Too Many Requests");
    const route = parseRoute((request.url ?? "/").split("?")[0] ?? "/");
    if (!route) return void refuse("404 Not Found");
    if (this.#server.clients.size >= this.#maxSockets) return void refuse("503 Service Unavailable");
    const holder = rateLimitKey(address);
    if ((this.#held.get(holder) ?? 0) >= this.#maxPerAddress) return void refuse("429 Too Many Requests");
    this.#server.handleUpgrade(request, socket, head, (ws) => {
      this.#held.set(holder, (this.#held.get(holder) ?? 0) + 1);
      ws.on("close", () => {
        const left = (this.#held.get(holder) ?? 1) - 1;
        if (left > 0) this.#held.set(holder, left);
        else this.#held.delete(holder);
      });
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
    const pipe = this.#outbox.pipe(ws);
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
    if (role === "phone") {
      if (room.phoneConnected(pipe, client, session) === "rejected") this.#metrics.refusedPhones += 1;
    } else room.sessionHostConnected(session, pipe);
  }

  #hold(id: string) {
    let held = this.#rooms.get(id);
    if (!held) {
      const store = { load: () => this.#budgets.get(id), save: (state: BudgetState) => this.#saveBudget(id, state) };
      held = { room: new RelayRoom(id, this.#limits, undefined, store, undefined, this.#metrics), sockets: 0 };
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

/**
 * What waits in memory for sides that read slower than they are sent to. Each socket has a limit, and so do all of them
 * together: over that, the one holding the most is cut until the rest fit. It reconnects and loads again.
 */
class Outbox {
  readonly #max: number;
  readonly #waiting = new Map<WebSocket, number>();
  #total = 0;

  constructor(max: number) {
    this.#max = max;
  }

  pipe(ws: WebSocket): PipeSocket {
    ws.on("close", () => this.#forget(ws));
    return {
      send: (data) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        const size = typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
        this.#add(ws, size);
        ws.send(data, () => {
          // A socket that was cut has already been taken off the total.
          if (this.#waiting.has(ws)) this.#add(ws, -size);
        });
        if ((this.#waiting.get(ws) ?? 0) > MAX_BUFFERED_BYTES) this.#cut(ws);
        while (this.#total > this.#max) this.#cut(this.#largest());
      },
      close: (code, reason) => ws.close(code, reason),
    };
  }

  #add(ws: WebSocket, size: number): void {
    this.#total += size;
    const waiting = (this.#waiting.get(ws) ?? 0) + size;
    if (waiting > 0) this.#waiting.set(ws, waiting);
    else this.#waiting.delete(ws);
  }

  #forget(ws: WebSocket): void {
    this.#total -= this.#waiting.get(ws) ?? 0;
    this.#waiting.delete(ws);
  }

  #cut(ws: WebSocket): void {
    this.#forget(ws);
    ws.terminate();
  }

  /** Only asked while the total is over the limit, so at least one socket is waiting. */
  #largest(): WebSocket {
    let found: WebSocket | undefined;
    for (const [ws, waiting] of this.#waiting) {
      if (!found || waiting > (this.#waiting.get(found) ?? 0)) found = ws;
    }
    if (!found) throw new Error("Nothing is waiting.");
    return found;
  }
}

function toFrame(data: RawData, isBinary: boolean): string | ArrayBuffer {
  const bytes = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (!isBinary) return bytes.toString("utf8");
  return new Uint8Array(bytes).buffer;
}

function isPing(frame: string | ArrayBuffer): boolean {
  return typeof frame === "string" && frame.includes('"ping"');
}
