import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MANAGED_REMOTE_LAUNCHER, type RemoteMachineConfig } from "@zli-v2/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostPlan } from "./hostSetup.js";
import { MachineStore } from "./MachineStore.js";
import { type ApprovalRequest, localMachineLabel, MachineEpochError, MachineSwitcher } from "./MachineSwitcher.js";
import { guardHandler } from "./machineIpc.js";
import type { RemoteMachine } from "./RemoteMachine.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const CURRENT: HostPlan = { state: "current" };

function hostPlan(state: "missing" | "outdated"): HostPlan {
  return {
    state,
    node: { path: "/usr/bin/node", version: "24.1.0" },
    pkg: { arch: "x64", version: "0123456789abcdef", hostJs: Buffer.from("js"), addon: Buffer.from("pty") },
  };
}

function fakeRemote(config: RemoteMachineConfig, plan: HostPlan = CURRENT) {
  let projectionListener: ((projection: unknown, change: { kind: "replace" }) => void) | undefined;
  const remote = {
    config,
    managed: config.launcher === MANAGED_REMOTE_LAUNCHER,
    planSetup: vi.fn(async () => plan),
    install: vi.fn(async () => undefined),
    viewable: vi.fn(() => true),
    connect: vi.fn(async () => undefined),
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    disconnect: vi.fn(),
    dispose: vi.fn(),
    command: vi.fn(async (request: { commandId: string }) => ({ commandId: request.commandId, accepted: true })),
    projection: vi.fn(() => undefined),
    attachTerminal: vi.fn(),
    onChange: () => () => undefined,
    subscribe: (listener: typeof projectionListener) => {
      projectionListener = listener;
      return () => undefined;
    },
    subscribeTerminal: () => () => undefined,
    summary: () => ({
      machineId: config.machineId,
      kind: "ssh" as const,
      label: config.label,
      host: config.host,
      link: "connected" as const,
      runtime: "running" as const,
    }),
    emitProjection: (projection: unknown) => projectionListener?.(projection, { kind: "replace" }),
  };
  return remote;
}

async function fixture(
  answer: boolean | ((request: ApprovalRequest) => boolean) = true,
  setup?: {
    plan?: HostPlan;
    launcher?: string;
  },
) {
  const dir = await mkdtemp(join(tmpdir(), "zli-machines-"));
  dirs.push(dir);
  const remotes: ReturnType<typeof fakeRemote>[] = [];
  const asked: ApprovalRequest[] = [];
  const sent: [string, unknown][] = [];
  const reloadWindow = vi.fn();
  const hideLocalViews = vi.fn();
  const switcher = new MachineSwitcher({
    store: new MachineStore(join(dir, "machines.json")),
    makeRemote: (config) => {
      const remote = fakeRemote(config, setup?.plan);
      remotes.push(remote);
      return remote as unknown as RemoteMachine;
    },
    confirm: async (request) => {
      asked.push(request);
      return typeof answer === "function" ? answer(request) : answer;
    },
    reloadWindow,
    hideLocalViews,
    send: (channel, payload) => sent.push([channel, payload]),
    localPlatform: "windows",
  });
  await switcher.add({ host: "devbox", ...(setup?.launcher ? { launcher: setup.launcher } : {}) });
  return { switcher, remotes, asked, sent, reloadWindow, hideLocalViews, dir };
}

const command = (type: string, extra: Record<string, unknown> = {}) => ({
  protocolVersion: 1,
  commandId: "00000000-0000-4000-8000-0000000000d1",
  command: { type, ...extra },
});

