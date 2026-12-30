import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatSwitches } from "@zli-v2/client-runtime";
import type {
  ChatSwitchAction,
  ChatSwitchAnswer,
  MobileProposal,
  MobileStreamEvent,
  PhoneRunAction,
  PhoneRunGroup,
} from "@zli-v2/contracts";
import { BrowserTabId } from "@zli-v2/contracts";
import type { DeviceEvent, DeviceRequest } from "@zli-v2/remote-protocol";
import {
  type CreateWebSocket,
  fromBase64Url,
  generateKeyPair,
  openRemoteSession,
  RemoteCloseCode,
  type RemoteConnectError,
  type RemoteSession,
  webCryptoRandomBytes as random,
  remoteUrl,
  type ServerUpdate,
  toBase64Url,
  type WebSocketLike,
} from "@zli-v2/remote-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ClientOptions, type RawData, WebSocketServer, WebSocket as WsSocket } from "ws";
import { DeviceManager } from "../mobile/DeviceManager.js";
import { FakeDriver } from "../mobile/FakeDriver.js";
import { BrowserStreamHost } from "./BrowserStreamHost.js";
import { MobileAccessStore, type SecretCodec } from "./MobileAccessStore.js";
import {
  MobileGateway,
  type MobileGatewayOptions,
  PAIRING_APPROVAL_WAIT_MS,
  PHONE_SOCKET_OPTIONS,
} from "./MobileGateway.js";
import { PairingWindow } from "./PairingWindow.js";
import { type PhoneMachineSource, PhoneMachines } from "./PhoneMachines.js";
import { phoneMachineId } from "./phoneMachineList.js";
import { RunRelay } from "./RunRelay.js";
import { SwitchRelay } from "./SwitchRelay.js";

const environmentId = "00000000-0000-4000-8000-000000000001";
const projectId = "40000000-0000-4000-8000-000000000001";
const worktreeId = "50000000-0000-4000-8000-000000000001";
const threadId = "60000000-0000-4000-8000-000000000001";
const commandId = "10000000-0000-4000-8000-000000000001";
const otherCommandId = "10000000-0000-4000-8000-000000000002";
const thirdCommandId = "10000000-0000-4000-8000-000000000003";
const terminalId = "70000000-0000-4000-8000-000000000001";

const plainCodec: SecretCodec = {
  seal: (secret) => toBase64Url(secret),
  open: (sealed) => fromBase64Url(sealed),
};

const createSocket: CreateWebSocket = (url) => new WebSocket(url) as unknown as WebSocketLike;

/** A stand-in for the loopback runtime: answers hello, accepts commands, and records what arrives. */
async function fakeRuntime() {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const received: unknown[] = [];
  const tokens: string[] = [];
  /** What commands of a type are answered with. */
  const results = new Map<string, unknown>();
  server.on("connection", (socket) => {
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString()) as {
        type: string;
        token?: string;
        request?: { commandId: string; command?: { type: string } };
      };
      received.push(message);
      if (message.type === "hello") {
        tokens.push(message.token ?? "");
        socket.send(
          JSON.stringify({
            type: "hello",
            protocolVersion: 1,
            environment: { environmentId, label: "Local", protocolVersion: 1, capabilities: {} },
          }),
        );
      } else if (message.type === "command" && message.request) {
        socket.send(
          JSON.stringify({
            type: "response",
            response: {
              commandId: message.request.commandId,
              accepted: true,
              result: results.get(message.request.command?.type ?? ""),
            },
          }),
        );
      }
    });
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `ws://127.0.0.1:${port}/rpc`,
    received,
    results,
    tokens,
    sendAll: (message: unknown) => {
      for (const client of server.clients) client.send(JSON.stringify(message));
    },
    dropAll: () => {
      for (const client of server.clients) client.terminate();
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Set by a test to make the relay stand-in close like the real relay does. */
let relayDropsCloseCodes = false;

/**
 * A stand-in for the byte relay. A phone dials /phone?client=<key>; the relay then dials itself at /desktop, as the
 * desktop would, hands that outbound socket to `onDesktop`, and pipes frames between the two once it is accepted.
 * /bare gives a plain socket pair with nothing piped.
 */
async function fakeRelay(onDesktop: (socket: WsSocket, client: string) => void) {
  // Offers compression, so only the desktop's own socket options keep it off.
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: true });
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const waiting = new Map<string, (socket: WsSocket) => void>();
  let next = 0;
  const forward = (to: WsSocket, data: RawData, isBinary: boolean) => {
    if (to.readyState === WsSocket.OPEN) to.send(data, { binary: isBinary });
  };
  const closeWith = (socket: WsSocket, code: number) => {
    try {
      // The real relay closes the other side with a plain code, whatever the desktop used.
      socket.close(relayDropsCloseCodes ? 1000 : code);
    } catch {
      socket.close();
    }
  };
  server.on("connection", (socket, request) => {
    const url = new URL(request.url ?? "/", "http://relay");
    if (url.pathname !== "/phone") {
      waiting.get(url.searchParams.get("id") ?? "")?.(socket);
      return;
    }
    const client = url.searchParams.get("client") ?? "";
    const id = String(next++);
    const queued: Array<[RawData, boolean]> = [];
    let peer: WsSocket | undefined;
    socket.on("message", (data, isBinary) => {
      if (peer) forward(peer, data, isBinary);
      else queued.push([data, isBinary]);
    });
    const far = new Promise<WsSocket>((resolve) => waiting.set(id, resolve));
    const desktop = new WsSocket(`ws://127.0.0.1:${port}/desktop?id=${id}`, PHONE_SOCKET_OPTIONS);
    const opened = new Promise<void>((resolve) => desktop.once("open", () => resolve()));
    void Promise.all([far, opened]).then(([other]) => {
      waiting.delete(id);
      other.on("message", (data, isBinary) => forward(socket, data, isBinary));
      other.on("close", (code) => closeWith(socket, code));
      socket.on("close", () => other.close());
      onDesktop(desktop, client);
      peer = other;
      for (const [data, isBinary] of queued.splice(0)) forward(other, data, isBinary);
    });
  });
  return {
    phoneUrl: (client: string) => `ws://127.0.0.1:${port}/phone?client=${encodeURIComponent(client)}`,
    /** An open desktop-side socket and the relay's end of it. */
    bare: async (options: ClientOptions = PHONE_SOCKET_OPTIONS) => {
      const id = String(next++);
      const far = new Promise<WsSocket>((resolve) => waiting.set(id, resolve));
      const desktop = new WsSocket(`ws://127.0.0.1:${port}/bare?id=${id}`, options);
      await new Promise<void>((resolve) => desktop.once("open", () => resolve()));
      return { desktop, far: await far };
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of server.clients) client.terminate();
        server.close(() => resolve());
      }),
  };
}

/** What the window answers by itself, without the waiting switches. */
function phoneRead(action: ChatSwitchAction): ChatSwitchAnswer | undefined {
  if (action.action === "context") return {};
  if (action.action === "prompts")
    return { prompts: [{ key: "own-1", name: "Tidy", prompt: "Tidy this up.", source: "personal" }] };
  return undefined;
}

function closeCode(socket: WsSocket) {
  return new Promise<number>((resolve) => socket.once("close", (code) => resolve(code)));
}

function nextMessage(session: RemoteSession, predicate: (message: { type?: string }) => boolean = () => true) {
  return new Promise<{ type?: string; [key: string]: unknown }>((resolve) => {
    const off = session.transport.onMessage((message) => {
      const typed = message as { type?: string };
      if (!predicate(typed)) return;
      off();
      resolve(typed);
    });
  });
}

