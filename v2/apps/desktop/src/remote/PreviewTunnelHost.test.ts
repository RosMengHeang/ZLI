import { type AddressInfo, createServer } from "node:net";

import type { ServerControl } from "@zli-v2/remote-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PreviewTunnelSession } from "./PreviewTunnelHost.js";

describe("PreviewTunnelSession", () => {
  const servers: Array<ReturnType<typeof createServer>> = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("tunnels raw TCP data to a localhost port and echoes replies", async () => {
    const echo = createServer((socket) => {
      socket.on("data", (chunk) => socket.write(Buffer.concat([Buffer.from("echo:"), chunk])));
    });
    servers.push(echo);
    await new Promise<void>((resolve) => echo.listen(0, "127.0.0.1", resolve));
    const port = (echo.address() as AddressInfo).port;

    const received: ServerControl[] = [];
    const session = new PreviewTunnelSession({
      send: (m) => received.push(m),
      isEnabled: () => true,
    });

    session.open("s1", port);
    await vi.waitFor(() =>
      expect(received.some((m) => m.type === "gateway.tunnel.opened" && m.streamId === "s1")).toBe(true),
    );

    session.write("s1", Buffer.from("ping").toString("base64"));
    await vi.waitFor(() => {
      const dataMsg = received.find((m) => m.type === "gateway.tunnel.data" && m.streamId === "s1");
      expect(
        dataMsg && dataMsg.type === "gateway.tunnel.data" ? Buffer.from(dataMsg.data, "base64").toString() : "",
      ).toBe("echo:ping");
    });

    session.dispose();
  });

  it("stops reading while the phone is behind, then delivers everything in order", async () => {
    const file = Buffer.alloc(8 * 1024 * 1024, "0123456789abcdef-");
    const server = createServer((socket) => socket.end(file));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const received: Buffer[] = [];
    let closed: string | undefined;
    let waiting = 0;
    let most = 0;
    const session = new PreviewTunnelSession({
      send: (message) => {
        if (message.type === "gateway.tunnel.closed") closed = message.reason;
        if (message.type !== "gateway.tunnel.data") return;
        received.push(Buffer.from(message.data, "base64"));
        waiting += message.data.length;
        most = Math.max(most, waiting);
      },
      isEnabled: () => true,
      waitingBytes: () => waiting,
    });
    session.open("s1", (server.address() as AddressInfo).port);

    await vi.waitFor(() => expect(waiting).toBeGreaterThanOrEqual(512 * 1024));
    const held = waiting;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(waiting).toBe(held);
    expect(closed).toBeUndefined();

    const drain = setInterval(() => {
      waiting = 0;
    }, 1);
    await vi.waitFor(() => expect(closed).toBe("eof"), { timeout: 10_000 });
    clearInterval(drain);
    expect(Buffer.concat(received).equals(file)).toBe(true);
    expect(most).toBeLessThan(1024 * 1024);
    session.dispose();
  });

  it("lets go of a paused stream when the phone leaves", async () => {
    let left = false;
    const server = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.on("close", () => {
        left = true;
      });
      socket.write(Buffer.alloc(8 * 1024 * 1024));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const waitingBytes = vi.fn(() => 1024 * 1024);
    const send = vi.fn();
    const session = new PreviewTunnelSession({ send, isEnabled: () => true, waitingBytes });
    session.open("s1", (server.address() as AddressInfo).port);
    await vi.waitFor(() => expect(waitingBytes.mock.calls.length).toBeGreaterThan(3));

    session.dispose();
    const checks = waitingBytes.mock.calls.length;
    await vi.waitFor(() => expect(left).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(waitingBytes.mock.calls.length).toBe(checks);
  });

  it("refuses with reason disabled when Preview tunnel is off", () => {
    const received: ServerControl[] = [];
    const session = new PreviewTunnelSession({
      send: (m) => received.push(m),
      isEnabled: () => false,
    });

    session.open("s1", 5173);
    expect(received).toContainEqual(
      expect.objectContaining({ type: "gateway.tunnel.closed", streamId: "s1", reason: "disabled" }),
    );
    session.dispose();
  });

  it("reports port-refused when nothing listens on the target port", async () => {
    // Grab and immediately close an ephemeral port so nothing is listening on it.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const unusedPort = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const received: ServerControl[] = [];
    const session = new PreviewTunnelSession({
      send: (m) => received.push(m),
      isEnabled: () => true,
    });

    session.open("s2", unusedPort);
    await vi.waitFor(
      () =>
        expect(received).toContainEqual(
          expect.objectContaining({ type: "gateway.tunnel.closed", streamId: "s2", reason: "port-refused" }),
        ),
      { timeout: 4_000 },
    );
    session.dispose();
  });
});
