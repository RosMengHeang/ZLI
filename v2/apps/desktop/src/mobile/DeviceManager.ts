import {
  METRO_DEFAULT_PORT,
  type MobileDevice,
  type MobilePanelInput,
  type MobilePlatform,
  type MobileStreamEvent,
  type MobileStreamInfo,
} from "@zli-v2/contracts";
import type { AndroidDriver } from "./AndroidDriver.js";
import { ANDROID_KEYCODES, reverseExtra } from "./adb.js";
import { sshHostName } from "./CommandHost.js";
import { DeviceLeases, type LeaseOwner } from "./DeviceLeases.js";
import { raiseEmulatorPriority } from "./emulatorPriority.js";
import {
  type BootOptions,
  type DriverDevice,
  type MobileDriver,
  MobileDriverError,
  type Screenshot,
} from "./MobileDriver.js";
import {
  encodeInjectKeycode,
  encodeInjectScroll,
  encodeInjectText,
  encodeInjectTouch,
  encodeResetVideo,
  encodeRotateDevice,
  h264CodecString,
  KeyAction,
  MotionAction,
  POINTER_ID_GENERIC_FINGER,
  type VideoEvent,
} from "./scrcpy/protocol.js";
import { ScrcpySession, type ScrcpySessionOptions } from "./scrcpy/ScrcpySession.js";

export type MobileStreamMessage = MobileStreamEvent;

/** A video source the panel can stop, such as idb's H.264 stream of a simulator. */
export type VideoSession = { close(reason?: string): Promise<void>; readonly closed: boolean };

/** Starts live video for an iOS simulator, or throws to leave it on screenshots. */
export type IosVideoStarter = (
  device: MobileDevice,
  handlers: { onVideo(event: VideoEvent): void; onClose(reason: string): void },
) => Promise<VideoSession>;

export type DeviceManagerEvents = {
  readonly devices?: (devices: MobileDevice[]) => void;
  /** `viewers` are the windows showing the stream; no other window needs its frames. */
  readonly stream?: (message: MobileStreamMessage, viewers: ReadonlySet<string>) => void;
};

export type DeviceManagerDeps = {
  readonly android: AndroidDriver;
  readonly ios: MobileDriver;
  /** Resolves the verified scrcpy server file, downloading it the first time. */
  readonly scrcpyServer: () => Promise<string>;
  readonly events?: DeviceManagerEvents;
  readonly leases?: DeviceLeases;
  readonly startScrcpy?: (options: ScrcpySessionOptions) => Promise<Pick<ScrcpySession, "send" | "close" | "closed">>;
  readonly stillIntervalMs?: number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly now?: () => number;
  /** Present only while the iOS video path is turned on. Without it simulators show as screenshots. */
  readonly iosVideo?: IosVideoStarter;
};

type Stream = {
  readonly deviceId: string;
  /** The windows showing this stream. It stops when the last one stops. */
  readonly viewers: Set<string>;
  /** Settles once the stream knows whether it carries video or screenshots. */
  ready?: Promise<MobileStreamInfo>;
  started: boolean;
  mode: "video" | "stills";
  width: number;
  height: number;
  session?: Pick<ScrcpySession, "send" | "close" | "closed">;
  /** Live video that carries no input, so input still goes through the driver. */
  video?: VideoSession;
  stopped: boolean;
  /** Ends live video nobody watches, unless someone comes back first. */
  linger?: ReturnType<typeof setTimeout> | undefined;
  /** Until when screenshots are taken faster, because the person just used the device. */
  activeUntil: number;
  /** Ends the wait between screenshots early. */
  wake?: (() => void) | undefined;
  /** The screenshot viewers have, so an unchanged screen is not sent again. */
  lastStill?: Buffer | undefined;
  /** Tap units per screenshot pixel, for the screenshot size it was measured at. */
  scale?: { width: number; height: number; x: number; y: number };
  /** Where a stills-mode touch started, to tell a tap from a swipe on release. */
  touchStart?: { x: number; y: number; at: number } | undefined;
};

/** The viewer a stream is started for when the caller does not name one. */
export const PANEL_VIEWER = "panel";
const TAP_SLOP_PX = 12;
const DEFAULT_LOG_LINES = 200;
/** Simulator screenshots are cheap, so for a few seconds after input they come about three times a second. */
const ACTIVE_STILL_MS = 300;
const ACTIVE_WINDOW_MS = 3_000;
/** Live video goes on this long after its last viewer left, so opening the panel again shows the device at once. */
const LINGER_MS = 30_000;
const IOS_STILLS_REASON =
  "iOS simulators are shown as screenshots, about one a second, and faster for a few seconds after you use them.";

