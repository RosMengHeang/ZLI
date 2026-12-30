import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocketServer, WebSocket as WsSocket } from "ws";

import { MobileAccessStore } from "../apps/desktop/src/remote/MobileAccessStore.js";
import { MobileGateway } from "../apps/desktop/src/remote/MobileGateway.js";
import { PairingWindow } from "../apps/desktop/src/remote/PairingWindow.js";
import { RelayHost, type RelayState } from "../apps/desktop/src/remote/RelayHost.js";
import { NodeRelay } from "../apps/relay/server/NodeRelay.js";
import {
  fromBase64Url,
  generateKeyPair,
  openRemoteSession,
  type RemoteSession,
  webCryptoRandomBytes as random,
  relayUrl,
  roomIdFromSecret,
  toBase64Url,
  type WebSocketLike,
} from "../packages/remote-protocol/src/index.js";

/*
 * The self-hosted relay process with a real desktop gateway and phone client on either side. RelayRoute only takes
 * wss:// URLs, so both dial through createSocket functions that point RELAY_URL at the local port, as Caddy would.
 */
const RELAY_URL = "wss://relay.test";
const environmentId = "00000000-0000-4000-8000-000000000001";
const threadId = "60000000-0000-4000-8000-000000000001";

/** About what a desktop in daily use holds: far more than the relay takes in one frame. */
const projection = {
  environment: { environmentId, label: "Local", protocolVersion: 1, capabilities: {} },
  projects: [],
  worktrees: [],
  threads: [],
  terminals: [],
  browserTabs: [],
  attention: [],
  activities: Array.from({ length: 12_000 }, (_, index) => ({
    activityId: `80000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    threadId: index < 20 ? threadId : threadId.replace(/1$/u, "2"),
    kind: "command",
    title: "Run",
    detail: `${index} `.padEnd(1_000, "output "),
    status: "completed",
  })),
  lastSequence: 9,
};

describe("the self-hosted relay", () => {
  let directory: string;
  let relay: NodeRelay;
  let port: number;
  const cleanups: Array<() => unknown> = [];

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "zli-node-relay-"));
    relay = new NodeRelay({ host: "127.0.0.1", port: 0, upgradesPerMinute: 20 });
    port = await relay.start();
  });
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    await relay.stop();
    await rm(directory, { recursive: true, force: true });
  });

  const local = (url: string) => url.replace(RELAY_URL, `ws://127.0.0.1:${port}`);

  async function desktop() {
    const runtime = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => runtime.once("listening", () => resolve()));
    runtime.on("connection", (socket) =>
      socket.on("message", (data) => {
        const { type } = JSON.parse(data.toString()) as { type: string };
        if (type === "hello") {
          socket.send(JSON.stringify({ type, protocolVersion: 1, environment: projection.environment }));
        } else if (type === "subscribe") socket.send(JSON.stringify({ type: "projection", projection }));
      }),
    );
    const store = new MobileAccessStore(
      join(directory, "mobile.json"),
      { seal: (secret) => toBase64Url(secret), open: (sealed) => fromBase64Url(sealed) },
      random,
    );
    await store.load();
    const pairing = new PairingWindow(random, Date.now);
    const runtimePort = (runtime.address() as { port: number }).port;
    const gateway = new MobileGateway({
      store,
      pairing,
      random,
      upstream: async () => ({ url: `ws://127.0.0.1:${runtimePort}`, token: "token", environmentId }),
      projection: () => projection as never,
      desktopName: () => "Desk",
      hosts: () => ["127.0.0.1"],
      onChange: () => undefined,
      approvePairing: async () => true,
    });
    await gateway.start({ port: 0, host: "127.0.0.1" });
    const secret = random(32);
    const route = { url: RELAY_URL, room: roomIdFromSecret(secret) };
    const states: RelayState[] = [];
    const host = new RelayHost({
      route,
      secret,
      pingMs: 50,
      createSocket: (url, options) => new WsSocket(local(url), options),
      gateway,
      onState: (state) => states.push(state),
    });
    host.start();
    cleanups.push(
      () => new Promise<void>((resolve) => runtime.close(() => resolve())),
      () => gateway.stop(),
      () => host.stop(),
    );
    await until(() => JSON.stringify(states.at(-1) ?? "").includes("online"));
    return { route, store, pairing, states };
  }

  it("pairs a phone, loads a large desktop, and opens a chat", async () => {
    const { route, store, pairing, states } = await desktop();
    const pending = pairing.open();
    const session: RemoteSession = await openRemoteSession({
      url: relayUrl(route, "phone"),
      serverPublicKey: (await store.keyPair()).publicKey,
      clientStatic: generateKeyPair(random),
      target: { mode: "pair", pairingId: pending.pairingId, pairingSecret: pending.secret, deviceName: "Pixel" },
      random,
      createSocket: (url) => new WebSocket(local(url)) as unknown as WebSocketLike,
    });
    const received: Array<{ type: string; projection?: typeof projection }> = [];
    const steps: Array<{ type: string; activities?: unknown[] }> = [];
    let closed: unknown;
    session.transport.onMessage((message) => received.push(message as (typeof received)[number]));
    session.transport.onControl?.((message) => steps.push(message as (typeof steps)[number]));
    session.transport.onClose((info) => {
      closed = info;
    });
    session.transport.send({ type: "gateway.slim", threads: [] });
    session.transport.send({ type: "subscribe", afterSequence: 0 });
    await until(() => received.some((message) => message.type === "projection"));
    expect(received.find((message) => message.type === "projection")?.projection?.activities).toEqual([]);
    session.transport.send({ type: "gateway.steps", threadId });
    await until(() => steps.length > 0);
    expect(steps[0]?.activities).toHaveLength(20);
    // Several pings have gone by, so the relay's answers kept the desktop's side up.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(closed).toBeUndefined();
    expect(JSON.stringify(states.at(-1))).toContain("online");
    session.transport.close();
  });

  it("answers the health check, refuses anything else, and limits each address", async () => {
    expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(404);
    const status = (path: string) =>
      new Promise<number>((resolve) => {
        const socket = new WsSocket(`ws://127.0.0.1:${port}${path}`);
        socket.on("unexpected-response", (_request, response) => resolve(response.statusCode ?? 0));
        socket.on("close", (code) => resolve(code));
        socket.on("error", () => undefined);
      });
    expect(await status("/v1/nothing")).toBe(404);
    const room = toBase64Url(random(16));
    expect(await status(`/v1/phone/${room}`)).toBe(4404);
    await until(() => relay.roomCount === 0);
    const statuses = await Promise.all(Array.from({ length: 20 }, () => status("/v1/nothing")));
    expect(statuses.filter((code) => code === 429)).toHaveLength(2);
  });

  /** A desktop and a phone that dial the relay directly, without the encryption on top. */
  async function pair(to: number): Promise<{ phone: WsSocket; host: WsSocket; close: () => void }> {
    const secret = random(32);
    const base = `ws://127.0.0.1:${to}/v1`;
    const room = roomIdFromSecret(secret);
    const control = new WsSocket(`${base}/host/${room}`);
    await new Promise((resolve) => control.once("open", resolve));
    control.send(JSON.stringify({ type: "claim", secret: toBase64Url(secret) }));
    // The relay sets each socket up on its own, so a phone that dials before the claim is read finds no desktop and is
    // turned away. Only a desktop that holds the room gets a pong.
    const claimed = new Promise((resolve) => control.once("message", resolve));
    control.send(JSON.stringify({ type: "ping" }));
    await claimed;
    const opened = new Promise<string>((resolve) =>
      control.on("message", (data) => resolve((JSON.parse(data.toString()) as { session: string }).session)),
    );
    const phone = new WsSocket(`${base}/phone/${room}`);
    phone.on("error", () => undefined);
    // Pausing a socket that is still connecting does nothing, so the phone has to be open too.
    const phoneOpen = new Promise((resolve) => phone.once("open", resolve));
    const host = new WsSocket(`${base}/host/${room}/${await opened}`);
    host.on("error", () => undefined);
    await Promise.all([phoneOpen, new Promise((resolve) => host.once("open", resolve))]);
    const close = () => {
      for (const socket of [phone, host, control]) socket.terminate();
    };
    return { phone, host, close };
  }

  it("cuts the phone holding the most memory, and leaves the others connected", async () => {
    const small = new NodeRelay({ host: "127.0.0.1", port: 0, maxBufferedBytes: 8 * 1024 * 1024 });
    const to = await small.start();
    const stalled = await pair(to);
    const reading = await pair(to);
    cleanups.push(
      () => small.stop(),
      () => stalled.close(),
      () => reading.close(),
    );
    stalled.phone.pause();
    const cut = new Promise((resolve) => stalled.host.once("close", resolve));
    const chunk = Buffer.alloc(1024 * 1024);
    // Far more than the sockets' own buffers take, so the rest has to wait in the relay.
    for (let index = 0; index < 40; index += 1) stalled.host.send(chunk);
    await cut;
    const answer = new Promise<string>((resolve) => reading.phone.once("message", (data) => resolve(data.toString())));
    reading.host.send("still here");
    expect(await answer).toBe("still here");
    expect(reading.phone.readyState).toBe(WsSocket.OPEN);
  });

  it("keeps one address from taking every socket, and frees its share when they close", async () => {
    const small = new NodeRelay({ host: "127.0.0.1", port: 0, maxSockets: 100, maxSocketsPerAddress: 4 });
    const to = await small.start();
    const first = await pair(to);
    cleanups.push(
      () => small.stop(),
      () => first.close(),
    );
    const refused = () =>
      new Promise<number>((resolve) => {
        const socket = new WsSocket(`ws://127.0.0.1:${to}/v1/host/${toBase64Url(random(16))}`);
        cleanups.push(() => socket.terminate());
        socket.on("error", () => undefined);
        socket.on("open", () => resolve(101));
        socket.on("unexpected-response", (_request, response) => resolve(response.statusCode ?? 0));
      });
    expect(await refused()).toBe(101);
    expect(await refused()).toBe(429);
    first.close();
    await until(() => small.roomCount === 1);
    expect(await refused()).toBe(101);
  });
});

async function until(check: () => boolean): Promise<void> {
  for (let index = 0; index < 600 && !check(); index += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  expect(check()).toBe(true);
}
