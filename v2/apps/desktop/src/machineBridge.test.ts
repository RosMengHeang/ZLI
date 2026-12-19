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
  });

  it("refuses browser actions instead of running them here", async () => {
    const { bridge, calls } = api("ssh");
    await expect(bridge.browser.create({})).rejects.toThrow(/browser panel runs on this computer/u);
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
