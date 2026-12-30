/**
 * The machine switcher end to end, with disposable fixtures only: two real runtime servers on loopback stand in
 * for this computer and the remote host, the host's real bridge relays between them, and a scripted stand-in
 * for OpenSSH replaces the network. No SSH keys, hosts, or accounts are used.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MachineStore } from "../apps/desktop/src/machines/MachineStore.js";
import { MachineEpochError, MachineSwitcher } from "../apps/desktop/src/machines/MachineSwitcher.js";
import { guardHandler } from "../apps/desktop/src/machines/machineIpc.js";
import { RemoteMachine } from "../apps/desktop/src/machines/RemoteMachine.js";
import {
  fakeSpawner,
  remoteScript,
  remoteVerb,
  type SpawnCall,
  webSocketTransport,
} from "../apps/desktop/src/machines/testing/fakeSsh.js";
import { Database } from "../apps/server/src/db/Database.js";
import { Engine } from "../apps/server/src/orchestration/Engine.js";
import { openBridgeSocket } from "../apps/server/src/remote/bridgeSocket.js";
import { runBridge } from "../apps/server/src/remote/RemoteBridge.js";
import { RpcServer } from "../apps/server/src/rpc/Server.js";
import { RuntimeClient } from "../packages/client-runtime/src/index.js";
import {
  CommandId,
  type EnvironmentDescriptor,
  EnvironmentId,
  type RuntimeProjection,
} from "../packages/contracts/src/index.js";

const LOCAL_ENV = "00000000-0000-4000-8000-00000000a001";
const HOST_ENV = "00000000-0000-4000-8000-00000000b001";
const HOST_TOKEN = "host-only-token";

type Runtime = { database: Database; server: RpcServer; environment: EnvironmentDescriptor };
const cleanup: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

function environment(id: string, label: string): EnvironmentDescriptor {
  return { environmentId: EnvironmentId.parse(id), label, protocolVersion: 1, capabilities: { eventReplay: true } };
}

async function startServer(database: Database, env: EnvironmentDescriptor, token: string): Promise<RpcServer> {
  const engine = new Engine({ database, environment: env });
  const server = new RpcServer({ engine, environment: env, token });
  await server.start();
  return server;
}

async function runtime(id: string, label: string, token: string): Promise<Runtime> {
  const database = new Database({ path: ":memory:" });
  const env = environment(id, label);
  const server = await startServer(database, env, token);
  const result = { database, server, environment: env };
  cleanup.push(async () => {
    await result.server.stop();
    database.close();
  });
  return result;
}

/**
 * The host: answers the launcher's `status`, and runs the real bridge for `connect` against the host runtime.
 * `drop()` cuts the network under a live link; `running` mirrors whether the host's runtime is up.
 */
function fakeHost(host: { runtime: Runtime; running: boolean; installed?: string }) {
  const links: SpawnCall[] = [];
  const launcherStatus = () =>
    JSON.stringify(
      host.running
        ? { zliRemote: 1, state: "running", environmentId: HOST_ENV, startedAt: "2026-12-08T00:00:00Z" }
        : { zliRemote: 1, state: "stopped" },
    );
  const fake = fakeSpawner((call) => {
    const verb = remoteVerb(call);
    if (verb === "-s") {
      // ZLI's setup shell: a Linux x64 host with Node.js 24 that records what ZLI installed.
      void remoteScript(call).then((script) => {
        if (script.includes("zli-probe-v1")) {
          const lines = ["zli-probe-v1", "os Linux", "machine x86_64", "node 24.1.0 /usr/bin/node"];
          if (host.installed) lines.push(`installed ${host.installed}`, `runtime ${launcherStatus()}`);
          call.child.output.write(`${[...lines, "zli-probe-end"].join("\n")}\n`);
        } else {
          host.installed = /version='([0-9a-f]{16})'/u.exec(script)?.[1];
          call.child.output.write(`zli-install-ok ${host.installed}\n`);
        }
        call.child.exit(0);
      });
      return;
    }
    if (verb === "start") {
      host.running = true;
      call.child.output.write(
        `${JSON.stringify({ zliRemote: 1, state: "running", environmentId: HOST_ENV, startedAt: "2026-12-08T00:00:00Z" })}\n`,
      );
      call.child.exit(0);
      return;
    }
    if (verb === "status") {
      call.child.output.write(`Welcome to the lab host\n${launcherStatus()}\n`);
      call.child.exit(0);
      return;
    }
    if (verb !== "connect") throw new Error(`Unexpected remote command ${verb}`);
    links.push(call);
    call.child.input.setEncoding("utf8");
    void runBridge({
      state: host.running
        ? {
            pid: 1,
            url: host.runtime.server.url(),
            token: HOST_TOKEN,
            environmentId: HOST_ENV,
            startedAt: "2026-12-08T00:00:00Z",
          }
        : undefined,
      io: {
        onInput: (listener) => call.child.input.on("data", listener),
        onInputEnd: (listener) => call.child.input.once("end", listener),
        write: (line) => call.child.output.write(line),
      },
      openSocket: openBridgeSocket,
    }).then((code) => call.child.exit(code));
  });
  return {
    ...fake,
    links,
    /** The network dies: ssh exits 255 while the host's runtime keeps running. */
    drop() {
      const link = links.at(-1);
      if (!link) throw new Error("No link to drop.");
      link.child.errors.write("Connection reset by peer\n");
      link.child.exit(255);
    },
  };
}

