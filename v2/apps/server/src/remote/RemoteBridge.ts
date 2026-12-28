import { RpcRequest, remoteCommandVerdict } from "@zli-v2/contracts";

import { REMOTE_LAUNCHER_PROTOCOL, type RuntimeState } from "./RemoteLauncher.js";

/** How `connect` ends, read by the desktop to tell a dropped link from a stopped runtime. */
export const BRIDGE_EXIT = {
  /** The desktop closed its side. */
  closed: 0,
  /** No runtime is running on the host. */
  stopped: 3,
  /** The runtime closed the connection: it stopped or restarted. */
  runtimeClosed: 4,
  /** A line from the desktop was too long or not JSON. */
  protocol: 5,
} as const;

const MAX_LINE_BYTES = 32 * 1024 * 1024;

/** The first line `connect` prints, before any runtime message. */
export type BridgePreface =
  | {
      zliRemote: typeof REMOTE_LAUNCHER_PROTOCOL;
      state: "running";
      environmentId: string;
      /** This launcher lets `thread.steps` through, so the desktop can leave quiet chats' steps out. */
      steps?: true;
    }
  | { zliRemote: typeof REMOTE_LAUNCHER_PROTOCOL; state: "stopped" };

export type BridgeSocket = {
  send(data: string): void;
  close(): void;
  onMessage(listener: (data: string) => void): void;
  onClose(listener: () => void): void;
  onOpen(listener: () => void): void;
};

export type BridgeIo = {
  /** Lines from the desktop, through ssh's stdin. */
  onInput(listener: (chunk: string) => void): void;
  onInputEnd(listener: () => void): void;
  write(line: string): void;
};

/**
 * What the bridge does to one line from the desktop. The desktop never holds the runtime's token: the bridge
 * puts it into the hello. Commands not allowed on remote machines are answered here and never reach the runtime.
 */
export function filterClientLine(
  line: string,
  token: string,
): { forward: string } | { reply: string } | { drop: true } | { fail: true } {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch {
    return { fail: true };
  }
  if (!message || typeof message !== "object" || Array.isArray(message)) return { fail: true };
  const record = message as Record<string, unknown>;
  if (record.type === "hello") return { forward: JSON.stringify({ ...record, token }) };
  if (record.type === "command") {
    const parsed = RpcRequest.safeParse(record.request);
    if (!parsed.success) {
      const commandId = commandIdOf(record.request);
      return commandId
        ? { reply: refusal(commandId, "invalid_request", "RPC request failed validation.") }
        : { drop: true };
    }
    const verdict = remoteCommandVerdict(parsed.data.command as { type: string } & Record<string, unknown>);
    if (!verdict.allowed) return { reply: refusal(parsed.data.commandId, "unavailable", verdict.reason) };
    return { forward: JSON.stringify({ type: "command", request: parsed.data }) };
  }
  if (record.type === "subscribe" || record.type === "projection.get" || record.type === "terminal.attach") {
    return { forward: JSON.stringify(record) };
  }
  return { drop: true };
}

function commandIdOf(request: unknown): string | undefined {
  if (!request || typeof request !== "object") return undefined;
  const id = (request as { commandId?: unknown }).commandId;
  return typeof id === "string" && id.length > 0 && id.length <= 200 ? id : undefined;
}

function refusal(commandId: string, code: "invalid_request" | "unavailable", message: string): string {
  return JSON.stringify({
    type: "response",
    response: { commandId, accepted: false, error: { code, message, retryable: false } },
  });
}

/**
 * Relays newline-delimited JSON between ssh's stdio and the runtime's loopback WebSocket. Resolves with the exit
 * code once either side closes.
 */
export function runBridge(input: {
  state: RuntimeState | undefined;
  io: BridgeIo;
  openSocket(url: string): BridgeSocket;
}): Promise<number> {
  const { state, io } = input;
  if (!state) {
    io.write(`${JSON.stringify({ zliRemote: REMOTE_LAUNCHER_PROTOCOL, state: "stopped" } satisfies BridgePreface)}\n`);
    return Promise.resolve(BRIDGE_EXIT.stopped);
  }
  return new Promise((resolvePromise) => {
    let finished = false;
    let open = false;
    const queued: string[] = [];
    // The unfinished line, in pieces: a pasted image is one line of many chunks, and joining at each would copy it.
    let pieces: string[] = [];
    let pieceBytes = 0;
    const socket = input.openSocket(state.url);
    const finish = (code: number) => {
      if (finished) return;
      finished = true;
      socket.close();
      resolvePromise(code);
    };
    const toRuntime = (line: string) => {
      if (open) socket.send(line);
      else queued.push(line);
    };
    socket.onOpen(() => {
      open = true;
      io.write(
        `${JSON.stringify({
          zliRemote: REMOTE_LAUNCHER_PROTOCOL,
          state: "running",
          environmentId: state.environmentId,
          steps: true,
        } satisfies BridgePreface)}\n`,
      );
      for (const line of queued.splice(0)) socket.send(line);
    });
    socket.onMessage((data) => {
      if (!finished) io.write(`${data.replace(/\n/gu, "")}\n`);
    });
    socket.onClose(() => finish(BRIDGE_EXIT.runtimeClosed));
    io.onInputEnd(() => finish(BRIDGE_EXIT.closed));
    io.onInput((chunk) => {
      if (finished) return;
      let start = 0;
      let newline = chunk.indexOf("\n");
      while (newline >= 0 && !finished) {
        const line = (pieces.join("") + chunk.slice(start, newline)).trim();
        pieces = [];
        pieceBytes = 0;
        start = newline + 1;
        if (line) {
          const result = filterClientLine(line, state.token);
          if ("forward" in result) toRuntime(result.forward);
          else if ("reply" in result) io.write(`${result.reply}\n`);
          else if ("fail" in result) {
            finish(BRIDGE_EXIT.protocol);
            return;
          }
        }
        newline = chunk.indexOf("\n", start);
      }
      const rest = chunk.slice(start);
      pieces.push(rest);
      pieceBytes += Buffer.byteLength(rest, "utf8");
      if (pieceBytes > MAX_LINE_BYTES) finish(BRIDGE_EXIT.protocol);
    });
  });
}
