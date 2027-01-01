/**
 * A phone's first projection comes from the runtime without quiet chats' steps, and the gateway reads the steps of
 * the chat on its screen. The phone app here is the released one, unchanged: it must end up holding what it held when
 * the runtime sent everything, which a second gateway that never asks for the lean answer stands in for.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket as WsSocket } from "ws";
import { MobileAccessStore } from "../apps/desktop/src/remote/MobileAccessStore.js";
import { MobileGateway } from "../apps/desktop/src/remote/MobileGateway.js";
import { PairingWindow } from "../apps/desktop/src/remote/PairingWindow.js";
import { RemoteLink } from "../apps/mobile/src/lib/link.js";
import { Database } from "../apps/server/src/db/Database.js";
import { Engine } from "../apps/server/src/orchestration/Engine.js";
import { projectEvent } from "../apps/server/src/orchestration/projector.js";
import { RpcServer } from "../apps/server/src/rpc/Server.js";
import { type EnvironmentDescriptor, EnvironmentId, type RuntimeProjection } from "../packages/contracts/src/index.js";
import {
  fromBase64Url,
  generateKeyPair,
  hashSecret,
  openRemoteSession,
  webCryptoRandomBytes as random,
  remoteUrl,
  toBase64Url,
} from "../packages/remote-protocol/src/index.js";

const TOKEN = "token";
const environment: EnvironmentDescriptor = {
  environmentId: EnvironmentId.parse("00000000-0000-4000-8000-00000000e001"),
  label: "Desk",
  protocolVersion: 1,
  capabilities: { eventReplay: true },
};
const chat = (n: number) => `00000000-0000-4000-8000-c${String(n).padStart(11, "0")}`;
const WORKTREE = "00000000-0000-4000-8000-00000000be02";
const LONG_AGO = "2026-01-01T00:00:00.000Z";
const CHATS = 60;
const VIEWED = chat(1);
const thought = (threadId: string, text: string) => ({
  activityId: `${threadId}:thought`,
  threadId,
  kind: "reasoning",
  title: "Thinking",
  text,
  status: "completed",
});

type Upstream = { type: string; request?: { commandId: string; command: { type: string } } };
type Tap = {
  /** Never asks for the lean answer, as the gateway before it, or as a runtime too old to know it. */
  whole?: boolean;
  /** Runs before a message goes to the runtime; false keeps the message back. */
  before?: (message: Upstream, socket: WsSocket) => Promise<boolean | undefined>;
};

let directory: string;
let engine: Engine;
let server: RpcServer;
const cleanups: Array<() => unknown> = [];

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "zli-phone-connect-"));
  const database = new Database({ path: ":memory:" });
  engine = new Engine({
    database,
    environment,
    projectEvent: (projection, envelope) => {
      const next = projectEvent(projection, envelope);
      if (envelope.sequence !== 1) return next;
      const worktree = { worktreeId: WORKTREE, projectId: next.projects[0]?.projectId, path: "/tmp/phone" };
      return {
        ...next,
        worktrees: [{ ...worktree, branch: "main", kind: "checkout", status: "ready" }],
        threads: Array.from({ length: CHATS }, (_, n) => ({
          threadId: chat(n),
          worktreeId: WORKTREE,
          provider: "claude-code",
          // Chat 0 is at work, so its steps are never left out.
          status: n === 0 ? "working" : "stopped",
          capabilities: {},
          updatedAt: LONG_AGO,
        })),
        messages: [{ messageId: "m", threadId: VIEWED, role: "user", text: "hi" }],
        activities: Array.from({ length: CHATS * 3 }, (_, n) => ({
          activityId: `${chat(n % CHATS)}:${n}`,
          threadId: chat(n % CHATS),
          kind: "command",
          title: `step ${n}`,
          detail: "output ".repeat(100),
          status: n === 0 ? "running" : "completed",
          startedAt: LONG_AGO,
        })),
      } as never;
    },
  });
  await send({ type: "project.register", path: "/tmp/phone" });
  await send({ type: "thread.activity", activity: thought(VIEWED, "One. ") });
  server = new RpcServer({ engine, environment, token: TOKEN });
  await server.start();
  cleanups.push(
    () => rm(directory, { recursive: true, force: true }),
    () => database.close(),
    () => server.stop(),
  );
  await engine.parkSteps(() => Array.from({ length: CHATS - 1 }, (_, n) => chat(n + 1)));
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function send(command: unknown) {
  return engine.dispatchPromise({ protocolVersion: 1, commandId: randomUUID(), command } as never);
}

