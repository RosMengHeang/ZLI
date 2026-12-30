import type { MobilePanelInput } from "@zli-v2/contracts";
import { describe, expect, it, vi } from "vitest";

import type { AndroidDriver } from "./AndroidDriver.js";
import { DeviceManager, type IosVideoStarter, type MobileStreamMessage, scrcpyMessagesFor } from "./DeviceManager.js";
import { FakeDriver } from "./FakeDriver.js";
import { FakeProcessRunner } from "./FakeProcessRunner.js";
import {
  encodeInjectKeycode,
  encodeInjectText,
  encodeResetVideo,
  encodeRotateDevice,
  KeyAction,
  type VideoEvent,
} from "./scrcpy/protocol.js";

const pixel = {
  deviceId: "android-avd:Pixel_7",
  platform: "android",
  kind: "emulator",
  name: "Pixel 7",
  state: "online",
  serial: "emulator-5554",
} as const;
const iphone = {
  deviceId: "ios:UDID-1",
  platform: "ios",
  kind: "simulator",
  name: "iPhone 16",
  state: "online",
} as const;

const agent = { ownerId: "agent:wt-1", ownerLabel: "The agent in app", kind: "agent" } as const;

function androidFake(): FakeDriver & Pick<AndroidDriver, "connection"> {
  const driver = new FakeDriver("android", [pixel]) as FakeDriver & Pick<AndroidDriver, "connection">;
  driver.connection = async () => ({ runner: new FakeProcessRunner(), adb: "adb", serial: "emulator-5554", env: {} });
  return driver;
}

function manager(options: { scrcpyFails?: boolean } = {}) {
  const android = androidFake();
  const ios = new FakeDriver("ios", [iphone]);
  const messages: MobileStreamMessage[] = [];
  const sent: Buffer[] = [];
  const devices = new DeviceManager({
    android: android as unknown as AndroidDriver,
    ios,
    scrcpyServer: async () => "/zli/scrcpy-server",
    events: { stream: (message) => messages.push(message) },
    // Without this the real session starts, and fails because the fake adb opens no port.
    ...(options.scrcpyFails
      ? {}
      : {
          startScrcpy: async () => ({
            send: (message: Buffer) => sent.push(message) > 0,
            close: async () => undefined,
            closed: false,
          }),
        }),
    // Each stills loop takes one screenshot, then waits forever, so tests see exactly one still.
    sleep: () => new Promise<void>(() => undefined),
  });
  return { android, ios, devices, messages, sent };
}

