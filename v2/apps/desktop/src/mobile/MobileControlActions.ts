import {
  emulatorPortFor,
  MobileControlAction,
  MobileControlBootInput,
  MobileControlDeviceInput,
  MobileControlInstallInput,
  MobileControlLaunchInput,
  MobileControlLogsInput,
  MobileControlOpenUrlInput,
  MobileControlPressInput,
  MobileControlRotateInput,
  MobileControlSwipeInput,
  MobileControlTapInput,
  MobileControlTypeInput,
  type MobileDevice,
  type MobileSettings,
  type MobileSetupStatus,
  type MobileUiNode,
  metroPortFor,
} from "@zli-v2/contracts";

import {
  type BrowserControlDispatch,
  BrowserControlError,
  type BrowserControlWorktree,
  resolveBrowserControlWorktree,
} from "../browser/BrowserControlActions.js";
import { setupUnavailable } from "./AndroidSdk.js";
import { DeviceBusyError, type LeaseOwner } from "./DeviceLeases.js";
import type { DeviceManager } from "./DeviceManager.js";
import type { MobileDev } from "./dev/index.js";
import { type MobileDriver, MobileDriverError } from "./MobileDriver.js";
import { centerOf, formatUiTree, type UiTree } from "./uiTree.js";

/** What a mobile dev feature's agent action can use: the same worktree, device, and lease rules as the core tools. */
export type MobileDevActionContext = {
  ownerFor(input: MobileControlDeviceInput): LeaseOwner;
  worktreeFor(input: MobileControlDeviceInput): BrowserControlWorktree;
  /** The caller's running device, leased to it. */
  online(input: MobileControlDeviceInput): Promise<{ owner: LeaseOwner; device: MobileDevice; driver: MobileDriver }>;
  pickDevice(
    input: MobileControlDeviceInput,
    owner: LeaseOwner,
    options: { needOnline: boolean; platform?: MobileDevice["platform"] },
  ): Promise<MobileDevice>;
  lease(device: MobileDevice, owner: LeaseOwner): void;
};

export type MobileDevAction = (input: unknown, context: MobileDevActionContext) => Promise<unknown>;

/** Agent actions served by the mobile dev features, and a hook that can add to every action's result. */
export type MobileDevExtension = Pick<MobileDev, "actions" | "decorate">;

export type MobileControlHost = {
  manager(): DeviceManager | undefined;
  worktrees(): readonly BrowserControlWorktree[];
  settings(): Promise<MobileSettings>;
  status(): Promise<MobileSetupStatus>;
  /** Shows the Mobile panel with this device. */
  reveal(event: { deviceId: string; worktreeId?: string }): void;
  readonly platform?: NodeJS.Platform;
  /** How long mobile_boot waits before answering that the device is still booting. Agent requests time out near three minutes. */
  readonly bootWaitMs?: number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly dev?: MobileDevExtension;
};

export function isMobileControlAction(action: string): boolean {
  return MobileControlAction.safeParse(action).success;
}

const OFF_MESSAGE =
  "Mobile tools are turned off in ZLI. The person can turn them on in the Mobile panel or in Settings, Integrations.";

/**
 * The zli-mobile agent tools. Every device action takes or renews the calling worktree's lease, so two
 * agents never drive one device at once and a person who takes over in the panel stops agents at once.
 */
