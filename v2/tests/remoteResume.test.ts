/**
 * What a client holds after its connection dropped and came back must be what a client that just connected is
 * sent, whether the runtime carried on from the missed events or sent a projection again.
 */
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MachineStore } from "../apps/desktop/src/machines/MachineStore.js";
import { MachineSwitcher } from "../apps/desktop/src/machines/MachineSwitcher.js";
import { PeerClientManager } from "../apps/desktop/src/machines/peer/PeerClientManager.js";
import { PeerHostManager } from "../apps/desktop/src/machines/peer/PeerHostManager.js";
import { PeerMachine } from "../apps/desktop/src/machines/peer/PeerMachine.js";
import { PeerSecretStore } from "../apps/desktop/src/machines/peer/PeerSecretStore.js";
import { openSshTransport } from "../apps/desktop/src/machines/SshTransport.js";
import { fakeChild, webSocketTransport } from "../apps/desktop/src/machines/testing/fakeSsh.js";
import { Database } from "../apps/server/src/db/Database.js";
import { Engine } from "../apps/server/src/orchestration/Engine.js";
import { projectEvent } from "../apps/server/src/orchestration/projector.js";
import { openBridgeSocket } from "../apps/server/src/remote/bridgeSocket.js";
import { runBridge } from "../apps/server/src/remote/RemoteBridge.js";
import { RpcServer } from "../apps/server/src/rpc/Server.js";
import {
  ProjectionStore,
  RuntimeClient,
  type RuntimeTransport,
  ThreadSteps,
} from "../packages/client-runtime/src/index.js";
import {
  type EnvironmentDescriptor,
  EnvironmentId,
  type PeerGrant,
  type ProviderDiscovery,
  type RuntimeProjection,
  ThreadStepsResult,
} from "../packages/contracts/src/index.js";
import { fromBase64Url, toBase64Url } from "../packages/remote-protocol/src/index.js";

const ENV = "00000000-0000-4000-8000-00000000e001";
const TOKEN = "host-only-token";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const SHARED = id(1);
const PRIVATE = id(2);
/** Chats 10 and 11 are in the shared project, 20 in the private one. */
const [ASK, QUIET, SECRET] = [id(10), id(11), id(20)] as const;
const environment: EnvironmentDescriptor = {
  environmentId: EnvironmentId.parse(ENV),
  label: "Host",
  protocolVersion: 1,
  capabilities: { eventReplay: true },
};

const cleanup: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

const step = (threadId: string, n: number, detail = "ok") => ({
  activityId: `${threadId}:${n}`,
  threadId,
  kind: "command",
  title: `pnpm test ${n}`,
  detail,
  status: "completed",
});

