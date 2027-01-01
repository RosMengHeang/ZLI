import { createSocket } from "node:dgram";

import { type NearbyComputer, RemoteMachineConfig } from "@zli-v2/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { broadcastAddresses, findNearby, NearbyResponder, type NearbySelf } from "./nearby.js";
import { PeerReconnector } from "./PeerReconnector.js";

const KEY = `${"A".repeat(42)}A`;
const self: NearbySelf = { key: KEY, name: "Mac mini", platform: "macos", port: 47_322 };

const responders: NearbyResponder[] = [];
afterEach(() => {
  for (const responder of responders.splice(0)) responder.stop();
});

async function freeUdpPort(): Promise<number> {
  const socket = createSocket("udp4");
  await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", resolve));
  const { port } = socket.address();
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  return port;
}

const look = (port: number) => findNearby({ targets: ["127.0.0.1"], port, waitMs: 250, host: "127.0.0.1" });

describe("computers on the same network", () => {
  it("finds one that shares itself, once, and only while it does", async () => {
    const port = await freeUdpPort();
    let sharing = true;
    const responder = new NearbyResponder(async () => (sharing ? self : undefined), { port, host: "127.0.0.1" });
    responders.push(responder);
    await responder.start();
    expect(await look(port)).toEqual([
      { key: KEY, name: "Mac mini", platform: "macos", port: 47_322, hosts: ["127.0.0.1"] },
    ]);
    sharing = false;
    expect(await look(port)).toEqual([]);
  });

  it("ignores answers that are not from ZLI", async () => {
    const port = await freeUdpPort();
    const socket = createSocket("udp4");
    socket.on("message", (_data, from) => {
      socket.send("hello", from.port, from.address);
      socket.send(JSON.stringify({ zli: "here", v: 1, name: "x", port: 1 }), from.port, from.address);
    });
    await new Promise<void>((resolve) => socket.bind(port, "127.0.0.1", resolve));
    expect(await look(port)).toEqual([]);
    socket.close();
  });

  it("asks each private network at its own broadcast address, and never the internet", () => {
    const entry = (address: string, netmask: string, internal = false) =>
      ({ address, netmask, family: "IPv4", internal, mac: "", cidr: null }) as const;
    expect(
      broadcastAddresses({
        lo: [entry("127.0.0.1", "255.0.0.0", true)],
        wifi: [entry("192.168.1.20", "255.255.255.0")],
        lan: [entry("10.4.3.2", "255.255.252.0")],
        wan: [entry("8.8.8.8", "255.255.255.0")],
      }),
    ).toEqual(["192.168.1.255", "10.4.3.255"]);
  });
});

describe("PeerReconnector", () => {
  const config = (patch: object = {}) =>
    RemoteMachineConfig.parse({
      machineId: "peer:mini",
      host: "peer-mini",
      label: "Mac mini",
      launcher: "zli-remote",
      peer: {
        peerId: "p",
        hostName: "Mac mini",
        hostPlatform: "macos",
        serverPublicKey: KEY,
        fingerprint: "AAAA",
        hosts: ["192.168.1.5"],
        port: 47_322,
        grant: { mode: "full" },
        ...patch,
      },
    });
  const at = (host: string): NearbyComputer => ({ ...self, hosts: [host] });
  function harness(
    found: NearbyComputer[],
    options: { peer?: object; link?: "idle" | "connected"; revoked?: boolean } = {},
  ) {
    const connect = vi.fn(async (_id: string) => undefined);
    const moved = vi.fn(async (_config: RemoteMachineConfig) => undefined);
    const saved = config(options.peer);
    const reconnector = new PeerReconnector({
      peers: () => [{ config: saved, link: options.link ?? "idle", revoked: options.revoked === true }],
      find: async () => found,
      moved,
      connect,
    });
    return { reconnector, connect, moved, saved };
  }

  it("connects one it sees, at its new address", async () => {
    const { reconnector, connect, moved } = harness([at("192.168.1.77")]);
    await reconnector.check();
    expect(moved.mock.calls[0]?.[0].peer?.hosts).toEqual(["192.168.1.77"]);
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("puts the old address back when the new one did not let it in", async () => {
    const { reconnector, connect, moved, saved } = harness([at("192.168.1.77")]);
    connect.mockRejectedValueOnce(new Error("wrong key"));
    await reconnector.check();
    expect(moved.mock.calls.at(-1)?.[0]).toEqual(saved);
  });

  it("leaves alone what is connected, revoked, disconnected by the person, or out of reach", async () => {
    const here = at("192.168.1.5");
    const connected = harness([here], { link: "connected" });
    const revoked = harness([here], { revoked: true });
    const left = harness([here]);
    left.reconnector.wanted(left.saved.machineId, false);
    const gone = harness([]);
    for (const { reconnector, connect } of [connected, revoked, left, gone]) {
      await reconnector.check();
      expect(connect).not.toHaveBeenCalled();
    }
    left.reconnector.wanted(left.saved.machineId, true);
    await left.reconnector.check();
    expect(left.connect).toHaveBeenCalledTimes(1);
  });

  it("tries the relay for one that is not on this network", async () => {
    const { reconnector, connect } = harness([], {
      peer: { relayUrl: "wss://relay.example.com/relay", relayRoom: "abcdefghijklmnopqrst" },
    });
    await reconnector.check();
    expect(connect).toHaveBeenCalledTimes(1);
  });
});