describe("MachineSwitcher", () => {
  it("lists its machines and tells when anything on one changed", async () => {
    const { switcher, remotes } = await fixture();
    expect(switcher.remotes()).toEqual([remotes[0]]);
    const changed = vi.fn();
    const stop = switcher.onMachineProjection(changed);
    remotes[0]?.emitProjection({});
    expect(changed).toHaveBeenCalledTimes(1);
    stop();
    remotes[0]?.emitProjection({});
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("starts on this computer and labels it", async () => {
    const { switcher } = await fixture();
    expect(switcher.view().activeMachineId).toBe("local");
    expect(switcher.identify(true)).toMatchObject({ machineId: "local", kind: "local", platform: "windows" });
    expect(switcher.view().machines.map((machine) => machine.label)).toEqual([localMachineLabel(), "devbox"]);
  });

  it("asks before connecting, once per run, and before every start and stop", async () => {
    const { switcher, asked, remotes } = await fixture();
    await switcher.connect("ssh:devbox");
    await switcher.connect("ssh:devbox");
    expect(asked).toHaveLength(1);
    expect(asked[0]?.detail).toContain("ssh devbox ~/.zli/bin/zli-remote connect");
    await switcher.start("ssh:devbox");
    await switcher.stop("ssh:devbox");
    expect(asked.map((request) => request.confirmLabel)).toEqual(["Connect", "Start on host", "Stop runtime"]);
    expect(asked.map((request) => request.tone)).toEqual([undefined, undefined, "caution"]);
    expect(remotes[0]?.start).toHaveBeenCalledTimes(1);
    expect(remotes[0]?.stop).toHaveBeenCalledTimes(1);
  });

  it("does nothing on the host when the person says no", async () => {
    const { switcher, remotes } = await fixture(false);
    await switcher.connect("ssh:devbox");
    await switcher.start("ssh:devbox");
    await switcher.stop("ssh:devbox");
    expect(remotes[0]?.connect).not.toHaveBeenCalled();
    expect(remotes[0]?.start).not.toHaveBeenCalled();
    expect(remotes[0]?.stop).not.toHaveBeenCalled();
  });

  it("asks before a first install, then installs, starts, and connects", async () => {
    const { switcher, asked, remotes } = await fixture(true, { plan: hostPlan("missing") });
    await switcher.connect("ssh:devbox");
    expect(asked.map((request) => request.confirmLabel)).toEqual(["Connect", "Install and start"]);
    expect(asked[1]?.detail).toContain("~/.zli/host/0123456789abcdef/zli-host.js");
    expect(asked[1]?.detail).toContain("/usr/bin/node");
    const remote = remotes[0];
    expect(remote?.install).toHaveBeenCalledTimes(1);
    expect(remote?.start).toHaveBeenCalledTimes(1);
    expect(remote?.connect).toHaveBeenCalledTimes(1);
    expect(remote?.install.mock.invocationCallOrder[0]).toBeLessThan(remote?.start.mock.invocationCallOrder[0] ?? 0);
  });

  it("installs nothing when the person declines the install", async () => {
    const { switcher, remotes } = await fixture((request) => request.confirmLabel === "Connect", {
      plan: hostPlan("missing"),
    });
    await switcher.connect("ssh:devbox");
    expect(remotes[0]?.install).not.toHaveBeenCalled();
    expect(remotes[0]?.start).not.toHaveBeenCalled();
    expect(remotes[0]?.connect).not.toHaveBeenCalled();
  });

  it("updates ZLI's own files without asking again, and leaves the running runtime alone", async () => {
    const { switcher, asked, remotes } = await fixture(true, { plan: hostPlan("outdated") });
    await switcher.connect("ssh:devbox");
    expect(asked.map((request) => request.confirmLabel)).toEqual(["Connect"]);
    expect(remotes[0]?.install).toHaveBeenCalledTimes(1);
    expect(remotes[0]?.start).not.toHaveBeenCalled();
    expect(remotes[0]?.connect).toHaveBeenCalledTimes(1);
  });

  it("never checks or installs on a host the person set up themselves", async () => {
    const { switcher, asked, remotes } = await fixture(true, { plan: hostPlan("missing"), launcher: "zli-remote" });
    await switcher.connect("ssh:devbox");
    expect(remotes[0]?.planSetup).not.toHaveBeenCalled();
    expect(remotes[0]?.install).not.toHaveBeenCalled();
    expect(asked[0]?.detail).not.toContain("sh -s");
    expect(remotes[0]?.connect).toHaveBeenCalledTimes(1);
  });

  it("switching bumps the epoch, reloads the window, and refuses a stale page", async () => {
    const { switcher, reloadWindow, hideLocalViews } = await fixture();
    expect(() => switcher.switchTo("ssh:devbox", 7)).toThrow(MachineEpochError);
    switcher.switchTo("ssh:devbox", 0);
    expect(switcher.epoch).toBe(1);
    expect(reloadWindow).toHaveBeenCalledTimes(1);
    expect(hideLocalViews).toHaveBeenCalledTimes(1);
    expect(switcher.epochIsCurrent(0)).toBe(false);
    expect(() => switcher.switchTo("local", 0)).toThrow(MachineEpochError);
    switcher.switchTo("local", 1);
    expect(switcher.activeId()).toBe("local");
    // Switching away from the host leaves its link alone.
    expect(switcher.view().machines[1]?.link).toBe("connected");
  });

  it("refuses switching to a host that was never connected", async () => {
    const { switcher, remotes } = await fixture();
    remotes[0]?.viewable.mockReturnValue(false);
    expect(() => switcher.switchTo("ssh:devbox", 0)).toThrow(/Connect to devbox/u);
  });

  it("sends a framed machine's messages on its own channel until the frame is gone or the page reloads", async () => {
    const { switcher, remotes, sent, reloadWindow } = await fixture();
    switcher.identify(true);
    expect(() => switcher.frameWatch("local")).toThrow(/already in this window/u);
    expect(switcher.frameWatch("ssh:devbox")).toMatchObject({ machineId: "ssh:devbox", kind: "ssh" });
    remotes[0]?.emitProjection({ remote: 1 });
    expect(sent).toEqual([["zli:machineframe:ssh:devbox:projection", { remote: 1 }]]);
    // This computer stays the one the window runs on.
    expect([switcher.activeId(), switcher.forwards("local"), reloadWindow.mock.calls.length]).toEqual([
      "local",
      true,
      0,
    ]);
    switcher.frameUnwatch("ssh:devbox");
    remotes[0]?.emitProjection({ remote: 2 });
    switcher.frameWatch("ssh:devbox");
    switcher.identify(true);
    remotes[0]?.emitProjection({ remote: 3 });
    expect(sent).toHaveLength(1);
  });

  it("holds a framed machine to the same rules as a shown one", async () => {
    const { switcher, remotes } = await fixture();
    expect((await switcher.frameDispatch("ssh:devbox", { nonsense: true })).accepted).toBe(false);
    expect(remotes[0]?.command).not.toHaveBeenCalled();
    await switcher.frameDispatch("ssh:devbox", command("providers.discover"));
    expect(remotes[0]?.command).toHaveBeenCalledTimes(1);
    await expect(switcher.frameDispatch("ssh:gone", command("providers.discover"))).rejects.toThrow();
  });

  it("lists a machine's chats, and sends the list again only when it changed", async () => {
    vi.useFakeTimers();
    try {
      const { switcher, remotes, sent } = await fixture();
      const chat = {
        threadId: "00000000-0000-4000-8000-0000000000a1",
        worktreeId: "t",
        provider: "codex",
        status: "idle",
        name: "Fix login",
      };
      const world = (status: string) => ({ threads: [{ ...chat, status }], messages: [], worktrees: [], projects: [] });
      remotes[0]?.projection.mockReturnValue(world("idle") as never);
      remotes[0]?.emitProjection({});
      await vi.advanceTimersByTimeAsync(2_000);
      // Nobody lists it yet.
      expect(sent).toEqual([]);
      expect(switcher.chats("ssh:devbox").chats).toMatchObject([{ title: "Fix login", status: "idle" }]);
      remotes[0]?.emitProjection({});
      await vi.advanceTimersByTimeAsync(2_000);
      expect(sent).toEqual([]);
      remotes[0]?.projection.mockReturnValue(world("working") as never);
      for (let times = 0; times < 20; times += 1) remotes[0]?.emitProjection({});
      await vi.advanceTimersByTimeAsync(2_000);
      expect(sent).toMatchObject([["zli:machineframe:chats", { chats: [{ status: "working" }] }]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("forwards a machine's messages only while it is shown and its page has loaded", async () => {
    const { switcher, remotes, sent } = await fixture();
    remotes[0]?.emitProjection({ remote: 1 });
    expect(sent).toEqual([]);
    expect(switcher.forwards("local")).toBe(true);
    switcher.switchTo("ssh:devbox", 0);
    // Between the switch and the reloaded page saying hello, nothing reaches the old page.
    remotes[0]?.emitProjection({ remote: 2 });
    expect(switcher.forwards("local")).toBe(false);
    expect(sent).toEqual([]);
    // A pop-out window reading its machine does not count as the main window's page.
    switcher.identify(false);
    expect(switcher.forwards("ssh:devbox")).toBe(false);
    switcher.identify(true);
    remotes[0]?.emitProjection({ remote: 3 });
    expect(sent).toEqual([["zli:runtime:projection", { remote: 3 }]]);
    expect(switcher.forwards("local")).toBe(false);
  });

  it("checks remote commands against the allowlist before sending them", async () => {
    const { switcher, remotes } = await fixture();
    switcher.switchTo("ssh:devbox", 0);
    await expect(switcher.dispatchRemote(command("project.register", { path: "/srv/app" }))).resolves.toMatchObject({
      accepted: true,
    });
    const refused = await switcher.dispatchRemote(command("diagnostics.bundle.failed", { message: "x" }));
    expect(refused).toMatchObject({ accepted: false, error: { code: "unavailable" } });
    expect(remotes[0]?.command).toHaveBeenCalledTimes(1);
  });

  it("supports multiple remote machines, rejects duplicates, and refuses removing the one shown", async () => {
    const { switcher } = await fixture();
    const added = await switcher.add({ host: "other" });
    expect(added.machines.some((m) => m.machineId === "ssh:other")).toBe(true);
    await expect(switcher.add({ host: "other" })).rejects.toThrow(/already added/u);
    switcher.switchTo("ssh:devbox", 0);
    await expect(switcher.remove("ssh:devbox")).rejects.toThrow(/Switch to this computer/u);
  });

  it("remembers machines across launches without anything secret", async () => {
    const { dir } = await fixture();
    const store = new MachineStore(join(dir, "machines.json"));
    expect(store.list()).toEqual([
      { machineId: "ssh:devbox", host: "devbox", label: "devbox", launcher: "~/.zli/bin/zli-remote" },
    ]);
  });
});

describe("machine IPC guard", () => {
  const main = { id: "main" };
  const popOut = { id: "pop-out" };
  const context = (remote: boolean, epoch = 0) => ({
    isMainWindow: (sender: unknown) => sender === main,
    remoteActive: () => remote,
    epochIsCurrent: (value: unknown) => value === epoch,
  });
  const handler = vi.fn(() => "ran");

  it("refuses local-only channels in the main window while a host is shown", () => {
    for (const channel of [
      "zli:browser:create",
      "zli:mobile:boot",
      "zli:open-in:open",
      "zli:capture:take",
      "zli:dialog:open-project",
      "zli:agents:reach-answer",
    ]) {
      const guarded = guardHandler(channel, handler, context(true));
      expect(() => guarded({ sender: main }, {})).toThrow(/only on this computer/u);
      expect(guarded({ sender: popOut }, {})).toBe("ran");
    }
    expect(guardHandler("zli:browser:create", handler, context(false))({ sender: main }, {})).toBe("ran");
  });

  it("drops runtime requests from a page loaded for another machine", () => {
    const guarded = guardHandler("zli:runtime:dispatch", handler, context(false, 2));
    expect(() => guarded({ sender: main }, {}, 1)).toThrow(MachineEpochError);
    expect(() => guarded({ sender: main }, {})).toThrow(MachineEpochError);
    expect(guarded({ sender: main }, {}, 2)).toBe("ran");
  });

  it("leaves other channels alone", () => {
    expect(guardHandler("zli:app:version", handler, context(true, 5))({ sender: main })).toBe("ran");
  });
});
