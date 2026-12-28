/**
 * Another machine's quiet chats arrive without their steps, over SSH and from a paired computer, and whoever opens
 * one reads the rest: every step, once, and only of chats it may see.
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
  type RpcResponse,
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

async function host() {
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
  const server = new RpcServer({
    engine,
    environment,
    token: TOKEN,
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
    engine,
    server,
    run,
    say,
    act,
  };
}

async function until(ready: () => unknown, what = "the condition") {
  for (let attempt = 0; attempt < 800; attempt += 1) {
    if (ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** The page: folds what the desktop forwards, and reads the steps of the chats it shows. */
function page(machine: {
  projection(): RuntimeProjection | undefined;
  subscribe(listener: Parameters<RuntimeClient["subscribe"]>[0]): unknown;
  steps(threadIds: string[]): Promise<RpcResponse>;
}) {
  const store = new ProjectionStore();
  const steps = new ThreadSteps(store, async (threadId) => {
    const answer = await machine.steps([threadId]);
    return answer.accepted ? ThreadStepsResult.parse(answer.result) : undefined;
  });
  machine.subscribe((projection, change) => {
    if (change.kind === "event") store.applyValidated(change.envelope);
    else steps.replace(projection);
  });
  steps.replace(machine.projection() as RuntimeProjection);
  cleanup.push(() => steps.stop());
  return {
    open: (threadId: string) => steps.hold([threadId]),
    /** What an opened chat shows; undefined while it is loading. */
    shown: (threadId: string) =>
      store.current()?.parkedThreads?.some((id) => id === threadId)
        ? undefined
        : store.current()?.activities?.filter((entry) => entry.threadId === threadId),
  };
}

const same = (one: unknown, other: unknown) => JSON.stringify(one) === JSON.stringify(other);

const stepsCommand = (threadIds: string[]) => ({
  protocolVersion: 1,
  commandId: crypto.randomUUID(),
  command: { type: "thread.steps", threadIds },
});

/** A desktop's connection to `h` over SSH. An older launcher does not say it answers `thread.steps`. */
async function overSsh(h: Host, launcher: "current" | "older" = "current") {
  const sent: any[] = [];
  const received: any[] = [];
  let child: ReturnType<typeof fakeChild>;
  const runtime = await RuntimeClient.connect({
    token: "placeholder",
    environmentId: ENV,
    sleep: () => new Promise((resolve) => setTimeout(resolve, 5)),
    connectTransport: async () => {
      const spawned = fakeChild();
      child = spawned;
      spawned.input.setEncoding("utf8");
      spawned.input.on("data", (lines: string) => {
        for (const line of lines.trim().split("\n")) sent.push(JSON.parse(line));
      });
      void runBridge({
        state: { pid: 1, url: h.server.url(), token: TOKEN, environmentId: ENV, startedAt: "" },
        io: {
          onInput: (listener) => spawned.input.on("data", listener),
          onInputEnd: (listener) => spawned.input.once("end", listener),
          write: (line) => spawned.output.write(launcher === "current" ? line : line.replace(',"steps":true', "")),
        },
        openSocket: openBridgeSocket,
      }).then((code) => spawned.exit(code));
      const { transport } = await openSshTransport({ spawn: () => spawned, onEnd: () => undefined });
      transport.onMessage((message) => received.push(message));
      return transport;
    },
  });
  cleanup.push(() => runtime.close());
  await until(() => runtime.projection());
  return {
    runtime,
    sent,
    received,
    projection: () => runtime.projection(),
    subscribe: runtime.subscribe.bind(runtime),
    steps: (threadIds: string[]) => runtime.command(stepsCommand(threadIds)),
    drop: () => child.exit(255),
  };
}

type Host = Awaited<ReturnType<typeof host>>;

