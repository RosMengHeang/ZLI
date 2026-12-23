import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { type AddressInfo, createServer, type Server, type Socket } from "node:net";
import type { Duplex } from "node:stream";

import { WebSocket } from "ws";

/** How to reach a sandbox's SSH server through its provider. The headers carry the person's key or a token. */
export type TunnelTarget = {
  url: string;
  headers: Record<string, string>;
  /** `websocket` carries the bytes in binary messages; `upgrade` turns a POST into a plain byte stream. */
  via: "websocket" | "upgrade";
  /** The first message on a WebSocket that must be told where to go. The bytes start after its answer. */
  hello?: string;
};

const OPEN_TIMEOUT_MS = 30_000;
const PING_MS = 30_000;
const HIGH_WATER = 1024 * 1024;

type Tunnel = { server: Server; port: number; target: TunnelTarget; problem: string | undefined };

/**
 * Local ports, on this computer only, that lead to the SSH server of one sandbox each. ssh connects to the port as
 * to any host and still checks the sandbox's own key, so the port gives another program here nothing without
 * ZLI's private key.
 */
export class CloudTunnels {
  readonly #tunnels = new Map<string, Tunnel>();

  /** The port for this host. An open one keeps its number and leads to the new target from now on. */
  async open(host: string, target: TunnelTarget): Promise<number> {
    const existing = this.#tunnels.get(host);
    if (existing) {
      existing.target = target;
      existing.problem = undefined;
      return existing.port;
    }
    const server = createServer((socket) => {
      const tunnel = this.#tunnels.get(host);
      if (!tunnel) return void socket.destroy();
      tunnel.problem = undefined;
      // Only the first reason counts: closing after it causes others.
      carry(socket, tunnel.target, (problem) => {
        tunnel.problem ??= problem;
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    server.unref();
    const { port } = server.address() as AddressInfo;
    this.#tunnels.set(host, { server, port, target, problem: undefined });
    return port;
  }

  isOpen(host: string): boolean {
    return this.#tunnels.has(host);
  }

  /** Why the last connection through this host's port failed, which ssh itself cannot know. */
  problem(host: string): string | undefined {
    return this.#tunnels.get(host)?.problem;
  }

  close(host: string): void {
    this.#tunnels.get(host)?.server.close();
    this.#tunnels.delete(host);
  }
}

function carry(socket: Socket, target: TunnelTarget, failed: (problem: string) => void): void {
  socket.setNoDelay(true);
  socket.on("error", () => socket.destroy());
  if (target.via === "upgrade") carryUpgrade(socket, target, failed);
  else carryWebSocket(socket, target, failed);
}

function carryWebSocket(socket: Socket, target: TunnelTarget, failed: (problem: string) => void): void {
  const ws = new WebSocket(target.url, {
    headers: target.headers,
    handshakeTimeout: OPEN_TIMEOUT_MS,
    perMessageDeflate: false,
  });
  let ready = false;
  const ping = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) ws.ping();
  }, PING_MS);
  const start = () => {
    ready = true;
    socket.on("data", (chunk: Buffer) => {
      ws.send(chunk, () => {
        if (socket.isPaused() && ws.bufferedAmount < HIGH_WATER) socket.resume();
      });
      if (ws.bufferedAmount >= HIGH_WATER) socket.pause();
    });
  };
  ws.once("open", () => {
    if (target.hello) ws.send(target.hello);
    else start();
  });
  ws.on("message", (data, isBinary) => {
    if (!ready) {
      start();
      if (!isBinary) return;
    } else if (!isBinary) {
      return;
    }
    const chunk = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer);
    if (!socket.write(chunk)) {
      ws.pause();
      socket.once("drain", () => ws.resume());
    }
  });
  ws.once("unexpected-response", (_request, response) => {
    failed(refusal(response.statusCode));
    ws.terminate();
  });
  ws.on("error", (error) => {
    if (!ready) failed(error.message);
    socket.destroy();
  });
  ws.once("close", () => {
    clearInterval(ping);
    socket.end();
  });
  socket.once("close", () => {
    if (ws.readyState === WebSocket.OPEN) ws.close();
    else ws.terminate();
  });
}

function carryUpgrade(socket: Socket, target: TunnelTarget, failed: (problem: string) => void): void {
  const url = new URL(target.url);
  const request = (url.protocol === "http:" ? httpRequest : httpsRequest)(url, {
    method: "POST",
    headers: { ...target.headers, Connection: "Upgrade", Upgrade: "tcp-tunnel", "Content-Length": "0" },
    timeout: OPEN_TIMEOUT_MS,
  });
  let far: Duplex | undefined;
  request.once("upgrade", (_response, stream: Duplex, head: Buffer) => {
    far = stream;
    (stream as Socket).setTimeout?.(0);
    if (head.length > 0) socket.write(head);
    stream.on("error", () => socket.destroy());
    stream.once("close", () => socket.destroy());
    stream.pipe(socket);
    socket.pipe(stream);
  });
  request.once("response", (response) => {
    failed(refusal(response.statusCode));
    response.resume();
    socket.destroy();
  });
  request.once("timeout", () => request.destroy(new Error("The sandbox did not answer in time.")));
  request.once("error", (error) => {
    failed(error.message);
    socket.destroy();
  });
  socket.once("close", () => {
    far?.destroy();
    request.destroy();
  });
  request.end();
}

function refusal(status: number | undefined): string {
  return `The provider refused the connection to the sandbox (HTTP ${status ?? "unknown"}).`;
}