/** Every device ZLI can see, who holds each one, and the live view the Mobile panel shows. */
export class DeviceManager {
  readonly #deps: DeviceManagerDeps;
  readonly leases: DeviceLeases;
  readonly #streams = new Map<string, Stream>();
  #devices: DriverDevice[] = [];
  #listing: Promise<MobileDevice[]> | undefined;
  readonly #refreshing = new Map<MobilePlatform, Promise<void>>();
  /** Devices whose boot was stopped by a shutdown, so the boot reports a cancel instead of a failure. */
  readonly #cancelledBoots = new Set<string>();
  /** The 8081 mapping each device carries, with the lease holder who set it, so it can be undone on handover. */
  readonly #metroMaps = new Map<string, { readonly ownerKey: string; readonly port: number }>();

  constructor(deps: DeviceManagerDeps) {
    this.#deps = deps;
    this.leases = deps.leases ?? new DeviceLeases({ onChange: () => this.#publish() });
  }

  get drivers(): readonly MobileDriver[] {
    return [this.#deps.android, this.#deps.ios];
  }

  /** The devices from the last list, with current leases. */
  cached(): MobileDevice[] {
    return this.#devices.map((device) => ({ ...device, lease: this.leases.get(device.deviceId) }));
  }

  /** Concurrent callers share one listing, since each one runs adb and simctl. */
  list(): Promise<MobileDevice[]> {
    this.#listing ??= (async () => {
      try {
        await Promise.all(this.drivers.map((driver) => this.#refresh(driver)));
        return this.cached();
      } finally {
        this.#listing = undefined;
      }
    })();
    return this.#listing;
  }

  /** Reads one platform's devices again, and tells the windows only when something about them changed. */
  #refresh(driver: MobileDriver): Promise<void> {
    const running = this.#refreshing.get(driver.platform);
    if (running) return running;
    const refresh = (async () => {
      try {
        const listed = await driver.list().catch((): DriverDevice[] => []);
        const known = this.#devices.filter((device) => device.platform === driver.platform);
        if (JSON.stringify(listed) === JSON.stringify(known)) return;
        this.#devices = this.drivers.flatMap(({ platform }) =>
          platform === driver.platform ? listed : this.#devices.filter((device) => device.platform === platform),
        );
        this.#publish();
      } finally {
        this.#refreshing.delete(driver.platform);
      }
    })();
    this.#refreshing.set(driver.platform, refresh);
    return refresh;
  }

  /** One device, read again. Only its own platform is listed, so an Android tap never waits for a Mac over SSH. */
  async lookup(deviceId: string): Promise<MobileDevice | undefined> {
    await this.#refresh(deviceId.startsWith("ios:") ? this.#deps.ios : this.#deps.android);
    return this.cached().find((candidate) => candidate.deviceId === deviceId);
  }

  async find(deviceId: string): Promise<MobileDevice> {
    const device = await this.lookup(deviceId);
    if (!device) throw new MobileDriverError(`No device ${deviceId}. List devices with mobile_devices.`, 404);
    return device;
  }

  /** The device behind a running stream. The stream ends when the device goes away, so it needs no new listing. */
  #streamed(deviceId: string): MobileDevice | undefined {
    const stream = this.#streams.get(deviceId);
    if (!stream?.started || stream.stopped) return undefined;
    return this.cached().find((device) => device.deviceId === deviceId && device.state === "online");
  }

  driverFor(device: Pick<MobileDevice, "platform">): MobileDriver {
    return device.platform === "android" ? this.#deps.android : this.#deps.ios;
  }

  async boot(deviceId: string, options: BootOptions = {}): Promise<MobileDevice> {
    const device = await this.find(deviceId);
    this.#devices = this.#devices.map((entry) =>
      entry.deviceId === deviceId ? { ...entry, state: "booting" } : entry,
    );
    this.#publish();
    this.#cancelledBoots.delete(deviceId);
    try {
      await this.driverFor(device).boot(device, options);
    } catch (cause) {
      if (this.#cancelledBoots.has(deviceId)) throw new MobileDriverError(`Booting ${device.name} was cancelled.`, 409);
      throw cause;
    } finally {
      this.#cancelledBoots.delete(deviceId);
      await this.list();
    }
    return this.find(deviceId);
  }