async function until(check: () => boolean): Promise<void> {
  for (let index = 0; index < 400 && !check(); index += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(check()).toBe(true);
}

function closed(session: RemoteSession) {
  return new Promise<number>((resolve) => session.transport.onClose(({ code }) => resolve(code)));
}

describe("MobileGateway", () => {
  let directory: string;
  let runtime: Awaited<ReturnType<typeof fakeRuntime>>;
  let store: MobileAccessStore;
  let pairing: PairingWindow;
  let gateway: MobileGateway;
  /** What the desktop window keeps. */
  let switches: ChatSwitches;
  let port: number;
  let relay: Awaited<ReturnType<typeof fakeRelay>>;
  let changes = 0;
  let now = Date.now();
  let gatewayOptions: MobileGatewayOptions;

  /** Restarts the gateway with other options. The relay stand-in hands sockets to whichever gateway is current. */
  async function restartGateway(extra: Partial<MobileGatewayOptions>) {
    await gateway.stop();
    gateway = new MobileGateway({ ...gatewayOptions, ...extra });
    port = await gateway.start({ port: 0, host: "127.0.0.1" });
  }

  beforeEach(async () => {
    relayDropsCloseCodes = false;
    directory = await mkdtemp(join(tmpdir(), "zli-mobile-"));
    runtime = await fakeRuntime();
    store = new MobileAccessStore(join(directory, "mobile.json"), plainCodec, random);
    await store.load();
    now = Date.now();
    pairing = new PairingWindow(random, () => now);
    changes = 0;
    switches = new ChatSwitches();
    const switchRelay = new SwitchRelay({
      send: ({ requestId, action }) => {
        switchRelay.answer({ requestId, answer: phoneRead(action) ?? switches.act(action as never) });
        return true;
      },
      projection: () => undefined,
      onChange: (list) => gateway.publishSwitches(list),
    });
    switches.subscribe(() => switchRelay.publish({ switches: switches.summary() }));
    gatewayOptions = {
      switches: switchRelay,
      store,
      pairing,
      random,
      upstream: async () => ({ url: runtime.url, token: "runtime-token", environmentId }),
      projection: () => ({
        projects: [{ projectId: projectId as never, path: "/work/app", name: "app" }],
        worktrees: [
          {
            worktreeId: worktreeId as never,
            projectId: projectId as never,
            path: "/work/app-worktrees/fix",
            branch: "fix",
            status: "ready",
          },
        ],
        reviews: [
          {
            worktreeId: worktreeId as never,
            baseRef: "HEAD",
            branch: "fix",
            state: "changes",
            files: [{ path: "src/app.ts", kind: "modified", staged: false, additions: 2, deletions: 1, binary: false }],
            conflictFiles: [],
            updatedAt: "2026-10-28T09:40:00.000Z",
          },
        ],
      }),
      desktopName: () => "Test desk",
      hosts: () => ["127.0.0.1"],
      onChange: () => {
        changes += 1;
      },
    };
    gateway = new MobileGateway(gatewayOptions);
    port = await gateway.start({ port: 0, host: "127.0.0.1" });
    relay = await fakeRelay((socket, client) => gateway.accept(socket, { route: "relay", client }));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await gateway.stop();
    await relay.close();
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  });

  async function pairPhone(
    phone = generateKeyPair(random),
    extra: {
      url?: string;
      onWaiting?: (code: string) => void;
      signal?: AbortSignal;
      deviceName?: string;
      createSocket?: CreateWebSocket;
    } = {},
  ) {
    const pending = pairing.open();
    const session = await openRemoteSession({
      url: extra.url ?? remoteUrl("127.0.0.1", port),
      serverPublicKey: (await store.keyPair()).publicKey,
      clientStatic: phone,
      target: {
        mode: "pair",
        pairingId: pending.pairingId,
        pairingSecret: pending.secret,
        deviceName: extra.deviceName ?? "Pixel\u0007 9",
      },
      random,
      createSocket: extra.createSocket ?? createSocket,
      ...(extra.onWaiting ? { onWaiting: extra.onWaiting } : {}),
      ...(extra.signal ? { signal: extra.signal } : {}),
    });
    return { session, phone, pending };
  }

  async function resume(
    phone: ReturnType<typeof generateKeyPair>,
    deviceId: string,
    credential: string,
    url = remoteUrl("127.0.0.1", port),
  ) {
    return openRemoteSession({
      url,
      serverPublicKey: (await store.keyPair()).publicKey,
      clientStatic: phone,
      target: { mode: "resume", deviceId, credential: fromBase64Url(credential) },
      random,
      createSocket,
    });
  }

  it.each(["lan", "relay"])(
    "limits %s device access to virtual devices and releases control on disconnect",
    async (route) => {
      const deviceId = "ios:test";
      const ios = new FakeDriver("ios", [
        { deviceId, name: "Test", kind: "simulator", state: "online", platform: "ios" },
      ]);
      const android = new FakeDriver("android", [
        { deviceId: "android:phone", name: "Phone", kind: "physical", platform: "android", state: "online" },
      ]);
      let publish: ((event: MobileStreamEvent) => void) | undefined;
      const manager = new DeviceManager({
        android: android as never,
        ios,
        scrcpyServer: async () => "",
        events: { stream: (event) => publish?.(event) },
        sleep: () => new Promise(() => {}),
      });
      await restartGateway({
        devices: () => ({
          manager,
          subscribe: (listener) => {
            publish = listener;
            return () => {
              publish = undefined;
            };
          },
          jpeg: () => "screen",
        }),
      });
      const { session, phone } = await pairPhone();
      const { deviceId: id = "", credential = "" } = session.paired ?? {};
      const connect = () => resume(phone, id, credential, route === "relay" ? relay.phoneUrl("mobile") : undefined);
      const events: DeviceEvent[] = [];
      const open = async () => {
        const viewer = await connect();
        expect(viewer.ready.devices).toBe(true);
        viewer.transport.onControl?.((message) => {
          if (message.type === "gateway.devices") events.push(message.event);
        });
        const send = (request: DeviceRequest) => viewer.transport.send({ type: "gateway.devices", request });
        send({ op: "list" });
        return { viewer, send };
      };
      const { viewer, send } = await open();
      await until(() => events[0]?.kind === "list");
      expect(events[0]).toMatchObject({ devices: [{ deviceId }] });
      send({ op: "watch", deviceId: "android:phone" });
      await until(() => events[1]?.kind === "error");
      manager.acquireForAgent(deviceId, { kind: "agent", ownerId: "agent", ownerLabel: "Agent" });
      send({ op: "watch", deviceId });
      await until(() => events.some((e) => e.kind === "still"));
      const input = { type: "text", deviceId, text: "test" } as const;
      const type = vi.spyOn(ios, "type");
      send({ op: "input", input });
      await until(() => events.filter((e) => e.kind === "error").length === 2);
      expect(type).not.toHaveBeenCalled();
      send({ op: "take", deviceId });
      send({ op: "input", input });
      await until(() => type.mock.calls.length === 1);
      expect(manager.leases.get(deviceId)?.kind).toBe("person");
      publish?.({ type: "config", deviceId, codec: "avc1.42001f", width: 320, height: 480 });
      publish?.({ type: "frame", deviceId, key: false, timestamp: 1, data: new Uint8Array([1]) });
      publish?.({ type: "frame", deviceId, key: true, timestamp: 2, data: new Uint8Array([2]) });
      await until(() => events.some((event) => event.kind === "frame"));
      expect(events.filter((event) => event.kind === "frame")).toEqual([
        { kind: "frame", deviceId, key: true, timestamp: 2, data: "Ag==" },
      ]);
      for (const action of ["down", "move", "up"] as const)
        send({ op: "input", input: { deviceId, type: "touch", action, x: action === "down" ? 10 : 100, y: 30 } });
      await until(() => ios.actions.some((action) => action.startsWith("swipe ")));
      send({ op: "release", deviceId });
      await until(() => manager.leases.get(deviceId) === null);
      send({ op: "take", deviceId });
      send({ op: "shutdown", deviceId });
      await until(() => events.some((e) => e.kind === "list" && e.devices[0]?.state === "shutdown"));
      send({ op: "boot", deviceId });
      await until(() => ios.actions.includes(`boot ${deviceId}`));
      send({ op: "watch", deviceId });
      send({ op: "take", deviceId });
      await until(() => manager.leases.get(deviceId)?.kind === "person");
      viewer.transport.close();
      await until(() => manager.viewerCount(deviceId) === 0);
      expect(manager.leases.get(deviceId)).toBeNull();
      expect(publish).toBeUndefined();
      session.transport.close();
      await manager.dispose();
    },
  );

  function failure(promise: Promise<unknown>) {
    return promise.then(
      () => "connected",
      (error: RemoteConnectError) => error.failure,
    );
  }

  it("tells the phone its relay route in gateway.ready, and null while the relay is off", async () => {
    const { session, phone } = await pairPhone();
    expect(session.ready.relay).toBeNull();
    session.transport.close();
    const { deviceId = "", credential = "" } = session.paired ?? {};

    const route = { url: "wss://relay.example.com", room: `${"R".repeat(21)}A` };
    await restartGateway({ relayRoute: () => route });
    const resumed = await resume(phone, deviceId, credential);
    expect(resumed.ready.relay).toEqual(route);
    resumed.transport.close();
  });

  it("pairs a phone, stores only the credential hash, and relays the runtime", async () => {
    const { session } = await pairPhone();
    expect(session.paired?.deviceId).toBeTruthy();
    expect(session.ready).toMatchObject({ type: "gateway.ready", desktopName: "Test desk", environmentId, port });

    const devices = store.devices();
    expect(devices).toHaveLength(1);
    expect(devices[0]?.name).toBe("Pixel 9");
    const file = await readFile(join(directory, "mobile.json"), "utf8");
    expect(file).not.toContain(session.paired?.credential ?? "missing");
    if (process.platform !== "win32") expect((await stat(join(directory, "mobile.json"))).mode & 0o077).toBe(0);

    const hello = nextMessage(session, (message) => message.type === "hello");
    session.transport.send({ type: "hello", protocolVersion: 1, token: "phone", environmentId });
    expect((await hello).type).toBe("hello");
    expect(runtime.tokens).toEqual(["runtime-token"]);

    const response = nextMessage(session, (message) => message.type === "response");
    session.transport.send({
      type: "command",
      request: { protocolVersion: 1, commandId, command: { type: "thread.send", threadId, text: "hi" } },
    });
    expect(await response).toMatchObject({ response: { commandId, accepted: true } });
    expect(gateway.connectedDeviceIds().has(session.paired?.deviceId ?? "")).toBe(true);
    session.transport.close();
  });

  it("gives paired phones direct full control over allowed commands without extra desktop prompts", async () => {
    const { session } = await pairPhone();
    const id = session.paired?.deviceId ?? "";
    expect(store.device(id)?.lastRoute).toBe("lan");
    const send = (command: unknown) => {
      const result = nextMessage(session, (message) => message.type === "response");
      session.transport.send({ type: "command", request: { protocolVersion: 1, commandId, command } });
      return result;
    };
    expect(await send({ type: "thread.send", threadId, text: "hi", permissionMode: "full-access" })).toMatchObject({
      response: { accepted: true },
    });
    expect(await send({ type: "thread.respond", threadId, requestId: "request", decision: "allow" })).toMatchObject({
      response: { accepted: true },
    });
    expect(await send({ type: "terminal.write", terminalId, data: "hello" })).toMatchObject({
      response: { accepted: true },
    });
    expect(await send({ type: "session.delete", sessionId: threadId })).toMatchObject({
      response: { accepted: true },
    });
    session.transport.close();
  });

  it("answers blocked commands itself and never forwards them", async () => {
    const { session } = await pairPhone();
    const response = nextMessage(session, (message) => message.type === "response");
    session.transport.send({
      type: "command",
      request: { protocolVersion: 1, commandId, command: { type: "project.register", path: "/etc" } },
    });
    expect(await response).toMatchObject({
      response: { commandId, accepted: false, error: { code: "unauthorized" } },
    });
    expect(runtime.received.some((message) => (message as { type: string }).type === "command")).toBe(false);
    session.transport.close();
  });

  it("forwards the diff of a changed file and answers a request for any other file itself", async () => {
    const { session } = await pairPhone();
    const diffId = "10000000-0000-4000-8000-000000000002";
    const forwarded = nextMessage(session, (message) => message.type === "response");
    session.transport.send({
      type: "command",
      request: {
        protocolVersion: 1,
        commandId: diffId,
        command: { type: "files.diff", worktreeId, path: "src/app.ts" },
      },
    });
    expect(await forwarded).toMatchObject({ response: { commandId: diffId, accepted: true } });

    const refused = nextMessage(session, (message) => message.type === "response");
    session.transport.send({
      type: "command",
      request: { protocolVersion: 1, commandId, command: { type: "files.diff", worktreeId, path: ".env" } },
    });
    expect(await refused).toMatchObject({
      response: {
        commandId,
        accepted: false,
        error: { code: "unauthorized", message: "Phones read diffs of changed files only." },
      },
    });
    const sent = runtime.received.filter((message) => (message as { type: string }).type === "command");
    expect(sent.map((message) => (message as { request: { commandId: string } }).request.commandId)).toEqual([diffId]);
    session.transport.close();
  });

  it("closes the connection on a message outside the runtime protocol", async () => {
    const { session } = await pairPhone();
    const code = closed(session);
    session.transport.send({ type: "files.read", path: "/etc/passwd" });
    expect(await code).toBe(4000);
  });

  it("uses a pairing code once", async () => {
    const { pending } = await pairPhone();
    const second = openRemoteSession({
      url: remoteUrl("127.0.0.1", port),
      serverPublicKey: (await store.keyPair()).publicKey,
      clientStatic: generateKeyPair(random),
      target: { mode: "pair", pairingId: pending.pairingId, pairingSecret: pending.secret, deviceName: "Other" },
      random,
      createSocket,
    });
    expect(await failure(second)).toBe("pairing-code");
    expect(store.devices()).toHaveLength(1);
  });

  it("refuses an expired pairing code", async () => {
    const pending = pairing.open();
    now += 5 * 60_000 + 1;
    const attempt = openRemoteSession({
      url: remoteUrl("127.0.0.1", port),
      serverPublicKey: (await store.keyPair()).publicKey,
      clientStatic: generateKeyPair(random),
      target: { mode: "pair", pairingId: pending.pairingId, pairingSecret: pending.secret, deviceName: "Late" },
      random,
      createSocket,
    });
    expect(await failure(attempt)).toBe("pairing-code");
    expect(store.devices()).toHaveLength(0);
  });

  it("refuses a wrong pairing secret and withdraws the code after repeated guesses", async () => {
    const pending = pairing.open();
    const guess = () =>
      store.keyPair().then((pair) =>
        failure(
          openRemoteSession({
            url: remoteUrl("127.0.0.1", port),
            serverPublicKey: pair.publicKey,
            clientStatic: generateKeyPair(random),
            target: { mode: "pair", pairingId: pending.pairingId, pairingSecret: random(32), deviceName: "Guess" },
            random,
            createSocket,
          }),
        ),
      );
    expect(await guess()).toBe("handshake");
    for (let attempt = 0; attempt < 4; attempt += 1) await guess();
    expect(pairing.current()).toBeUndefined();
    expect(store.devices()).toHaveLength(0);
  });

  it("resumes with the stored credential and refuses a wrong one or another phone's key", async () => {
    const { session, phone } = await pairPhone();
    const { deviceId, credential } = session.paired ?? { deviceId: "", credential: "" };
    session.transport.close();

    const resumed = await resume(phone, deviceId, credential);
    expect(resumed.paired).toBeUndefined();
    expect(resumed.ready.type).toBe("gateway.ready");
    resumed.transport.close();

    expect(await failure(resume(phone, deviceId, toBase64Url(random(32))))).toBe("not-paired");
    expect(await failure(resume(generateKeyPair(random), deviceId, credential))).toBe("not-paired");
    expect(await failure(resume(phone, toBase64Url(random(16)), credential))).toBe("not-paired");
  });

  it("closes a revoked phone's live connection and refuses it afterwards", async () => {
    const { session, phone } = await pairPhone();
    const { deviceId, credential } = session.paired ?? { deviceId: "", credential: "" };
    const code = closed(session);
    await store.removeDevice(deviceId);
    gateway.disconnect(deviceId);
    expect(await code).toBe(4003);
    expect(await failure(resume(phone, deviceId, credential))).toBe("not-paired");
  });

  it("forgets a phone that asks to unpair", async () => {
    const { session } = await pairPhone();
    const code = closed(session);
    session.transport.send({ type: "gateway.unpair" });
    expect(await code).toBe(4003);
    expect(store.devices()).toHaveLength(0);
  });

  it("keeps the push token a phone sends, and forgets it when the phone turns notifications off", async () => {
    const { session } = await pairPhone();
    expect(session.ready.push).toBe(true);
    const deviceId = session.paired?.deviceId ?? "";
    const token = "ExponentPushToken[abc123]";
    session.transport.send({ type: "gateway.push", token, platform: "android" });
    await until(() => store.device(deviceId)?.push !== undefined);
    expect(store.device(deviceId)?.push).toEqual({ token, platform: "android" });

    session.transport.send({
      type: "gateway.push",
      token: null,
      privateToken: token,
      platform: "android",
      content: "private",
    });
    await until(() => store.device(deviceId)?.push?.content === "private");
    session.transport.send({ type: "gateway.push", token, platform: "android", content: "detailed" });
    await until(() => store.device(deviceId)?.push?.content === "detailed");

    session.transport.send({ type: "gateway.push", token: null, platform: "android" });
    await until(() => store.device(deviceId)?.push === undefined);
    session.transport.close();
  });

  it("closes the connection on a push token that is not an Expo one", async () => {
    const { session } = await pairPhone();
    const code = closed(session);
    session.transport.send({ type: "gateway.push", token: "https://example.com/hook", platform: "ios" });
    expect(await code).toBe(4000);
    expect(store.devices()[0]?.push).toBeUndefined();
  });

  it("counts a phone whose app left the screen as connected but not watching", async () => {
    const { session } = await pairPhone();
    const deviceId = session.paired?.deviceId ?? "";
    expect(gateway.attentiveDeviceIds().has(deviceId)).toBe(true);
    session.transport.send({ type: "gateway.away", away: true });
    await until(() => !gateway.attentiveDeviceIds().has(deviceId));
    expect(gateway.connectedDeviceIds().has(deviceId)).toBe(true);
    session.transport.send({ type: "gateway.away", away: false });
    await until(() => gateway.attentiveDeviceIds().has(deviceId));
    const code = closed(session);
    session.transport.close();
    await code;
    await until(() => !gateway.connectedDeviceIds().has(deviceId));
    expect(gateway.attentiveDeviceIds().size).toBe(0);
  });

  it("keeps an agent switch a phone asked for after the phone is gone, and gives held files back on cancel", async () => {
    const { session, phone } = await pairPhone();
    expect(session.ready.switches).toBe(true);
    const updates: ServerUpdate[] = [];
    session.transport.onUpdate?.((update) => updates.push(update));
    const ask = async (request: ChatSwitchAction, on = session, seen = updates) => {
      const requestId = `${request.action}-${seen.length}`;
      on.transport.send({ type: "gateway.switch", requestId, request });
      const answer = () =>
        seen.find((update) => update.type === "gateway.switch.answer" && update.requestId === requestId);
      await until(() => answer() !== undefined);
      return answer();
    };
    const files = [{ name: "a.jpg", mimeType: "image/jpeg" as const, dataBase64: "QUJD" }];
    await ask({ action: "set", change: { threadId, provider: "codex", label: "Codex" } });
    await ask({ action: "hold", threadId, message: { text: "Then add tests", files } });
    // A phone that did not ask to follow, such as an older one, is not sent messages it does not know.
    expect(updates.filter((update) => update.type === "gateway.switches")).toEqual([]);
    session.transport.close();
    await until(() => gateway.connectedDeviceIds().size === 0);
    expect(switches.get(threadId)).toMatchObject({ provider: "codex", held: [{ text: "Then add tests", files }] });

    const again = await resume(phone, session.paired?.deviceId ?? "", session.paired?.credential ?? "");
    const later: ServerUpdate[] = [];
    again.transport.onUpdate?.((update) => later.push(update));
    again.transport.send({ type: "gateway.switches.follow" });
    await until(() => later.length > 0);
    expect(later[0]).toEqual({
      type: "gateway.switches",
      switches: [
        { threadId, provider: "codex", label: "Codex", held: [{ text: "Then add tests", files: 1 }], running: false },
      ],
    });
    // Changes made on the desktop reach the phone.
    switches.update(threadId, { label: "Codex · High" });
    await until(() => JSON.stringify(later).includes("Codex · High"));
    expect(await ask({ action: "cancel", threadId }, again, later)).toMatchObject({
      answer: { held: [{ text: "Then add tests", files }] },
    });
    expect(later.findLast((update) => update.type === "gateway.switches")).toMatchObject({ switches: [] });
    again.transport.close();
  });

  it("takes a keepalive without answering it or closing the connection", async () => {
    const { session } = await pairPhone();
    expect(session.ready.keepalive).toBe(true);
    const received: unknown[] = [];
    session.transport.onMessage((message) => received.push(message));
    let closedEarly = false;
    session.transport.onClose(() => {
      closedEarly = true;
    });
    session.transport.send({ type: "gateway.keepalive" });
    session.transport.send({ type: "gateway.keepalive" });
    // A hello after the keepalives still gets its answer, so they were read and passed over.
    const hello = nextMessage(session, (message) => message.type === "hello");
    session.transport.send({ type: "hello", protocolVersion: 1, token: "phone", environmentId });
    expect((await hello).type).toBe("hello");
    expect(closedEarly).toBe(false);
    expect(received.filter((message) => (message as { type: string }).type.startsWith("gateway."))).toEqual([]);
    session.transport.close();
  });

  it("sends a paced phone its next browser frame only once it says it read the last ones", async () => {
    const browserTabId = BrowserTabId.parse("11111111-1111-4111-8111-111111111111");
    let paint: ((data: string) => void) | undefined;
    const browser = new BrowserStreamHost(() => ({
      list: () => [],
      subscribe: () => () => undefined,
      create: () => Promise.reject(new Error("not used")),
      close: () => undefined,
      navigate: () => Promise.reject(new Error("not used")),
      back: () => undefined,
      forward: () => undefined,
      reload: () => undefined,
      stop: () => undefined,
      wake: async () => undefined,
      draw: async () => undefined,
      phoneInput: async () => undefined,
      setViewport: async () => undefined,
      drawnScale: () => 1,
      cdpFor: () => ({
        send: async () => ({}),
        onMessage: (listener) => {
          paint = (data) => listener("Page.screencastFrame", { data, sessionId: 1 });
          return () => undefined;
        },
      }),
    }));
    await restartGateway({ browser });
    const { session } = await pairPhone();
    expect(session.ready).toMatchObject({ browser: true, browserPhone: true });
    const seen: string[] = [];
    session.transport.onControl?.((message) => {
      if (message.type === "gateway.browser.frame") seen.push(message.data);
    });
    session.transport.send({ type: "gateway.browser.subscribe", browserTabId, paced: true });
    await until(() => paint !== undefined);
    paint?.("one");
    await until(() => seen.length === 1);
    paint?.("two");
    await until(() => seen.length === 2);
    paint?.("three");
    await until(() => seen.length === 3);
    paint?.("four");
    paint?.("five");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(seen).toEqual(["one", "two", "three"]);
    session.transport.send({ type: "gateway.browser.received", browserTabId });
    await until(() => seen.length === 4);
    expect(seen).toEqual(["one", "two", "three", "five"]);
    session.transport.close();
  });

  it("tells the phone to try again when the runtime connection drops", async () => {
    const { session } = await pairPhone();
    const code = closed(session);
    runtime.dropAll();
    expect(await code).toBe(1013);
  });

  it("closes a connection whose hello does not parse", async () => {
    const pending = pairing.open();
    const socket = new WebSocket(remoteUrl("127.0.0.1", port));
    const code = new Promise<number>((resolve) => socket.addEventListener("close", (event) => resolve(event.code)));
    await new Promise((resolve) => socket.addEventListener("open", resolve));
    socket.send(JSON.stringify({ type: "hello", mode: "pair", pairingId: pending.pairingId }));
    expect(await code).toBe(4000);
    expect(changes).toBe(0);
  });

  it("cuts off an unpaired connection that sends a large frame before it arrives whole", async () => {
    const socket = new WebSocket(remoteUrl("127.0.0.1", port));
    const closedAt = new Promise<void>((resolve) => socket.addEventListener("close", () => resolve()));
    await new Promise((resolve) => socket.addEventListener("open", resolve));
    socket.send(new Uint8Array(4 * 1024 * 1024));
    await closedAt;
    // The gateway still pairs phones afterwards.
    const { session } = await pairPhone();
    expect(session).toBeDefined();
  });

  describe("over the relay", () => {
    async function pairedPhone() {
      const { session, phone } = await pairPhone();
      const { deviceId, credential } = session.paired ?? { deviceId: "", credential: "" };
      session.transport.close();
      return { phone, deviceId, credential };
    }

    it("resumes a paired phone and relays the runtime, as on the LAN", async () => {
      const { phone, deviceId, credential } = await pairedPhone();
      const session = await resume(phone, deviceId, credential, relay.phoneUrl("phone-a"));
      expect(session.ready).toMatchObject({ type: "gateway.ready", desktopName: "Test desk", environmentId });
      expect(gateway.connectedDeviceIds().has(deviceId)).toBe(true);

      const response = nextMessage(session, (message) => message.type === "response");
      session.transport.send({
        type: "command",
        request: { protocolVersion: 1, commandId, command: { type: "thread.send", threadId, text: "hi" } },
      });
      expect(await response).toMatchObject({ response: { commandId, accepted: true } });

      const refused = nextMessage(session, (message) => message.type === "response");
      session.transport.send({
        type: "command",
        request: { protocolVersion: 1, commandId, command: { type: "project.register", path: "/etc" } },
      });
      expect(await refused).toMatchObject({ response: { accepted: false, error: { code: "unauthorized" } } });
      session.transport.close();
    });

    it("refuses terminal input over the relay until the desktop allows it, and keeps it on the LAN", async () => {
      const { phone, deviceId, credential } = await pairedPhone();
      const write = (id: string) => ({
        type: "command",
        request: { protocolVersion: 1, commandId: id, command: { type: "terminal.write", terminalId, data: "ls\r" } },
      });
      const remote = await resume(phone, deviceId, credential, relay.phoneUrl("phone-a"));
      expect(store.device(deviceId)?.lastRoute).toBe("relay");
      const refused = nextMessage(remote, (message) => message.type === "response");
      remote.transport.send(write(commandId));
      expect(await refused).toMatchObject({
        response: {
          commandId,
          accepted: false,
          error: {
            code: "unauthorized",
            message: "Terminal input from outside your network is turned off on the desktop.",
          },
        },
      });

      const local = await resume(phone, deviceId, credential);
      const forwarded = nextMessage(local, (message) => message.type === "response");
      local.transport.send(write(otherCommandId));
      expect(await forwarded).toMatchObject({ response: { commandId: otherCommandId, accepted: true } });
      local.transport.close();

      // Read on each message, so turning it on applies to the session already open.
      await store.setRelayEnabled(true);
      await store.setRemoteTerminalInput(true);
      const allowed = nextMessage(remote, (message) => message.type === "response");
      remote.transport.send(write(thirdCommandId));
      expect(await allowed).toMatchObject({ response: { commandId: thirdCommandId, accepted: true } });
      remote.transport.close();
    });

    it("refuses a wrong credential over the relay", async () => {
      const { phone, deviceId } = await pairedPhone();
      const attempt = resume(phone, deviceId, toBase64Url(random(32)), relay.phoneUrl("phone-a"));
      expect(await failure(attempt)).toBe("not-paired");
    });

    it("rate limits attempts per relay client, not across them", async () => {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const { desktop, far } = await relay.bare();
        const gone = closeCode(desktop);
        gateway.accept(desktop, { route: "relay", client: "abc123" });
        far.close();
        await gone;
      }
      const limited = await relay.bare();
      const limitedCode = closeCode(limited.far);
      gateway.accept(limited.desktop, { route: "relay", client: "abc123" });
      expect(await limitedCode).toBe(RemoteCloseCode.rateLimited);

      const other = await relay.bare();
      const otherCode = closeCode(other.far);
      gateway.accept(other.desktop, { route: "relay", client: "def456" });
      const timeout = new Promise<string>((resolve) => setTimeout(() => resolve("still open"), 100));
      expect(await Promise.race([otherCode, timeout])).toBe("still open");
      other.far.close();
    });

    it("limits relay keys that are not plain short tokens together", async () => {
      for (let attempt = 0; attempt < 20; attempt += 1) {
        const { desktop, far } = await relay.bare();
        const gone = closeCode(desktop);
        gateway.accept(desktop, { route: "relay", client: attempt % 2 ? "" : `bad key ${attempt}` });
        far.close();
        await gone;
      }
      const limited = await relay.bare();
      const limitedCode = closeCode(limited.far);
      gateway.accept(limited.desktop, { route: "relay", client: "x".repeat(65) });
      expect(await limitedCode).toBe(RemoteCloseCode.rateLimited);
    });

    it("holds at most four unpaired relay connections, and leaves the LAN alone", async () => {
      const sockets = await Promise.all([1, 2, 3, 4, 5].map(() => relay.bare()));
      const codes = sockets.map(({ far }) => closeCode(far));
      sockets.forEach(({ desktop }, index) => {
        gateway.accept(desktop, { route: "relay", client: `client-${index}` });
      });
      expect(await codes[4]).toBe(RemoteCloseCode.tryAgain);

      const { session } = await pairPhone();
      expect(session.ready.type).toBe("gateway.ready");
      session.transport.close();
      for (const { far } of sockets.slice(0, 4)) {
        expect(far.readyState).toBe(WsSocket.OPEN);
        far.close();
      }
    });

    it("closes a relay connection that sends a large frame before pairing", async () => {
      const { desktop, far } = await relay.bare();
      const code = closeCode(far);
      gateway.accept(desktop, { route: "relay", client: "abc123" });
      far.send(new Uint8Array(65 * 1024));
      expect(await code).toBe(RemoteCloseCode.protocol);
    });

    it("closes an open relay connection that sends a frame over the phone limit", async () => {
      const { phone, deviceId, credential } = await pairedPhone();
      const session = await resume(phone, deviceId, credential, relay.phoneUrl("phone-a"));
      const code = closed(session);
      session.transport.send({ type: "hello", protocolVersion: 1, token: "x".repeat(8 * 1024 * 1024), environmentId });
      // The socket's own frame cap answers first, with 1009, as the LAN server does.
      expect(await code).toBe(1009);
    });

    it("cuts off an oversized frame on a socket dialed with the phone socket options", async () => {
      const { desktop, far } = await relay.bare();
      const code = closeCode(far);
      gateway.accept(desktop, { route: "relay", client: "abc123" });
      far.send(new Uint8Array(PHONE_SOCKET_OPTIONS.maxPayload + 1));
      // 1009 comes from the socket's own cap, before the gateway ever holds the whole frame.
      expect(await code).toBe(1009);
    });

    it("refuses a relay socket that negotiated compression", async () => {
      const { desktop, far } = await relay.bare({});
      expect(desktop.extensions).toContain("permessage-deflate");
      const code = closeCode(far);
      gateway.accept(desktop, { route: "relay", client: "abc123" });
      expect(await code).toBe(RemoteCloseCode.protocol);
    });

    it("cuts off a compressed relay socket after refusing it", async () => {
      const { desktop, far } = await relay.bare({});
      far.pause();
      gateway.accept(desktop, { route: "relay", client: "abc123" });
      // The peer never answers the close, so only terminate() gets it to CLOSED quickly.
      await until(() => desktop.readyState === WsSocket.CLOSED);
    });

    it("drops a relay socket that is not open yet", async () => {
      const connecting = new WsSocket("ws://127.0.0.1:9/never", PHONE_SOCKET_OPTIONS);
      connecting.on("error", () => undefined);
      expect(connecting.readyState).toBe(WsSocket.CONNECTING);
      expect(() => gateway.accept(connecting, { route: "relay", client: "abc123" })).not.toThrow();
      await until(() => connecting.readyState === WsSocket.CLOSED);
    });

    it("lets stop() cut off a refused relay socket that is still closing", async () => {
      const held = await Promise.all([1, 2, 3, 4].map(() => relay.bare()));
      held.forEach(({ desktop }, index) => {
        gateway.accept(desktop, { route: "relay", client: `held-${index}` });
      });
      const refused = await relay.bare();
      // The relay end never answers the close, so the socket would sit closing until ws gives up on it.
      refused.far.pause();
      gateway.accept(refused.desktop, { route: "relay", client: "refused" });
      expect(refused.desktop.readyState).toBe(WsSocket.CLOSING);
      await gateway.stop();
      await until(() => refused.desktop.readyState === WsSocket.CLOSED);
    });

    it("refuses relay sockets while phone access is off", async () => {
      await gateway.stop();
      const { desktop, far } = await relay.bare();
      const code = closeCode(far);
      gateway.accept(desktop, { route: "relay", client: "abc123" });
      expect(await code).toBe(RemoteCloseCode.tryAgain);
    });

    it("closes a relay session when its phone is revoked", async () => {
      const { phone, deviceId, credential } = await pairedPhone();
      const session = await resume(phone, deviceId, credential, relay.phoneUrl("phone-a"));
      const code = closed(session);
      await store.removeDevice(deviceId);
      gateway.disconnect(deviceId);
      expect(await code).toBe(RemoteCloseCode.notPaired);
    });

    it("closes relay sessions when phone access is turned off", async () => {
      const { phone, deviceId, credential } = await pairedPhone();
      const session = await resume(phone, deviceId, credential, relay.phoneUrl("phone-a"));
      const code = closed(session);
      await gateway.stop();
      expect(await code).toBe(1001);
    });
  });

  describe("pairing over the relay", () => {
    type Ask = { deviceName: string; route: "lan" | "relay"; code: string; signal: AbortSignal };

    /** An approvePairing that records each request and lets the test answer it. */
    function approver() {
      const asked: Array<Ask & { answer: (allow: boolean) => void }> = [];
      const approvePairing = vi.fn(
        (request: Ask) => new Promise<boolean>((resolve) => asked.push({ ...request, answer: resolve })),
      );
      return { asked, approvePairing };
    }

    function pairOverRelay(extra: Parameters<typeof pairPhone>[1] = {}) {
      return pairPhone(undefined, { url: relay.phoneUrl("phone-a"), ...extra });
    }

    it("holds the pairing until the desktop allows it, then stores the phone", async () => {
      const { asked, approvePairing } = approver();
      await restartGateway({ approvePairing });
      let shown: string | undefined;
      const attempt = pairOverRelay({
        onWaiting: (code) => {
          shown = code;
        },
      });
      await until(() => asked.length === 1);
      expect(asked[0]).toMatchObject({ deviceName: "Pixel 9", route: "relay" });
      await until(() => shown !== undefined);
      // The person compares the code on the PC with the one on the phone.
      expect(asked[0]?.code).toMatch(/^\d{6}$/u);
      expect(shown).toBe(asked[0]?.code);
      expect(store.devices()).toEqual([]);

      asked[0]?.answer(true);
      const { session } = await attempt;
      expect(session.paired?.deviceId).toBeTruthy();
      expect(store.devices().map((device) => device.name)).toEqual(["Pixel 9"]);
      session.transport.close();
    });

    it("drops direction controls from the name it asks about, so they cannot reorder the prompt", async () => {
      const { asked, approvePairing } = approver();
      await restartGateway({ approvePairing });
      const attempt = pairOverRelay({ deviceName: "Pixel\u202e 9\u2066\u200f \u{1F469}\u200d\u{1F4BB}\u2069" });
      await until(() => asked.length === 1);
      // The emoji's zero-width joiner stays.
      expect(asked[0]?.deviceName).toBe("Pixel 9 \u{1F469}\u200d\u{1F4BB}");
      asked[0]?.answer(true);
      const { session } = await attempt;
      expect(store.devices()[0]?.name).toBe("Pixel 9 \u{1F469}\u200d\u{1F4BB}");
      session.transport.close();
    });

    it("removes the phone again when it leaves while the desktop is still storing it", async () => {
      const { asked, approvePairing } = approver();
      await restartGateway({ approvePairing });
      const add = store.addDevice.bind(store);
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let adding = false;
      let added = false;
      vi.spyOn(store, "addDevice").mockImplementation(async (device) => {
        adding = true;
        await held;
        await add(device);
        added = true;
      });
      const controller = new AbortController();
      const attempt = failure(pairOverRelay({ signal: controller.signal }));
      await until(() => asked.length === 1);
      asked[0]?.answer(true);
      await until(() => adding);
      controller.abort();
      expect(await attempt).toBe("network");
      // Time for the desktop to hear that the phone left, which nothing here can see.
      await new Promise((resolve) => setTimeout(resolve, 200));
      release();
      await until(() => added && store.devices().length === 0);
    });

    it("says it is still waiting every 20 seconds, and stops once allowed or closed", async () => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
        shouldAdvanceTime: true,
      });
      const { asked, approvePairing } = approver();
      await restartGateway({ approvePairing });
      const frames = { count: 0 };
      const counting: CreateWebSocket = (url) => {
        const socket = new WebSocket(url);
        socket.addEventListener("message", (event) => {
          if (typeof event.data !== "string") frames.count += 1;
        });
        return socket as unknown as WebSocketLike;
      };
      let waited = false;
      const attempt = pairOverRelay({
        createSocket: counting,
        onWaiting: () => {
          waited = true;
        },
      });
      await until(() => waited);
      expect(frames.count).toBe(1);
      await vi.advanceTimersByTimeAsync(20_000);
      await until(() => frames.count === 2);
      await vi.advanceTimersByTimeAsync(20_000);
      await until(() => frames.count === 3);
      asked[0]?.answer(true);
      const { session } = await attempt;
      // paired, then ready.
      await until(() => frames.count === 5);
      await vi.advanceTimersByTimeAsync(20_000);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(frames.count).toBe(5);
      session.transport.close();

      const second = approver();
      await restartGateway({ approvePairing: second.approvePairing });
      // The gateway's own heartbeat.
      const idle = vi.getTimerCount();
      const closing = new AbortController();
      const left = failure(pairOverRelay({ signal: closing.signal }));
      await until(() => second.asked.length === 1);
      closing.abort();
      expect(await left).toBe("network");
      await until(() => second.asked[0]?.signal.aborted === true);
      await new Promise((resolve) => setTimeout(resolve, 30));
      // The repeat and the approval deadline are both gone.
      expect(vi.getTimerCount()).toBe(idle);
    });

    it("tells the phone sealed that it was refused, for a relay that drops close codes", async () => {
      relayDropsCloseCodes = true;
      // Nothing can ask the person, so the phone is refused before any wait; only the sealed message says why.
      const attempt = pairOverRelay().then(
        () => "connected",
        (error: RemoteConnectError) => [error.failure, error.message],
      );
      expect(await attempt).toEqual([
        "pairing-denied",
        "The PC didn't allow this phone. Make a new code on the PC and try again.",
      ]);
    });

    it("tells the phone sealed that nobody answered in time", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      relayDropsCloseCodes = true;
      const { approvePairing } = approver();
      await restartGateway({ approvePairing });
      let waited = false;
      const attempt = pairOverRelay({
        onWaiting: () => {
          waited = true;
        },
      }).then(
        () => "connected",
        (error: RemoteConnectError) => [error.failure, error.message],
      );
      await until(() => waited);
      await vi.advanceTimersByTimeAsync(PAIRING_APPROVAL_WAIT_MS);
      expect(await attempt).toEqual([
        "pairing-denied",
        "The PC didn't answer in time. Make a new code on the PC and try again.",
      ]);
    });

    it("refuses the pairing and stores nothing when the desktop does not allow it", async () => {
      const { asked, approvePairing } = approver();
      await restartGateway({ approvePairing });
      const attempt = failure(pairOverRelay());
      await until(() => asked.length === 1);
      asked[0]?.answer(false);
      expect(await attempt).toBe("pairing-denied");
      expect(store.devices()).toEqual([]);
    });

    it("refuses the pairing when nobody answers in time", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
      const { asked, approvePairing } = approver();
      await restartGateway({ approvePairing });
      let waited = false;
      const attempt = failure(
        pairOverRelay({
          onWaiting: () => {
            waited = true;
          },
        }),
      );
      // The phone's own deadline moves only once it hears the desktop is waiting.
      await until(() => waited);
      await vi.advanceTimersByTimeAsync(PAIRING_APPROVAL_WAIT_MS - 1_000);
      expect(asked[0]?.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await attempt).toBe("pairing-denied");
      expect(asked[0]?.signal.aborted).toBe(true);
      // A late answer changes nothing.
      asked[0]?.answer(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(store.devices()).toEqual([]);
    });

    it("cancels the request when the phone leaves while it waits", async () => {
      const { asked, approvePairing } = approver();
      await restartGateway({ approvePairing });
      const controller = new AbortController();
      const attempt = failure(pairOverRelay({ signal: controller.signal }));
      await until(() => asked.length === 1);
      controller.abort();
      expect(await attempt).toBe("network");
      await until(() => asked[0]?.signal.aborted === true);
      asked[0]?.answer(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(store.devices()).toEqual([]);
    });

    it("closes a waiting connection that sends anything more", async () => {
      const { asked, approvePairing } = approver();
      await restartGateway({ approvePairing });
      const pending = pairing.open();
      let socket: WebSocketLike | undefined;
      const attempt = failure(
        openRemoteSession({
          url: relay.phoneUrl("phone-a"),
          serverPublicKey: (await store.keyPair()).publicKey,
          clientStatic: generateKeyPair(random),
          target: { mode: "pair", pairingId: pending.pairingId, pairingSecret: pending.secret, deviceName: "Pixel" },
          random,
          createSocket: (url) => {
            socket = createSocket(url);
            return socket;
          },
          onWaiting: () => socket?.send(new ArrayBuffer(40)),
        }),
      );
      await until(() => asked.length === 1);
      expect(await attempt).toBe("protocol");
      expect(asked[0]?.signal.aborted).toBe(true);
      expect(store.devices()).toEqual([]);
    });

    it("still counts a waiting connection as unpaired", async () => {
      const { asked, approvePairing } = approver();
      await restartGateway({ approvePairing });
      const attempt = failure(pairOverRelay());
      await until(() => asked.length === 1);
      const sockets = await Promise.all([1, 2, 3, 4].map(() => relay.bare()));
      const codes = sockets.map(({ far }) => closeCode(far));
      sockets.forEach(({ desktop }, index) => {
        gateway.accept(desktop, { route: "relay", client: `client-${index}` });
      });
      expect(await codes[3]).toBe(RemoteCloseCode.tryAgain);
      for (const { far } of sockets.slice(0, 3)) far.close();
      asked[0]?.answer(false);
      expect(await attempt).toBe("pairing-denied");
    });

    it("never asks for a pairing on the LAN", async () => {
      const { approvePairing } = approver();
      await restartGateway({ approvePairing });
      const { session } = await pairPhone();
      expect(session.paired?.deviceId).toBeTruthy();
      expect(approvePairing).not.toHaveBeenCalled();
      expect(store.devices()).toHaveLength(1);
      session.transport.close();
    });

    it("refuses relay pairings when nothing can ask the person", async () => {
      expect(await failure(pairOverRelay())).toBe("pairing-denied");
      expect(store.devices()).toEqual([]);
    });
  });

  it("stops listening when phone access is turned off", async () => {
    const { session } = await pairPhone();
    const code = closed(session);
    await gateway.stop();
    expect(await code).toBe(1001);
    expect(gateway.listening).toBe(false);
  });

  describe("chats on another machine", () => {
    const remoteThread = "60000000-0000-4000-8000-0000000000aa";
    const remoteStep = {
      activityId: "a",
      threadId: remoteThread,
      kind: "command",
      title: "npm test",
      status: "completed",
    };
    const remoteProjection = () => ({
      projects: [],
      worktrees: [],
      threads: [{ threadId: remoteThread, worktreeId, provider: "codex", status: "idle", name: "Remote chat" }],
      activities: [remoteStep],
      checkpoints: [],
      usage: [],
      lastSequence: 9,
    });
    /** Chats whose steps the desktop's copy of that machine leaves out. */
    let parked: string[];
    let link: "connected" | "disconnected";
    let views: Set<() => void>;
    let commands: [string, unknown][];
    let machines: PhoneMachines;

    beforeEach(async () => {
      parked = [];
      link = "connected";
      views = new Set();
      commands = [];
      const machine = {
        config: { machineId: "ssh:devbox", host: "devbox", label: "devbox", launcher: "zli" },
        summary: () => ({ link }),
        projection: () =>
          parked.length > 0 ? { ...remoteProjection(), activities: [], parkedThreads: parked } : remoteProjection(),
        subscribe: () => () => undefined,
      };
      const source = {
        remotes: () => [machine],
        onView: (listener: () => void) => {
          views.add(listener);
          return () => views.delete(listener);
        },
        onMachineProjection: () => () => undefined,
        frameDispatch: async (machineId: string, request: { commandId: string }) => {
          commands.push([machineId, request]);
          const asked = (request as { command?: { type?: string } }).command?.type;
          const result = asked === "thread.steps" ? { sequence: 9, activities: [remoteStep] } : undefined;
          return { commandId: request.commandId, accepted: true, ...(result ? { result } : {}) };
        },
      } as unknown as PhoneMachineSource;
      machines = new PhoneMachines(source, () => store.otherMachines);
      await store.setOtherMachines(true);
      await restartGateway({ machines });
    });

    const updatesOf = (session: RemoteSession) => {
      const updates: ServerUpdate[] = [];
      session.transport.onUpdate?.((update) => updates.push(update));
      return updates;
    };
    const send = (session: RemoteSession, command: Record<string, unknown>, id = commandId) => {
      const answer = nextMessage(session, (message) => message.type === "response");
      session.transport.send({ type: "command", request: { protocolVersion: 1, commandId: id, command } });
      return answer as Promise<unknown>;
    };
    /** A paired phone with its usual connection and a second one to the machine. */
    const openMachine = async () => {
      const { session: main, phone } = await pairPhone();
      const { deviceId = "", credential = "" } = main.paired ?? {};
      const session = await resume(phone, deviceId, credential);
      session.transport.send({ type: "gateway.slim", threads: [remoteThread] });
      session.transport.send({ type: "gateway.machine.open", machineId: phoneMachineId("ssh:devbox") });
      return { main, session, phone, deviceId, credential };
    };

    it("offers it only while the person has it on, and refuses to open a machine otherwise", async () => {
      const { session } = await pairPhone();
      expect(session.ready.machines).toBe(true);
      session.transport.close();
      await store.setOtherMachines(false);
      const { session: other } = await pairPhone();
      expect(other.ready).not.toHaveProperty("machines");
      const updates = updatesOf(other);
      const gone = closed(other);
      other.transport.send({ type: "gateway.machine.open", machineId: phoneMachineId("ssh:devbox") });
      expect(await gone).toBe(RemoteCloseCode.tryAgain);
      expect(updates).toEqual([
        { type: "gateway.machine.closed", message: "Chats from other computers are turned off on the desktop." },
      ]);
    });

    it("sends the list to a phone that asks, without the machine's own id", async () => {
      const { session } = await pairPhone();
      const updates = updatesOf(session);
      session.transport.send({ type: "gateway.machines.follow" });
      await until(() => updates.length === 1);
      expect(updates[0]).toMatchObject({
        type: "gateway.machines",
        machines: [{ name: "devbox", state: "connected" }],
      });
      expect(JSON.stringify(updates)).not.toContain("ssh:");
      session.transport.close();
    });

    it("answers from that machine, and never from this computer's runtime", async () => {
      const { main, session } = await openMachine();
      const hello = nextMessage(session, (message) => message.type === "hello");
      session.transport.send({ type: "hello", protocolVersion: 1, token: "paired-phone", environmentId });
      await hello;
      runtime.received.length = 0;
      const first = nextMessage(session, (message) => message.type === "projection");
      session.transport.send({ type: "subscribe", afterSequence: 0 });
      const { projection } = (await first) as unknown as { projection: Record<string, unknown> };
      expect(projection).toMatchObject({ threads: [{ threadId: remoteThread }], activities: [remoteStep] });
      expect(projection).not.toHaveProperty("checkpoints");
      expect(await send(session, { type: "thread.stop", threadId: remoteThread })).toMatchObject({
        response: { accepted: true },
      });
      expect(commands).toEqual([["ssh:devbox", expect.objectContaining({ commandId })]]);
      const steps: unknown[] = [];
      session.transport.onControl?.((message) => steps.push(message));
      session.transport.send({ type: "gateway.steps", threadId: remoteThread });
      await until(() => steps.length === 1);
      expect(steps[0]).toMatchObject({ sequence: 9, activities: [remoteStep] });
      expect(runtime.received).toEqual([]);
      main.transport.close();
      session.transport.close();
    });

    it("reads the steps of an open chat that the desktop's copy of that machine leaves out", async () => {
      parked = [remoteThread];
      const { main, session } = await openMachine();
      const hello = nextMessage(session, (message) => message.type === "hello");
      session.transport.send({ type: "hello", protocolVersion: 1, token: "paired-phone", environmentId });
      await hello;
      const first = nextMessage(session, (message) => message.type === "projection");
      session.transport.send({ type: "subscribe", afterSequence: 0 });
      const { projection } = (await first) as unknown as { projection: Record<string, unknown> };
      expect(projection).toMatchObject({ threads: [{ threadId: remoteThread }], activities: [remoteStep] });
      expect(projection).not.toHaveProperty("parkedThreads");
      expect(commands).toEqual([
        ["ssh:devbox", expect.objectContaining({ command: { type: "thread.steps", threadIds: [remoteThread] } })],
      ]);
      main.transport.close();
      session.transport.close();
    });

    it("lets a phone only message, stop and answer chats there", async () => {
      const { main, session } = await openMachine();
      for (const command of [
        { type: "thread.rename", threadId: remoteThread, name: "New" },
        { type: "session.delete", sessionId: threadId },
        { type: "terminal.read", terminalId, maxBytes: 100 },
        { type: "review.git.branches", worktreeId },
        { type: "limits.read" },
      ]) {
        expect(await send(session, command)).toMatchObject({ response: { accepted: false } });
      }
      expect(commands).toEqual([]);
      const gone = closed(session);
      session.transport.send({ type: "terminal.attach", terminalId, afterSequence: 0 });
      expect(await gone).toBe(RemoteCloseCode.protocol);
      main.transport.close();
    });

    it("takes nothing meant for this computer on that connection", async () => {
      for (const control of [
        { type: "gateway.switches.follow" },
        { type: "gateway.push", token: null, platform: "android" },
        { type: "gateway.browser.list" },
        { type: "gateway.machine.open", machineId: phoneMachineId("ssh:devbox") },
      ]) {
        const { main, session } = await openMachine();
        const gone = closed(session);
        session.transport.send(control);
        expect(await gone).toBe(RemoteCloseCode.protocol);
        main.transport.close();
      }
    });

    it("never opens a machine on a connection that already reads this computer", async () => {
      const { session } = await pairPhone();
      session.transport.send({ type: "hello", protocolVersion: 1, token: "paired-phone", environmentId });
      const gone = closed(session);
      session.transport.send({ type: "gateway.machine.open", machineId: phoneMachineId("ssh:devbox") });
      expect(await gone).toBe(RemoteCloseCode.protocol);
    });

    it("closes with a reason when the machine drops or the setting is turned off, and keeps the phone's own connection", async () => {
      const first = await openMachine();
      const dropped = updatesOf(first.session);
      await until(() => gateway.attentiveDeviceIds().size === 1);
      let gone = closed(first.session);
      await send(first.session, { type: "thread.stop", threadId: remoteThread });
      link = "disconnected";
      for (const listener of views) listener();
      expect(await gone).toBe(RemoteCloseCode.tryAgain);
      expect(dropped).toEqual([
        { type: "gateway.machine.closed", message: "The desktop lost its connection to devbox." },
      ]);
      expect(await send(first.main, { type: "thread.stop", threadId })).toMatchObject({ response: { accepted: true } });

      link = "connected";
      const again = await openMachine();
      const off = updatesOf(again.session);
      await send(again.session, { type: "thread.stop", threadId: remoteThread });
      gone = closed(again.session);
      await store.setOtherMachines(false);
      machines.settingChanged();
      await gone;
      expect(off).toEqual([
        { type: "gateway.machine.closed", message: "Chats from other computers are turned off on the desktop." },
      ]);
      first.main.transport.close();
      again.main.transport.close();
    });

    it("holds back no push alert for a phone that only has a machine open", async () => {
      const { main, session } = await openMachine();
      await send(session, { type: "thread.stop", threadId: remoteThread });
      main.transport.close();
      await until(() => gateway.attentiveDeviceIds().size === 0);
      expect(gateway.connectedDeviceIds().size).toBe(1);
      session.transport.close();
    });

    it("keeps one machine open per phone, and gives it up first when the phone has too many connections", async () => {
      const { main, session, phone, deviceId, credential } = await openMachine();
      await send(session, { type: "thread.stop", threadId: remoteThread });
      let gone = closed(session);
      const second = await resume(phone, deviceId, credential);
      second.transport.send({ type: "gateway.machine.open", machineId: phoneMachineId("ssh:devbox") });
      expect(await gone).toBe(RemoteCloseCode.tryAgain);
      await send(second, { type: "thread.stop", threadId: remoteThread }, otherCommandId);
      gone = closed(second);
      const more = [
        await resume(phone, deviceId, credential),
        await resume(phone, deviceId, credential),
        await resume(phone, deviceId, credential),
      ];
      expect(await gone).toBe(RemoteCloseCode.tryAgain);
      expect(await send(main, { type: "thread.stop", threadId })).toMatchObject({ response: { accepted: true } });
      for (const extra of [main, ...more]) extra.transport.close();
    });

    it("has connected phones come back to learn it was turned on", async () => {
      const { session } = await pairPhone();
      const gone = closed(session);
      gateway.reconnectPhones();
      expect(await gone).toBe(RemoteCloseCode.tryAgain);
    });
  });

  it("shows a phone its best-of runs, answers what it asks, and stops following when it leaves", async () => {
    const asked: PhoneRunAction[] = [];
    const following: boolean[] = [];
    const runRelay = new RunRelay({
      send: (request) => {
        asked.push(request.action);
        runRelay.answer({ requestId: request.requestId, answer: {} });
        return true;
      },
      sendFollowing: (next) => {
        following.push(next);
      },
      onChange: (groups) => gateway.publishRuns(groups),
    });
    await restartGateway({
      runs: runRelay,
      scratch: async () => ({ projectId: "40000000-0000-4000-8000-000000000009" as never }),
    });
    const { session } = await pairPhone();
    expect(session.ready.runs).toBe(true);
    expect(session.ready.scratch).toBe(true);
    const updates: ServerUpdate[] = [];
    session.transport.onUpdate?.((update) => updates.push(update));

    session.transport.send({ type: "gateway.runs.follow" });
    await until(() => following.includes(true));
    // The window has said nothing yet, so the phone that asked is told nothing until it does.
    expect(updates.filter((update) => update.type === "gateway.runs")).toEqual([]);

    const group: PhoneRunGroup = {
      groupId: "runs-1",
      sourceSessionId: "source-1",
      sourceThreadId: threadId,
      label: "fix",
      prompt: "Fix the login form",
      createdAt: "2026-12-02T10:00:00.000Z",
      runs: [
        {
          number: 1,
          sessionId: "run-1",
          threadId,
          state: "done",
          provider: "codex",
          agent: "Codex",
          modelLabel: "GPT-5.5 Codex",
          worktreeId,
          branch: "fix-run1",
          deletesBranch: true,
          files: 2,
          additions: 10,
          deletions: 4,
          checks: { passed: 2, failed: 0 },
          costUsd: 0.21,
          durationMs: 90_000,
        },
        {
          number: 2,
          sessionId: "run-2",
          state: "running",
          agent: "Claude Code",
          modelLabel: "Auto",
          deletesBranch: true,
          files: 0,
          additions: 0,
          deletions: 0,
        },
      ],
    };
    runRelay.publish({ groups: [group] });
    await until(() => updates.some((update) => update.type === "gateway.runs"));
    expect(updates.find((update) => update.type === "gateway.runs")).toMatchObject({ groups: [group] });

    session.transport.send({
      type: "gateway.runs.start",
      requestId: "start-1",
      threadId,
      prompt: "Fix it three ways",
      runs: [{ provider: "codex" }, { provider: "codex" }],
    });
    const answer = (id: string) =>
      updates.find((update) => update.type === "gateway.runs.answer" && update.requestId === id);
    await until(() => answer("start-1") !== undefined);
    expect(asked.at(-1)).toEqual({
      action: "start",
      threadId,
      prompt: "Fix it three ways",
      runs: [{ provider: "codex" }, { provider: "codex" }],
    });
    expect(answer("start-1")).toMatchObject({ answer: {} });

    // A request the schema would not take is answered, not dropped, and the connection stays open.
    session.transport.send({ type: "gateway.runs.start", requestId: "start-2", threadId, prompt: "", runs: [] });
    await until(() => answer("start-2") !== undefined);
    const refused = answer("start-2");
    expect(refused?.type === "gateway.runs.answer" && refused.answer.error).toBeTruthy();

    session.transport.send({ type: "gateway.runs.keep", requestId: "keep-1", groupId: group.groupId, threadId });
    await until(() => answer("keep-1") !== undefined);
    expect(asked.at(-1)).toEqual({ action: "keep", groupId: group.groupId, threadId });
    expect(answer("keep-1")).toMatchObject({ answer: {} });

    session.transport.send({ type: "gateway.scratch.ensure", requestId: "scratch-1" });
    await until(() => updates.some((update) => update.type === "gateway.scratch" && update.requestId === "scratch-1"));
    expect(updates.find((update) => update.type === "gateway.scratch")).toMatchObject({
      answer: { projectId: "40000000-0000-4000-8000-000000000009" },
    });

    session.transport.close();
    await until(() => following.includes(false));
    expect(runRelay.following()).toBe(false);
  });

  it("shows a phone what agents ask to run, and runs only what the person picks", async () => {
    const proposal = (id: number, patch: Partial<MobileProposal> = {}): MobileProposal => ({
      proposalId: `70000000-0000-4000-8000-00000000000${id}`,
      worktreeId,
      source: "agent",
      sourceLabel: "Proposed by the agent in fix",
      title: "Install expo-camera",
      reason: "",
      action: { kind: "command", program: "npx", args: ["expo", "install", "expo-camera"], cwd: "." },
      state: "pending",
      createdAt: "2026-01-01T00:00:00.000Z",
      ...patch,
    });
    const mine = proposal(1);
    const suggested = proposal(2, { source: "zli" });
    let held = [mine, suggested];
    const ran: string[] = [];
    const settle = (id: string, state: MobileProposal["state"]) => {
      held = held.map((entry) => (entry.proposalId === id ? { ...entry, state } : entry));
      gateway.publishProposals();
      return held.find((entry) => entry.proposalId === id) as MobileProposal;
    };
    await restartGateway({
      proposals: () => ({
        list: () => held,
        accept: async (id) => {
          ran.push(id);
          return settle(id, "started");
        },
        dismiss: (id) => settle(id, "dismissed"),
      }),
    });
    const { session } = await pairPhone();
    expect(session.ready.proposals).toBe(true);
    const updates: ServerUpdate[] = [];
    session.transport.onUpdate?.((update) => updates.push(update));
    const lists = () => updates.flatMap((update) => (update.type === "gateway.proposals" ? [update.proposals] : []));
    const answered = (requestId: string) =>
      updates.flatMap((update) =>
        update.type === "gateway.proposal.answered" && update.requestId === requestId ? [update.answer] : [],
      )[0];
    const answer = async (requestId: string, { proposalId }: MobileProposal) => {
      session.transport.send({ type: "gateway.proposal.answer", requestId, proposalId, answer: "run" });
      await until(() => answered(requestId) !== undefined);
      return answered(requestId);
    };

    // Nothing goes to a phone that has not asked: an older app would drop the connection.
    gateway.publishProposals();
    session.transport.send({ type: "gateway.proposals.follow" });
    await until(() => lists().length === 1);
    expect(lists()).toEqual([[mine]]);

    expect(await answer("a", suggested)).toEqual({ error: "This was already answered." });
    expect(ran).toEqual([]);
    expect(await answer("b", mine)).toMatchObject({ proposal: { state: "started" } });
    expect(await answer("c", mine)).toHaveProperty("error");
    expect(ran).toEqual([mine.proposalId]);
    expect(lists().at(-1)).toEqual([]);
  });

  it("keeps a document from the phone, and answers with the saved prompts", async () => {
    const saved: { name: string; text: string }[] = [];
    await restartGateway({
      saveFile: async (name, data) => {
        if (name === "full.pdf") throw new Error("disk full");
        saved.push({ name, text: data.toString() });
        return `/data/phone-files/1/${name}`;
      },
    });
    const { session } = await pairPhone();
    expect(session.ready).toMatchObject({ files: true, prompts: true });
    const updates: ServerUpdate[] = [];
    session.transport.onUpdate?.((update) => updates.push(update));
    const save = (requestId: string, name: string) =>
      session.transport.send({
        type: "gateway.file.save",
        requestId,
        name,
        dataBase64: Buffer.from("Notes").toString("base64"),
      });
    save("file-1", "notes.md");
    save("file-2", "full.pdf");
    const answers = () => updates.flatMap((update) => (update.type === "gateway.file.saved" ? [update] : []));
    await until(() => answers().length === 2);
    expect(saved).toEqual([{ name: "notes.md", text: "Notes" }]);
    expect(answers().find((update) => update.requestId === "file-1")?.answer).toEqual({
      path: "/data/phone-files/1/notes.md",
    });
    expect(answers().find((update) => update.requestId === "file-2")?.answer).toEqual({
      error: "The file could not be saved on the computer.",
    });

    session.transport.send({ type: "gateway.switch", requestId: "prompts-1", request: { action: "prompts" } });
    await until(() => updates.some((update) => update.type === "gateway.switch.answer"));
    expect(updates.find((update) => update.type === "gateway.switch.answer")).toMatchObject({
      requestId: "prompts-1",
      answer: { prompts: [{ key: "own-1", name: "Tidy" }] },
    });
  });

  it("tells a phone when documents cannot be kept", async () => {
    const { session } = await pairPhone();
    expect(session.ready.files).toBe(false);
  });

  describe("the light feed", () => {
    const otherThread = threadId.replace(/1$/u, "2");
    const step = (id: number, thread: string, status = "completed") => ({
      activityId: `80000000-0000-4000-8000-00000000000${id}`,
      threadId: thread,
      kind: "command",
      title: "Run tests ".repeat(20),
      status,
    });
    const full = () => ({
      environment: { environmentId, label: "Local", protocolVersion: 1, capabilities: {} },
      projects: [],
      worktrees: [],
      threads: [],
      terminals: [],
      browserTabs: [],
      attention: [],
      checkpoints: [],
      usage: [],
      activities: [step(1, threadId), step(2, otherThread), step(3, otherThread, "running")],
      lastSequence: 5,
    });

    it("leaves out the steps of chats the phone has not opened, and sends them once it opens one", async () => {
      let lastSequence = 5;
      await restartGateway({
        projection: () => ({ ...gatewayOptions.projection(), ...full(), lastSequence }) as never,
      });
      const { session } = await pairPhone();
      expect(session.ready.slim).toBe(true);
      session.transport.send({ type: "gateway.slim", threads: [threadId] });
      session.transport.send({ type: "subscribe", afterSequence: 0 });
      await until(() => runtime.received.some((message) => (message as { type: string }).type === "subscribe"));
      const first = nextMessage(session, (message) => message.type === "projection");
      runtime.sendAll({ type: "projection", projection: full() });
      const { projection } = (await first) as unknown as { projection: Record<string, unknown> };
      expect(projection.activities).toEqual([step(1, threadId), step(3, otherThread, "running")]);
      expect(projection).not.toHaveProperty("checkpoints");
      expect(projection).not.toHaveProperty("usage");

      // The phone has event 6 while the desktop's own projection is still at 5, so the steps wait for it.
      const event = nextMessage(session, (message) => message.type === "event");
      runtime.sendAll({ type: "event", envelope: { sequence: 6 } });
      await event;
      const steps: unknown[] = [];
      session.transport.onControl?.((message) => steps.push(message));
      session.transport.send({ type: "gateway.steps", threadId: otherThread });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(steps).toEqual([]);
      lastSequence = 6;
      await until(() => steps.length === 1);
      expect(steps[0]).toEqual({
        type: "gateway.steps",
        threadId: otherThread,
        sequence: 6,
        activities: [step(2, otherThread), step(3, otherThread, "running")],
      });
      session.transport.close();
    });

    it("asks the runtime for the steps of a chat the desktop's projection leaves out", async () => {
      await restartGateway({
        projection: () => ({ ...gatewayOptions.projection(), ...full(), parkedThreads: [otherThread] }) as never,
      });
      const { session } = await pairPhone();
      session.transport.send({ type: "gateway.slim", threads: [threadId] });
      session.transport.send({ type: "subscribe", afterSequence: 0 });
      await until(() => runtime.received.some((message) => (message as { type: string }).type === "subscribe"));
      const result = { sequence: 7, activities: [step(2, otherThread)] };
      runtime.results.set("thread.steps", result);
      const steps: unknown[] = [];
      session.transport.onControl?.((message) => steps.push(message));
      session.transport.send({ type: "gateway.steps", threadId: otherThread });
      await until(() => steps.length === 1);
      expect(steps[0]).toEqual({ type: "gateway.steps", threadId: otherThread, ...result });
      expect(runtime.received).toContainEqual(
        expect.objectContaining({
          type: "command",
          request: expect.objectContaining({ command: { type: "thread.steps", threadIds: [otherThread] } }),
        }),
      );
      session.transport.close();
    });

    it("makes a chat picture smaller on its way to the phone, and leaves other answers alone", async () => {
      const shrunk: unknown[] = [];
      await restartGateway({
        shrinkAttachment: (result) => {
          shrunk.push(result);
          return { small: true };
        },
      });
      const { session } = await pairPhone();
      const ask = async (id: string, command: Record<string, unknown>) => {
        const answer = nextMessage(session, (message) => message.type === "response");
        session.transport.send({ type: "command", request: { protocolVersion: 1, commandId: id, command } });
        return ((await answer) as unknown as { response: { result?: unknown } }).response.result;
      };
      expect(await ask(commandId, { type: "thread.attachment.read", threadId, path: "C:/a.png" })).toEqual({
        small: true,
      });
      expect(await ask(otherCommandId, { type: "thread.interrupt", threadId })).toBeUndefined();
      expect(shrunk).toHaveLength(1);
      session.transport.close();
    });

    it("sends everything to a phone that did not ask", async () => {
      const { session } = await pairPhone();
      const first = nextMessage(session, (message) => message.type === "projection");
      runtime.sendAll({ type: "projection", projection: full() });
      expect(((await first) as unknown as { projection: unknown }).projection).toEqual(full());
      session.transport.close();
    });
  });
});
