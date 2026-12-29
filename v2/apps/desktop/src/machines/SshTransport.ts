import type { RuntimeTransport } from "@zli-v2/client-runtime";

import type { SshChild } from "./sshProcess.js";

/** How the host's bridge ended. Matches BRIDGE_EXIT in the server's remote bridge. */
export const BRIDGE_EXIT_STOPPED = 3;
export const BRIDGE_EXIT_RUNTIME_CLOSED = 4;
const SSH_FAILED = 255;

const MAX_LINE_BYTES = 32 * 1024 * 1024;

export type TransportEnd = {
  code: number | null;
  stderr: string;
  /** The host answered with a preface before the link ended. */
  reachedHost: boolean;
  /** Ended because ZLI closed it. */
  closedByUs: boolean;
};

export type Preface = { state: "running"; environmentId: string } | { state: "stopped" };

export class BridgeStoppedError extends Error {
  constructor() {
    super("ZLI is not running on the host.");
  }
}

/**
 * Opens `ssh <host> zli-remote connect` and waits for the bridge's first line. Resolves with a transport that
 * carries one runtime message per line, or rejects when ssh fails or the host says its runtime is stopped.
 */
export function openSshTransport(input: {
  spawn(): SshChild;
  onEnd(end: TransportEnd): void;
  timeoutMs?: number;
}): Promise<{ transport: RuntimeTransport; preface: Extract<Preface, { state: "running" }> }> {
  return new Promise((resolve, reject) => {
    let child: SshChild;
    try {
      child = input.spawn();
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    const messageListeners = new Set<(message: unknown) => void>();
    const closeListeners = new Set<() => void>();
    /**
     * The pieces of a line still arriving. ssh splits its output anywhere, even inside a multi-byte character, so they
     * are decoded only once the line ends. That also keeps a long line from being scanned again per chunk.
     */
    let partial: Buffer[] = [];
    let partialBytes = 0;
    let stderr = "";
    let preface: Preface | undefined;
    let closed = false;
    let closedByUs = false;
    let settled = false;
    const timer = setTimeout(() => {
      fail(new Error("The host did not answer in time."));
      child.kill();
    }, input.timeoutMs ?? 30_000);
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };
    const transport: RuntimeTransport & { parkedSteps?: boolean } = {
      send(message) {
        if (closed) return;
        child.stdin?.write(`${JSON.stringify(message)}\n`);
      },
      close() {
        if (closed) return;
        closedByUs = true;
        child.stdin?.end();
        child.kill();
      },
      onMessage(listener) {
        messageListeners.add(listener);
        return () => messageListeners.delete(listener);
      },
      onClose(listener) {
        closeListeners.add(listener);
        return () => closeListeners.delete(listener);
      },
    };
    const handleLine = (line: string) => {
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        // A login banner or shell noise before the preface is skipped; after it, every line is a frame.
        if (preface) transport.close();
        return;
      }
      if (!preface) {
        const record = value as { zliRemote?: unknown; state?: unknown; environmentId?: unknown; steps?: unknown };
        if (record?.zliRemote === undefined) return;
        if (record.zliRemote !== 1) {
          fail(new Error("The host runs another version of ZLI's launcher. Update it on the host."));
          transport.close();
          return;
        }
        if (record.state === "running" && typeof record.environmentId === "string") {
          preface = { state: "running", environmentId: record.environmentId };
          if (record.steps === true) transport.parkedSteps = true;
          settled = true;
          clearTimeout(timer);
          resolve({ transport, preface });
        } else {
          preface = { state: "stopped" };
          fail(new BridgeStoppedError());
        }
        return;
      }
      for (const listener of messageListeners) listener(value);
    };
    // A link that drops with a message half written fails the pipe; the process closing reports it.
    child.stdin?.on?.("error", () => undefined);
    child.stdout?.on("data", (chunk) => {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      let start = 0;
      // Nothing after a close is read: the rest of a line that was too long is not a message.
      while (!closedByUs) {
        const newline = bytes.indexOf("\n", start);
        const piece = bytes.subarray(start, newline < 0 ? undefined : newline);
        partialBytes += piece.length;
        if (partialBytes > MAX_LINE_BYTES) {
          partial = [];
          transport.close();
          return;
        }
        partial.push(piece);
        if (newline < 0) return;
        const line = Buffer.concat(partial, partialBytes).toString("utf8").trim();
        partial = [];
        partialBytes = 0;
        if (line) handleLine(line);
        start = newline + 1;
      }
    });
    child.stderr?.on("data", (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-8_000);
    });
    child.once("error", (error) => fail(error));
    child.once("close", (code) => {
      closed = true;
      clearTimeout(timer);
      const end: TransportEnd = { code, stderr, reachedHost: preface !== undefined, closedByUs };
      input.onEnd(end);
      if (!settled) {
        fail(
          code === BRIDGE_EXIT_STOPPED || code === BRIDGE_EXIT_RUNTIME_CLOSED
            ? new BridgeStoppedError()
            : new SshLinkError(end),
        );
      }
      for (const listener of closeListeners) listener();
    });
  });
}

export class SshLinkError extends Error {
  constructor(readonly end: TransportEnd) {
    super(end.stderr.trim().split(/\r?\n/u).at(-1) || `ssh exited with code ${String(end.code ?? SSH_FAILED)}.`);
  }
}