export function createMobileControlActions(host: MobileControlHost): BrowserControlDispatch {
  const platform = host.platform ?? process.platform;
  const bootWaitMs = host.bootWaitMs ?? 140_000;
  const sleep =
    host.sleep ?? ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const lastDevice = new Map<string, string>();
  const trees = new Map<string, { tree: UiTree; ownerId: string }>();

  const manager = (): DeviceManager => {
    const current = host.manager();
    if (!current) throw new BrowserControlError("ZLI's mobile service is still starting. Try again in a moment.", 503);
    return current;
  };

  const worktreeFor = (input: MobileControlDeviceInput) =>
    resolveBrowserControlWorktree(input, host.worktrees(), platform);

  const ownerFor = (input: MobileControlDeviceInput): LeaseOwner => {
    const worktree = worktreeFor(input);
    const name = worktree.path.replaceAll("\\", "/").split("/").filter(Boolean).pop() ?? worktree.worktreeId;
    return { ownerId: `agent:${worktree.worktreeId}`, ownerLabel: `The agent in ${name}`, kind: "agent" };
  };

  const pickDevice = async (
    input: MobileControlDeviceInput,
    owner: LeaseOwner,
    options: { needOnline: boolean; platform?: MobileDevice["platform"] },
  ): Promise<MobileDevice> => {
    const requested = input.deviceId ?? lastDevice.get(owner.ownerId);
    if (requested) {
      const device = await manager().lookup(requested);
      if (device) return device;
      if (input.deviceId)
        throw new BrowserControlError(`No device ${input.deviceId}. Call mobile_devices to list them.`, 404);
    }
    const devices = await manager().list();
    const eligible = devices.filter(
      (device) =>
        (!options.platform || device.platform === options.platform) &&
        (!options.needOnline || device.state === "online") &&
        (device.lease === null || device.lease.ownerId === owner.ownerId),
    );
    const online = eligible.filter((device) => device.state === "online");
    const choice =
      online[0] ?? (options.needOnline ? undefined : eligible.find((device) => device.kind !== "physical"));
    if (!choice)
      throw new BrowserControlError(
        options.needOnline
          ? "No running device is free. Boot one with mobile_boot, or call mobile_devices to see who holds the others."
          : "No device is available. Call mobile_devices to see what is set up.",
        409,
      );
    return choice;
  };

  const lease = (device: MobileDevice, owner: LeaseOwner) => {
    try {
      manager().acquireForAgent(device.deviceId, owner);
    } catch (cause) {
      if (cause instanceof DeviceBusyError) throw new BrowserControlError(cause.message, 423);
      throw cause;
    }
    lastDevice.set(owner.ownerId, device.deviceId);
  };

  const online = async (input: MobileControlDeviceInput) => {
    const owner = ownerFor(input);
    const device = await pickDevice(input, owner, { needOnline: true });
    if (device.state !== "online")
      throw new BrowserControlError(`${device.name} is ${device.state}. Boot it with mobile_boot first.`, 409);
    lease(device, owner);
    return { owner, device, driver: manager().driverFor(device) };
  };

  const summary = (device: MobileDevice) => ({
    deviceId: device.deviceId,
    platform: device.platform,
    kind: device.kind,
    name: device.name,
    state: device.state,
    ...(device.osVersion ? { osVersion: device.osVersion } : {}),
    heldBy: device.lease ? device.lease.ownerLabel : null,
  });

  const resolveRef = (deviceId: string, ownerId: string, ref: string): MobileUiNode => {
    const stored = trees.get(deviceId);
    if (!stored || stored.ownerId !== ownerId)
      throw new BrowserControlError("Call mobile_snapshot first; refs come from the latest snapshot.", 409);
    const node = stored.tree.nodes.find((candidate) => candidate.ref === ref);
    if (!node) throw new BrowserControlError(`No element ${ref} in the latest snapshot. Take a new snapshot.`, 404);
    return node;
  };

  const devContext: MobileDevActionContext = { ownerFor, worktreeFor, online, pickDevice, lease };

  const run = async (action: MobileControlAction, input: unknown): Promise<unknown> => {
    if (action === "mobileaccess") return { enabled: (await host.settings()).agentTools };
    if (!(await host.settings()).agentTools) throw new BrowserControlError(OFF_MESSAGE, 403);
    const extension = host.dev?.actions[action];
    const result = extension ? await extension(input, devContext) : await core(action, input);
    const decorate = host.dev?.decorate;
    if (!decorate) return result;
    const target = MobileControlDeviceInput.safeParse(input);
    if (!target.success) return result;
    let owner: LeaseOwner;
    try {
      owner = ownerFor(target.data);
    } catch {
      return result;
    }
    return decorate(owner, action, result);
  };

  const core = async (action: MobileControlAction, input: unknown): Promise<unknown> => {
    switch (action) {
      case "mobiledevices": {
        const parsed = MobileControlDeviceInput.parse(input);
        const owner = ownerFor(parsed);
        const [devices, status] = await Promise.all([manager().list(), host.status()]);
        return {
          devices: devices.map(summary),
          lastUsed: lastDevice.get(owner.ownerId) ?? null,
          android: { ready: status.android.missing.length === 0, missing: status.android.missing },
          ios: {
            ready: status.ios.supported && status.ios.missing.length === 0,
            missing: status.ios.supported ? status.ios.missing : ["iOS Simulator needs a Mac with Xcode."],
          },
          ...(status.android.missing.length > 0 &&
          !setupUnavailable(status.host.os, status.host.arch, {
            adb: status.android.adb.found,
            emulator: status.android.emulator.found,
          })
            ? {
                setup: "Android setup needs the person: ask them to open the Mobile panel and accept the SDK licenses.",
              }
            : {}),
        };
      }
      case "mobileboot": {
        const parsed = MobileControlBootInput.parse(input);
        const owner = ownerFor(parsed);
        const device = await pickDevice(parsed, owner, {
          needOnline: false,
          ...(parsed.platform ? { platform: parsed.platform } : {}),
        });
        lease(device, owner);
        host.reveal({ deviceId: device.deviceId, worktreeId: worktreeFor(parsed).worktreeId });
        const preferredPort = emulatorPortFor(worktreeFor(parsed).worktreeId, host.worktrees());
        const boot = manager().boot(device.deviceId, {
          ...(parsed.window !== undefined ? { window: parsed.window } : {}),
          ...(parsed.wipeData !== undefined ? { wipeData: parsed.wipeData } : {}),
          ...(preferredPort !== undefined ? { preferredPort } : {}),
        });
        const finished = await Promise.race([
          boot.then((booted) => ({ booted })),
          sleep(bootWaitMs).then(() => undefined),
        ]);
        if (finished) return { device: summary(finished.booted) };
        // The boot keeps going; a later mobile_boot call waits on the same emulator process.
        boot.catch(() => undefined);
        return {
          device: summary({ ...device, state: "booting" }),
          booting: true,
          message: "The device is still booting. Call mobile_boot again with the same deviceId to keep waiting.",
        };
      }
      case "mobileshutdown": {
        const parsed = MobileControlDeviceInput.parse(input);
        const owner = ownerFor(parsed);
        const device = await pickDevice(parsed, owner, { needOnline: true });
        lease(device, owner);
        await manager().shutdown(device.deviceId);
        lastDevice.delete(owner.ownerId);
        return { shutdown: device.deviceId };
      }
      case "mobileinstall": {
        const parsed = MobileControlInstallInput.parse(input);
        const { device, driver } = await online(parsed);
        return { deviceId: device.deviceId, result: await driver.install(device, parsed.path) };
      }
      case "mobilelaunch": {
        const parsed = MobileControlLaunchInput.parse(input);
        const { device, driver } = await online(parsed);
        await driver.launch(device, parsed.appId, parsed.stop ? { stop: true } : {});
        host.reveal({ deviceId: device.deviceId, worktreeId: worktreeFor(parsed).worktreeId });
        return { deviceId: device.deviceId, launched: parsed.appId };
      }
      case "mobileopenurl": {
        const parsed = MobileControlOpenUrlInput.parse(input);
        const { device, driver } = await online(parsed);
        const metroPort = metroPortFor(worktreeFor(parsed).worktreeId, host.worktrees());
        const mapped8081To = await manager().mapMetro(device, parsed.url, metroPort);
        const result = await driver.openUrl(device, parsed.url);
        host.reveal({ deviceId: device.deviceId, worktreeId: worktreeFor(parsed).worktreeId });
        return { deviceId: device.deviceId, opened: parsed.url, ...result, ...(mapped8081To ? { mapped8081To } : {}) };
      }
      case "mobilesnapshot": {
        const parsed = MobileControlDeviceInput.parse(input);
        const { owner, device, driver } = await online(parsed);
        const tree = await driver.snapshot(device);
        trees.set(device.deviceId, { tree, ownerId: owner.ownerId });
        const size = await driver.screenSize(device).catch(() => undefined);
        return {
          deviceId: device.deviceId,
          platform: device.platform,
          ...(size ? { screen: size } : {}),
          units: device.platform === "ios" ? "points" : "pixels",
          elements: tree.nodes.length,
          tree: formatUiTree(tree) || "(The screen has no elements to act on.)",
        };
      }
      case "mobiletap": {
        const parsed = MobileControlTapInput.parse(input);
        const { owner, device, driver } = await online(parsed);
        const point = parsed.ref
          ? centerOf(resolveRef(device.deviceId, owner.ownerId, parsed.ref))
          : { x: parsed.x as number, y: parsed.y as number };
        await driver.tap(device, point.x, point.y, parsed.longPress === true);
        return { deviceId: device.deviceId, tapped: point, ...(parsed.ref ? { ref: parsed.ref } : {}) };
      }
      case "mobileswipe": {
        const parsed = MobileControlSwipeInput.parse(input);
        const { device, driver } = await online(parsed);
        let from: { x: number; y: number };
        let to: { x: number; y: number };
        if (parsed.direction) {
          const size = await driver.screenSize(device);
          ({ from, to } = swipeForDirection(parsed.direction, size));
        } else {
          from = { x: parsed.fromX as number, y: parsed.fromY as number };
          to = { x: parsed.toX as number, y: parsed.toY as number };
        }
        await driver.swipe(device, from, to, parsed.durationMs ?? 300);
        return { deviceId: device.deviceId, from, to };
      }
      case "mobiletype": {
        const parsed = MobileControlTypeInput.parse(input);
        const { owner, device, driver } = await online(parsed);
        if (parsed.ref) {
          const point = centerOf(resolveRef(device.deviceId, owner.ownerId, parsed.ref));
          await driver.tap(device, point.x, point.y, false);
        }
        await driver.type(device, parsed.text);
        return { deviceId: device.deviceId, typed: parsed.text.length };
      }
      case "mobilepress": {
        const parsed = MobileControlPressInput.parse(input);
        const { device, driver } = await online(parsed);
        await driver.press(device, parsed.button);
        return { deviceId: device.deviceId, pressed: parsed.button };
      }
      case "mobilerotate": {
        const parsed = MobileControlRotateInput.parse(input);
        const { device, driver } = await online(parsed);
        return { deviceId: device.deviceId, orientation: await driver.rotate(device, parsed.orientation) };
      }
      case "mobilescreenshot": {
        const parsed = MobileControlDeviceInput.parse(input);
        const { device, driver } = await online(parsed);
        const shot = await driver.screenshot(device);
        return {
          deviceId: device.deviceId,
          name: device.name,
          mimeType: "image/png",
          width: shot.width,
          height: shot.height,
          data: shot.data.toString("base64"),
        };
      }
      case "mobilelogs": {
        const parsed = MobileControlLogsInput.parse(input);
        const { device, driver } = await online(parsed);
        const lines = await driver.logs(device, {
          lines: Math.min(parsed.lines ?? MOBILE_LOG_DEFAULT_LINES, MOBILE_LOG_MAX_LINES),
          ...(parsed.appId ? { appId: parsed.appId } : {}),
          ...(parsed.filter ? { filter: parsed.filter } : {}),
        });
        return { deviceId: device.deviceId, lines: lines.length, log: clipLog(lines) };
      }
      case "mobilerelease": {
        const parsed = MobileControlDeviceInput.parse(input);
        const owner = ownerFor(parsed);
        const released = manager()
          .leases.heldBy(owner.ownerId)
          .filter((deviceId) => !parsed.deviceId || deviceId === parsed.deviceId)
          .filter((deviceId) => manager().leases.release(deviceId, owner.ownerId));
        return { released };
      }
      default:
        throw new BrowserControlError("This version of ZLI does not have that mobile tool yet.", 404);
    }
  };

  return async (action, input) => {
    const parsed = MobileControlAction.safeParse(action);
    if (!parsed.success) throw new BrowserControlError(`Unknown mobile action ${action}.`, 404);
    try {
      return await run(parsed.data, input);
    } catch (cause) {
      if (cause instanceof MobileDriverError) throw new BrowserControlError(cause.message, cause.status);
      throw cause;
    }
  };
}

