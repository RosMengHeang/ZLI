import { emulatorPortFor, type MobileSettings, type MobileSetupStatus, metroPortFor } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import type { AndroidDriver } from "./AndroidDriver.js";
import { DeviceManager } from "./DeviceManager.js";
import { createMobileDev } from "./dev/index.js";
import { createTestDevHost } from "./dev/testHost.js";
import { FakeDriver } from "./FakeDriver.js";
import {
  createMobileControlActions,
  isMobileControlAction,
  type MobileDevExtension,
  swipeForDirection,
} from "./MobileControlActions.js";
import type { BootOptions, DriverDevice } from "./MobileDriver.js";

const pixel = {
  deviceId: "android-avd:Pixel_7",
  platform: "android",
  kind: "emulator",
  name: "Pixel 7",
  state: "online",
  serial: "emulator-5554",
} as const;
const tablet = {
  deviceId: "android-avd:Tablet",
  platform: "android",
  kind: "emulator",
  name: "Tablet",
  state: "shutdown",
} as const;

const worktrees = [
  { worktreeId: "wt-1", path: "/repo/app", status: "ready" },
  { worktreeId: "wt-2", path: "/repo/other", status: "ready" },
];

const ready = {
  host: { os: "linux", arch: "x64" },
  android: { missing: [] },
  ios: { supported: false, missing: ["Xcode"] },
} as unknown as MobileSetupStatus;

function setup(dev?: MobileDevExtension, status = ready) {
  const android = new FakeDriver("android", [pixel, tablet]);
  const ios = new FakeDriver("ios", []);
  const devices = new DeviceManager({
    android: android as unknown as AndroidDriver,
    ios,
    scrcpyServer: async () => "/zli/scrcpy-server",
  });
  const settings: MobileSettings = { agentTools: true, crashWatch: true };
  const reveals: string[] = [];
  const dispatch = createMobileControlActions({
    manager: () => devices,
    worktrees: () => worktrees,
    settings: async () => settings,
    status: async () => status,
    reveal: (event) => reveals.push(event.deviceId),
    platform: "linux",
    bootWaitMs: 20,
    ...(dev ? { dev } : {}),
  });
  return { android, devices, settings, reveals, dispatch };
}

const inApp = { cwd: "/repo/app/src" };
const inOther = { cwd: "/repo/other" };

