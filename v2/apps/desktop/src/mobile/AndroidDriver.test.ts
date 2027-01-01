import { describe, expect, it } from "vitest";

import { AndroidDriver, type AndroidTools } from "./AndroidDriver.js";
import { type FakeProcess, FakeProcessRunner, type FakeRunHandler } from "./FakeProcessRunner.js";
import type { DriverDevice } from "./MobileDriver.js";

const tools: AndroidTools = {
  adb: "/sdk/platform-tools/adb",
  emulator: "/sdk/emulator/emulator",
  env: { ANDROID_HOME: "/sdk" },
  avds: [
    { name: "Pixel_7", displayName: "Pixel 7" },
    { name: "Tablet", displayName: "Tablet" },
  ],
};

function driver(handler: FakeRunHandler) {
  const runner = new FakeProcessRunner(handler);
  let now = 0;
  const android = new AndroidDriver({
    runner,
    tools: async () => tools,
    sleep: async (milliseconds) => {
      now += milliseconds;
    },
    now: () => now,
    bootTimeoutMs: 60_000,
  });
  return { runner, android };
}

const shellOf = (args: readonly string[]) => (args[2] === "shell" ? (args[3] ?? "") : undefined);

const online: DriverDevice = {
  deviceId: "android-avd:Pixel_7",
  platform: "android",
  kind: "emulator",
  name: "Pixel 7",
  state: "online",
  serial: "emulator-5554",
};

