import { describe, expect, it } from "vitest";

import { createPreloadApi } from "./preloadApi.js";

function api(kind: "local" | "ssh") {
  const calls: { channel: string; payload: unknown }[] = [];
  const bridge = createPreloadApi(
    {
      invoke: async (channel, payload) => {
        calls.push({ channel, payload });
        return { activeMachineId: "local", epoch: 3, machines: [] };
      },
      on: () => () => undefined,
    },
    {
      machine: {
        machineId: kind === "ssh" ? "ssh:devbox" : "local",
        epoch: 3,
        kind,
        label: kind === "ssh" ? "devbox" : "This computer",
        platform: kind === "ssh" ? "posix" : "windows",
      },
    },
  ) as Record<string, unknown> & ReturnType<typeof createPreloadApi>;
  return { bridge, calls };
}

describe("preload while a remote machine is shown", () => {
  it("removes the features that act on this computer", () => {
    const { bridge } = api("ssh");
    for (const name of ["mobile", "openIn", "capture", "scratch", "mobileAccess", "agentReach"]) {
      expect(bridge[name], name).toBeUndefined();
    }
    const local = api("local").bridge;
    for (const name of ["mobile", "openIn", "capture", "agentReach"]) expect(local[name], name).toBeDefined();
    // Quitting and deleting a sandbox can be asked while a host is shown.
    expect(bridge.warnings).toBeDefined();
  });

  it("refuses browser actions instead of running them here", async () => {
    const { bridge, calls } = api("ssh");
    await expect(bridge.browser.create({})).rejects.toThrow(/browser panel cannot reach apps on this machine/u);
    await expect(bridge.browser.hide()).resolves.toBeUndefined();
    await expect(bridge.dialog.openProject()).resolves.toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("switches with the page's epoch and names the machine", async () => {
    const { bridge, calls } = api("ssh");
    expect(bridge.machine?.current()).toMatchObject({ machineId: "ssh:devbox", platform: "posix" });
    await bridge.machine?.switchTo("local");
    expect(calls).toEqual([{ channel: "zli:machine:switch", payload: { machineId: "local", epoch: 3 } }]);
  });
});

describe("a machine framed beside this computer's chats", () => {
  const BOX = "ssh:box";
  function framed() {
    const calls: { channel: string; payload: unknown }[] = [];
    const listening = new Map<string, Set<(event: unknown, value: unknown) => void>>();
    const identity = (machineId: string, kind: "local" | "ssh") => ({
      machineId: machineId as never,
      epoch: 0,
      kind,
      label: machineId,
      platform: "posix" as const,
    });
    const page = createPreloadApi(
      {
        invoke: async (channel, payload) => {
          calls.push({ channel, payload });
          if (channel.endsWith(":dispatch"))
            return { commandId: "00000000-0000-4000-8000-0000000000d1", accepted: true };
          if (channel.endsWith(":connected")) return true;
          return { activeMachineId: "local", epoch: 0, machines: [] };
        },
        on: (channel, listener) => {
          const set = listening.get(channel) ?? new Set();
          listening.set(channel, set.add(listener as never));
          return () => set.delete(listener as never);
        },
      },
      { machine: identity("local", "local"), frames: { identityOf: (machineId) => identity(machineId, "ssh") } },
    );
    const frames = page.machine?.frames;
    if (!frames) throw new Error("no frames");
    const box = frames.bridge(BOX).bridge as ReturnType<typeof createPreloadApi> & Record<string, unknown>;
    const count = () => [...listening.values()].reduce((sum, set) => sum + set.size, 0);
    return { page, frames, box, calls, count };
  }

  it("runs commands on that machine and leaves this computer's own page as it was", async () => {
    const { page, box, calls } = framed();
    const request = {
      protocolVersion: 1,
      commandId: "00000000-0000-4000-8000-0000000000d1",
      command: { type: "ping" },
    };
    await box.runtime.dispatch(request as never).catch(() => undefined);
    expect(await box.runtime.connected?.()).toBe(true);
    for (const { channel, payload } of calls) {
      expect(channel).toMatch(/^zli:machineframe:/u);
      expect(payload).toMatchObject({ machineId: BOX });
    }
    expect(box.machine?.current().machineId).toBe(BOX);
    expect(page.machine?.current().machineId).toBe("local");
  });

  it("asks a machine something for the sidebar without opening its page", async () => {
    const { frames, calls } = framed();
    const request = {
      protocolVersion: 1,
      commandId: "00000000-0000-4000-8000-0000000000d1",
      command: { type: "review.pr.status", worktreeId: "00000000-0000-4000-8000-0000000000e1" },
    };
    expect(await frames.dispatch(BOX, request)).toMatchObject({ accepted: true });
    expect(calls).toEqual([{ channel: "zli:machineframe:dispatch", payload: { machineId: BOX, request } }]);
  });

  it("has nothing that acts on this computer or its window", () => {
    const { box, page } = framed();
    for (const name of [
      "mobile",
      "openIn",
      "capture",
      "agentReach",
      "mobileAccess",
      "updates",
      "warnings",
      "security",
      "phoneRuns",
    ])
      expect(box[name], name).toBeUndefined();
    expect(box.machine?.frames).toBeUndefined();
    expect(page.machine?.frames).toBeDefined();
  });

  it("asks this computer's page to show another machine instead of reloading the window", async () => {
    const { box, calls } = framed();
    await box.machine?.switchTo("local");
    expect(calls).toEqual([{ channel: "zli:machineframe:show", payload: { machineId: "local" } }]);
  });

  it("stops listening for a page once its frame is gone", () => {
    const { frames, box, count } = framed();
    const before = count();
    box.runtime.onProjectionChange?.(() => undefined);
    box.runtime.onTerminal(() => undefined);
    expect(count()).toBeGreaterThan(before);
    frames.release(BOX);
    expect(count()).toBe(before);
  });
});