describe("device manager", () => {
  it("lists devices from both platforms with their leases", async () => {
    const { devices } = manager();
    devices.acquireForAgent(pixel.deviceId, agent);
    const listed = await devices.list();
    expect(listed.map((device) => device.deviceId)).toEqual([pixel.deviceId, iphone.deviceId]);
    expect(listed[0]?.lease).toMatchObject({ ownerId: "agent:wt-1", kind: "agent" });
    expect(listed[1]?.lease).toBeNull();
  });

  it("reads only the device's own platform for one device, and not at all while its stream runs", async () => {
    const { devices, android, ios } = manager({ scrcpyFails: true });
    const androidList = vi.spyOn(android, "list");
    const iosList = vi.spyOn(ios, "list");
    await devices.find(pixel.deviceId);
    expect([androidList.mock.calls.length, iosList.mock.calls.length]).toEqual([1, 0]);
    await devices.startStream(iphone.deviceId);
    expect([androidList.mock.calls.length, iosList.mock.calls.length]).toEqual([1, 1]);
    for (const action of ["down", "up"] as const)
      await devices.panelInput({ deviceId: iphone.deviceId, type: "touch", action, x: 5, y: 5 });
    await devices.screenshot(iphone.deviceId);
    expect([androidList.mock.calls.length, iosList.mock.calls.length]).toEqual([1, 1]);
    expect(ios.actions).toHaveLength(1);
  });

  it("sends a screenshot again only when the screen changed or a window has none yet", async () => {
    const wakeups: Array<() => void> = [];
    const ios = new FakeDriver("ios", [iphone]);
    let screen = "home";
    let shots = 0;
    ios.screenshot = async () => {
      shots += 1;
      return { data: Buffer.from(screen), width: 10, height: 20 };
    };
    const stills: string[] = [];
    const devices = new DeviceManager({
      android: androidFake() as unknown as AndroidDriver,
      ios,
      scrcpyServer: async () => "/zli/scrcpy-server",
      events: {
        stream: (message, viewers) => {
          if (message.type === "still")
            stills.push(`${Buffer.from(message.data, "base64").toString()} to ${[...viewers].join()}`);
        },
      },
      sleep: () => new Promise<void>((resolve) => wakeups.push(resolve)),
    });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const next = async () => {
      wakeups.at(-1)?.();
      await settle();
    };
    await devices.startStream(iphone.deviceId);
    await settle();
    await next();
    await next();
    expect(stills).toEqual(["home to panel"]);
    screen = "settings";
    await next();
    expect(stills).toEqual(["home to panel", "settings to panel"]);
    const before = shots;
    await devices.startStream(iphone.deviceId, "window-7");
    await settle();
    expect(stills.slice(2)).toEqual(["settings to window-7"]);
    expect(shots).toBe(before);
    await devices.stopStream(iphone.deviceId);
  });

  it("publishes the device list when an agent's lease lapses", async () => {
    vi.useFakeTimers();
    try {
      const published: (string | undefined)[] = [];
      const watched = new DeviceManager({
        android: androidFake() as unknown as AndroidDriver,
        ios: new FakeDriver("ios", [iphone]),
        scrcpyServer: async () => "/zli/scrcpy-server",
        events: { devices: (next) => published.push(next[0]?.lease?.ownerId) },
      });
      await watched.list();
      watched.acquireForAgent(pixel.deviceId, agent);
      expect(published.at(-1)).toBe("agent:wt-1");
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(published.at(-1)).toBeUndefined();
      await watched.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("streams Android video through scrcpy and sends panel input as control messages", async () => {
    const { devices, sent } = manager();
    expect(await devices.startStream(pixel.deviceId)).toEqual({
      deviceId: pixel.deviceId,
      mode: "video",
      width: 0,
      height: 0,
    });
    await devices.panelInput({ deviceId: pixel.deviceId, type: "text", text: "hi" });
    await devices.panelInput({ deviceId: pixel.deviceId, type: "rotate" });
    expect(sent).toEqual([encodeInjectText("hi"), encodeRotateDevice()]);
  });

  it("asks running video for a new picture when a window joins, and keeps it a while for one that comes back", async () => {
    vi.useFakeTimers();
    try {
      const sent: Buffer[] = [];
      const closed: (string | undefined)[] = [];
      let starts = 0;
      const devices = new DeviceManager({
        android: androidFake() as unknown as AndroidDriver,
        ios: new FakeDriver("ios", [iphone]),
        scrcpyServer: async () => "/zli/scrcpy-server",
        startScrcpy: async () => {
          starts += 1;
          return {
            send: (message: Buffer) => sent.push(message) > 0,
            close: async (reason?: string) => void closed.push(reason),
            closed: false,
          };
        },
      });
      await devices.startStream(pixel.deviceId, "panel");
      await devices.startStream(pixel.deviceId, "window-7");
      expect(sent).toEqual([encodeResetVideo()]);
      await devices.stopStream(pixel.deviceId, "window-7");
      await devices.stopStream(pixel.deviceId, "panel");
      expect(devices.viewerCount(pixel.deviceId)).toBe(0);

      await vi.advanceTimersByTimeAsync(29_000);
      await devices.startStream(pixel.deviceId, "panel");
      await vi.advanceTimersByTimeAsync(60_000);
      expect({ starts, closed, resets: sent.length }).toEqual({ starts: 1, closed: [], resets: 2 });

      await devices.stopStream(pixel.deviceId, "panel");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(closed).toHaveLength(1);
      await devices.startStream(pixel.deviceId, "panel");
      expect(starts).toBe(2);
      // A device that shuts down does not wait.
      await devices.stopStream(pixel.deviceId);
      expect(closed).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves a new stream alone when the one before it ended while nobody watched", async () => {
    vi.useFakeTimers();
    try {
      const ends: ((reason: string) => void)[] = [];
      const closed: number[] = [];
      const devices = new DeviceManager({
        android: androidFake() as unknown as AndroidDriver,
        ios: new FakeDriver("ios", [iphone]),
        scrcpyServer: async () => "/zli/scrcpy-server",
        startScrcpy: async ({ onClose }) => {
          const index = ends.push((reason) => onClose?.(reason)) - 1;
          return { send: () => true, close: async () => void closed.push(index), closed: false };
        },
      });
      await devices.startStream(pixel.deviceId);
      await devices.stopStream(pixel.deviceId, "panel");
      await vi.advanceTimersByTimeAsync(10_000);
      ends[0]?.("adb restarted");
      await devices.startStream(pixel.deviceId);
      await vi.advanceTimersByTimeAsync(60_000);
      expect({ closed, viewers: devices.viewerCount(pixel.deviceId) }).toEqual({ closed: [], viewers: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts the video over for a window that joins when the device cannot be asked", async () => {
    const sessions: { closed: boolean; reason?: string }[] = [];
    let closing: Promise<void> | undefined;
    const devices = new DeviceManager({
      android: androidFake() as unknown as AndroidDriver,
      ios: new FakeDriver("ios", [iphone]),
      scrcpyServer: async () => "/zli/scrcpy-server",
      startScrcpy: async () => {
        const session = { closed: false } as { closed: boolean; reason?: string };
        sessions.push(session);
        return {
          send: () => false,
          close: async (reason?: string) => {
            session.closed = true;
            if (reason) session.reason = reason;
            await closing;
          },
          get closed() {
            return session.closed;
          },
        };
      },
    });
    await devices.startStream(pixel.deviceId, "panel");
    // The new window's decoder needs the codec config, so the video starts over for both viewers.
    await devices.startStream(pixel.deviceId, "window-7");
    expect(sessions).toHaveLength(2);
    expect(sessions[0]).toMatchObject({ closed: true, reason: "Another window started showing this device." });
    expect(devices.viewerCount(pixel.deviceId)).toBe(2);
    await devices.stopStream(pixel.deviceId, "panel");
    expect(sessions[1]?.closed).toBe(false);
    expect(devices.viewerCount(pixel.deviceId)).toBe(1);

    // A reloaded window keeps its name but lost its decoder, so its video starts over too.
    await devices.startStream(pixel.deviceId, "window-7");
    expect(sessions).toHaveLength(3);
    await devices.stopStream(pixel.deviceId, "window-7");
    await devices.stopStream(pixel.deviceId);
    expect(sessions[2]?.closed).toBe(true);
    expect(devices.viewerCount(pixel.deviceId)).toBe(0);

    // Windows that stop while the old video is still closing are off the new one.
    for (const [stopping, left] of [
      [["panel"], 1],
      [["panel", "window-7"], 0],
    ] as const) {
      await devices.startStream(pixel.deviceId, "panel");
      let closed: () => void = () => undefined;
      closing = new Promise((resolve) => {
        closed = resolve;
      });
      const joined = devices.startStream(pixel.deviceId, "window-7");
      await new Promise((resolve) => setTimeout(resolve, 0));
      for (const viewer of stopping) await devices.stopStream(pixel.deviceId, viewer);
      closed();
      await joined;
      expect(devices.viewerCount(pixel.deviceId)).toBe(left);
      expect(sessions.filter((session) => !session.closed)).toHaveLength(left);
      await devices.stopStream(pixel.deviceId);
    }
  });

  it("names the windows showing a stream with each of its events", async () => {
    const seen: [string, string[]][] = [];
    let video: ((event: VideoEvent) => void) | undefined;
    const devices = new DeviceManager({
      android: androidFake() as unknown as AndroidDriver,
      ios: new FakeDriver("ios", [iphone]),
      scrcpyServer: async () => "/zli/scrcpy-server",
      events: { stream: (message, viewers) => seen.push([message.type, [...viewers]]) },
      startScrcpy: async ({ onVideo }) => {
        video = onVideo;
        return { send: () => true, close: async () => undefined, closed: false };
      },
    });
    await devices.startStream(pixel.deviceId, "window-1");
    await devices.startStream(pixel.deviceId, "window-7");
    await devices.stopStream(pixel.deviceId, "window-1");
    video?.({ type: "frame", key: true, pts: 1n, data: Buffer.from([1]) });
    expect(seen).toEqual([
      ["info", ["window-1"]],
      ["info", ["window-7"]],
      ["frame", ["window-7"]],
    ]);
  });

  it("lets viewers that join while the stream starts share it, and stops it for all without a viewer", async () => {
    let starts = 0;
    let closes = 0;
    const devices = new DeviceManager({
      android: androidFake() as unknown as AndroidDriver,
      ios: new FakeDriver("ios", [iphone]),
      scrcpyServer: async () => "/zli/scrcpy-server",
      startScrcpy: async () => {
        starts += 1;
        return {
          send: () => true,
          close: async () => {
            closes += 1;
          },
          closed: false,
        };
      },
    });
    const [first, second] = await Promise.all([
      devices.startStream(pixel.deviceId, "panel"),
      devices.startStream(pixel.deviceId, "window-7"),
    ]);
    expect(first.mode).toBe("video");
    expect(second).toEqual(first);
    expect(starts).toBe(1);
    await devices.stopStream(pixel.deviceId);
    expect(closes).toBe(1);
    expect(devices.viewerCount(pixel.deviceId)).toBe(0);

    // Stopped for everyone while one window waits for another's start: nothing starts, then or later.
    const waiting = ["panel", "window-7"].map((viewer) => devices.startStream(pixel.deviceId, viewer));
    await devices.stopStream(pixel.deviceId);
    await Promise.all(waiting);
    expect(starts).toBe(1);
    expect(devices.viewerCount(pixel.deviceId)).toBe(0);
  });

  it("falls back to screenshots when scrcpy cannot start, and says why", async () => {
    const { devices, messages } = manager({ scrcpyFails: true });
    const info = await devices.startStream(pixel.deviceId);
    expect(info.mode).toBe("stills");
    expect(info.fallbackReason).toMatch(/adb did not open a port/u);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(devices.viewerCount(pixel.deviceId)).toBe(1);
    expect(messages.map((message) => message.type)).not.toContain("ended");
    expect(messages.some((message) => message.type === "still" && message.width === 1080)).toBe(true);
  });

  it("turns a stills-mode press and release into a tap, scaled to iOS points", async () => {
    const { devices, ios } = manager();
    ios.size = { width: 1080, height: 2400 };
    await devices.startStream(iphone.deviceId);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const sizes = vi.spyOn(ios, "screenSize");
    const touch = (action: "down" | "up", x: number, y: number): MobilePanelInput => ({
      deviceId: iphone.deviceId,
      type: "touch",
      action,
      x,
      y,
    });
    await devices.panelInput(touch("down", 200, 400));
    await devices.panelInput(touch("up", 202, 401));
    // Without a usable description from idb the size is the screenshot's own, which must not stick.
    expect(ios.actions.splice(0)).toEqual(["tap ios:UDID-1 200,400"]);
    ios.points = { width: 540, height: 1200 };
    await devices.panelInput(touch("down", 200, 400));
    await devices.panelInput(touch("up", 202, 401));
    await devices.panelInput(touch("down", 500, 2000));
    await devices.panelInput(touch("up", 500, 600));
    expect(ios.actions).toEqual(["tap ios:UDID-1 100,200", "swipe ios:UDID-1 250,1000 250,300 100"]);
    expect(sizes).toHaveBeenCalledTimes(2);
  });

  it("taps when a stills-mode press moves less than the slop, and swipes once it moves further", async () => {
    const { devices, android } = manager({ scrcpyFails: true });
    await devices.startStream(pixel.deviceId);
    const touch = (action: "down" | "up", x: number, y: number): MobilePanelInput => ({
      deviceId: pixel.deviceId,
      type: "touch",
      action,
      x,
      y,
    });
    await devices.panelInput(touch("down", 100, 100));
    await devices.panelInput(touch("up", 111, 100));
    await devices.panelInput(touch("down", 100, 100));
    await devices.panelInput(touch("up", 100, 112));
    expect(android.actions).toEqual([
      "tap android-avd:Pixel_7 100,100",
      "swipe android-avd:Pixel_7 100,100 100,112 100",
    ]);
  });

  it("takes simulator screenshots faster for a few seconds after input, then slows back down", async () => {
    let clock = 10_000;
    const waits: number[] = [];
    const wakeups: Array<() => void> = [];
    const ios = new FakeDriver("ios", [iphone]);
    const shots = vi.spyOn(ios, "screenshot");
    const devices = new DeviceManager({
      android: androidFake() as unknown as AndroidDriver,
      ios,
      scrcpyServer: async () => "/zli/scrcpy-server",
      now: () => clock,
      sleep: (milliseconds) => {
        waits.push(milliseconds);
        return new Promise<void>((resolve) => wakeups.push(resolve));
      },
    });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
    const info = await devices.startStream(iphone.deviceId);
    expect(info.fallbackReason).toMatch(/faster for a few seconds after you use them/u);
    await settle();
    expect(waits).toEqual([1_000]);

    await devices.panelInput({ deviceId: iphone.deviceId, type: "button", button: "home" });
    await settle();
    // The input ends the idle wait at once, and the next waits are short.
    expect(shots).toHaveBeenCalledTimes(2);
    expect(waits).toEqual([1_000, 300]);
    clock += 1_000;
    wakeups.at(-1)?.();
    await settle();
    expect(waits.at(-1)).toBe(300);
    clock += 2_500;
    wakeups.at(-1)?.();
    await settle();
    expect(waits.at(-1)).toBe(1_000);
    expect(shots).toHaveBeenCalledTimes(4);
    await devices.stopStream(iphone.deviceId);
  });

  it("keeps Android screenshot mode at its steady rate after input", async () => {
    const waits: number[] = [];
    const devices = new DeviceManager({
      android: androidFake() as unknown as AndroidDriver,
      ios: new FakeDriver("ios", [iphone]),
      scrcpyServer: async () => "/zli/scrcpy-server",
      startScrcpy: async () => {
        throw new Error("adb forward failed");
      },
      sleep: (milliseconds) => {
        waits.push(milliseconds);
        return new Promise<void>(() => undefined);
      },
    });
    await devices.startStream(pixel.deviceId);
    await devices.panelInput({ deviceId: pixel.deviceId, type: "button", button: "home" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(waits).toEqual([1_000]);
  });

  it("streams a simulator through the iOS video seam when it is on, with taps still going through the driver", async () => {
    const ios = new FakeDriver("ios", [iphone]);
    ios.size = { width: 1179, height: 2556 };
    const messages: MobileStreamMessage[] = [];
    let handlers: Parameters<IosVideoStarter>[1] | undefined;
    const closed: string[] = [];
    const devices = new DeviceManager({
      android: androidFake() as unknown as AndroidDriver,
      ios,
      scrcpyServer: async () => "/zli/scrcpy-server",
      events: { stream: (message) => messages.push(message) },
      sleep: () => new Promise<void>(() => undefined),
      iosVideo: async (_device, next) => {
        handlers = next;
        return { closed: false, close: async (reason) => void closed.push(reason ?? "") };
      },
    });
    const info = await devices.startStream(iphone.deviceId);
    expect(info).toEqual({ deviceId: iphone.deviceId, mode: "video", width: 1179, height: 2556 });
    const sps = Buffer.from([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x28]);
    handlers?.onVideo({ type: "frame", key: true, pts: 0n, data: Buffer.from([1, 2, 3]), config: sps });
    expect(messages.filter((message) => message.type !== "info")).toEqual([
      { type: "config", deviceId: iphone.deviceId, codec: "avc1.640028", width: 1179, height: 2556 },
      { type: "frame", deviceId: iphone.deviceId, key: true, timestamp: 0, data: new Uint8Array([1, 2, 3]) },
    ]);
    ios.points = { width: 393, height: 852 };
    await devices.panelInput({ deviceId: iphone.deviceId, type: "touch", action: "down", x: 600, y: 1200 });
    await devices.panelInput({ deviceId: iphone.deviceId, type: "touch", action: "up", x: 600, y: 1200 });
    expect(ios.actions).toEqual([`tap ${iphone.deviceId} ${(600 * 393) / 1179},${(1200 * 852) / 2556}`]);
    await devices.stopStream(iphone.deviceId);
    expect(closed).toEqual(["The panel stopped showing this device."]);
  });

  it("falls back to screenshots with the reason when the iOS video seam cannot start", async () => {
    const devices = new DeviceManager({
      android: androidFake() as unknown as AndroidDriver,
      ios: new FakeDriver("ios", [iphone]),
      scrcpyServer: async () => "/zli/scrcpy-server",
      sleep: () => new Promise<void>(() => undefined),
      iosVideo: async () => {
        throw new Error("This needs idb.");
      },
    });
    const info = await devices.startStream(iphone.deviceId);
    expect(info.mode).toBe("stills");
    expect(info.fallbackReason).toBe(
      "Live video from idb is unavailable, so the panel shows screenshots: This needs idb.",
    );
  });

  it("cancels a boot when the device is shut down while booting", async () => {
    const ios = new FakeDriver("ios", [{ ...iphone, state: "shutdown" }]);
    ios.holdBoot = true;
    const states: string[] = [];
    const watched = new DeviceManager({
      android: androidFake() as unknown as AndroidDriver,
      ios,
      scrcpyServer: async () => "/zli/scrcpy-server",
      events: { devices: (next) => states.push(next.find((device) => device.platform === "ios")?.state ?? "") },
    });
    const booting = watched.boot(iphone.deviceId);
    const outcome = booting.catch((cause: unknown) => cause);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await watched.list()).find((device) => device.deviceId === iphone.deviceId)?.state).toBe("booting");

    await watched.shutdown(iphone.deviceId);
    expect(String(await outcome)).toMatch(/Booting iPhone 16 was cancelled/u);
    expect(ios.actions).toEqual(["boot ios:UDID-1", "shutdown ios:UDID-1"]);
    expect(states.at(-1)).toBe("shutdown");
    expect(states).toContain("booting");
  });

  it("blocks panel input while an agent holds the device, until the person takes over", async () => {
    const { devices, android } = manager({ scrcpyFails: true });
    devices.acquireForAgent(pixel.deviceId, agent);
    const press: MobilePanelInput = { deviceId: pixel.deviceId, type: "button", button: "home" };
    await expect(devices.panelInput(press)).rejects.toThrow(/The agent in app is driving this device/u);
    devices.takeOver(pixel.deviceId);
    await devices.panelInput(press);
    expect(android.actions).toEqual(["press android-avd:Pixel_7 home"]);
    expect(() => devices.acquireForAgent(pixel.deviceId, agent)).toThrow(/took over/u);
  });

  it("opens URLs, reads logs, and launches apps for the panel, and refuses while an agent holds the device", async () => {
    const { devices, android } = manager();
    android.openUrl = async (device, url) => {
      android.actions.push(`open ${device.deviceId} ${url}`);
      return { reversedPort: 8081 };
    };
    expect(await devices.openUrl(pixel.deviceId, "exp://localhost:8081")).toEqual({ reversedPort: 8081 });
    await devices.launch(pixel.deviceId, "com.example.app", { stop: true });
    expect(await devices.logs(pixel.deviceId)).toEqual(["200 lines"]);
    expect(await devices.logs(pixel.deviceId, { lines: 50, filter: "error" })).toEqual(["50 lines"]);
    expect(android.actions).toEqual([
      `open ${pixel.deviceId} exp://localhost:8081`,
      `launch ${pixel.deviceId} com.example.app`,
    ]);

    devices.acquireForAgent(pixel.deviceId, agent);
    const refusal = "The agent in app is driving this device. Take over to use it.";
    await expect(devices.openUrl(pixel.deviceId, "https://example.com")).rejects.toThrow(refusal);
    await expect(devices.launch(pixel.deviceId, "com.example.app")).rejects.toThrow(refusal);
    await expect(devices.logs(pixel.deviceId)).rejects.toThrow(refusal);
    expect(android.actions).toHaveLength(2);

    devices.takeOver(pixel.deviceId);
    await devices.openUrl(pixel.deviceId, "https://example.com");
    expect(android.actions.at(-1)).toBe(`open ${pixel.deviceId} https://example.com`);
  });

  it("maps an emulator's localhost:8081 to the worktree's Metro port, and leaves physical phones alone", async () => {
    const { devices, android } = manager();
    const phone = { ...pixel, deviceId: "android:R58M", kind: "physical", name: "Galaxy", serial: "R58M" } as const;
    android.devices = [pixel, phone];
    const reversed: string[] = [];
    let fail = false;
    Object.assign(android, {
      reverse: async (device: { deviceId: string }, from: number, to: number) => {
        if (fail) throw new Error("adb: device offline");
        reversed.push(`${device.deviceId} ${from}->${to}`);
      },
    });
    const url = "exp://localhost:8142";
    expect(await devices.openUrl(pixel.deviceId, url, { metroPort: 8142 })).toEqual({ mapped8081To: 8142 });
    expect(await devices.openUrl(phone.deviceId, url, { metroPort: 8142 })).toEqual({});
    expect(await devices.openUrl(pixel.deviceId, "exp://localhost:8081", { metroPort: 8081 })).toEqual({});
    expect(await devices.openUrl(pixel.deviceId, "exp://localhost:9000", { metroPort: 8142 })).toEqual({});
    expect(await devices.openUrl(pixel.deviceId, url)).toEqual({});
    expect(reversed).toEqual([`${pixel.deviceId} 8081->8142`]);

    // The worktree's own URL still opens when the extra mapping fails.
    fail = true;
    expect(await devices.openUrl(pixel.deviceId, url, { metroPort: 8142 })).toEqual({});
    expect(android.actions.at(-1)).toBe(`open ${pixel.deviceId} ${url}`);
  });

  it("undoes the 8081 mapping when the device changes hands, and keeps it for the same holder", async () => {
    const { devices, android } = manager();
    const calls: string[] = [];
    Object.assign(android, {
      reverse: async (device: { deviceId: string }, from: number, to: number) => {
        calls.push(`reverse ${device.deviceId} ${from}->${to}`);
      },
      removeReverse: async (device: { deviceId: string }, port: number) => {
        calls.push(`remove ${device.deviceId} ${port}`);
      },
    });
    const url = "exp://localhost:8142";
    const emulator = await devices.find(pixel.deviceId);

    // The person's mapping survives taking over and releasing; an agent taking the device undoes it.
    await devices.mapMetro(emulator, url, 8142);
    devices.takeOver(pixel.deviceId);
    devices.release(pixel.deviceId);
    expect(calls).toEqual([`reverse ${pixel.deviceId} 8081->8142`]);
    devices.acquireForAgent(pixel.deviceId, agent);
    expect(calls.at(-1)).toBe(`remove ${pixel.deviceId} 8081`);

    // The agent's mapping survives renewing its own lease, and is undone when the lease goes.
    await devices.mapMetro(emulator, url, 8142);
    devices.acquireForAgent(pixel.deviceId, agent);
    expect(calls).toEqual([
      `reverse ${pixel.deviceId} 8081->8142`,
      `remove ${pixel.deviceId} 8081`,
      `reverse ${pixel.deviceId} 8081->8142`,
    ]);
    devices.release(pixel.deviceId);
    expect(calls.at(-1)).toBe(`remove ${pixel.deviceId} 8081`);

    // A mapping dies with the device, so shutdown drops it without another adb call.
    devices.acquireForAgent(pixel.deviceId, agent);
    await devices.mapMetro(emulator, url, 8142);
    await devices.shutdown(pixel.deviceId);
    expect(calls.filter((call) => call.startsWith("remove"))).toHaveLength(2);
  });

  it("refuses panel Open URL and Logs on a device that is not running", async () => {
    const { devices, android } = manager();
    android.devices = [{ ...pixel, state: "shutdown" }];
    await expect(devices.openUrl(pixel.deviceId, "https://example.com")).rejects.toThrow("Pixel 7 is not running.");
    await expect(devices.logs(pixel.deviceId)).rejects.toThrow("Pixel 7 is not running.");
  });
  it("sends arrows and Tab through scrcpy as Android keycodes", () => {
    const frame = { width: 720, height: 1600 };
    const keys = { dpad_up: 19, dpad_down: 20, dpad_left: 21, dpad_right: 22, tab: 61 } as const;
    for (const [button, keycode] of Object.entries(keys))
      expect(
        scrcpyMessagesFor({ deviceId: pixel.deviceId, type: "button", button: button as keyof typeof keys }, frame),
      ).toEqual([encodeInjectKeycode(KeyAction.down, keycode), encodeInjectKeycode(KeyAction.up, keycode)]);
  });

  it("encodes a wheel notch with Android's direction", () => {
    const [message] = scrcpyMessagesFor(
      { deviceId: pixel.deviceId, type: "scroll", x: 10, y: 20, dx: 0, dy: 8 },
      { width: 720, height: 1600 },
    );
    expect(message?.readUInt8(0)).toBe(3);
    expect(message?.readInt32BE(1)).toBe(10);
    expect(message?.readInt32BE(5)).toBe(20);
    expect(message?.readInt16BE(13)).toBe(0);
    expect(message?.readInt16BE(15)).toBe(-0x4000);
  });

  it("encodes a touch in the stream's frame size", () => {
    const [message] = scrcpyMessagesFor(
      { deviceId: pixel.deviceId, type: "touch", action: "down", x: 10, y: 20 },
      { width: 720, height: 1600 },
    );
    expect(message?.readUInt8(0)).toBe(2);
    expect(message?.readInt32BE(10)).toBe(10);
    expect(message?.readInt32BE(14)).toBe(20);
    expect(message?.readUInt16BE(18)).toBe(720);
    expect(message?.readUInt16BE(20)).toBe(1600);
  });
});
