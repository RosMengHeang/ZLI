/**
 * Real two-peer ZLI-to-ZLI desktop sharing integration tests:
 * - Real PeerHostManager (e.g. Mac mini) + real PeerClientManager / PeerMachine / MachineSwitcher (e.g. Windows)
 * - Real Noise-KK X25519 + ChaCha20-Poly1305 encryption
 * - Real LAN WebSocket (`/peer`) and real blind E2E RelayServer (`/relay`)
 * - One-time invite consumption, explicit host approval & rejection, project-scoped read/collaborate
 *   enforcement, trusted full control, ciphertext verification on the relay, reconnect, and live revocation.
 */
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RuntimeClient } from "@zli-v2/client-runtime";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  RuntimeProjection,
  TerminalId,
  ThreadId,
  WorktreeId,
} from "@zli-v2/contracts";
import {
  askCommit,
  fromBase64Url,
  generateKeyPair,
  PEER_ASK_ID,
  PEER_ASK_SECRET,
  type SecureChannel,
  startClientHandshake,
  toBase64Url,
} from "@zli-v2/remote-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";

import type { SecretCodec } from "../../remote/MobileAccessStore.js";
import { MachineStore } from "../MachineStore.js";
import { MachineSwitcher } from "../MachineSwitcher.js";
import { PeerClientManager, type PeerJoinState } from "./PeerClientManager.js";
import { PeerHostManager } from "./PeerHostManager.js";
import { PeerMachine } from "./PeerMachine.js";
import { PeerSecretStore } from "./PeerSecretStore.js";
import { RelayServer } from "./RelayServer.js";

const HOST_ENV = EnvironmentId.parse("00000000-0000-4000-8000-00000000c001");
const PROJ_ALPHA = ProjectId.parse("00000000-0000-4000-8000-00000000a001");
const PROJ_SECRET = ProjectId.parse("00000000-0000-4000-8000-00000000b001");
const WT_ALPHA = WorktreeId.parse("00000000-0000-4000-8000-00000000a002");
const WT_SECRET = WorktreeId.parse("00000000-0000-4000-8000-00000000b002");
const THREAD_ALPHA = ThreadId.parse("00000000-0000-4000-8000-00000000a003");
const THREAD_SECRET = ThreadId.parse("00000000-0000-4000-8000-00000000b003");
const THREAD_NEW = ThreadId.parse("00000000-0000-4000-8000-00000000a009");
const TERM_HOST = TerminalId.parse("00000000-0000-4000-8000-00000000a005");
const TERM_NEW = TerminalId.parse("00000000-0000-4000-8000-00000000a006");

const testCodec: SecretCodec = {
  seal: (bytes) => `test:${toBase64Url(bytes)}`,
  open: (sealed) => {
    if (!sealed.startsWith("test:")) throw new Error("bad secret");
    return fromBase64Url(sealed.slice(5));
  },
};

const random = (len: number) => new Uint8Array(randomBytes(len));

function hostProjection(): RuntimeProjection {
  return RuntimeProjection.parse({
    environment: {
      environmentId: HOST_ENV,
      label: "Mac mini",
      protocolVersion: 1,
      capabilities: { terminals: true, browser: true, worktrees: true },
    },
    projects: [
      {
        projectId: PROJ_ALPHA,
        name: "alpha-shared-repo",
        path: "/Users/mini/alpha-shared-repo",
      },
      {
        projectId: PROJ_SECRET,
        name: "private-payroll-repo",
        path: "/Users/mini/private-payroll-repo",
      },
    ],
    worktrees: [
      {
        worktreeId: WT_ALPHA,
        projectId: PROJ_ALPHA,
        branch: "main",
        path: "/Users/mini/alpha-shared-repo",
        kind: "checkout",
        status: "ready",
      },
      {
        worktreeId: WT_SECRET,
        projectId: PROJ_SECRET,
        branch: "main",
        path: "/Users/mini/private-payroll-repo",
        kind: "checkout",
        status: "ready",
      },
    ],
    threads: [
      {
        threadId: THREAD_ALPHA,
        worktreeId: WT_ALPHA,
        provider: "codex",
        status: "idle",
        capabilities: {},
      },
      {
        threadId: THREAD_SECRET,
        worktreeId: WT_SECRET,
        provider: "codex",
        status: "idle",
        capabilities: {},
      },
    ],
    terminals: [
      {
        terminalId: TERM_HOST,
        worktreeId: WT_ALPHA,
        title: "zsh",
        status: "running",
        lastSequence: 0,
      },
    ],
    browserTabs: [],
    devServers: [],
    attention: [],
    lastSequence: 10,
  });
}

