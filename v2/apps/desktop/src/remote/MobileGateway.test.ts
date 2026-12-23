import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ChatSwitches } from "@zli-v2/client-runtime";
import type { ChatSwitchAction } from "@zli-v2/contracts";
import {
  type CreateWebSocket,
  fromBase64Url,
  generateKeyPair,
  openRemoteSession,
  type RemoteConnectError,
  type RemoteSession,
  type ServerUpdate,
  webCryptoRandomBytes as random,
  remoteUrl,
  toBase64Url,
  type WebSocketLike,
} from "@zli-v2/remote-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";

import { MobileAccessStore, type SecretCodec } from "./MobileAccessStore.js";
import { MobileGateway } from "./MobileGateway.js";
import { PairingWindow } from "./PairingWindow.js";
import { SwitchRelay } from "./SwitchRelay.js";

const environmentId = "00000000-0000-4000-8000-000000000001";
const projectId = "40000000-0000-4000-8000-000000000001";
const worktreeId = "50000000-0000-4000-8000-000000000001";
const threadId = "60000000-0000-4000-8000-000000000001";
const commandId = "10000000-0000-4000-8000-000000000001";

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
  server.on("connection", (socket) => {
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString()) as { type: string; token?: string; request?: { commandId: string } };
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
          JSON.stringify({ type: "response", response: { commandId: message.request.commandId, accepted: true } }),
        );
      }
    });
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `ws://127.0.0.1:${port}/rpc`,
    received,
    tokens,
    dropAll: () => {
      for (const client of server.clients) client.terminate();
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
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
  let changes = 0;
  let now = Date.now();

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "zli-mobile-"));
    runtime = await fakeRuntime();
    store = new MobileAccessStore(join(directory, "mobile.json"), plainCodec, random);
    await store.load();
    now = Date.now();
    pairing = new PairingWindow(random, () => now);
    changes = 0;
    switches = new ChatSwitches();
    const relay = new SwitchRelay({
      send: ({ requestId, action }) => {
        relay.answer({ requestId, answer: switches.act(action) });
        return true;
      },
      projection: () => undefined,
      onChange: (list) => gateway.publishSwitches(list),
    });
    switches.subscribe(() => relay.publish({ switches: switches.summary() }));
    gateway = new MobileGateway({
      switches: relay,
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
    });
    port = await gateway.start({ port: 0, host: "127.0.0.1" });
  });

  afterEach(async () => {
    await gateway.stop();
    await runtime.close();
    await rm(directory, { recursive: true, force: true });
  });

  async function pairPhone(phone = generateKeyPair(random)) {
    const pending = pairing.open();
    const session = await openRemoteSession({
      url: remoteUrl("127.0.0.1", port),
      serverPublicKey: (await store.keyPair()).publicKey,
      clientStatic: phone,
      target: {
        mode: "pair",
        pairingId: pending.pairingId,
        pairingSecret: pending.secret,
        deviceName: "Pixel\u0007 9",
      },
      random,
      createSocket,
    });
    return { session, phone, pending };
  }

  async function resume(phone: ReturnType<typeof generateKeyPair>, deviceId: string, credential: string) {
    return openRemoteSession({
      url: remoteUrl("127.0.0.1", port),
      serverPublicKey: (await store.keyPair()).publicKey,
      clientStatic: phone,
      target: { mode: "resume", deviceId, credential: fromBase64Url(credential) },
      random,
      createSocket,
    });
  }

  function failure(promise: Promise<unknown>) {
    return promise.then(
      () => "connected",
      (error: RemoteConnectError) => error.failure,
    );
  }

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
    session.transport.onUpdate((update) => updates.push(update));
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
    again.transport.onUpdate((update) => later.push(update));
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

  it("stops listening when phone access is turned off", async () => {
    const { session } = await pairPhone();
    const code = closed(session);
    await gateway.stop();
    expect(await code).toBe(1001);
    expect(gateway.listening).toBe(false);
  });
});