async function waitFor<T>(read: () => T | undefined | false, what: string): Promise<T> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const value = read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

function command(type: string, extra: Record<string, unknown> = {}) {
  return { protocolVersion: 1 as const, commandId: CommandId.parse(crypto.randomUUID()), command: { type, ...extra } };
}

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "zli-remote-machine-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const local = await runtime(LOCAL_ENV, "ZLI local environment", "local-token");
  const remote = await runtime(HOST_ENV, "ZLI on devbox", HOST_TOKEN);
  const hostState: { runtime: Runtime; running: boolean; installed?: string } = { runtime: remote, running: true };
  // The desktop build's host folder: the host file and its x64 terminal add-on.
  const hostDir = join(dir, "host");
  await mkdir(join(hostDir, "linux-x64"), { recursive: true });
  await writeFile(join(hostDir, "zli-host.js"), "// zli-host.js");
  await writeFile(join(hostDir, "linux-x64", "pty.node"), "pty");
  const host = fakeHost(hostState);
  const localClient = await RuntimeClient.connect({
    token: "local-token",
    environmentId: LOCAL_ENV,
    connectTransport: () => webSocketTransport(local.server.url()),
  });
  cleanup.push(() => localClient.close());
  const sent: { channel: string; payload: unknown; from: string }[] = [];
  const reloads: number[] = [];
  let switcher: MachineSwitcher;
  // As main.ts does: this computer's messages reach the window only while it is shown.
  localClient.subscribe((projection) => {
    if (switcher.forwards("local"))
      sent.push({ channel: "zli:runtime:projection", payload: projection, from: "local" });
  });
  switcher = new MachineSwitcher({
    store: new MachineStore(join(dir, "machines.json")),
    makeRemote: (config) =>
      new RemoteMachine(config, {
        spawner: host.spawner,
        env: { PATH: "/usr/bin", OPENAI_API_KEY: "sk-local-secret" },
        knownHosts: 'UserKnownHostsFile="/fixture/known_hosts"',
        connectClient: (options) => RuntimeClient.connect(options),
        reconnectDelaysMs: [],
        hostDir,
      }),
    confirm: async () => true,
    reloadWindow: () => reloads.push(switcher.epoch),
    hideLocalViews: () => undefined,
    send: (channel, payload) => sent.push({ channel, payload, from: "remote" }),
    localPlatform: "windows",
  });
  cleanup.push(() => switcher.dispose());
  // The renderer's dispatch path in main.ts, behind the same guard.
  const dispatch = guardHandler(
    "zli:runtime:dispatch",
    (_event, request) => (switcher.isRemoteActive() ? switcher.dispatchRemote(request) : localClient.command(request)),
    {
      isMainWindow: () => true,
      remoteActive: () => switcher.isRemoteActive(),
      epochIsCurrent: (epoch) => switcher.epochIsCurrent(epoch),
    },
  );
  return { local, remote, hostState, host, localClient, switcher, sent, reloads, dispatch, dir };
}

const hostMachine = (switcher: MachineSwitcher) => switcher.view().machines.find((machine) => machine.kind === "ssh");
const projectPaths = (projection: RuntimeProjection | undefined) =>
  projection?.projects.map((project) => project.path) ?? [];