/** Real loopback runtime WebSocket stand-in that enforces the loopback token and records every command reaching upstream. */
async function startFakeUpstream(projection: RuntimeProjection): Promise<{
  url: string;
  token: string;
  receivedCommands: Array<{ commandId: string; type: string; raw: Record<string, unknown> }>;
  stop(): Promise<void>;
}> {
  const token = "loopback-secret-runtime-token-never-shared";
  const receivedCommands: Array<{ commandId: string; type: string; raw: Record<string, unknown> }> = [];
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((resolve) => wss.once("listening", resolve));
  const address = wss.address();
  const port = typeof address === "object" && address ? address.port : 0;

  wss.on("connection", (socket) => {
    let authed = false;
    socket.on("message", (data) => {
      const msg = JSON.parse(data.toString()) as {
        type: string;
        token?: string;
        request?: { commandId: string; command: { type: string } & Record<string, unknown> };
      };
      if (!authed) {
        if (msg.type === "hello" && msg.token === token) {
          authed = true;
          socket.send(
            JSON.stringify({
              type: "hello",
              protocolVersion: 1,
              environment: projection.environment,
            }),
          );
        } else {
          socket.close(4003);
        }
        return;
      }
      if (msg.type === "subscribe" || msg.type === "projection.get") {
        socket.send(JSON.stringify({ type: "projection", projection }));
        return;
      }
      if (msg.type === "command" && msg.request) {
        receivedCommands.push({
          commandId: msg.request.commandId,
          type: msg.request.command.type,
          raw: msg.request.command,
        });
        socket.send(
          JSON.stringify({
            type: "response",
            response: {
              commandId: msg.request.commandId,
              accepted: true,
              result: { ok: true, echoedType: msg.request.command.type },
            },
          }),
        );
      }
    });
  });

  return {
    url: `ws://127.0.0.1:${port}`,
    token,
    receivedCommands,
    stop: async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for condition.");
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn().catch(() => undefined);
  }
});

async function createClientPeerStack(
  dir: string,
  peerName = "Windows Workstation",
  onJoinState: (event: PeerJoinState) => void = () => undefined,
) {
  const store = new MachineStore(join(dir, "machines.json"));
  const secrets = new PeerSecretStore(join(dir, "peer-client.json"), testCodec, random);
  let switcher!: MachineSwitcher;
  switcher = new MachineSwitcher({
    store,
    makeRemote: (config) =>
      new PeerMachine(config, {
        secrets,
        connectClient: (options) => RuntimeClient.connect(options),
        onConfigUpdated: async (next) => {
          await switcher.updatePeerConfig(next);
        },
        reconnectDelaysMs: [],
        lanTimeoutMs: 2_500,
        relayTimeoutMs: 5_000,
        random,
      }),
    onRemoved: async (removed) => {
      if (removed.peer) await secrets.removeCredential(removed.peer.peerId);
    },
    confirm: async () => true,
    reloadWindow: () => {
      switcher.identify(true);
    },
    hideLocalViews: () => undefined,
    send: () => undefined,
    localPlatform: "windows",
  });
  cleanups.push(async () => switcher.dispose());

  const clientManager = new PeerClientManager({
    secrets,
    switcher,
    peerName: () => peerName,
    peerPlatform: "windows",
    lanTimeoutMs: 2_500,
    approvalTimeoutMs: 10_000,
    random,
    onJoinState,
  });

  return { store, secrets, switcher, clientManager };
}