async function host(options: { providers?: () => ProviderDiscovery[] } = {}) {
  const database = new Database({ path: ":memory:" });
  const engine = new Engine({
    database,
    environment,
    projectEvent: (projection, envelope) => {
      const next = projectEvent(projection, envelope);
      if (envelope.sequence !== 1) return next;
      const worktree = (projectId: string) => ({
        worktreeId: projectId,
        projectId,
        path: `/${projectId}`,
        branch: "main",
        kind: "checkout",
        status: "ready",
      });
      const thread = (threadId: string, worktreeId: string) => ({
        threadId,
        worktreeId,
        provider: "codex",
        status: "stopped",
        capabilities: {},
        updatedAt: "2026-01-01T00:00:00.000Z",
      });
      return {
        ...next,
        projects: [SHARED, PRIVATE].map((projectId) => ({ projectId, path: `/${projectId}`, name: projectId })),
        worktrees: [worktree(SHARED), worktree(PRIVATE)],
        threads: [thread(ASK, SHARED), thread(QUIET, SHARED), thread(SECRET, PRIVATE)],
        activities: [step(ASK, 1), step(QUIET, 1), step(QUIET, 2), step(SECRET, 1)],
      } as never;
    },
  });
  const listeners = new Set<() => void>();
  const server = new RpcServer({
    engine,
    environment,
    token: TOKEN,
    ...(options.providers ? { discoverProviders: async () => options.providers?.() ?? [] } : {}),
    onProvidersChanged: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  await server.start();
  cleanup.push(async () => {
    await server.stop();
    database.close();
  });
  const run = (command: Record<string, unknown>) =>
    engine.dispatchPromise({ protocolVersion: 1, commandId: crypto.randomUUID(), command } as never);
  await run({ type: "project.register", path: "/seed" });
  let count = 0;
  const say = (threadId: string, text = "hello") =>
    run({
      type: "thread.message",
      message: { messageId: `m${++count}`, threadId, role: "assistant", turnId: "t1", text },
    });
  const act = (threadId: string, n: number, detail?: string) =>
    run({ type: "thread.activity", activity: step(threadId, n, detail) });
  return {
    database,
    engine,
    server,
    run,
    say,
    act,
    providersChanged() {
      for (const listener of listeners) listener();
    },
  };
}

/** A client over a link that can be cut and held down, with every message that crossed it. */
async function client(url: () => string, options: { parkedSteps?: boolean; change?: (message: any) => unknown } = {}) {
  const received: any[] = [];
  let live: RuntimeTransport | undefined;
  let up = true;
  let closes: (() => void)[] = [];
  const runtime = await RuntimeClient.connect({
    token: TOKEN,
    environmentId: ENV,
    parkedSteps: options.parkedSteps ?? true,
    sleep: () => new Promise((resolve) => setTimeout(resolve, 5)),
    connectTransport: async () => {
      if (!up) throw new Error("down");
      const transport = await webSocketTransport(url());
      live = transport;
      closes = [];
      let cut = false;
      closes.push(() => {
        cut = true;
      });
      return {
        send: (message) => transport.send(message),
        close: () => transport.close(),
        onClose: (listener) => transport.onClose(listener),
        onMessage: (listener) =>
          transport.onMessage((message) => {
            if (cut) return;
            const next = options.change ? options.change(message) : message;
            if (next === undefined) return;
            received.push(next);
            listener(next);
          }),
      };
    },
  });
  cleanup.push(() => runtime.close());
  await until(() => runtime.projection() !== undefined);
  return {
    runtime,
    received,
    types: () => received.map((message) => message.type),
    async drop() {
      up = false;
      received.length = 0;
      for (const close of closes) close();
      live?.close();
      await until(() => !runtime.connected());
    },
    restore() {
      up = true;
    },
  };
}

async function until(ready: () => unknown, what = "the condition") {
  for (let attempt = 0; attempt < 800; attempt += 1) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** The projection as it crosses to a page, apart from the steps, which `sameAsNew` compares chat by chat. */
function comparable(projection: RuntimeProjection | undefined) {
  const { activities: _steps, parkedThreads: _parked, ...rest } = projection ?? {};
  return JSON.parse(JSON.stringify(rest));
}

/** Compares what a client holds with what one that just connected is sent, and its steps with the runtime's own. */
async function sameAsNew(window: RuntimeClient, h: Pick<Host, "engine" | "server">) {
  const fresh = await client(() => h.server.url());
  const projection = window.projection();
  expect(comparable(projection)).toEqual(comparable(fresh.runtime.projection()));
  const parked = new Set<string>(projection?.parkedThreads);
  // A chat with only some of its steps here has to be named, so whoever shows it reads the rest.
  for (const { threadId } of projection?.threads ?? [])
    if (!parked.has(threadId))
      expect((projection?.activities ?? []).filter((entry) => entry.threadId === threadId)).toEqual(
        (await h.engine.threadSteps([threadId])).activities,
      );
}

async function caughtUp(runtime: RuntimeClient, engine: Engine) {
  const { lastSequence } = await engine.projection();
  await until(() => runtime.connected() && (runtime.projection()?.lastSequence ?? 0) >= lastSequence, "the client");
}

describe("carrying on after a dropped connection", () => {
  it("gets only the missed events, and ends where a new client starts", async () => {
    const { engine, server, run, say, act } = await host();
    const stayed = await client(() => server.url());
    const window = await client(() => server.url());
    await window.drop();
    await say(ASK, "one ");
    await act(ASK, 1, "changed while away");
    await act(ASK, 2);
    await run({ type: "thread.rename", threadId: ASK, name: "renamed" });
    await run({ type: "thread.status", threadId: ASK, status: "working", turnId: id(77) });
    await run({ type: "thread.title", threadId: ASK, title: "A title" });
    await run({
      type: "thread.request",
      request: { requestId: "r1", threadId: ASK, kind: "approval", payload: {} },
    });
    await run({ type: "project.register", path: "/third" });
    await say(QUIET, "two");
    window.restore();
    await caughtUp(window.runtime, engine);
    expect(window.types()).toEqual(["hello", ...Array(9).fill("event"), "resumed"]);
    await sameAsNew(window.runtime, { engine, server });
    await caughtUp(stayed.runtime, engine);
    expect(window.runtime.projection()).toEqual(stayed.runtime.projection());
  });

  it("sends nothing but the answer when nothing was missed", async () => {
    const { server, say, engine } = await host();
    const window = await client(() => server.url());
    await window.drop();
    window.restore();
    await until(() => window.types().includes("resumed"));
    await say(ASK);
    await caughtUp(window.runtime, engine);
    expect(window.types()).toEqual(["hello", "resumed", "event"]);
  });

  it("neither skips, repeats, nor reorders an event while agents keep working through many drops", async () => {
    const { engine, server, say, act } = await host();
    const window = await client(() => server.url());
    const applied: number[] = [];
    window.runtime.subscribe((projection) => applied.push(projection.lastSequence));
    let working = true;
    const work = (async () => {
      for (let n = 10; working; n += 1) {
        await Promise.all([say(ASK, `${n} `), act(ASK, n % 7, String(n)), say(QUIET, `${n} `)]);
        await new Promise((resolve) => setImmediate(resolve));
      }
    })();
    const crossed: any[] = [];
    for (let round = 0; round < 15; round += 1) {
      await window.drop();
      await new Promise((resolve) => setTimeout(resolve, round % 5));
      window.restore();
      await until(() => window.types().includes("event"));
      crossed.push(...window.received);
    }
    working = false;
    await work;
    await caughtUp(window.runtime, engine);
    expect(crossed.filter((message) => message.type === "projection")).toEqual([]);
    expect(applied).toEqual(Array.from({ length: applied.length }, (_, n) => (applied[0] ?? 0) + n));
    await sameAsNew(window.runtime, { engine, server });
  });

  it("carries on from where a drop in the middle of the replay left it", async () => {
    const { engine, server, say } = await host();
    let limit = Number.POSITIVE_INFINITY;
    const window = await client(() => server.url(), {
      // The cut: nothing after the last event let through arrives.
      change: (message) => {
        if (limit === 0) return undefined;
        if (message.type === "event") limit -= 1;
        return message;
      },
    });
    await window.drop();
    for (let n = 0; n < 60; n += 1) await say(ASK, `${n} `);
    limit = 25;
    window.restore();
    await until(() => limit === 0);
    await window.drop();
    limit = Number.POSITIVE_INFINITY;
    window.restore();
    await caughtUp(window.runtime, engine);
    expect(window.types()).toEqual(["hello", ...Array(35).fill("event"), "resumed"]);
    await sameAsNew(window.runtime, { engine, server });
  });

  it.each([
    ["events were trimmed", (h: Host) => h.database.execute("DELETE FROM events WHERE sequence = 3", [])],
    [
      "the missed events are larger than a projection",
      async (h: Host) => {
        for (let n = 0; n < 560; n += 1) await h.act(ASK, 1, "x".repeat(4_000));
      },
    ],
    [
      "a stored event cannot be read",
      (h: Host) => h.database.execute("UPDATE events SET event_json = '{}' WHERE sequence = 3", []),
    ],
  ])("gets a projection when %s", async (_why, change) => {
    const h = await host();
    const window = await client(() => h.server.url());
    await window.drop();
    for (let n = 0; n < 5; n += 1) await h.say(ASK);
    await change(h);
    window.restore();
    await caughtUp(window.runtime, h.engine);
    expect(window.types()).not.toContain("resumed");
    expect(window.types()).toContain("projection");
    await h.say(ASK);
    await caughtUp(window.runtime, h.engine);
  });

  it("gets a projection from another run of the runtime, even one whose events follow on from its own", async () => {
    const first = await host();
    let url = first.server.url();
    const window = await client(() => url);
    for (let n = 0; n < 3; n += 1) await first.say(ASK, "from the first database");
    await caughtUp(window.runtime, first.engine);
    // A backup put back, or a reset: the same environment id, other events under the same numbers.
    for (const events of [1, 9]) {
      const other = await host();
      for (let n = 0; n < events; n += 1) await other.say(ASK, "from another database");
      await window.drop();
      url = other.server.url();
      window.restore();
      await until(() => window.types().includes("projection"));
      expect(window.types()).not.toContain("resumed");
      await sameAsNew(window.runtime, other);
    }
  });

  it("refuses a number the runtime has not reached", async () => {
    const { server } = await host();
    const transport = await webSocketTransport(server.url());
    const received: any[] = [];
    transport.onMessage((message) => received.push(message));
    transport.send({ type: "hello", protocolVersion: 1, token: TOKEN, environmentId: ENV });
    transport.send({ type: "subscribe", afterSequence: 999, resume: true });
    await until(() => received.length >= 2);
    expect(received.map((message) => message.type)).toEqual(["hello", "projection"]);
    transport.close();
  });

  it("learns of agents installed while it was away", async () => {
    const agent = (version: string): ProviderDiscovery => ({
      provider: "codex",
      displayName: "Codex",
      status: "found",
      path: "/bin/codex",
      version,
    });
    const version = () => (window.runtime.projection()?.providers?.[0] as { version?: string } | undefined)?.version;
    let providers = [agent("1.0.0")];
    const { server, providersChanged } = await host({ providers: () => providers });
    const window = await client(() => server.url());
    expect(version()).toBe("1.0.0");
    await window.drop();
    providers = [agent("2.0.0")];
    providersChanged();
    await new Promise((resolve) => setTimeout(resolve, 20));
    window.restore();
    await until(() => version() === "2.0.0");
    expect(window.types()).toEqual(["hello", "resumed"]);
  });

  it("works with a runtime, and for a client, that knows nothing of resuming", async () => {
    const { engine, server, say } = await host();
    const older = await client(() => server.url(), {
      change: (message) => {
        const { stream: _unknown, ...hello } = message;
        return message.type === "hello" ? hello : message;
      },
    });
    await older.drop();
    await say(ASK);
    older.restore();
    await caughtUp(older.runtime, engine);
    expect(older.types()).toContain("projection");
    expect(older.types()).not.toContain("resumed");
  });

  it("shows a chat's steps in full after it was parked, and took a step, while the client was away", async () => {
    const { engine, server, act } = await host();
    for (const parkFirst of [true, false]) {
      const window = await client(() => server.url());
      // The page: folds what the desktop forwards, and reads quiet chats' steps while it shows them.
      const store = new ProjectionStore();
      const steps = new ThreadSteps(store, async (threadId) => {
        const answer = await window.runtime.command({
          protocolVersion: 1,
          commandId: crypto.randomUUID(),
          command: { type: "thread.steps", threadIds: [threadId] },
        });
        return answer.accepted ? ThreadStepsResult.parse(answer.result) : undefined;
      });
      window.runtime.subscribe((projection, change) => {
        if (change.kind === "event") store.applyValidated(change.envelope);
        else steps.replace(projection);
      });
      steps.replace(window.runtime.projection() as RuntimeProjection);
      const release = steps.hold([QUIET]);
      const shown = () => (store.current()?.activities ?? []).filter((entry) => entry.threadId === QUIET);
      await until(() => shown().length >= 2);
      await window.drop();
      if (parkFirst) await engine.parkSteps(() => [QUIET]);
      await act(QUIET, 2, "changed while away");
      await act(QUIET, parkFirst ? 3 : 4);
      if (!parkFirst) await engine.parkSteps(() => [QUIET]);
      window.restore();
      await caughtUp(window.runtime, engine);
      expect(window.types()).not.toContain("projection");
      const all = (await engine.threadSteps([QUIET])).activities;
      await until(() => JSON.stringify(shown()) === JSON.stringify(all), "every step");
      release();
      steps.stop();
    }
  });
});

type Host = Awaited<ReturnType<typeof host>>;

describe("over ssh", () => {
  it.each([true, false])(
    "leaves quiet chats' steps out only when the host's launcher lets them be read (%s)",
    async (current) => {
      const { server } = await host();
      const sent: any[] = [];
      const runtime = await RuntimeClient.connect({
        token: "placeholder",
        environmentId: ENV,
        connectTransport: async () => {
          const child = fakeChild();
          child.input.setEncoding("utf8");
          child.input.on("data", (line: string) =>
            sent.push(
              ...line
                .trim()
                .split("\n")
                .map((text) => JSON.parse(text)),
            ),
          );
          void runBridge({
            state: { pid: 1, url: server.url(), token: TOKEN, environmentId: ENV, startedAt: "" },
            io: {
              onInput: (listener) => child.input.on("data", listener),
              onInputEnd: (listener) => child.input.once("end", listener),
              write: (line) => child.output.write(current ? line : line.replace(',"steps":true', "")),
            },
            openSocket: openBridgeSocket,
          }).then((code) => child.exit(code));
          return (await openSshTransport({ spawn: () => child, onEnd: () => undefined })).transport;
        },
      });
      cleanup.push(() => runtime.close());
      await until(() => runtime.projection());
      expect(sent.find((message) => message.type === "subscribe").parkedSteps).toBe(current ? true : undefined);
      expect(runtime.projection()?.parkedThreads).toEqual(current ? [ASK, QUIET, SECRET] : undefined);
      expect(runtime.projection()?.activities).toHaveLength(current ? 0 : 4);
      if (!current) return;
      const answer = await runtime.command({
        protocolVersion: 1,
        commandId: crypto.randomUUID(),
        command: { type: "thread.steps", threadIds: [QUIET] },
      });
      expect(answer).toMatchObject({
        accepted: true,
        result: { activities: [{ threadId: QUIET }, { threadId: QUIET }] },
      });
    },
  );
});

describe("a paired computer", () => {
  async function paired(grant: PeerGrant) {
    const h = await host();
    const dir = await mkdtemp(join(tmpdir(), "zli-resume-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
    const codec = { seal: (bytes: Uint8Array) => toBase64Url(bytes), open: (text: string) => fromBase64Url(text) };
    const random = (length: number) => new Uint8Array(randomBytes(length));
    const desktop = await client(() => h.server.url());
    const manager = new PeerHostManager({
      settingsPath: join(dir, "host.json"),
      codec,
      upstream: async () => ({ url: h.server.url(), token: TOKEN, environmentId: ENV }),
      projection: () => desktop.runtime.projection(),
      hostName: () => "Host",
      hostPlatform: "macos",
      hosts: () => ["127.0.0.1"],
      bindHost: "127.0.0.1",
      preferredPort: 0,
      random,
    });
    cleanup.push(() => manager.stop());
    await manager.setEnabled(true);
    const received: any[] = [];
    let live: RuntimeTransport | undefined;
    let up = true;
    const secrets = new PeerSecretStore(join(dir, "client.json"), codec, random);
    let switcher!: MachineSwitcher;
    switcher = new MachineSwitcher({
      store: new MachineStore(join(dir, "machines.json")),
      makeRemote: (config) =>
        new PeerMachine(config, {
          secrets,
          random,
          reconnectDelaysMs: Array(400).fill(10),
          onConfigUpdated: async (next) => void (await switcher.updatePeerConfig(next)),
          connectClient: (options) =>
            RuntimeClient.connect({
              ...options,
              connectTransport: async () => {
                if (!up) throw new Error("down");
                const transport = await options.connectTransport();
                live = transport;
                transport.onMessage((message) => received.push(message));
                return transport;
              },
            }),
        }),
      confirm: async () => true,
      reloadWindow: () => switcher.identify(true),
      hideLocalViews: () => undefined,
      send: () => undefined,
      localPlatform: "windows",
    });
    cleanup.push(() => switcher.dispose());
    const joining = new PeerClientManager({
      secrets,
      switcher,
      peerName: () => "Peer",
      peerPlatform: "windows",
      random,
    }).join({
      inviteCode: (await manager.createInvite()).invite?.code ?? "",
    });
    let requestId: string | undefined;
    for (; !requestId; await new Promise((resolve) => setTimeout(resolve, 5)))
      requestId = (await manager.status()).pending[0]?.requestId;
    await manager.approve(requestId, grant);
    const { machineId } = await joining;
    switcher.switchTo(machineId, switcher.epoch);
    await until(() => switcher.remoteProjection());
    return {
      ...h,
      manager,
      desktop,
      received,
      peerId: (await manager.status()).peers[0]?.peerId ?? "",
      types: () => received.map((message) => message.type),
      projection: () => switcher.remoteProjection(),
      steps: (threadIds: string[]) =>
        switcher.dispatchRemote({
          protocolVersion: 1,
          commandId: crypto.randomUUID(),
          command: { type: "thread.steps", threadIds },
        }),
      async drop() {
        up = false;
        received.length = 0;
        live?.close();
        await until(() => switcher.activeRemote()?.summary().link !== "connected");
      },
      restore: () => {
        up = true;
      },
      async caughtUp() {
        const { lastSequence } = await h.engine.projection();
        await until(() => (switcher.remoteProjection()?.lastSequence ?? 0) >= lastSequence, "the peer");
      },
    };
  }
  const shared = { mode: "projects", projectIds: [SHARED], permission: "read" } as PeerGrant;

  it("reads the steps of chats it may see and of no other, one by one or together", async () => {
    const peer = await paired(shared);
    expect(peer.projection()?.parkedThreads).toEqual([ASK, QUIET]);
    expect(await peer.steps([QUIET])).toMatchObject({ accepted: true, result: { activities: [{}, {}] } });
    for (const threadIds of [[SECRET], [QUIET, SECRET], [id(999)]])
      expect(await peer.steps(threadIds)).toMatchObject({ accepted: false, error: { code: "unauthorized" } });
    expect(JSON.stringify(peer.received)).not.toContain(SECRET);
  });

  it("carries on past work it may not see, without learning what it was", async () => {
    const peer = await paired(shared);
    await peer.drop();
    await peer.say(ASK, "for everyone");
    await peer.say(SECRET, "salaries");
    await peer.act(SECRET, 5, "salaries");
    await peer.act(ASK, 5);
    await caughtUp(peer.desktop.runtime, peer.engine);
    peer.restore();
    await peer.caughtUp();
    expect(peer.types()).toEqual(["hello", "event", "event", "event", "event", "resumed"]);
    expect(JSON.stringify(peer.received)).not.toMatch(new RegExp(`salaries|${SECRET}|${PRIVATE}`, "u"));
    const before = comparable(peer.projection());
    await peer.manager.updateGrant(peer.peerId, shared);
    await until(() => peer.types().includes("projection"));
    // What a whole projection holds of the shared chats, apart from the step that arrived as an event.
    expect(before.threads).toEqual(comparable(peer.projection()).threads);
    expect(before.messages).toEqual(comparable(peer.projection()).messages);
  });

  it.each([true, false])(
    "reads a projection again when a hidden event could change what it sees (away: %s)",
    async (away) => {
      const peer = await paired(shared);
      if (away) await peer.drop();
      peer.received.length = 0;
      await peer.run({ type: "project.register", path: "/new-and-private" });
      if (away) peer.restore();
      else await peer.say(ASK);
      await peer.caughtUp();
      expect(peer.types()).toContain("projection");
      expect(peer.projection()?.projects.map((project) => project.projectId)).toEqual([SHARED]);
    },
  );

  it("gets a projection when its access changed while it was away", async () => {
    const peer = await paired(shared);
    await peer.drop();
    await peer.manager.updateGrant(peer.peerId, { ...shared, projectIds: [SHARED, PRIVATE] } as PeerGrant);
    peer.restore();
    await until(() => peer.types().includes("projection"));
    expect(peer.types()).not.toContain("resumed");
    expect(peer.projection()?.projects).toHaveLength(2);
    await peer.drop();
    await peer.manager.updateGrant(peer.peerId, shared);
    await peer.say(SECRET);
    peer.restore();
    await until(() => peer.types().includes("projection"));
    expect(peer.projection()?.threads.map((thread) => thread.threadId)).toEqual([ASK, QUIET]);
    expect(await peer.steps([SECRET])).toMatchObject({ accepted: false });
  });
});