  /** Shuts a device down, or cancels its boot while it is still booting. */
  async shutdown(deviceId: string): Promise<void> {
    const device = await this.find(deviceId);
    const booting = device.state === "booting";
    if (booting) this.#cancelledBoots.add(deviceId);
    try {
      await this.stopStream(deviceId);
      await this.driverFor(device).shutdown(device);
    } catch (cause) {
      if (booting) this.#cancelledBoots.delete(deviceId);
      throw cause;
    }
    // The mapping dies with the device, so dropping the record is enough.
    this.#metroMaps.delete(deviceId);
    this.leases.release(deviceId);
    await this.list();
  }

  /** Person-side lease: taking over replaces any agent's lease until the person hands the device back. */
  takeOver(deviceId: string): void {
    this.leases.acquire(deviceId, PERSON);
  }

  release(deviceId: string): void {
    this.leases.release(deviceId);
  }

  acquireForAgent(deviceId: string, owner: LeaseOwner): void {
    this.leases.acquire(deviceId, owner);
  }

  async screenshot(deviceId: string): Promise<Screenshot> {
    const device = this.#streamed(deviceId) ?? (await this.find(deviceId));
    return this.driverFor(device).screenshot(device);
  }

  /**
   * Starts a live view of the device for one viewer, such as the Mobile panel or a pop-out window. Android uses
   * scrcpy's H.264 stream; when scrcpy cannot start, and always on iOS, viewers get screenshots instead, about
   * once a second. Viewers share one stream, which runs until the last of them stops it.
   */
  async startStream(deviceId: string, viewer: string = PANEL_VIEWER): Promise<MobileStreamInfo> {
    const existing = this.#streams.get(deviceId);
    if (existing && !existing.stopped) {
      const wasStarted = existing.started;
      clearTimeout(existing.linger);
      existing.viewers.add(viewer);
      const info = existing.ready ? await existing.ready : this.#info(existing);
      // It stopped showing the device while waiting, and must not start it again.
      if (!existing.viewers.has(viewer)) return info;
      if (this.#streams.get(deviceId) !== existing) return this.startStream(deviceId, viewer);
      if (!wasStarted) return info;
      // A window that joins, or that reloaded under the same viewer, has none of what the others already got.
      if (info.mode !== "video") {
        if (existing.lastStill) this.#sendStill(existing, existing.lastStill, new Set([viewer]));
        return info;
      }
      // Its decoder has missed the codec config and would wait for the next key frame, which can be seconds away,
      // so the device sends both again. Where that cannot be asked, the video starts over for every viewer. The new
      // stream takes the old one's place at once, so a window that stops meanwhile is still taken off it.
      if (existing.session?.send(encodeResetVideo())) {
        this.#deps.events?.stream?.({ type: "info", info }, new Set([viewer]));
        return info;
      }
      const closing = this.#close(existing, "Another window started showing this device.");
      return this.#open(deviceId, existing.viewers, closing);
    }
    return this.#open(deviceId, new Set([viewer]));
  }

  /**
   * Stops one viewer's share of the stream, and the stream itself once no viewer is left. Without a viewer the
   * stream stops for everyone, as it must when the device shuts down.
   */
  async stopStream(deviceId: string, viewer?: string): Promise<void> {
    const stream = this.#streams.get(deviceId);
    if (!stream) return;
    if (viewer !== undefined) {
      stream.viewers.delete(viewer);
      if (stream.viewers.size > 0) return;
      if (stream.session && stream.mode === "video" && !stream.stopped) {
        clearTimeout(stream.linger);
        stream.linger = setTimeout(() => {
          if (stream.viewers.size === 0) void this.#close(stream, "The panel stopped showing this device.");
        }, LINGER_MS);
        stream.linger.unref?.();
        return;
      }
    }
    // A window still waiting for the stream to start sees that it was taken off, and does not start it again.
    stream.viewers.clear();
    await this.#close(stream, "The panel stopped showing this device.");
  }

  /** Asks live Android video for a key frame, for a viewer that skipped frames. Left alone, one comes every ten seconds. */
  requestKeyFrame(deviceId: string): void {
    this.#streams.get(deviceId)?.session?.send(encodeResetVideo());
  }

  /** How many viewers share the device's stream, 0 when it is not running. */
  viewerCount(deviceId: string): number {
    const stream = this.#streams.get(deviceId);
    return stream && !stream.stopped ? stream.viewers.size : 0;
  }

  async #close(stream: Stream, reason: string): Promise<void> {
    stream.stopped = true;
    clearTimeout(stream.linger);
    stream.wake?.();
    if (this.#streams.get(stream.deviceId) === stream) this.#streams.delete(stream.deviceId);
    await stream.session?.close(reason);
    await stream.video?.close(reason);
  }

  /** `previous` is the stream this one replaces, which has to let go of the device first. */
  #open(deviceId: string, viewers: Set<string>, previous?: Promise<void>): Promise<MobileStreamInfo> {
    const stream: Stream = {
      deviceId,
      viewers,
      started: false,
      mode: "stills",
      width: 0,
      height: 0,
      stopped: false,
      activeUntil: 0,
    };
    this.#streams.set(deviceId, stream);
    const ready = this.#start(stream, previous).finally(() => {
      stream.started = true;
    });
    stream.ready = ready;
    ready.catch(() => {
      if (this.#streams.get(deviceId) === stream) this.#streams.delete(deviceId);
      stream.stopped = true;
    });
    return ready;
  }

  async #start(stream: Stream, previous?: Promise<void>): Promise<MobileStreamInfo> {
    await previous;
    const device = await this.find(stream.deviceId);
    if (device.state !== "online") throw new MobileDriverError(`${device.name} is not running.`, 409);
    let fallbackReason: string | undefined;
    if (device.platform === "android") {
      try {
        await this.#startVideo(device, stream);
      } catch (cause) {
        fallbackReason = `Live video is unavailable, so the panel shows screenshots: ${cause instanceof Error ? cause.message : String(cause)}`;
      }
    } else if (this.#deps.iosVideo) {
      try {
        await this.#startIosVideo(device, stream, this.#deps.iosVideo);
      } catch (cause) {
        fallbackReason = `Live video from idb is unavailable, so the panel shows screenshots: ${cause instanceof Error ? cause.message : String(cause)}`;
      }
    } else {
      fallbackReason = device.host
        ? `Simulators on ${sshHostName(device.host)} are shown as screenshots over SSH, about one a second, and faster for a few seconds after you use them.`
        : IOS_STILLS_REASON;
    }
    if (stream.mode === "stills") void this.#pollStills(device, stream);
    const info = { ...this.#info(stream), ...(fallbackReason ? { fallbackReason: fallbackReason.slice(0, 500) } : {}) };
    this.#deps.events?.stream?.({ type: "info", info }, stream.viewers);
    return info;
  }

  /** Input from the person in the Mobile panel. An agent's lease blocks it until the person takes over. */
  async panelInput(input: MobilePanelInput): Promise<void> {
    this.#refuseWhileAgentHolds(input.deviceId);
    const stream = this.#streams.get(input.deviceId);
    const session = stream?.session && !stream.session.closed ? stream.session : undefined;
    if (stream && session) {
      for (const message of scrcpyMessagesFor(input, stream)) session.send(message);
      return;
    }
    if (input.type === "touch" && input.action !== "up") {
      this.#stillsPress(stream, input);
      return;
    }
    const device = this.#streamed(input.deviceId) ?? (await this.find(input.deviceId));
    const driver = this.driverFor(device);
    try {
      switch (input.type) {
        case "touch":
          await this.#stillsRelease(device, driver, stream, input);
          return;
        case "scroll":
          // The panel only sends wheel notches while scrcpy is live; one that lands as it closes has no target.
          return;
        case "text":
          await driver.type(device, input.text);
          return;
        case "button":
          await driver.press(device, input.button);
          return;
        case "rotate":
          await driver.rotate(device, undefined);
          return;
      }
    } finally {
      this.#markActive(device);
    }
  }

  /** Opens a URL from the Mobile panel. On Android a localhost URL's port is forwarded to the device first. */
  async openUrl(
    deviceId: string,
    url: string,
    options: { metroPort?: number } = {},
  ): Promise<{ reversedPort?: number; mapped8081To?: number }> {
    const { device, driver } = await this.#forPanel(deviceId);
    try {
      const mapped8081To = await this.mapMetro(device, url, options.metroPort);
      return { ...(await driver.openUrl(device, url)), ...(mapped8081To ? { mapped8081To } : {}) };
    } finally {
      this.#markActive(device);
    }
  }

  /**
   * On an Android emulator opening a worktree's Metro port, also maps the emulator's localhost:8081 to that port,
   * so an app built for 8081 loads this worktree's bundle. Returns the port it mapped to, or undefined.
   */
  async mapMetro(device: MobileDevice, url: string, metroPort: number | undefined): Promise<number | undefined> {
    if (device.platform !== "android") return undefined;
    const port = reverseExtra(url, device.kind === "emulator", metroPort);
    if (port === undefined) return undefined;
    try {
      await this.#deps.android.reverse(device, METRO_DEFAULT_PORT, port);
      this.#metroMaps.set(device.deviceId, { ownerKey: this.#leaseKey(device.deviceId), port });
      return port;
    } catch {
      // The worktree's own URL still opens; only apps that ignore it and dial 8081 miss out.
      return undefined;
    }
  }

  /**
   * The person and "no lease" share one key: taking over must not undo a mapping the person just opened with.
   * An agent's key is its own, so its mapping is undone when its lease lapses or the device changes hands.
   */
  #leaseKey(deviceId: string): string {
    const lease = this.leases.get(deviceId);
    return lease?.kind === "agent" ? lease.ownerId : "person";
  }

  /** Undoes the 8081 mapping once the lease holder who set it no longer holds the device. */
  #undoStaleMaps(): void {
    for (const [deviceId, map] of this.#metroMaps) {
      if (this.#leaseKey(deviceId) === map.ownerKey) continue;
      this.#metroMaps.delete(deviceId);
      const device = this.#devices.find((entry) => entry.deviceId === deviceId);
      // An offline device lost the mapping with its adb connection; there is nothing to undo.
      if (device?.state !== "online") continue;
      void this.#deps.android.removeReverse(device, METRO_DEFAULT_PORT).catch(() => undefined);
    }
  }

  async launch(deviceId: string, appId: string, options: { stop?: boolean } = {}): Promise<void> {
    const { device, driver } = await this.#forPanel(deviceId);
    try {
      await driver.launch(device, appId, options.stop ? { stop: true } : {});
    } finally {
      this.#markActive(device);
    }
  }

  async logs(deviceId: string, query: { appId?: string; lines?: number; filter?: string } = {}): Promise<string[]> {
    const { device, driver } = await this.#forPanel(deviceId);
    return driver.logs(device, {
      lines: query.lines ?? DEFAULT_LOG_LINES,
      ...(query.appId ? { appId: query.appId } : {}),
      ...(query.filter ? { filter: query.filter } : {}),
    });
  }

  async dispose(): Promise<void> {
    this.leases.dispose();
    await Promise.all([...this.#streams.keys()].map((deviceId) => this.stopStream(deviceId)));
    await Promise.all(this.drivers.map((driver) => driver.dispose().catch(() => undefined)));
  }

  async #startVideo(device: MobileDevice, stream: Stream): Promise<void> {
    const connection = await this.#deps.android.connection(device);
    const serverPath = await this.#deps.scrcpyServer();
    if (stream.stopped) return;
    if (device.kind === "emulator") void raiseEmulatorPriority(connection.runner, connection.serial);
    const start = this.#deps.startScrcpy ?? ScrcpySession.start;
    stream.session = await start({
      ...connection,
      serverPath,
      onVideo: this.#videoEvents(device, stream),
      onClose: (reason) => this.#videoEnded(device, stream, reason),
    });
    if (stream.stopped) {
      await stream.session.close();
      return;
    }
    stream.mode = "video";
  }

  /**
   * iOS video carries no input channel, so taps still go through idb like screenshot mode. The stream has no
   * session event with its size, so one screenshot gives the frame size touches are measured in.
   */
  async #startIosVideo(device: MobileDevice, stream: Stream, start: IosVideoStarter): Promise<void> {
    const shot = await this.driverFor(device).screenshot(device);
    stream.width = shot.width;
    stream.height = shot.height;
    stream.video = await start(device, {
      onVideo: this.#videoEvents(device, stream),
      onClose: (reason) => this.#videoEnded(device, stream, reason),
    });
    if (stream.stopped) {
      await stream.video.close();
      return;
    }
    stream.mode = "video";
  }

  #videoEnded(device: MobileDevice, stream: Stream, reason: string): void {
    if (stream.stopped) return;
    stream.stopped = true;
    clearTimeout(stream.linger);
    if (this.#streams.get(device.deviceId) === stream) this.#streams.delete(device.deviceId);
    this.#deps.events?.stream?.({ type: "ended", deviceId: device.deviceId, reason }, stream.viewers);
  }

  /** Turns scrcpy's or idb's frames into the config and frame events the panel decodes. */
  #videoEvents(device: MobileDevice, stream: Stream): (event: VideoEvent) => void {
    let codec: string | undefined;
    return (event: VideoEvent) => {
      if (stream.stopped) return;
      if (event.type === "frame" && !event.config && stream.viewers.size === 0) return;
      if (event.type === "session") {
        stream.width = event.width;
        stream.height = event.height;
        if (codec)
          this.#deps.events?.stream?.(
            {
              type: "config",
              deviceId: device.deviceId,
              codec,
              width: event.width,
              height: event.height,
            },
            stream.viewers,
          );
        return;
      }
      if (event.type !== "frame") return;
      if (event.config) {
        const next = h264CodecString(event.config);
        if (next) {
          codec = next;
          this.#deps.events?.stream?.(
            {
              type: "config",
              deviceId: device.deviceId,
              codec,
              width: stream.width,
              height: stream.height,
            },
            stream.viewers,
          );
        }
      }
      this.#deps.events?.stream?.(
        {
          type: "frame",
          deviceId: device.deviceId,
          key: event.key,
          timestamp: Number(event.pts),
          // A copy, because IPC clones a view's whole backing buffer, and small Buffers share an 8 KiB pool.
          data: new Uint8Array(event.data),
        },
        stream.viewers,
      );
    };
  }

  async #pollStills(device: MobileDevice, stream: Stream): Promise<void> {
    const driver = this.driverFor(device);
    const sleep =
      this.#deps.sleep ?? ((milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    let failures = 0;
    while (!stream.stopped) {
      try {
        const shot = await driver.screenshot(device);
        if (stream.stopped) break;
        stream.width = shot.width;
        stream.height = shot.height;
        failures = 0;
        if (!stream.lastStill?.equals(shot.data)) {
          stream.lastStill = shot.data;
          this.#sendStill(stream, shot.data, stream.viewers);
        }
      } catch (cause) {
        failures += 1;
        if (failures >= 3) {
          stream.stopped = true;
          this.#streams.delete(device.deviceId);
          this.#deps.events?.stream?.(
            {
              type: "ended",
              deviceId: device.deviceId,
              reason: `Screenshots stopped working: ${cause instanceof Error ? cause.message : String(cause)}`,
            },
            stream.viewers,
          );
          break;
        }
      }
      if (stream.stopped) break;
      const idle = this.#deps.stillIntervalMs ?? 1_000;
      const active = device.platform === "ios" && this.#now() < stream.activeUntil;
      await Promise.race([
        sleep(active ? Math.min(idle, ACTIVE_STILL_MS) : idle),
        new Promise<void>((resolve) => {
          stream.wake = resolve;
        }),
      ]);
      stream.wake = undefined;
    }
  }

  #sendStill(stream: Stream, still: Buffer, viewers: ReadonlySet<string>): void {
    const { deviceId, width, height } = stream;
    this.#deps.events?.stream?.({ type: "still", deviceId, data: still.toString("base64"), width, height }, viewers);
  }

  /** After input on a simulator shown as screenshots, the next one comes now and the following ones faster. */
  #markActive(device: MobileDevice): void {
    const stream = this.#streams.get(device.deviceId);
    if (stream?.mode !== "stills" || device.platform !== "ios") return;
    stream.activeUntil = this.#now() + ACTIVE_WINDOW_MS;
    stream.wake?.();
  }

  #now(): number {
    return this.#deps.now?.() ?? Date.now();
  }

  #stillsPress(stream: Stream | undefined, input: Extract<MobilePanelInput, { type: "touch" }>): void {
    if (!stream) throw new MobileDriverError("Open the device in the Mobile panel first.", 409);
    if (input.action === "down") stream.touchStart = { x: input.x, y: input.y, at: Date.now() };
  }

  async #stillsRelease(
    device: MobileDevice,
    driver: MobileDriver,
    stream: Stream | undefined,
    input: Extract<MobilePanelInput, { type: "touch" }>,
  ): Promise<void> {
    if (!stream) throw new MobileDriverError("Open the device in the Mobile panel first.", 409);
    if (!stream.touchStart) return;
    const start = stream.touchStart;
    stream.touchStart = undefined;
    const scale = await this.#stillScale(device, driver, stream);
    const from = { x: start.x * scale.x, y: start.y * scale.y };
    const to = { x: input.x * scale.x, y: input.y * scale.y };
    const moved = Math.hypot(input.x - start.x, input.y - start.y);
    const elapsed = Date.now() - start.at;
    if (moved < TAP_SLOP_PX) await driver.tap(device, from.x, from.y, elapsed > 600);
    else await driver.swipe(device, from, to, Math.min(2_000, Math.max(100, elapsed)));
  }

  /** Screenshots are in pixels; iOS taps are in points, so stills coordinates are scaled to the driver's unit. */
  async #stillScale(device: MobileDevice, driver: MobileDriver, stream: Stream): Promise<{ x: number; y: number }> {
    if (device.platform === "android" || stream.width === 0) return { x: 1, y: 1 };
    const { width, height, scale } = stream;
    if (scale?.width === width && scale.height === height) return scale;
    const size = await driver.screenSize(device);
    const measured = { width, height, x: size.width / width, y: size.height / height };
    // Reading the size takes idb a whole screen description, so a good one is kept. A point is 2 or 3 pixels on every
    // simulator. Anything else is a description without the full screen, or the screenshot's own size when idb had none.
    const fits = (pixels: number) =>
      Math.abs(measured.x * pixels - 1) < 0.01 && Math.abs(measured.y * pixels - 1) < 0.01;
    if (fits(2) || fits(3)) stream.scale = measured;
    return measured;
  }

  #refuseWhileAgentHolds(deviceId: string): void {
    const lease = this.leases.get(deviceId);
    if (lease?.kind === "agent")
      throw new MobileDriverError(
        `${lease.ownerLabel || "An agent"} is driving this device. Take over to use it.`,
        409,
      );
  }

  /** A running device for a panel action from a mobile dev feature, refused while an agent holds it. */
  panelDevice(deviceId: string): Promise<{ device: MobileDevice; driver: MobileDriver }> {
    return this.#forPanel(deviceId);
  }

  /** A running device for a panel action, refused while an agent holds it, like panel input. */
  async #forPanel(deviceId: string): Promise<{ device: MobileDevice; driver: MobileDriver }> {
    this.#refuseWhileAgentHolds(deviceId);
    const device = await this.find(deviceId);
    if (device.state !== "online") throw new MobileDriverError(`${device.name} is not running.`, 409);
    return { device, driver: this.driverFor(device) };
  }

  #info(stream: Stream): MobileStreamInfo {
    return { deviceId: stream.deviceId, mode: stream.mode, width: stream.width, height: stream.height };
  }

  #publish(): void {
    this.#undoStaleMaps();
    this.#deps.events?.devices?.(this.cached());
  }
}