describe("ZLI-to-ZLI desktop peer sharing", () => {
  it("pairs two real peers over LAN with one-time invite + host approval and strictly enforces project-scoped collaborate grants", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zli-peer-lan-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const projection = hostProjection();
    const upstream = await startFakeUpstream(projection);
    cleanups.push(() => upstream.stop());

    const host = new PeerHostManager({
      settingsPath: join(dir, "peer-host.json"),
      codec: testCodec,
      upstream: async () => ({ url: upstream.url, token: upstream.token, environmentId: HOST_ENV }),
      projection: () => projection,
      hostName: () => "Mac mini",
      hostPlatform: "macos",
      hosts: () => ["127.0.0.1"],
      bindHost: "127.0.0.1",
      preferredPort: 0,
      random,
    });
    cleanups.push(() => host.stop());

    await host.setEnabled(true);
    const inviteStatus = await host.createInvite();
    const inviteCode = inviteStatus.invite?.code ?? "";
    expect(inviteCode).toBeTruthy();

    const longName = "mac-".padEnd(63, "a");
    const { switcher, clientManager } = await createClientPeerStack(dir, longName);
    const preview = clientManager.previewInvite(inviteCode);
    expect(preview.hostName).toBe("Mac mini");
    expect(preview.hostPlatform).toBe("macos");
    expect(preview.fingerprint).toBe(inviteStatus.fingerprint);
    expect(preview.expired).toBe(false);

    const joinPromise = clientManager.join({ inviteCode, label: "Studio Mac mini" });

    const pending = await waitFor(async () => (await host.status()).pending[0]);
    expect(pending.peerName).toBe(longName.slice(0, 60));
    expect(pending.peerPlatform).toBe("windows");
    expect(pending.via).toBe("lan");

    await host.approve(pending.requestId, {
      mode: "projects",
      projectIds: [PROJ_ALPHA],
      permission: "collaborate",
    });

    const { machineId } = await joinPromise;
    switcher.switchTo(machineId, switcher.epoch);

    const remoteProj = await waitFor(() => switcher.remoteProjection());
    expect(remoteProj.projects.map((p) => p.projectId)).toEqual([PROJ_ALPHA]);
    expect(remoteProj.worktrees.map((w) => w.worktreeId)).toEqual([WT_ALPHA]);
    expect(remoteProj.threads.map((t) => t.threadId)).toEqual([THREAD_ALPHA]);
    expect(remoteProj.projects.some((p) => p.projectId === PROJ_SECRET)).toBe(false);
    expect(remoteProj.terminals).toEqual([]);
    expect(remoteProj.environment.capabilities.terminals).toBe(false);

    const okResp = await switcher.dispatchRemote({
      protocolVersion: 1,
      commandId: CommandId.parse("00000000-0000-4000-8000-00000000d001"),
      command: { type: "files.list", worktreeId: WT_ALPHA },
    });
    expect(okResp.accepted).toBe(true);
    expect(upstream.receivedCommands.map((c) => c.commandId)).toEqual(["00000000-0000-4000-8000-00000000d001"]);

    const secretResp = await switcher.dispatchRemote({
      protocolVersion: 1,
      commandId: CommandId.parse("00000000-0000-4000-8000-00000000d002"),
      command: { type: "files.list", worktreeId: WT_SECRET },
    });
    expect(secretResp).toMatchObject({ accepted: false, error: { code: "unauthorized" } });

    const termResp = await switcher.dispatchRemote({
      protocolVersion: 1,
      commandId: CommandId.parse("00000000-0000-4000-8000-00000000d003"),
      command: {
        type: "terminal.create",
        terminalId: TERM_NEW,
        worktreeId: WT_ALPHA,
        cwd: "/Users/mini/alpha-shared-repo",
        shell: "/bin/zsh",
        title: "zsh",
        cols: 80,
        rows: 24,
      },
    });
    expect(termResp).toMatchObject({ accepted: false, error: { code: "unauthorized" } });

    const regResp = await switcher.dispatchRemote({
      protocolVersion: 1,
      commandId: CommandId.parse("00000000-0000-4000-8000-00000000d004"),
      command: { type: "project.register", path: "/Users/mini/private-payroll-repo" },
    });
    expect(regResp.accepted).toBe(false);

    const fullAgentResp = await switcher.dispatchRemote({
      protocolVersion: 1,
      commandId: CommandId.parse("00000000-0000-4000-8000-00000000d005"),
      command: {
        type: "thread.start",
        threadId: THREAD_NEW,
        worktreeId: WT_ALPHA,
        cwd: "/Users/mini/alpha-shared-repo",
        provider: "codex",
        permissionMode: "full-access",
      },
    });
    expect(fullAgentResp.accepted).toBe(false);

    expect(upstream.receivedCommands.map((c) => c.commandId)).toEqual(["00000000-0000-4000-8000-00000000d001"]);

    // One-time invite cannot be reused
    await expect(clientManager.join({ inviteCode })).rejects.toThrow(/expired|revoked|used/iu);
  });

  it("handles explicit host rejection cleanly without saving the machine", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zli-peer-reject-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const projection = hostProjection();
    const upstream = await startFakeUpstream(projection);
    cleanups.push(() => upstream.stop());

    const host = new PeerHostManager({
      settingsPath: join(dir, "peer-host.json"),
      codec: testCodec,
      upstream: async () => ({ url: upstream.url, token: upstream.token, environmentId: HOST_ENV }),
      projection: () => projection,
      hostName: () => "Mac mini",
      hostPlatform: "macos",
      hosts: () => ["127.0.0.1"],
      bindHost: "127.0.0.1",
      preferredPort: 0,
      random,
    });
    cleanups.push(() => host.stop());

    await host.setEnabled(true);
    const inviteCode = (await host.createInvite()).invite?.code ?? "";

    const { switcher, clientManager } = await createClientPeerStack(dir);
    const joinPromise = clientManager.join({ inviteCode });

    const pending = await waitFor(async () => (await host.status()).pending[0]);
    await host.reject(pending.requestId, "Not accepting connections right now.");

    await expect(joinPromise).rejects.toThrow("Not accepting connections right now.");
    expect(switcher.listConfigs()).toEqual([]);
    expect((await host.status()).peers).toEqual([]);
  });

  it("connects two peers over the blind E2E RelayServer without leaking plaintext, supports read-only, live grant updates, reconnect, and live revocation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zli-peer-relay-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const relay = new RelayServer({ host: "127.0.0.1", port: 0 });
    await relay.start();
    cleanups.push(() => relay.stop());

    const health = await fetch(`http://127.0.0.1:${relay.port}/health`).then(
      (res) => res.json() as Promise<{ ok: boolean }>,
    );
    expect(health.ok).toBe(true);

    const observedRelayFrames: string[] = [];
    const spyingSocket = (url: string) => {
      const ws = new WebSocket(url);
      const origSend = ws.send.bind(ws);
      ws.send = ((data: unknown, ...rest: unknown[]) => {
        if (typeof data === "string") observedRelayFrames.push(data);
        return (origSend as (...args: unknown[]) => void)(data, ...rest);
      }) as typeof ws.send;
      return ws;
    };

    const projection = hostProjection();
    const upstream = await startFakeUpstream(projection);
    cleanups.push(() => upstream.stop());

    const host = new PeerHostManager({
      settingsPath: join(dir, "peer-host.json"),
      codec: testCodec,
      upstream: async () => ({ url: upstream.url, token: upstream.token, environmentId: HOST_ENV }),
      projection: () => projection,
      hostName: () => "Mac mini",
      hostPlatform: "macos",
      hosts: () => [],
      bindHost: "127.0.0.1",
      preferredPort: 0,
      random,
      createRelaySocket: spyingSocket,
    });
    cleanups.push(() => host.stop());

    await host.setEnabled(true);
    await host.setRelayUrl(relay.url());
    await waitFor(async () => ((await host.status()).relayState === "connected" ? true : undefined));

    const inviteCode = (await host.createInvite()).invite?.code ?? "";
    const { switcher, clientManager } = await createClientPeerStack(dir);

    const joinPromise = clientManager.join({ inviteCode, label: "Mac mini via Relay" });
    const pending = await waitFor(async () => (await host.status()).pending[0]);
    expect(pending.via).toBe("relay");

    await host.approve(pending.requestId, {
      mode: "projects",
      projectIds: [PROJ_ALPHA],
      permission: "read",
    });

    const { machineId } = await joinPromise;
    switcher.switchTo(machineId, switcher.epoch);
    const proj1 = await waitFor(() => switcher.remoteProjection());
    expect(proj1.projects.map((p) => p.projectId)).toEqual([PROJ_ALPHA]);

    const readResp = await switcher.dispatchRemote({
      protocolVersion: 1,
      commandId: CommandId.parse("00000000-0000-4000-8000-00000000e101"),
      command: { type: "files.read", worktreeId: WT_ALPHA, path: "README.md" },
    });
    expect(readResp.accepted).toBe(true);

    const writeBlocked = await switcher.dispatchRemote({
      protocolVersion: 1,
      commandId: CommandId.parse("00000000-0000-4000-8000-00000000e102"),
      command: {
        type: "files.write",
        worktreeId: WT_ALPHA,
        path: "README.md",
        content: "blocked",
        expectedVersion: "v1",
      },
    });
    expect(writeBlocked).toMatchObject({ accepted: false, error: { code: "unauthorized" } });

    // Verify relay frames never exposed plaintext project names, secrets, or command payloads
    const allRelayText = observedRelayFrames.join("\n");
    expect(allRelayText).not.toContain("alpha-shared-repo");
    expect(allRelayText).not.toContain("private-payroll-repo");
    expect(allRelayText).not.toContain("loopback-secret-runtime-token");
    expect(allRelayText).not.toContain("README.md");

    // Reconnect using saved paired machine (no new invite needed)
    switcher.disconnect(machineId);
    await switcher.connect(machineId);
    const afterReconnect = switcher.view().machines.find((m) => m.machineId === machineId);
    expect(afterReconnect?.link).toBe("connected");
    expect(afterReconnect?.peer?.lastTransport).toBe("relay");

    // Live grant upgrade on host
    const peerId = (await host.status()).peers[0]?.peerId ?? "";
    await host.updateGrant(peerId, {
      mode: "projects",
      projectIds: [PROJ_ALPHA, PROJ_SECRET],
      permission: "collaborate",
    });
    const proj2 = await waitFor(() => {
      const current = switcher.remoteProjection();
      return current?.projects.length === 2 ? current : undefined;
    });
    expect(proj2.projects.map((p) => p.projectId)).toEqual([PROJ_ALPHA, PROJ_SECRET]);
    const writeAllowed = await switcher.dispatchRemote({
      protocolVersion: 1,
      commandId: CommandId.parse("00000000-0000-4000-8000-00000000e103"),
      command: {
        type: "files.write",
        worktreeId: WT_ALPHA,
        path: "README.md",
        content: "allowed",
        expectedVersion: "v1",
      },
    });
    expect(writeAllowed.accepted).toBe(true);

    // Live revocation on host
    await host.revoke(peerId);
    const revokedSummary = await waitFor(() => {
      const entry = switcher.view().machines.find((m) => m.machineId === machineId);
      return entry?.problem?.code === "revoked" ? entry : undefined;
    });
    expect(revokedSummary.link).toBe("failed");

    await expect(switcher.connect(machineId)).rejects.toThrow(/revoked/iu);
  });

  it("sends every step the new grant covers when a grant changes, also ones the desktop itself leaves out", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zli-peer-steps-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const step = (threadId: string) => ({
      activityId: `step-${threadId}`,
      threadId,
      kind: "command",
      title: "pnpm test",
      status: "completed",
    });
    const projection = {
      ...hostProjection(),
      activities: [step(THREAD_ALPHA), step(THREAD_SECRET)],
    } as unknown as RuntimeProjection;
    const desktops = {
      ...projection,
      activities: [],
      parkedThreads: [THREAD_ALPHA, THREAD_SECRET],
    } as unknown as RuntimeProjection;
    const upstream = await startFakeUpstream(projection);
    cleanups.push(() => upstream.stop());
    const host = new PeerHostManager({
      settingsPath: join(dir, "peer-host.json"),
      codec: testCodec,
      upstream: async () => ({ url: upstream.url, token: upstream.token, environmentId: HOST_ENV }),
      projection: () => desktops,
      hostName: () => "Mac mini",
      hostPlatform: "macos",
      hosts: () => ["127.0.0.1"],
      bindHost: "127.0.0.1",
      preferredPort: 0,
      random,
    });
    cleanups.push(() => host.stop());
    await host.setEnabled(true);
    const inviteCode = (await host.createInvite()).invite?.code ?? "";
    const { switcher, clientManager } = await createClientPeerStack(dir);
    const joinPromise = clientManager.join({ inviteCode });
    const pending = await waitFor(async () => (await host.status()).pending[0]);
    const grant = { mode: "projects" as const, permission: "read" as const };
    await host.approve(pending.requestId, { ...grant, projectIds: [PROJ_ALPHA] });
    const { machineId } = await joinPromise;
    switcher.switchTo(machineId, switcher.epoch);
    const stepsOf = (current: RuntimeProjection | undefined) => current?.activities?.map((entry) => entry.threadId);
    expect(stepsOf(await waitFor(() => switcher.remoteProjection()))).toEqual([THREAD_ALPHA]);

    const peerId = (await host.status()).peers[0]?.peerId ?? "";
    const covering = (count: number) =>
      waitFor(() => {
        const current = switcher.remoteProjection();
        return current?.projects.length === count ? current : undefined;
      });
    await host.updateGrant(peerId, { ...grant, projectIds: [PROJ_ALPHA, PROJ_SECRET] });
    expect(stepsOf(await covering(2))).toEqual([THREAD_ALPHA, THREAD_SECRET]);
    await host.updateGrant(peerId, { ...grant, projectIds: [PROJ_ALPHA] });
    expect(stepsOf(await covering(1))).toEqual([THREAD_ALPHA]);
  });

  it("allows terminals and full project access only when host explicitly grants trusted full control", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zli-peer-full-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));

    const projection = hostProjection();
    const upstream = await startFakeUpstream(projection);
    cleanups.push(() => upstream.stop());

    const host = new PeerHostManager({
      settingsPath: join(dir, "peer-host.json"),
      codec: testCodec,
      upstream: async () => ({ url: upstream.url, token: upstream.token, environmentId: HOST_ENV }),
      projection: () => projection,
      hostName: () => "Mac mini",
      hostPlatform: "macos",
      hosts: () => ["127.0.0.1"],
      bindHost: "127.0.0.1",
      preferredPort: 0,
      random,
    });
    cleanups.push(() => host.stop());

    await host.setEnabled(true);
    const inviteCode = (await host.createInvite()).invite?.code ?? "";
    const { switcher, clientManager } = await createClientPeerStack(dir);

    const joinPromise = clientManager.join({ inviteCode });
    const pending = await waitFor(async () => (await host.status()).pending[0]);
    await host.approve(pending.requestId, { mode: "full" });

    const { machineId } = await joinPromise;
    switcher.switchTo(machineId, switcher.epoch);

    const remoteProj = await waitFor(() => switcher.remoteProjection());
    expect(remoteProj.projects.map((p) => p.projectId)).toEqual([PROJ_ALPHA, PROJ_SECRET]);
    expect(remoteProj.terminals.map((t) => t.terminalId)).toEqual([TERM_HOST]);

    const termResp = await switcher.dispatchRemote({
      protocolVersion: 1,
      commandId: CommandId.parse("00000000-0000-4000-8000-00000000f001"),
      command: {
        type: "terminal.create",
        terminalId: TERM_NEW,
        worktreeId: WT_ALPHA,
        cwd: "/Users/mini/alpha-shared-repo",
        shell: "/bin/zsh",
        title: "zsh",
        cols: 80,
        rows: 24,
      },
    });
    expect(termResp.accepted).toBe(true);
    expect(upstream.receivedCommands.some((c) => c.commandId === "00000000-0000-4000-8000-00000000f001")).toBe(true);
  });

  /** A host that shares itself, and a computer that asks it without an invitation. */
  async function askStack() {
    const dir = await mkdtemp(join(tmpdir(), "zli-peer-ask-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const projection = hostProjection();
    const upstream = await startFakeUpstream(projection);
    cleanups.push(() => upstream.stop());
    const makeHost = async (name: string) => {
      const host = new PeerHostManager({
        settingsPath: join(dir, `${name}.json`),
        codec: testCodec,
        upstream: async () => ({ url: upstream.url, token: upstream.token, environmentId: HOST_ENV }),
        projection: () => projection,
        hostName: () => name,
        hostPlatform: "macos",
        hosts: () => ["127.0.0.1"],
        bindHost: "127.0.0.1",
        preferredPort: 0,
        nearbyPort: 49_000 + Math.floor(Math.random() * 10_000),
        random,
      });
      cleanups.push(() => host.stop());
      const { port } = await host.setEnabled(true);
      const key = (await host.ownKey()) ?? "";
      return { host, computer: { key, name, platform: "macos" as const, hosts: ["127.0.0.1"], port: port ?? 0 } };
    };
    const events: PeerJoinState[] = [];
    const client = await createClientPeerStack(dir, "Desk", (event) => events.push(event));
    const code = () => waitFor(() => events.find((event) => event.code)?.code);
    return { dir, makeHost, events, code, ...client };
  }

  it("lets a computer on the network in after both people see the same code and agree", async () => {
    const { makeHost, clientManager, code, switcher } = await askStack();
    const { host, computer } = await makeHost("Mac mini");
    const asked = clientManager.ask(computer);
    const shown = await code();
    const pending = await waitFor(async () => (await host.status()).pending[0]);
    expect(pending).toMatchObject({ peerName: "Desk", code: shown });
    expect(shown).toMatch(/^\d{6}$/u);
    await host.approve(pending.requestId, { mode: "full" });
    await new Promise((resolve) => setTimeout(resolve, 150));
    // Allowed there, and still nothing here until the person says the codes match.
    expect(switcher.listConfigs()).toEqual([]);
    clientManager.answerCode(true);
    const { machineId } = await asked;
    expect(switcher.listConfigs()[0]).toMatchObject({ machineId, label: "Mac mini" });
    expect((await host.status()).peers).toHaveLength(1);
  });

  it("saves nothing on either side when the codes differ, even after the other side allowed it", async () => {
    const { makeHost, clientManager, code, switcher } = await askStack();
    const { host, computer } = await makeHost("Mac mini");
    const asked = clientManager.ask(computer);
    const outcome = expect(asked).rejects.toThrow("cancelled");
    await code();
    const pending = await waitFor(async () => (await host.status()).pending[0]);
    await host.approve(pending.requestId, { mode: "full" });
    await new Promise((resolve) => setTimeout(resolve, 150));
    clientManager.answerCode(false);
    await outcome;
    expect(switcher.listConfigs()).toEqual([]);
    await waitFor(async () => ((await host.status()).peers.length === 0 ? true : undefined));
  });

  it("takes the request away when the person stops asking", async () => {
    const { makeHost, clientManager, code } = await askStack();
    const { host, computer } = await makeHost("Mac mini");
    const outcome = expect(clientManager.ask(computer)).rejects.toThrow("cancelled");
    await code();
    await waitFor(async () => (await host.status()).pending[0]);
    clientManager.answerCode(false);
    await outcome;
    await waitFor(async () => ((await host.status()).pending.length === 0 ? true : undefined));
  });

  it("shows different codes when someone sits in between", async () => {
    // The one in between answers as the host to one side and asks as the client on the other.
    const { dir, makeHost, clientManager, code } = await askStack();
    const real = await makeHost("Mac mini");
    const between = await makeHost("Between");
    const outcome = clientManager.ask(between.computer).catch(() => undefined);
    const events: PeerJoinState[] = [];
    const other = await createClientPeerStack(join(dir, "other"), "Desk", (event) => events.push(event));
    const forwarded = other.clientManager.ask(real.computer).catch(() => undefined);
    const shownHere = await code();
    const shownThere = (await waitFor(async () => (await real.host.status()).pending[0])).code;
    expect(shownThere).not.toBe(shownHere);
    clientManager.answerCode(false);
    other.clientManager.answerCode(false);
    await Promise.all([outcome, forwarded]);
  });

  it("refuses a nonce that is not the one promised", async () => {
    const { makeHost } = await askStack();
    const { host, computer } = await makeHost("Mac mini");
    const clientStatic = generateKeyPair(random);
    const handshake = startClientHandshake({
      serverPublicKey: fromBase64Url(computer.key),
      clientStatic,
      target: { mode: "pair", pairingId: PEER_ASK_ID, pairingSecret: PEER_ASK_SECRET },
      random,
    });
    const socket = new WebSocket(`ws://127.0.0.1:${computer.port}/peer`);
    const closed = new Promise<number>((resolve) => socket.on("close", resolve));
    let channel: SecureChannel | undefined;
    socket.on("open", () => socket.send(JSON.stringify(handshake.hello)));
    socket.on("message", (data: Buffer) => {
      if (!channel) {
        channel = handshake.finish(JSON.parse(data.toString("utf8")));
        const commit = toBase64Url(askCommit(random(32)));
        socket.send(channel.sealJson({ type: "peer.ask", peerName: "Desk", peerPlatform: "windows", commit }));
        return;
      }
      socket.send(channel.sealJson({ type: "peer.reveal", nonce: toBase64Url(random(32)) }));
    });
    expect(await closed).toBe(4000);
    expect((await host.status()).pending).toEqual([]);
  });
});