async function until(check: () => boolean | Promise<boolean>, what: string) {
  for (let index = 0; index < 1_000; index += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting until ${what}`);
}

async function desktop(tap: Tap = {}) {
  const store = new MobileAccessStore(
    join(directory, `${randomUUID()}.json`),
    { seal: (secret) => toBase64Url(secret), open: (sealed) => fromBase64Url(sealed) },
    random,
  );
  await store.load();
  const pairing = new PairingWindow(random, Date.now);
  const upstreams: WsSocket[] = [];
  let received = 0;
  const gateway = new MobileGateway({
    store,
    pairing,
    random,
    upstream: async () => ({ url: server.url(), token: TOKEN, environmentId: environment.environmentId }),
    projection: () => ({ projects: [], worktrees: [], reviews: [], lastSequence: 0 }),
    desktopName: () => "Desk",
    hosts: () => ["127.0.0.1"],
    onChange: () => undefined,
    createUpstreamSocket: (url) => {
      const socket = new WsSocket(url);
      upstreams.push(socket);
      socket.on("message", (data) => {
        received += (data as Buffer).length;
      });
      const pass = socket.send.bind(socket) as (data: string) => void;
      socket.send = ((data: string) => {
        const message = JSON.parse(data) as Upstream & { parkedSteps?: boolean };
        if (tap.whole) delete message.parkedSteps;
        if (!tap.before) return pass(JSON.stringify(message));
        void tap.before(message, socket).then((go) => go !== false && pass(JSON.stringify(message)));
      }) as never;
      return socket;
    },
  });
  const port = await gateway.start({ port: 0, host: "127.0.0.1" });
  cleanups.push(() => gateway.stop());
  const desktopKey = (await store.keyPair()).publicKey;

  const pair = async () => {
    const keys = generateKeyPair(random);
    const pending = pairing.open();
    const session = await openRemoteSession({
      url: remoteUrl("127.0.0.1", port),
      serverPublicKey: desktopKey,
      clientStatic: keys,
      target: { mode: "pair", pairingId: pending.pairingId, pairingSecret: pending.secret, deviceName: "Phone" },
      random,
      createSocket: (url) => new WebSocket(url) as never,
    });
    return { keys, session, paired: session.paired as { deviceId: string; credential: string } };
  };

  /** The phone app's own connection, with this chat on its screen, or none. */
  const phone = async (viewed = VIEWED) => {
    // Stored as paired: the handshake of a pairing is not what these tests are about.
    const keys = generateKeyPair(random);
    const credential = random(32);
    const paired = { deviceId: toBase64Url(random(16)), credential: toBase64Url(credential) };
    await store.addDevice({
      deviceId: paired.deviceId,
      name: "Phone",
      publicKey: toBase64Url(keys.publicKey),
      credentialHash: toBase64Url(hashSecret(credential)),
      pairedAt: LONG_AGO,
    });
    let frames = 0;
    const link = new RemoteLink({
      pairing: {
        v: 1,
        deviceId: paired.deviceId,
        credential: paired.credential,
        phoneSecret: toBase64Url(keys.secretKey),
        desktopKey: toBase64Url(desktopKey),
        desktopName: "Desk",
        deviceName: "Phone",
        hosts: ["127.0.0.1"],
        port,
        pairedAt: LONG_AGO,
      },
      random,
      createSocket: (url) => {
        const socket = new WebSocket(url);
        socket.addEventListener("message", () => {
          frames += 1;
        });
        return socket as never;
      },
      newId: () => randomUUID(),
    });
    if (viewed) link.viewThread(viewed);
    link.start();
    cleanups.push(async () => {
      link.pause();
      await link.settled();
    });
    const held = () => link.getSnapshot().projection;
    return { link, held, frames: () => frames, deviceId: paired.deviceId };
  };
  return { gateway, store, port, pair, phone, upstreams, received: () => received };
}

const stepsOf = (projection: RuntimeProjection | undefined, threadId: string) =>
  (projection?.activities ?? []).filter((activity) => activity.threadId === threadId);

/**
 * What a phone shows. Which finished steps of a chat it never opened it happens to hold depends on when it connected,
 * and so does the order of chats in the list, with or without the lean answer.
 */
const comparable = (projection: RuntimeProjection | undefined) => ({
  ...projection,
  activities: stepsOf(projection, VIEWED),
  running: projection?.activities?.filter((activity) => activity.status === "running"),
});

/** Waits until both phones caught up with the runtime, then checks they hold the same thing. */
async function expectSame(
  lean: { held: () => RuntimeProjection | undefined },
  whole: { held: () => RuntimeProjection | undefined },
) {
  const { lastSequence } = await engine.projection();
  const all = (await engine.threadSteps([VIEWED])).activities;
  for (const phone of [lean, whole])
    await until(
      () => phone.held()?.lastSequence === lastSequence && stepsOf(phone.held(), VIEWED).length === all.length,
      "the phone caught up",
    );
  expect(comparable(lean.held())).toEqual(comparable(whole.held()));
  expect(stepsOf(lean.held(), VIEWED)).toEqual(all);
  expect(lean.held()).not.toHaveProperty("parkedThreads");
}

describe("a phone connecting", () => {
  it("holds the same with an old chat open and an approval waiting, on several phones, for less data", async () => {
    await send({
      type: "thread.request",
      request: { requestId: "r1", threadId: VIEWED, kind: "approval", payload: {} },
    });
    const [lean, whole] = [await desktop(), await desktop({ whole: true })];
    const phones = [await lean.phone(), await lean.phone(), await lean.phone("")];
    const before = await whole.phone();
    for (const phone of phones.slice(0, 2)) await expectSame(phone, before);
    expect(phones[0]?.held()?.requests).toHaveLength(1);
    expect(phones[0]?.held()?.attention).toHaveLength(1);
    await until(() => phones[2]?.held() !== undefined, "the phone on the chat list has it");
    expect(phones[2]?.held()?.activities?.map((activity) => activity.status)).toEqual(["running"]);

    phones[2]?.link.viewThread(VIEWED);
    await expectSame(phones[2] as never, before);
    // Another computer on the same runtime still gets every step.
    expect(JSON.parse((await engine.projectionJson()).json).activities).toHaveLength(CHATS * 3 + 1);
    expect(lean.received()).toBeLessThan(whole.received());
  });

  it("adds each part of a thought once when the open chat carries on while its steps are read", async () => {
    let parts = 0;
    const lean = await desktop({
      before: async (message) => {
        if (message.request?.command.type !== "thread.steps") return;
        parts += 1;
        // The chat unparks here: the runtime's answer already has this part, and so does the event before it.
        await send({ type: "thread.activity", activity: thought(VIEWED, "Two. ") });
        await send({ type: "thread.activity", activity: thought(chat(2), "Another chat.") });
      },
    });
    const phone = await lean.phone();
    const whole = await (await desktop({ whole: true })).phone();
    // It is sent nothing before its steps are read, and the two thoughts above are written on the way.
    await until(() => phone.held() !== undefined, "the phone has its projection");
    await expectSame(phone, whole);
    expect(parts).toBe(1);
    expect(stepsOf(phone.held(), VIEWED).at(-1)?.text).toBe("One. Two. ");
    await send({ type: "thread.activity", activity: thought(VIEWED, "Three.") });
    await expectSame(phone, whole);
  });

  it("holds the same when chats unpark and events arrive all through connecting", async () => {
    let busy = true;
    const writer = (async () => {
      for (let n = 0; busy; n += 1) {
        await send({ type: "thread.activity", activity: thought(n % 2 ? VIEWED : chat(3), `${n} `) });
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    })();
    const [lean, whole] = [await desktop(), await desktop({ whole: true })];
    const phones = [await lean.phone(), await lean.phone(), await lean.phone()];
    const before = await whole.phone();
    for (const phone of phones) await until(() => phone.held() !== undefined, "the phone has a projection");
    phones[1]?.link.viewThread(chat(4));
    await new Promise((resolve) => setTimeout(resolve, 100));
    busy = false;
    await writer;
    await expectSame(phones[0] as never, before);
    await expectSame(phones[2] as never, before);
    await until(() => stepsOf(phones[1]?.held(), chat(4)).length === 3, "the second chat's steps came");
    expect(stepsOf(phones[1]?.held(), VIEWED)).toEqual(stepsOf(before.held(), VIEWED));
  });

  it("catches up after the runtime drops it", async () => {
    const [lean, whole] = [await desktop(), await desktop({ whole: true })];
    const [phone, before] = [await lean.phone(), await whole.phone()];
    await expectSame(phone, before);
    for (const side of [lean, whole]) for (const socket of side.upstreams) socket.terminate();
    for (const { link } of [phone, before]) await until(() => link.getSnapshot().state.kind !== "online", "it dropped");
    await send({ type: "thread.activity", activity: thought(VIEWED, "While away.") });
    await until(() => {
      phone.link.retryNow();
      before.link.retryNow();
      return phone.link.getSnapshot().generation > 1 && before.link.getSnapshot().generation > 1;
    }, "both are back");
    await expectSame(phone, before);
  });

  it("sends a phone nothing more once it is removed while its steps are read", async () => {
    let deviceId = "";
    const lean = await desktop({
      before: async (message) => {
        if (message.request?.command.type !== "thread.steps") return;
        await lean.store.removeDevice(deviceId);
        lean.gateway.disconnect(deviceId);
      },
    });
    const { keys, paired, session } = await lean.pair();
    session.transport.close();
    deviceId = paired.deviceId;
    const target = { mode: "resume", deviceId, credential: fromBase64Url(paired.credential) } as const;
    const open = await openRemoteSession({
      url: remoteUrl("127.0.0.1", lean.port),
      serverPublicKey: (await lean.store.keyPair()).publicKey,
      clientStatic: keys,
      target,
      random,
      createSocket: (url) => new WebSocket(url) as never,
    });
    const got: string[] = [];
    open.transport.onMessage((message) => got.push((message as { type: string }).type));
    const closed = new Promise((resolve) => open.transport.onClose(resolve));
    open.transport.send({ type: "gateway.slim", threads: [VIEWED as never] });
    open.transport.send({ type: "hello", protocolVersion: 1, token: "t", environmentId: environment.environmentId });
    open.transport.send({ type: "subscribe", afterSequence: 0 });
    await closed;
    expect(got).toEqual(["hello"]);
  });

  it("asks for everything when the steps cannot be read", async () => {
    const asked: string[] = [];
    const lean = await desktop({
      before: async (message, socket) => {
        asked.push(message.request?.command.type ?? message.type);
        if (message.request?.command.type !== "thread.steps") return;
        const response = {
          commandId: message.request.commandId,
          accepted: false,
          error: { code: "internal", message: "Disk error.", retryable: true },
        };
        socket.emit("message", Buffer.from(JSON.stringify({ type: "response", response })), false);
        return false;
      },
    });
    const phone = await lean.phone();
    await expectSame(phone, await (await desktop({ whole: true })).phone());
    expect(asked.slice(-3)).toEqual(["subscribe", "thread.steps", "subscribe"]);
  });

  it("does not wait for steps that never come, and ignores them when they come late", async () => {
    let answer = () => undefined as unknown;
    const lean = await desktop({
      before: async (message, socket) => {
        if (message.request?.command.type !== "thread.steps") return;
        const { commandId } = message.request;
        const result = { sequence: 2, activities: [] };
        const late = { type: "response", response: { commandId, accepted: true, result } };
        answer = () => socket.emit("message", Buffer.from(JSON.stringify(late)), false);
        return false;
      },
    });
    const phone = await lean.phone();
    const whole = await (await desktop({ whole: true })).phone();
    await send({ type: "thread.activity", activity: thought(VIEWED, "Two.") });
    await expectSame(phone, whole);
    answer();
    await send({ type: "thread.activity", activity: thought(VIEWED, "Three.") });
    await expectSame(phone, whole);
  });

  it("is not sent the account again when chats go quiet", async () => {
    const phone = await (await desktop()).phone();
    const whole = await (await desktop({ whole: true })).phone();
    await send({ type: "thread.activity", activity: thought(VIEWED, "Two.") });
    await expectSame(phone, whole);
    const frames = phone.frames();
    await engine.parkSteps(() => [VIEWED]);
    await server.sendParkedSteps();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(phone.frames()).toBe(frames);
    await send({ type: "thread.activity", activity: thought(VIEWED, "Three.") });
    await expectSame(phone, whole);
  });

  it("gets a new projection with every chat it opened, however many", async () => {
    const lean = await desktop();
    const { session } = await lean.pair();
    const projections: RuntimeProjection[] = [];
    session.transport.onMessage((message) => {
      const wire = message as { type: string; projection: RuntimeProjection };
      if (wire.type === "projection") projections.push(wire.projection);
    });
    session.transport.send({ type: "gateway.slim", threads: [] });
    session.transport.send({ type: "hello", protocolVersion: 1, token: "t", environmentId: environment.environmentId });
    session.transport.send({ type: "subscribe", afterSequence: 0 });
    await until(() => projections.length === 1, "the first projection came");
    for (let n = 1; n < CHATS; n += 1) session.transport.send({ type: "gateway.steps", threadId: chat(n) as never });
    session.transport.send({ type: "projection.get" });
    await until(() => projections.at(-1)?.activities?.length === CHATS * 3 - 1, "every opened chat has its steps");
    session.transport.close();
  });
});