export const PERSON: LeaseOwner = { ownerId: "person", ownerLabel: "You", kind: "person" };

/** The scrcpy control messages for one panel input, in the stream's frame coordinates. */
export function scrcpyMessagesFor(input: MobilePanelInput, frame: { width: number; height: number }): Buffer[] {
  switch (input.type) {
    case "touch": {
      const action = MotionAction[input.action];
      return [
        encodeInjectTouch({
          action,
          pointerId: POINTER_ID_GENERIC_FINGER,
          position: { x: input.x, y: input.y, width: frame.width, height: frame.height },
          pressure: input.action === "up" ? 0 : 1,
          // Buttons describe mouse input; a finger on a touchscreen carries none.
          actionButton: 0,
          buttons: 0,
        }),
      ];
    }
    case "scroll":
      return [
        encodeInjectScroll({
          position: { x: input.x, y: input.y, width: frame.width, height: frame.height },
          // Android counts up as positive, the opposite of a web page's wheel.
          hscroll: input.dx,
          vscroll: -input.dy,
          buttons: 0,
        }),
      ];
    case "text":
      return [encodeInjectText(input.text)];
    case "button": {
      const keycode = ANDROID_KEYCODES[input.button];
      return [encodeInjectKeycode(KeyAction.down, keycode), encodeInjectKeycode(KeyAction.up, keycode)];
    }
    case "rotate":
      return [encodeRotateDevice()];
  }
}