describe("Android driver", () => {
  it("lists running emulators by AVD, physical phones by serial, and AVDs that are off", async () => {
    const { android } = driver((_command, args) => {
      if (args[0] === "devices")
        return {
          stdout:
            "List of devices attached\nemulator-5554 device product:sdk model:sdk_gphone64 transport_id:1\nR58M unauthorized usb:1-1\n",
        };
      if (args.join(" ") === "-s emulator-5554 emu avd name") return { stdout: "Pixel_7\r\nOK\r\n" };
      return undefined;
    });
    expect(await android.list()).toEqual([
      {
        deviceId: "android-avd:Pixel_7",
        platform: "android",
        kind: "emulator",
        name: "Pixel 7",
        state: "online",
        serial: "emulator-5554",
      },
      {
        deviceId: "android:R58M",
        platform: "android",
        kind: "physical",
        name: "R58M",
        state: "unauthorized",
        serial: "R58M",
        connection: "usb",
      },
      { deviceId: "android-avd:Tablet", platform: "android", kind: "emulator", name: "Tablet", state: "shutdown" },
    ]);
  });

  it("lists Wi-Fi and USB phones with their Android version, and drives them through the same adb serial", async () => {
    const { android, runner } = driver((_command, args) => {
      if (args[0] === "devices")
        return {
          stdout: [
            "List of devices attached",
            "192.168.1.20:39457 device product:husky model:Pixel_8_Pro device:husky transport_id:4",
            "R58M device usb:1-1 product:dm3q model:SM_S918B device:dm3q transport_id:2",
            "10.0.0.7:5555 offline transport_id:6",
          ].join("\n"),
        };
      if (args.join(" ") === "-s 192.168.1.20:39457 shell getprop ro.build.version.release") return { stdout: "15\n" };
      if (args.join(" ") === "-s R58M shell getprop ro.build.version.release") return { stdout: "14\n" };
      return undefined;
    });
    const devices = await android.list();
    expect(devices.filter((device) => device.kind === "physical")).toEqual([
      {
        deviceId: "android:192.168.1.20:39457",
        platform: "android",
        kind: "physical",
        name: "Pixel 8 Pro",
        state: "online",
        osVersion: "15",
        serial: "192.168.1.20:39457",
        connection: "wifi",
      },
      {
        deviceId: "android:R58M",
        platform: "android",
        kind: "physical",
        name: "SM S918B",
        state: "online",
        osVersion: "14",
        serial: "R58M",
        connection: "usb",
      },
      {
        deviceId: "android:10.0.0.7:5555",
        platform: "android",
        kind: "physical",
        name: "10.0.0.7:5555",
        state: "offline",
        serial: "10.0.0.7:5555",
        connection: "wifi",
      },
    ]);
    await android.list();
    expect(runner.argsOf("adb").filter((args) => args.includes("ro.build.version.release"))).toHaveLength(2);

    const wifi = devices[0] as DriverDevice;
    await android.press(wifi, "home");
    expect(runner.argsOf("adb").at(-1)).toEqual(["-s", "192.168.1.20:39457", "shell", "input keyevent 3"]);
    expect(await android.connection(wifi)).toMatchObject({ serial: "192.168.1.20:39457" });
  });

  it("never boots or shuts down a phone, and says what to do when one is not ready", async () => {
    const { android, runner } = driver(() => undefined);
    const phone: DriverDevice = {
      deviceId: "android:R58M",
      platform: "android",
      kind: "physical",
      name: "Galaxy",
      state: "unauthorized",
      serial: "R58M",
      connection: "usb",
    };
    await expect(android.boot(phone, {})).rejects.toThrow("ZLI cannot boot it");
    await expect(android.shutdown(phone)).rejects.toThrow("ZLI does not turn off physical phones.");
    await expect(android.tap(phone, 1, 1, false)).rejects.toThrow(
      "Galaxy is not connected and ready. Allow USB debugging on the phone, then check the prompt on its screen.",
    );
    await expect(
      android.screenshot({ ...phone, deviceId: "android:10.0.0.7:5555", state: "offline", connection: "wifi" }),
    ).rejects.toThrow("Check that Wireless debugging is still on");
    expect(runner.calls).toEqual([]);
  });
  it("boots an AVD on a free port and waits for sys.boot_completed", async () => {
    let polls = 0;
    const { android, runner } = driver((_command, args) => {
      if (args[0] === "devices") return { stdout: "List of devices attached\nemulator-5554 device\n" };
      if (args.join(" ") === "-s emulator-5554 emu avd name") return { stdout: "Pixel_7\r\nOK\r\n" };
      if (args.join(" ") === "-s emulator-5556 shell getprop sys.boot_completed") {
        polls += 1;
        return polls < 3 ? { code: 1, stderr: "device offline" } : { stdout: "1\n" };
      }
      return undefined;
    });
    const booted = await android.boot(
      { deviceId: "android-avd:Tablet", platform: "android", kind: "emulator", name: "Tablet", state: "shutdown" },
      {},
    );
    expect(booted).toMatchObject({ state: "online", serial: "emulator-5556" });
    expect(runner.spawned[0]?.command).toBe("/sdk/emulator/emulator");
    expect(runner.spawned[0]?.args.slice(0, 4)).toEqual(["-avd", "Tablet", "-port", "5556"]);
    expect(polls).toBe(3);
  });

  it("boots on the worktree's preferred console port, and falls back to a free one when it is taken", async () => {
    const answer = (running: string) => (_command: string, args: readonly string[]) => {
      if (args[0] === "devices") return { stdout: `List of devices attached\n${running}` };
      if (args.at(-1)?.endsWith("sys.boot_completed")) return { stdout: "1\n" };
      if (args.join(" ").endsWith("emu avd name")) return { stdout: "Pixel_7\r\nOK\r\n" };
      return undefined;
    };
    const tablet: DriverDevice = {
      deviceId: "android-avd:Tablet",
      platform: "android",
      kind: "emulator",
      name: "Tablet",
      state: "shutdown",
    };
    const free = driver(answer("emulator-5554 device\n"));
    expect(await free.android.boot(tablet, { preferredPort: 5560 })).toMatchObject({ serial: "emulator-5560" });
    expect(free.runner.spawned[0]?.args.slice(0, 4)).toEqual(["-avd", "Tablet", "-port", "5560"]);

    const taken = driver(answer("emulator-5554 device\nemulator-5560 device\n"));
    expect(await taken.android.boot(tablet, { preferredPort: 5560 })).toMatchObject({ serial: "emulator-5556" });
    expect(taken.runner.spawned[0]?.args.slice(0, 4)).toEqual(["-avd", "Tablet", "-port", "5556"]);
  });

  it("reports why an emulator stopped while booting", async () => {
    const runner = new FakeProcessRunner(
      (_command, args) => (args[0] === "devices" ? { stdout: "List of devices attached\n" } : { code: 1 }),
      (process) => {
        queueMicrotask(() => {
          process.emit("ERROR | x86_64 emulation currently requires hardware acceleration!\n", "stderr");
          process.exit(1);
        });
      },
    );
    const android = new AndroidDriver({ runner, tools: async () => tools, sleep: async () => undefined, now: () => 0 });
    await expect(
      android.boot(
        { deviceId: "android-avd:Pixel_7", platform: "android", kind: "emulator", name: "Pixel 7", state: "shutdown" },
        {},
      ),
    ).rejects.toThrow(/requires hardware acceleration/u);
  });

  describe("on the graphics card", () => {
    const off: DriverDevice = { ...online, state: "shutdown", serial: undefined } as unknown as DriverDevice;
    const gpuArgs = (args: readonly string[]) => (args.includes("-gpu") ? args.slice(args.indexOf("-gpu")) : []);

    function gpuDriver(options: {
      graphicsCard?: () => Promise<boolean>;
      booted?: () => boolean;
      onSpawn?: (process: FakeProcess, count: number) => void;
      bootTimeoutMs?: number;
    }) {
      const runner: FakeProcessRunner = new FakeProcessRunner(
        (_command, args) => {
          if (args[0] === "devices") return { stdout: "List of devices attached\n" };
          if (args.at(-1) === "sys.boot_completed")
            return options.booted?.() === false ? { code: 1, stderr: "device offline" } : { stdout: "1\n" };
          if (args.at(-1) === "kill") {
            runner.spawned.at(-1)?.exit(0);
            return { stdout: "OK\n" };
          }
          return undefined;
        },
        (process) => options.onSpawn?.(process, runner.spawned.length),
      );
      let now = 0;
      const android = new AndroidDriver({
        runner,
        tools: async () => tools,
        graphicsCard: options.graphicsCard ?? (async () => true),
        sleep: async (milliseconds) => {
          now += milliseconds;
          await new Promise((resolve) => setTimeout(resolve, 0));
        },
        now: () => now,
        bootTimeoutMs: options.bootTimeoutMs ?? 60_000,
      });
      return { android, runner };
    }

    it("asks for the card without a window, and leaves the choice to an emulator with one", async () => {
      const hidden = gpuDriver({});
      await hidden.android.boot(off, {});
      expect(gpuArgs(hidden.runner.spawned[0]?.args ?? [])).toEqual(["-gpu", "host"]);
      const windowed = gpuDriver({});
      await windowed.android.boot(off, { window: true });
      expect(gpuArgs(windowed.runner.spawned[0]?.args ?? [])).toEqual([]);
    });

    it("reads the setting on every boot", async () => {
      let allowed = false;
      const { android, runner } = gpuDriver({ graphicsCard: async () => allowed });
      await android.boot(off, {});
      runner.spawned[0]?.exit(0);
      await new Promise((resolve) => setTimeout(resolve, 0));
      allowed = true;
      await android.boot(off, {});
      expect(runner.spawned.map((process) => gpuArgs(process.args))).toEqual([[], ["-gpu", "host"]]);
    });

    it("starts once more without the card when the emulator stops while booting on it", async () => {
      const { android, runner } = gpuDriver({
        booted: () => runner.spawned.length > 1,
        onSpawn: (process, count) => {
          if (count === 1) queueMicrotask(() => process.exit(1));
        },
      });
      expect(await android.boot(off, {})).toMatchObject({ state: "online", serial: "emulator-5554" });
      expect(runner.spawned.map((process) => gpuArgs(process.args))).toEqual([["-gpu", "host"], []]);
      expect(runner.spawned[1]?.args).toContain("5554");
    });

    it("gives the second attempt's reason when that stops too, and does not try a third time", async () => {
      const { android, runner } = gpuDriver({
        booted: () => false,
        onSpawn: (process, count) =>
          setTimeout(() => {
            process.emit(`ERROR | attempt ${count} failed\n`, "stderr");
            process.exit(1);
          }, 5),
      });
      await expect(android.boot(off, {})).rejects.toThrow("stopped while booting: ERROR | attempt 2 failed");
      expect(runner.spawned).toHaveLength(2);
      expect((await android.list())[0]?.state).toBe("shutdown");
    });

    it("does not start it again after Cancel, after ZLI quits, or once it has booted", async () => {
      const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
      const cancelled = gpuDriver({ booted: () => false });
      const failure = cancelled.android.boot(off, {}).catch((cause: unknown) => cause);
      await settle();
      await cancelled.android.shutdown({ ...off, state: "booting" });
      expect(String(await failure)).toMatch(/stopped while booting/u);
      expect(cancelled.runner.spawned).toHaveLength(1);

      const quit = gpuDriver({ booted: () => false });
      const quitting = quit.android.boot(off, {}).catch((cause: unknown) => cause);
      await settle();
      await quit.android.dispose();
      await quitting;
      expect(quit.runner.spawned).toHaveLength(1);

      const crashed = gpuDriver({});
      await crashed.android.boot(off, {});
      crashed.runner.spawned[0]?.exit(1);
      await settle();
      expect(crashed.runner.spawned).toHaveLength(1);
    });

    it("points to the setting when a boot on the card never finishes", async () => {
      const { android } = gpuDriver({ booted: () => false, bootTimeoutMs: 2_000 });
      await expect(android.boot(off, {})).rejects.toThrow("turn off the graphics card in Settings > Mobile");
    });
  });

  it("cancels a boot in progress through the console of the emulator it started", async () => {
    const tablet: DriverDevice = {
      deviceId: "android-avd:Tablet",
      platform: "android",
      kind: "emulator",
      name: "Tablet",
      state: "shutdown",
    };
    const runner = new FakeProcessRunner((_command, args) => {
      if (args[0] === "devices") return { stdout: "List of devices attached\nemulator-5554 device\n" };
      if (args.join(" ") === "-s emulator-5554 emu avd name") return { stdout: "Pixel_7\r\nOK\r\n" };
      if (args.join(" ") === "-s emulator-5556 emu kill") {
        runner.spawned[0]?.exit(0);
        return { stdout: "OK: killing emulator, bye bye\n" };
      }
      return { code: 1, stderr: "device offline" };
    });
    const android = new AndroidDriver({
      runner,
      tools: async () => tools,
      sleep: () => new Promise((resolve) => setTimeout(resolve, 0)),
      now: () => 0,
    });
    const booting = android.boot(tablet, {});
    const failure = booting.catch((cause: unknown) => cause);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect((await android.list()).find((device) => device.deviceId === tablet.deviceId)?.state).toBe("booting");

    await android.shutdown({ ...tablet, state: "booting" });
    expect(runner.argsOf("adb")).toContainEqual(["-s", "emulator-5556", "emu", "kill"]);
    expect(runner.spawned[0]?.killed).toBe(false);
    expect(String(await failure)).toMatch(/stopped while booting/u);
    expect((await android.list()).find((device) => device.deviceId === tablet.deviceId)?.state).toBe("shutdown");
  });

  it("kills the emulator process when its console does not answer", async () => {
    const runner = new FakeProcessRunner((_command, args) => {
      if (args[0] === "devices") return { stdout: "List of devices attached\n" };
      return { code: 1, stderr: "connection refused" };
    });
    const android = new AndroidDriver({
      runner,
      tools: async () => tools,
      sleep: () => new Promise((resolve) => setTimeout(resolve, 0)),
      now: () => 0,
    });
    const tablet: DriverDevice = {
      deviceId: "android-avd:Tablet",
      platform: "android",
      kind: "emulator",
      name: "Tablet",
      state: "shutdown",
    };
    const failure = android.boot(tablet, {}).catch((cause: unknown) => cause);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await android.shutdown({ ...tablet, state: "booting" });
    expect(runner.spawned[0]?.killed).toBe(true);
    expect(String(await failure)).toMatch(/stopped while booting/u);
  });

  it("says so when it cannot stop an emulator it did not start", async () => {
    const { android } = driver(() => ({ code: 1, stderr: "connection refused" }));
    await expect(android.shutdown(online)).rejects.toThrow(/did not stop: connection refused/u);
    await expect(
      android.shutdown({
        deviceId: "android-avd:Tablet",
        platform: "android",
        kind: "emulator",
        name: "Tablet",
        state: "booting",
      }),
    ).rejects.toThrow(/cannot reach it/u);
  });

  it("reverses localhost ports before opening a dev server URL", async () => {
    const { android, runner } = driver(() => ({ stdout: "Status: ok\n" }));
    expect(await android.openUrl(online, "http://localhost:8081/?platform=android")).toEqual({ reversedPort: 8081 });
    expect(runner.argsOf("adb")).toEqual([
      ["-s", "emulator-5554", "reverse", "tcp:8081", "tcp:8081"],
      [
        "-s",
        "emulator-5554",
        "shell",
        "am start -W -a android.intent.action.VIEW -d 'http://localhost:8081/?platform=android'",
      ],
    ]);
  });

  it("maps one device port to another host port, and removes the mapping", async () => {
    const { android, runner } = driver(() => undefined);
    await android.reverse(online, 8081, 8142);
    await android.removeReverse(online, 8081);
    expect(runner.argsOf("adb")).toEqual([
      ["-s", "emulator-5554", "reverse", "tcp:8081", "tcp:8142"],
      ["-s", "emulator-5554", "reverse", "--remove", "tcp:8081"],
    ]);
  });

  it("launches by package through the launcher and reports a missing app", async () => {
    const { android } = driver((_command, args) =>
      shellOf(args)?.startsWith("monkey") ? { stdout: "** No activities found to run, monkey aborted.\n" } : undefined,
    );
    await expect(android.launch(online, "com.missing.app", {})).rejects.toThrow(/not installed/u);
  });

  it("types, taps, swipes, presses, and rotates through adb shell input", async () => {
    const { android, runner } = driver((_command, args) =>
      shellOf(args) === "settings get system user_rotation" ? { stdout: "0\n" } : undefined,
    );
    await android.type(online, "hi there");
    await android.tap(online, 10.4, 20.6, false);
    await android.tap(online, 5, 5, true);
    await android.swipe(online, { x: 1, y: 2 }, { x: 3, y: 4 }, 300);
    await android.press(online, "back");
    expect(await android.rotate(online, undefined)).toBe("landscape");
    expect(runner.argsOf("adb").map(shellOf)).toEqual([
      "input text hi%sthere",
      "input tap 10 21",
      "input swipe 5 5 5 5 800",
      "input swipe 1 2 3 4 300",
      "input keyevent 4",
      "settings get system user_rotation",
      "settings put system accelerometer_rotation 0",
      "settings put system user_rotation 1",
    ]);
  });

  it("presses arrows and Tab as Android key events", async () => {
    const { android, runner } = driver(() => undefined);
    for (const button of ["dpad_up", "dpad_down", "dpad_left", "dpad_right", "tab"] as const)
      await android.press(online, button);
    expect(runner.argsOf("adb").map(shellOf)).toEqual([
      "input keyevent 19",
      "input keyevent 20",
      "input keyevent 21",
      "input keyevent 22",
      "input keyevent 61",
    ]);
  });

  it("dumps the UI tree, retrying while the screen animates", async () => {
    let attempts = 0;
    const { android } = driver((_command, args) => {
      const shell = shellOf(args);
      if (shell?.startsWith("uiautomator")) {
        attempts += 1;
        return attempts === 1
          ? { stdout: "ERROR: could not get idle state.\n" }
          : { stdout: "UI hierchary dumped to: /data/local/tmp/zli-window.xml\n" };
      }
      if (args[2] === "exec-out")
        return {
          stdout:
            '<hierarchy><node text="OK" class="android.widget.Button" clickable="true" bounds="[0,0][100,50]" /></hierarchy>',
        };
      return undefined;
    });
    const tree = await android.snapshot(online);
    expect(tree.nodes).toEqual([
      { ref: "e1", role: "button", text: "OK", clickable: true, bounds: { x: 0, y: 0, width: 100, height: 50 } },
    ]);
    expect(attempts).toBe(2);
  });

  it("refuses to act on a device that is not running", async () => {
    const { android } = driver(() => undefined);
    await expect(android.tap({ ...online, state: "shutdown" }, 1, 1, false)).rejects.toThrow(/not running/u);
  });

  it("filters logs to an app's process", async () => {
    const { android, runner } = driver((_command, args) => {
      if (shellOf(args) === "pidof -s com.example") return { stdout: "1234\n" };
      if (args[2] === "logcat") return { stdout: "line one\nE crash here\n" };
      return undefined;
    });
    expect(await android.logs(online, { appId: "com.example", lines: 10, filter: "crash" })).toEqual(["E crash here"]);
    expect(runner.argsOf("adb").at(-1)).toContain("--pid=1234");
  });
});
