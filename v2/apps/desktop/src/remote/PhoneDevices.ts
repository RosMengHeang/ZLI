import { randomUUID } from "node:crypto";
import type { MobileDevice, MobileStreamEvent } from "@zli-v2/contracts";
import type { DeviceEvent, DeviceRequest } from "@zli-v2/remote-protocol";
import type { DeviceManager } from "../mobile/DeviceManager.js";

export type PhoneDeviceHost = {
  manager: DeviceManager;
  approve: (name: string, phoneId: string) => Promise<boolean>;
  subscribe: (receive: (event: MobileStreamEvent) => void) => () => void;
  jpeg: (png: Buffer) => string;
};

export class PhoneDevices {
  readonly #viewer = `phone:${randomUUID()}`;
  #allowed = false;
  #closed = false;
  #watching: string | undefined;
  #unsubscribe: (() => void) | undefined;
  #timer: NodeJS.Timeout | undefined;
  #stills = false;
  #waitForKey = true;
  /** Frames were skipped while the connection was behind, and no key frame was asked for since. */
  #skipped = false;
  #pending = 0;
  #queue = Promise.resolve();

  constructor(
    private readonly host: PhoneDeviceHost,
    private readonly name: string,
    private readonly phoneId: string,
    private readonly send: (event: DeviceEvent) => void,
    private readonly congested: () => boolean,
  ) {}

  receive(request: DeviceRequest) {
    if (this.#pending >= 64) {
      this.send({ kind: "error", message: "Too many inputs. Reopen Devices." });
      this.close();
      return;
    }
    this.#pending++;
    this.#queue = this.#queue
      .then(async () => {
        if (!this.#closed) await this.#handle(request);
      })
      .catch((error: unknown) => {
        if (!this.#closed)
          this.send({ kind: "error", message: error instanceof Error ? error.message : "Device request failed." });
      })
      .finally(() => {
        this.#pending--;
      });
    return this.#queue;
  }

  close() {
    this.#closed = true;
    void this.#stop();
  }

  async #stop() {
    const id = this.#watching;
    this.#watching = undefined;
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    clearTimeout(this.#timer);
    this.#stills = false;
    this.#waitForKey = true;
    this.#skipped = false;
    if (!id) return;
    this.host.manager.leases.release(id, this.#viewer);
    await this.host.manager.stopStream(id, this.#viewer).catch(() => {});
  }

  #list(devices: MobileDevice[]) {
    if (!this.#closed)
      this.send({
        kind: "list",
        devices: devices
          .filter((d) => d.kind !== "physical")
          .map(({ deviceId, name, state, platform, kind, lease }) => ({
            deviceId,
            name,
            state,
            platform,
            kind,
            lease: lease && { ...lease, ownerId: lease.ownerId === this.#viewer ? "self" : "other" },
          })),
      });
  }

  async #handle(request: DeviceRequest) {
    const { manager } = this.host;
    if (!this.#allowed) {
      if (request.op !== "list") throw new Error("Request device access first.");
      this.#allowed = await this.host.approve(this.name, this.phoneId);
      if (this.#closed) return;
      if (!this.#allowed) {
        this.close();
        this.send({ kind: "error", message: "Desktop declined access. Close Devices and try again." });
        return;
      }
    }
    if (request.op === "list") return this.#list(await manager.list());
    if (request.op === "stop") return this.#stop();
    if (request.op === "input") {
      const { deviceId } = request.input;
      if (deviceId !== this.#watching || manager.leases.get(deviceId)?.ownerId !== this.#viewer)
        throw new Error("Take control before sending input.");
      return manager.panelInput(request.input);
    }
    const id = request.deviceId;
    const device = manager.cached().find((d) => d.deviceId === id && d.kind !== "physical");
    if (!device) throw new Error("Refresh the device list.");
    if (request.op === "boot" || request.op === "shutdown") {
      if (request.op === "boot") {
        if (device.state !== "shutdown") throw new Error("This device isn't shut down.");
        await manager.boot(id);
      } else {
        if (device.lease?.ownerId !== this.#viewer || this.#watching !== id)
          throw new Error("Take control before shutting down.");
        if (this.#watching === id) await this.#stop();
        if (this.#closed) return;
        await manager.shutdown(id);
      }
      return this.#list(await manager.list());
    }
    if (request.op === "watch") {
      await this.#stop();
      if (this.#closed) return;
      this.#watching = id;
      this.#unsubscribe = this.host.subscribe((event) => this.#stream(event));
      try {
        await manager.startStream(id, this.#viewer);
        if (this.#closed) await manager.stopStream(id, this.#viewer);
      } catch (error) {
        await this.#stop();
        throw error;
      }
      return this.#list(manager.cached());
    }
    if (this.#watching !== id) throw new Error("Open this device first.");
    if (request.op === "stills") {
      if (!this.#stills) {
        this.#stills = true;
        void this.#capture(id);
      }
      return;
    }
    if (request.op === "take") {
      manager.leases.acquire(id, { ownerId: this.#viewer, ownerLabel: this.name, kind: "person" });
    } else manager.leases.release(id, this.#viewer);
    this.#list(manager.cached());
  }

  async #capture(id: string) {
    try {
      const shot = await this.host.manager.screenshot(id);
      if (this.#watching !== id || !this.#stills) return;
      if (!this.congested())
        this.send({
          kind: "still",
          deviceId: id,
          width: shot.width,
          height: shot.height,
          data: this.host.jpeg(shot.data),
        });
      this.#timer = setTimeout(() => void this.#capture(id), 350);
    } catch {
      if (this.#watching === id && this.#stills)
        this.send({ kind: "error", message: "Could not capture the screen. Reopen the device." });
    }
  }

  #stream(event: MobileStreamEvent) {
    if (event.type === "info" || event.deviceId !== this.#watching) return;
    const { deviceId } = event;
    if (event.type === "ended") {
      this.send({ kind: "ended", deviceId, reason: event.reason });
      void this.#stop();
    } else if (event.type === "still") {
      if (!this.congested())
        this.send({
          kind: "still",
          deviceId,
          data: this.host.jpeg(Buffer.from(event.data, "base64")),
          width: event.width,
          height: event.height,
        });
    } else if (!this.#stills && event.type === "config") {
      this.#waitForKey = true;
      this.send({ kind: "video", deviceId, codec: event.codec, width: event.width, height: event.height });
    } else if (!this.#stills && event.type === "frame") {
      if (this.congested()) {
        this.#waitForKey = true;
        this.#skipped = true;
        return;
      }
      if (this.#waitForKey && !event.key) {
        if (this.#skipped) this.host.manager.requestKeyFrame(deviceId);
        this.#skipped = false;
        return;
      }
      this.#waitForKey = false;
      this.#skipped = false;
      this.send({
        kind: "frame",
        deviceId,
        data: Buffer.from(event.data).toString("base64"),
        key: event.key,
        timestamp: event.timestamp,
      });
    }
  }
}
