import { describe, expect, it } from "vitest";

import { BRIDGE_EXIT, type BridgeSocket, filterClientLine, runBridge } from "./RemoteBridge.js";

const state = {
  pid: 1,
  url: "ws://127.0.0.1:4000/rpc",
  token: "host-only-token",
  environmentId: "00000000-0000-4000-8000-0000000000aa",
  startedAt: "2026-12-08T00:00:00.000Z",
};

const commandId = "00000000-0000-4000-8000-0000000000c1";
const command = (inner: Record<string, unknown>) =>
  JSON.stringify({ type: "command", request: { protocolVersion: 1, commandId, command: inner } });

describe("filterClientLine", () => {
  it("puts the host's token into the hello, whatever the desktop sent", () => {
    const result = filterClientLine(
      JSON.stringify({ type: "hello", protocolVersion: 1, token: "ssh", environmentId: state.environmentId }),
      state.token,
    );
    expect("forward" in result && JSON.parse(result.forward).token).toBe(state.token);
  });

  it("forwards allowed commands and answers refused ones without reaching the runtime", () => {
    expect("forward" in filterClientLine(command({ type: "project.register", path: "/srv/repo" }), "t")).toBe(true);
    const invalid = filterClientLine(command({ type: "project.register" }), "t");
    expect("reply" in invalid && JSON.parse(invalid.reply).response.error.code).toBe("invalid_request");
    const unavailable = filterClientLine(command({ type: "diagnostics.bundle.failed", message: "x" }), "t");
    expect("reply" in unavailable && JSON.parse(unavailable.reply)).toMatchObject({
      type: "response",
      response: { commandId, accepted: false, error: { code: "unavailable" } },
    });
  });

  it("drops unknown frames and fails on garbage", () => {
    expect(filterClientLine(JSON.stringify({ type: "shutdown" }), "t")).toEqual({ drop: true });
    expect(filterClientLine("not json", "t")).toEqual({ fail: true });
  });
});

function fakeSocket() {
  const sent: string[] = [];
  const listeners: { open?: () => void; message?: (data: string) => void; close?: () => void } = {};
  const socket: BridgeSocket = {
    send: (data) => sent.push(data),
    close: () => undefined,
    onOpen: (listener) => {
      listeners.open = listener;
    },
    onMessage: (listener) => {
      listeners.message = listener;
    },
    onClose: (listener) => {
      listeners.close = listener;
    },
  };
  return { socket, sent, listeners };
}

function fakeIo() {
  const written: string[] = [];
  const listeners: { input?: (chunk: string) => void; end?: () => void } = {};
  return {
    written,
    listeners,
    io: {
      onInput: (listener: (chunk: string) => void) => {
        listeners.input = listener;
      },
      onInputEnd: (listener: () => void) => {
        listeners.end = listener;
      },
      write: (line: string) => written.push(line),
    },
  };
}

describe("runBridge", () => {
  it("says stopped and exits 3 when no runtime runs", async () => {
    const { io, written } = fakeIo();
    await expect(runBridge({ state: undefined, io, openSocket: () => fakeSocket().socket })).resolves.toBe(
      BRIDGE_EXIT.stopped,
    );
    expect(JSON.parse(written[0] ?? "")).toEqual({ zliRemote: 1, state: "stopped" });
  });

  it("prints the preface, relays both ways, and exits 4 when the runtime closes", async () => {
    const { io, written, listeners: ioListeners } = fakeIo();
    const { socket, sent, listeners } = fakeSocket();
    const done = runBridge({ state, io, openSocket: () => socket });
    // Lines that arrive before the socket opens wait for it.
    ioListeners.input?.(
      `${JSON.stringify({ type: "hello", protocolVersion: 1, token: "x", environmentId: state.environmentId })}\n`,
    );
    expect(sent).toEqual([]);
    listeners.open?.();
    expect(JSON.parse(written[0] ?? "")).toEqual({
      zliRemote: 1,
      state: "running",
      environmentId: state.environmentId,
      steps: true,
    });
    expect(JSON.parse(sent[0] ?? "").token).toBe(state.token);
    listeners.message?.(JSON.stringify({ type: "hello" }));
    expect(written[1]).toBe('{"type":"hello"}\n');
    listeners.close?.();
    await expect(done).resolves.toBe(BRIDGE_EXIT.runtimeClosed);
  });

  it("puts together lines that arrive in pieces, and splits chunks that hold several", async () => {
    const { io, listeners: ioListeners } = fakeIo();
    const { socket, sent, listeners } = fakeSocket();
    const done = runBridge({ state, io, openSocket: () => socket });
    listeners.open?.();
    const subscribe = JSON.stringify({ type: "subscribe" });
    ioListeners.input?.(subscribe.slice(0, 5));
    ioListeners.input?.(subscribe.slice(5, 9));
    expect(sent).toEqual([]);
    ioListeners.input?.(`${subscribe.slice(9)}\r\n${subscribe}\n${subscribe.slice(0, 3)}`);
    ioListeners.input?.(`${subscribe.slice(3)}\n`);
    expect(sent).toEqual([subscribe, subscribe, subscribe]);
    ioListeners.end?.();
    await done;
  });

  it("exits 0 when the desktop side ends", async () => {
    const { io, listeners: ioListeners } = fakeIo();
    const { socket, listeners } = fakeSocket();
    const done = runBridge({ state, io, openSocket: () => socket });
    listeners.open?.();
    ioListeners.end?.();
    await expect(done).resolves.toBe(BRIDGE_EXIT.closed);
  });
});