describe("remote machine over a stand-in for ssh", () => {
  it("connects, opens a repository on the host, switches back and forth, and reconnects to the same history", async () => {
    const { switcher, host, localClient, dispatch, sent, reloads, dir } = await setup();
    await switcher.add({ host: "devbox", label: "Devbox", launcher: "zli-remote" });
    await switcher.connect("ssh:devbox");
    expect(hostMachine(switcher)).toMatchObject({ link: "connected", runtime: "running", label: "Devbox" });

    // Nothing secret from this computer's environment reaches ssh, and only the launcher verbs ran.
    for (const call of host.calls) {
      expect(call.env.OPENAI_API_KEY).toBeUndefined();
      expect(call.args).toContain("ForwardAgent=no");
    }

    // The same folder path on both machines gives the same project id, so only the epoch keeps them apart.
    const repo = join(dir, "repo");
    await expect(dispatch({ sender: "main" }, command("project.register", { path: repo }), 0)).resolves.toMatchObject({
      accepted: true,
    });
    await waitFor(() => projectPaths(localClient.projection()).includes(repo), "local project");

    switcher.switchTo("ssh:devbox", 0);
    expect(reloads).toEqual([1]);
    // A request the old page made after the switch is dropped, not sent to the host.
    await expect(
      Promise.resolve().then(() => dispatch({ sender: "main" }, command("project.archive", { projectId: "x" }), 0)),
    ).rejects.toThrow(MachineEpochError);
    switcher.identify(true);

    await expect(dispatch({ sender: "main" }, command("project.register", { path: repo }), 1)).resolves.toMatchObject({
      accepted: true,
    });
    const remoteProjects = await waitFor(
      () => projectPaths(switcher.remoteProjection()).includes(repo) && switcher.remoteProjection(),
      "remote project",
    );
    expect(remoteProjects.environment.environmentId).toBe(HOST_ENV);
    // The host refuses features that would act on this computer or move its secrets.
    await expect(
      dispatch({ sender: "main" }, command("accounts.signInCancel", { signInId: "x" }), 1),
    ).resolves.toMatchObject({ accepted: false });
    await expect(
      dispatch(
        { sender: "main" },
        command("thread.send", {
          threadId: "00000000-0000-4000-8000-0000000000f1",
          text: "look",
          attachments: [{ name: "a.png", mimeType: "image/png", dataBase64: "AAAA" }],
        }),
        1,
      ),
    ).resolves.toMatchObject({ accepted: false, error: { code: "unavailable" } });

    // Back on this computer: the host link and its runtime stay as they were.
    sent.length = 0;
    switcher.switchTo("local", 1);
    switcher.identify(true);
    expect(hostMachine(switcher)).toMatchObject({ link: "connected", runtime: "running" });
    await dispatch(
      { sender: "main" },
      command("project.rename", {
        projectId: localClient.projection()?.projects[0]?.projectId,
        name: "Local copy",
      }),
      2,
    );
    await waitFor(() => sent.some((message) => message.from === "local"), "local projection forwarded");
    // While this computer is shown, no message from the host reaches the window.
    expect(sent.every((message) => message.from === "local")).toBe(true);
    expect(projectPaths(localClient.projection())).toEqual([repo]);
    expect(localClient.projection()?.projects[0]?.name).toBe("Local copy");
    expect(switcher.remoteProjection()).toBeUndefined();

    // The network drops. That reads as disconnected, not stopped, and the host keeps its work.
    host.drop();
    await waitFor(() => hostMachine(switcher)?.link === "disconnected", "disconnected");
    expect(hostMachine(switcher)).toMatchObject({ runtime: "running", problem: { code: "unreachable" } });

    await switcher.connect("ssh:devbox");
    expect(hostMachine(switcher)).toMatchObject({ link: "connected", runtime: "running" });
    switcher.switchTo("ssh:devbox", 2);
    switcher.identify(true);
    const again = await waitFor(() => switcher.remoteProjection(), "remote projection after reconnect");
    expect(projectPaths(again)).toEqual([repo]);
    expect(again.projects[0]?.name).not.toBe("Local copy");
  });

  it("tells a stopped runtime apart from a dropped link and never starts one without asking", async () => {
    const { switcher, hostState, remote, host } = await setup();
    await switcher.add({ host: "devbox", launcher: "zli-remote" });
    await switcher.connect("ssh:devbox");
    // The runtime stops on the host: its socket closes, the bridge exits 4.
    hostState.running = false;
    await remote.server.stop();
    await waitFor(() => hostMachine(switcher)?.runtime === "stopped", "stopped");
    expect(hostMachine(switcher)).toMatchObject({ link: "disconnected", runtime: "stopped" });

    // Connecting again only checks; it does not start anything.
    const before = host.calls.length;
    await switcher.connect("ssh:devbox");
    expect(host.calls.slice(before).map(remoteVerb)).toEqual(["status"]);
    expect(hostMachine(switcher)).toMatchObject({ runtime: "stopped" });
  });

  it("installs ZLI on a new host, starts it, connects, and only checks the version afterwards", async () => {
    const { switcher, hostState, host } = await setup();
    hostState.running = false;
    await switcher.add({ host: "devbox" });
    await switcher.connect("ssh:devbox");
    expect(host.calls.map(remoteVerb)).toEqual(["-s", "-s", "start", "status", "connect"]);
    expect(hostState.installed).toMatch(/^[0-9a-f]{16}$/u);
    expect(hostMachine(switcher)).toMatchObject({ link: "connected", runtime: "running" });
    for (const call of host.calls) expect(call.args).toContain("ForwardAgent=no");

    switcher.disconnect("ssh:devbox");
    const before = host.calls.length;
    await switcher.connect("ssh:devbox");
    // The check already says whether ZLI runs there, so no second sign-in asks for it.
    expect(host.calls.slice(before).map(remoteVerb)).toEqual(["-s", "connect"]);
  });

  it("refuses to switch to a host it never reached", async () => {
    const { switcher } = await setup();
    await switcher.add({ host: "devbox" });
    expect(() => switcher.switchTo("ssh:devbox", 0)).toThrow(/Connect to devbox/u);
  });
});
