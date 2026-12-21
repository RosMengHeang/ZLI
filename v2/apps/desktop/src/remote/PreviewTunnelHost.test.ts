import { type AddressInfo, createServer } from "node:net";

import type { ServerControl } from "@zli-v2/remote-protocol";
import { afterEach, describe, expect, it } from "vitest";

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
    await new Promise((r) => setTimeout(r, 80));
    expect(received.some((m) => m.type === "gateway.tunnel.opened" && m.streamId === "s1")).toBe(true);

    session.write("s1", Buffer.from("ping").toString("base64"));
    await new Promise((r) => setTimeout(r, 80));
    const dataMsg = received.find((m) => m.type === "gateway.tunnel.data" && m.streamId === "s1");
    expect(
      dataMsg && dataMsg.type === "gateway.tunnel.data" ? Buffer.from(dataMsg.data, "base64").toString() : "",
    ).toBe("echo:ping");

    session.dispose();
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
    await new Promise((r) => setTimeout(r, 200));
    expect(received).toContainEqual(
      expect.objectContaining({ type: "gateway.tunnel.closed", streamId: "s2", reason: "port-refused" }),
    );
    session.dispose();
  });
});
