import { createConnection, type Socket } from "node:net";

import type { ServerControl, TunnelCloseReason } from "@zli-v2/remote-protocol";

const CONNECT_TIMEOUT_MS = 5_000;
const MAX_STREAMS_PER_SESSION = 64;
const MAX_CHUNK_BYTES = 48 * 1024;

export type TunnelSink = (message: ServerControl) => void;

export type DialLoopback = (host: "127.0.0.1" | "::1", port: number) => Socket;

/**
 * Manages raw TCP streams tunneled from a paired phone to loopback ports on the desktop host.
 * Dials 127.0.0.1 first and falls back to ::1, distinguishes port-refused from disabled/errors,
 * and closes every open stream when the phone disconnects or the host disables Preview tunnel.
 */
export class PreviewTunnelSession {
  readonly #send: TunnelSink;
  readonly #isEnabled: () => boolean;
  readonly #dial: DialLoopback;
  readonly #streams = new Map<string, Socket>();
  #disposed = false;

  constructor(options: { send: TunnelSink; isEnabled: () => boolean; dial?: DialLoopback }) {
    this.#send = options.send;
    this.#isEnabled = options.isEnabled;
    this.#dial = options.dial ?? ((host, port) => createConnection({ host, port }));
  }

  open(streamId: string, port: number): void {
    if (this.#disposed) return;
    if (!this.#isEnabled()) {
      this.#sendClosed(streamId, "disabled", "Preview tunnel is turned off on this computer.");
      return;
    }
    if (this.#streams.has(streamId)) {
      this.close(streamId);
    }
    if (this.#streams.size >= MAX_STREAMS_PER_SESSION) {
      this.#sendClosed(streamId, "limit", "Too many concurrent preview connections.");
      return;
    }
    this.#connect(streamId, port, "127.0.0.1", true);
  }

  write(streamId: string, base64Data: string): void {
    if (this.#disposed) return;
    const socket = this.#streams.get(streamId);
    if (!socket || socket.destroyed) return;
    const chunk = Buffer.from(base64Data, "base64");
    if (chunk.length > 0) socket.write(chunk);
  }

  close(streamId: string): void {
    const socket = this.#streams.get(streamId);
    if (!socket) return;
    this.#streams.delete(streamId);
    socket.destroy();
  }

  /** Closes all active streams when the host disables Preview tunnel in Settings. */
  disableAll(): void {
    for (const [streamId, socket] of [...this.#streams]) {
      this.#streams.delete(streamId);
      socket.destroy();
      this.#sendClosed(streamId, "disabled", "Preview tunnel was turned off on this computer.");
    }
  }

  dispose(): void {
    this.#disposed = true;
    for (const socket of this.#streams.values()) socket.destroy();
    this.#streams.clear();
  }

  #connect(streamId: string, port: number, host: "127.0.0.1" | "::1", allowIpv6Fallback: boolean): void {
    const socket = this.#dial(host, port);
    this.#streams.set(streamId, socket);
    let opened = false;
    let settled = false;

    const timer = setTimeout(() => {
      if (opened || settled) return;
      settled = true;
      this.#streams.delete(streamId);
      socket.destroy();
      this.#sendClosed(streamId, "error", `Timed out connecting to localhost:${port}.`);
    }, CONNECT_TIMEOUT_MS);
    timer.unref?.();

    socket.once("connect", () => {
      if (this.#disposed || settled) {
        socket.destroy();
        return;
      }
      clearTimeout(timer);
      opened = true;
      this.#send({ type: "gateway.tunnel.opened", streamId });
    });

    socket.on("data", (chunk: Buffer) => {
      if (this.#disposed || !this.#streams.has(streamId)) return;
      for (let offset = 0; offset < chunk.length; offset += MAX_CHUNK_BYTES) {
        const slice = chunk.subarray(offset, offset + MAX_CHUNK_BYTES);
        this.#send({ type: "gateway.tunnel.data", streamId, data: slice.toString("base64") });
      }
    });

    socket.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (settled || this.#disposed) return;
      if (!opened && allowIpv6Fallback && (error.code === "ECONNREFUSED" || error.code === "EADDRNOTAVAIL")) {
        settled = true;
        socket.destroy();
        if (this.#streams.get(streamId) === socket) {
          this.#streams.delete(streamId);
          this.#connect(streamId, port, "::1", false);
        }
        return;
      }
      settled = true;
      const owned = this.#streams.get(streamId) === socket;
      if (owned) this.#streams.delete(streamId);
      socket.destroy();
      if (!owned) return;
      if (!opened && error.code === "ECONNREFUSED") {
        this.#sendClosed(streamId, "port-refused", `Nothing is listening on port ${port}.`);
      } else {
        this.#sendClosed(streamId, "error", error.message);
      }
    });

    socket.once("close", () => {
      clearTimeout(timer);
      if (settled || this.#disposed) return;
      settled = true;
      const owned = this.#streams.get(streamId) === socket;
      if (owned) this.#streams.delete(streamId);
      if (owned) this.#sendClosed(streamId, "eof");
    });
  }

  #sendClosed(streamId: string, reason: TunnelCloseReason, message?: string): void {
    if (this.#disposed) return;
    this.#send({
      type: "gateway.tunnel.closed",
      streamId,
      reason,
      ...(message ? { message } : {}),
    });
  }
}