/** A swipe across the middle 50% of the screen. "up" moves the finger up, which scrolls content down. */
export function swipeForDirection(
  direction: "up" | "down" | "left" | "right",
  size: { width: number; height: number },
): { from: { x: number; y: number }; to: { x: number; y: number } } {
  const cx = Math.round(size.width / 2);
  const cy = Math.round(size.height / 2);
  const dy = Math.round(size.height / 4);
  const dx = Math.round(size.width / 4);
  switch (direction) {
    case "up":
      return { from: { x: cx, y: cy + dy }, to: { x: cx, y: cy - dy } };
    case "down":
      return { from: { x: cx, y: cy - dy }, to: { x: cx, y: cy + dy } };
    case "left":
      return { from: { x: cx + dx, y: cy }, to: { x: cx - dx, y: cy } };
    case "right":
      return { from: { x: cx - dx, y: cy }, to: { x: cx + dx, y: cy } };
  }
}

/** The agent rereads a tool's output on every later request, so logs stay short: the newest lines, each cut. */
const MOBILE_LOG_DEFAULT_LINES = 100;
const MOBILE_LOG_MAX_LINES = 500;
const MOBILE_LOG_LINE_CHARS = 500;
const MOBILE_LOG_TOTAL_CHARS = 30_000;

export function clipLog(lines: readonly string[]): string {
  const kept: string[] = [];
  let total = 0;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const raw = lines[index] ?? "";
    const line = raw.length > MOBILE_LOG_LINE_CHARS ? `${raw.slice(0, MOBILE_LOG_LINE_CHARS)}…` : raw;
    if (total + line.length + 1 > MOBILE_LOG_TOTAL_CHARS) {
      kept.unshift(`(${index + 1} older lines left out)`);
      break;
    }
    kept.unshift(line);
    total += line.length + 1;
  }
  return kept.join("\n");
}