describe("over ssh", () => {
  it("leaves quiet chats' steps out and reads them on request", async () => {
    const ssh = await overSsh(await host());
    expect(ssh.projection()).toMatchObject({ activities: [], parkedThreads: [ASK, QUIET, SECRET] });
    expect(await ssh.steps([QUIET])).toMatchObject({
      accepted: true,
      result: { activities: [{ threadId: QUIET }, { threadId: QUIET }] },
    });
  });

  it("gets every step from a host whose launcher would refuse to read them later", async () => {
    const ssh = await overSsh(await host(), "older");
    expect(ssh.sent.find((message) => message.type === "subscribe")).toEqual({ type: "subscribe", afterSequence: 0 });
    expect(ssh.projection()?.activities).toHaveLength(4);
    expect(ssh.projection()).not.toHaveProperty("parkedThreads");
  });

  it.each([true, false])(
    "shows an open chat's steps in full after a drop during which it took some and was parked (%s)",
    async (parked) => {
      const h = await host();
      const ssh = await overSsh(h);
      const window = page(ssh);
      window.open(QUIET);
      await until(() => window.shown(QUIET)?.length === 2, "the chat");
      ssh.drop();
      await h.act(QUIET, 2, "changed while away");
      await h.act(QUIET, 3);
      if (parked) await h.engine.parkSteps(() => [QUIET]);
      const all = (await h.engine.threadSteps([QUIET])).activities;
      expect(all).toHaveLength(3);
      await until(() => same(window.shown(QUIET), all), "every step");
      await h.act(QUIET, 4);
      await until(() => window.shown(QUIET)?.length === 4, "the next step");
    },
  );

  it("still opens a chat whose steps were on their way when the link dropped", async () => {
    const ssh = await overSsh(await host());
    const window = page(ssh);
    window.open(QUIET);
    ssh.drop();
    expect(window.shown(QUIET)).toBeUndefined();
    await until(() => window.shown(QUIET)?.length === 2, "every step");
  });

  it("is not sent a projection again each time a chat goes quiet, and can still read its steps", async () => {
    const h = await host();
    const ssh = await overSsh(h);
    await h.act(QUIET, 3);
    await until(() => ssh.projection()?.activities?.length === 1, "the step");
    await h.engine.parkSteps(() => [QUIET]);
    ssh.received.length = 0;
    await h.server.sendParkedSteps();
    const window = page(ssh);
    window.open(QUIET);
    await until(() => window.shown(QUIET)?.length === 3, "every step");
    await h.act(QUIET, 3, "changed");
    const all = (await h.engine.threadSteps([QUIET])).activities;
    await until(() => same(window.shown(QUIET), all), "the change");
    expect(ssh.received.map((message) => message.type)).toEqual(["response", "event"]);
  });
});

describe("a paired computer", () => {
  async function paired(grant: PeerGrant) {
    const h = await host();
    const dir = await mkdtemp(join(tmpdir(), "zli-resume-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
    const codec = { seal: (bytes: Uint8Array) => toBase64Url(bytes), open: (text: string) => fromBase64Url(text) };
    const random = (length: number) => new Uint8Array(randomBytes(length));
    const runtime = await RuntimeClient.connect({
      token: TOKEN,
      environmentId: ENV,
      parkedSteps: true,
      connectTransport: () => webSocketTransport(h.server.url()),
    });
    cleanup.push(() => runtime.close());
    await until(() => runtime.projection());
    const manager = new PeerHostManager({
      settingsPath: join(dir, "host.json"),
      codec,
      upstream: async () => ({ url: h.server.url(), token: TOKEN, environmentId: ENV }),
      projection: () => runtime.projection(),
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
      received,
      peerId: (await manager.status()).peers[0]?.peerId ?? "",
      types: () => received.map((message) => message.type),
      projection: () => switcher.remoteProjection(),
      subscribe: (listener: Parameters<RuntimeClient["subscribe"]>[0]) => switcher.activeRemote()?.subscribe(listener),
      steps: (threadIds: string[]) => switcher.dispatchRemote(stepsCommand(threadIds)),
      async drop() {
        up = false;
        received.length = 0;
        live?.close();
        await until(() => switcher.activeRemote()?.summary().link !== "connected");
      },
      restore: () => {
        up = true;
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

  it.each([shared, { mode: "full" } as PeerGrant])(
    "opens a chat right after work the grant hides, which it never hears of ($mode)",
    async (grant) => {
      const peer = await paired(grant);
      const window = page(peer);
      if (grant.mode === "full")
        await peer.run({
          type: "browser.updated",
          tab: {
            browserTabId: id(90),
            profileId: id(91),
            worktreeId: SHARED,
            url: "https://salaries.example",
            title: "",
            active: true,
            status: "idle",
          },
        });
      else await peer.say(SECRET, "salaries");
      window.open(QUIET);
      await until(() => window.shown(QUIET)?.length === 2, "every step");
      await peer.act(QUIET, 2, "changed");
      const all = (await peer.engine.threadSteps([QUIET])).activities;
      await until(() => same(window.shown(QUIET), all), "the change");
      expect(JSON.stringify(peer.received)).not.toMatch(/salaries/u);
    },
  );

  it("gets a projection when its access changed while it was away", async () => {
    const peer = await paired(shared);
    await peer.drop();
    await peer.manager.updateGrant(peer.peerId, { ...shared, projectIds: [SHARED, PRIVATE] } as PeerGrant);
    peer.restore();
    await until(() => peer.types().includes("projection"));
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