describe("mobile control actions", () => {
  it("recognizes only mobile actions", () => {
    expect(isMobileControlAction("mobiletap")).toBe(true);
    expect(isMobileControlAction("click")).toBe(false);
  });

  it("lists devices with who holds them and whether each platform is ready", async () => {
    const { dispatch } = setup();
    await dispatch("mobiletap", { ...inApp, x: 1, y: 2 });
    const listed = (await dispatch("mobiledevices", inOther)) as {
      devices: Array<{ deviceId: string; heldBy: string | null }>;
      android: { ready: boolean };
      ios: { ready: boolean; missing: string[] };
    };
    expect(listed.devices).toEqual([
      expect.objectContaining({ deviceId: pixel.deviceId, heldBy: "The agent in app" }),
      expect.objectContaining({ deviceId: tablet.deviceId, heldBy: null }),
    ]);
    expect(listed.android.ready).toBe(true);
    expect(listed.ios).toEqual({ ready: false, missing: ["iOS Simulator needs a Mac with Xcode."] });
  });

  it("asks for Android setup only where setup can install something", async () => {
    const hint = async (os: string, arch: string, adb: boolean) => {
      const android = { missing: ["Something"], adb: { found: adb }, emulator: { found: false } };
      const status = { ...ready, host: { os, arch }, android } as unknown as MobileSetupStatus;
      return ((await setup(undefined, status).dispatch("mobiledevices", inApp)) as { setup?: string }).setup;
    };
    expect(await hint("linux", "x64", true)).toContain("accept the SDK licenses");
    expect(await hint("linux", "arm64", true)).toBeUndefined();
    expect(await hint("windows", "arm64", true)).toBeUndefined();
    // Setup can still install adb there, for a phone.
    expect(await hint("windows", "arm64", false)).toContain("accept the SDK licenses");
  });

  it("gives each worktree its own device and refuses a device another agent holds", async () => {
    const { dispatch, android } = setup();
    await dispatch("mobilepress", { ...inApp, button: "home" });
    await expect(
      dispatch("mobilepress", { ...inOther, deviceId: pixel.deviceId, button: "back" }),
    ).rejects.toMatchObject({
      status: 423,
      message: expect.stringMatching(/The agent in app is using this device/u),
    });
    await expect(dispatch("mobilepress", { ...inOther, button: "back" })).rejects.toMatchObject({ status: 409 });
    await dispatch("mobilerelease", inApp);
    await dispatch("mobilepress", { ...inOther, button: "back" });
    expect(android.actions).toEqual(["press android-avd:Pixel_7 home", "press android-avd:Pixel_7 back"]);
  });

  it("stops agents once the person takes over in the panel", async () => {
    const { dispatch, devices } = setup();
    await dispatch("mobilepress", { ...inApp, button: "home" });
    devices.takeOver(pixel.deviceId);
    await expect(dispatch("mobilepress", { ...inApp, button: "home" })).rejects.toMatchObject({
      status: 423,
      message: expect.stringMatching(/took over/u),
    });
  });

  it("taps the center of an element from the latest snapshot", async () => {
    const { dispatch, android } = setup();
    android.tree = {
      nodes: [{ ref: "e1", role: "button", text: "Sign in", bounds: { x: 100, y: 200, width: 300, height: 100 } }],
      depths: [0],
    };
    await expect(dispatch("mobiletap", { ...inApp, ref: "e1" })).rejects.toMatchObject({ status: 409 });
    const snapshot = (await dispatch("mobilesnapshot", inApp)) as { tree: string; units: string };
    expect(snapshot.tree).toContain("[e1] button");
    expect(snapshot.units).toBe("pixels");
    expect(await dispatch("mobiletap", { ...inApp, ref: "e1" })).toMatchObject({ tapped: { x: 250, y: 250 } });
    await expect(dispatch("mobiletap", { ...inApp, ref: "e9" })).rejects.toMatchObject({ status: 404 });
    expect(android.actions).toEqual(["tap android-avd:Pixel_7 250,250"]);
  });

  it("boots a device that is off, shows it in the panel, and reports when the boot outlasts the wait", async () => {
    const { dispatch, android, reveals } = setup();
    const booted = (await dispatch("mobileboot", { ...inApp, deviceId: tablet.deviceId })) as {
      device: { state: string };
    };
    expect(booted.device.state).toBe("online");
    expect(reveals).toEqual([tablet.deviceId]);

    android.boot = () => new Promise(() => undefined);
    android.devices = android.devices.map((device) => ({ ...device, state: "shutdown" }));
    const slow = (await dispatch("mobileboot", { ...inOther, deviceId: pixel.deviceId })) as { booting: boolean };
    expect(slow.booting).toBe(true);
  });

  it("boots an agent's emulator on its worktree's console port, and maps 8081 to its Metro port on open", async () => {
    const { dispatch, android } = setup();
    const boots: unknown[] = [];
    Object.assign(android, {
      boot: async (device: DriverDevice, options: BootOptions) => {
        boots.push(options);
        android.devices = android.devices.map((entry) =>
          entry.deviceId === device.deviceId ? { ...entry, state: "online", serial: "emulator-5560" } : entry,
        );
        return { ...device, state: "online" };
      },
    });
    const reversed: number[] = [];
    Object.assign(android, {
      reverse: async (_device: unknown, from: number, to: number) => {
        reversed.push(from, to);
      },
    });
    await dispatch("mobileboot", { ...inApp, deviceId: tablet.deviceId });
    expect(boots).toEqual([{ preferredPort: emulatorPortFor("wt-1", worktrees) }]);

    const port = metroPortFor("wt-1", worktrees);
    const opened = await dispatch("mobileopenurl", { ...inApp, url: `exp://localhost:${port}` });
    expect(opened).toMatchObject({ opened: `exp://localhost:${port}`, mapped8081To: port });
    expect(reversed).toEqual([8081, port]);
    expect(await dispatch("mobileopenurl", { ...inApp, url: "https://example.com" })).not.toHaveProperty(
      "mapped8081To",
    );
  });

  it("answers access checks when off and refuses every other action", async () => {
    const { dispatch, settings } = setup();
    settings.agentTools = false;
    expect(await dispatch("mobileaccess", {})).toEqual({ enabled: false });
    await expect(dispatch("mobiledevices", inApp)).rejects.toMatchObject({
      status: 403,
      message: expect.stringMatching(/turned off/u),
    });
  });

  it("returns screenshots as base64 PNG", async () => {
    const { dispatch } = setup();
    expect(await dispatch("mobilescreenshot", inApp)).toMatchObject({
      mimeType: "image/png",
      width: 1080,
      height: 2400,
      data: Buffer.from("png").toString("base64"),
    });
  });

  it("turns mobile_propose into a proposal the person must run, and refuses it when agent tools are off", async () => {
    const host = createTestDevHost({ worktrees });
    const { dispatch, settings } = setup(createMobileDev(host));
    const answer = (await dispatch("mobilepropose", {
      ...inApp,
      title: "Install expo-camera",
      reason: "The camera screen imports it.",
      program: "npx",
      args: ["expo", "install", "expo-camera"],
      folder: "apps/mobile",
    })) as { proposalId: string; state: string; message: string };
    expect(answer).toMatchObject({ state: "pending", message: expect.stringMatching(/Nothing runs until/u) });
    expect(host.proposals.list()).toEqual([
      expect.objectContaining({
        proposalId: answer.proposalId,
        worktreeId: "wt-1",
        source: "agent",
        sourceLabel: "Proposed by the agent in app",
        title: "Install expo-camera",
        action: { kind: "command", program: "npx", args: ["expo", "install", "expo-camera"], cwd: "apps/mobile" },
      }),
    ]);
    expect(host.commands).toEqual([]);
    await expect(
      dispatch("mobilepropose", { ...inApp, title: "Escape", program: "npm", args: ["x"], folder: "../.." }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(dispatch("mobilepropose", { ...inApp, title: "Bad", program: "sh", args: [] })).rejects.toThrow();
    settings.agentTools = false;
    await expect(
      dispatch("mobilepropose", { ...inApp, title: "Install", program: "npm", args: ["install"] }),
    ).rejects.toMatchObject({ status: 403 });
    expect(host.proposals.list()).toHaveLength(1);
  });

  it("answers 404 for a feature action this build does not have, and lets features add to results", async () => {
    const { dispatch } = setup({
      actions: {},
      decorate: (owner, action, result) => ({ ...(result as object), note: `${owner.ownerLabel} ${action}` }),
    });
    await expect(dispatch("mobiledoctor", inApp)).rejects.toMatchObject({ status: 404 });
    expect(await dispatch("mobilerelease", inApp)).toEqual({ released: [], note: "The agent in app mobilerelease" });
  });

  it("swipes across the middle half of the screen", () => {
    expect(swipeForDirection("up", { width: 1000, height: 2000 })).toEqual({
      from: { x: 500, y: 1500 },
      to: { x: 500, y: 500 },
    });
  });
});
