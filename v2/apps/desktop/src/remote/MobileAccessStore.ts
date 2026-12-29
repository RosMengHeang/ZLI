import { readFile } from "node:fs/promises";

import {
  AlertChoices,
  generateKeyPair,
  type KeyPair,
  keyPairFromSecret,
  NotificationContent,
  PushPlatform,
  PushToken,
  type RandomBytes,
} from "@zli-v2/remote-protocol";
import * as z from "zod";

import { writeJsonFile } from "../storage/writeJsonFile.js";

/** Seals the desktop's secret key at rest. Electron's safeStorage when the OS keychain is available. */
export interface SecretCodec {
  protectSettings?: boolean;
  seal(secret: Uint8Array): string;
  /** Throws when the sealed text cannot be opened, for example after the OS keychain was reset. */
  open(sealed: string): Uint8Array;
}

const StoredDevice = z.object({
  deviceId: z.string().min(1).max(100),
  name: z.string().min(1).max(60),
  /** The phone's long-lived X25519 public key, which every resumed handshake must match. */
  publicKey: z.string().min(1).max(100),
  /** SHA-256 of the device credential, base64url. */
  credentialHash: z.string().min(1).max(100),
  pairedAt: z.string().datetime({ offset: true }),
  lastSeenAt: z.string().datetime({ offset: true }).optional(),
  lastRoute: z.enum(["lan", "relay"]).optional(),
  /** Where Expo delivers push notifications for this phone, set by the phone itself. */
  push: z
    .object({
      token: PushToken,
      platform: PushPlatform,
      content: NotificationContent.optional(),
      alerts: AlertChoices.optional(),
    })
    .optional(),
});
export type StoredDevice = z.infer<typeof StoredDevice>;
export type DevicePush = NonNullable<StoredDevice["push"]>;

const StoredSettings = z.object({
  enabled: z.boolean().default(false),
  port: z.number().int().min(1).max(65_535).optional(),
  desktopKey: z.string().min(1).max(4_000).optional(),
  devices: z.array(StoredDevice).max(100).default([]),
  previewTunnel: z.boolean().default(true),
  /** Whether phones see chats on the desktop's other machines. Off until the person asks for it. */
  otherMachines: z.boolean().default(false),
  relay: z
    .object({ enabled: z.boolean().default(false), remoteTerminalInput: z.boolean().default(false) })
    .default({ enabled: false, remoteTerminalInput: false }),
  /** Sealed like the desktop key. The relay room id is derived from it, so a new secret means a new room. */
  relaySecret: z.string().min(1).max(4_000).optional(),
});
type StoredSettings = z.infer<typeof StoredSettings>;
export type RelaySettings = StoredSettings["relay"];

function samePush(left: DevicePush | undefined, right: DevicePush | undefined): boolean {
  return (
    left?.token === right?.token &&
    left?.platform === right?.platform &&
    left?.content === right?.content &&
    left?.alerts?.needsYou === right?.alerts?.needsYou &&
    left?.alerts?.finished === right?.alerts?.finished &&
    left?.alerts?.failed === right?.alerts?.failed
  );
}

const MAX_DEVICES = 20;
const RELAY_SECRET_BYTES = 32;
const RELAY_OFF: RelaySettings = { enabled: false, remoteTerminalInput: false };

function emptySettings(): StoredSettings {
  return { enabled: false, devices: [], previewTunnel: true, otherMachines: false, relay: { ...RELAY_OFF } };
}

/**
 * Phone access settings: whether it is on, the port, the desktop's key pair, and paired phones.
 * The file holds a secret key, so it is written readable by the owner only.
 */
export class MobileAccessStore {
  #settings: StoredSettings = emptySettings();
  #keyPair: KeyPair | undefined;
  #relaySecret: Uint8Array | undefined;
  #writing: Promise<void> = Promise.resolve();
  #locked = false;

  constructor(
    private readonly path: string,
    private readonly codec: SecretCodec,
    private readonly random: RandomBytes,
  ) {}

  async load(): Promise<void> {
    let migrate = false;
    this.#locked = false;
    this.#keyPair = undefined;
    this.#relaySecret = undefined;
    this.#settings = emptySettings();
    let raw: unknown;
    try {
      raw = JSON.parse(await readFile(this.path, "utf8"));
    } catch (error) {
      if (this.codec.protectSettings && (error as NodeJS.ErrnoException).code !== "ENOENT") this.#locked = true;
      return;
    }
    try {
      if (raw && typeof raw === "object" && "protectedSettings" in raw) {
        const bytes = this.codec.open(z.string().parse(raw.protectedSettings));
        raw = JSON.parse(new TextDecoder().decode(bytes));
      } else {
        migrate = this.codec.protectSettings === true;
      }
      this.#settings = StoredSettings.parse(raw);
    } catch {
      this.#locked = true;
      return;
    }
    if (this.#settings.desktopKey) {
      try {
        this.#keyPair = keyPairFromSecret(this.codec.open(this.#settings.desktopKey));
      } catch {
        if (this.codec.protectSettings) return this.#lock();
        // Phones paired with the lost key can never finish a handshake again, so they go too.
        this.#settings = { ...this.#settings, desktopKey: undefined, devices: [] };
      }
    }
    if (this.#settings.relaySecret) {
      try {
        this.#relaySecret = this.codec.open(this.#settings.relaySecret);
      } catch {
        if (this.codec.protectSettings) return this.#lock();
        // The room id came from the lost secret, so phones could not find it again anyway.
        this.#settings = { ...this.#settings, relay: { ...RELAY_OFF }, relaySecret: undefined };
      }
    } else if (this.#settings.relay.enabled) {
      this.#settings = { ...this.#settings, relay: { ...RELAY_OFF } };
    }
    if (migrate) {
      try {
        if (this.#keyPair) this.#settings.desktopKey = this.codec.seal(this.#keyPair.secretKey);
        if (this.#relaySecret) this.#settings.relaySecret = this.codec.seal(this.#relaySecret);
        await this.#save(this.#settings);
      } catch {
        this.#lock();
      }
    }
  }

  #lock(): void {
    this.#locked = true;
    this.#keyPair = undefined;
    this.#relaySecret = undefined;
    this.#settings = emptySettings();
  }

  get locked(): boolean {
    return this.#locked;
  }

  get enabled(): boolean {
    return this.#settings.enabled;
  }

  get port(): number | undefined {
    return this.#settings.port;
  }

  get previewTunnel(): boolean {
    return this.#settings.previewTunnel;
  }

  async setPreviewTunnel(enabled: boolean): Promise<void> {
    if (this.#settings.previewTunnel === enabled) return;
    await this.#save({ ...this.#settings, previewTunnel: enabled });
  }

  get otherMachines(): boolean {
    return this.#settings.otherMachines;
  }

  async setOtherMachines(enabled: boolean): Promise<void> {
    if (this.#settings.otherMachines === enabled) return;
    await this.#save({ ...this.#settings, otherMachines: enabled });
  }

  get relay(): RelaySettings {
    return { ...this.#settings.relay };
  }

  /** The secret the relay room is derived from. Only there while the relay is on. */
  relaySecret(): Uint8Array | undefined {
    return this.#relaySecret ? new Uint8Array(this.#relaySecret) : undefined;
  }

  /**
   * Turning the relay on makes a new secret, so a new room. Turning it off deletes the secret, so the old room id and
   * any pairing code that carried it stop working.
   */
  async setRelayEnabled(enabled: boolean): Promise<void> {
    if (!enabled) {
      this.#relaySecret = undefined;
      const { relaySecret: _old, ...rest } = this.#settings;
      await this.#save({ ...rest, relay: { ...RELAY_OFF } });
      return;
    }
    if (this.#settings.relay.enabled && this.#relaySecret) return;
    const secret = this.random(RELAY_SECRET_BYTES);
    const sealed = this.codec.seal(secret);
    this.#relaySecret = secret;
    await this.#save({
      ...this.#settings,
      relay: { ...this.#settings.relay, enabled: true },
      relaySecret: sealed,
    });
  }

  async setRemoteTerminalInput(enabled: boolean): Promise<void> {
    if (this.#settings.relay.remoteTerminalInput === enabled) return;
    await this.#save({ ...this.#settings, relay: { ...this.#settings.relay, remoteTerminalInput: enabled } });
  }

  devices(): StoredDevice[] {
    return this.#settings.devices.map((device) => ({ ...device }));
  }

  device(deviceId: string): StoredDevice | undefined {
    const device = this.#settings.devices.find((candidate) => candidate.deviceId === deviceId);
    return device ? { ...device } : undefined;
  }

  /** The desktop's long-lived key pair, created and saved on first use. */
  async keyPair(): Promise<KeyPair> {
    if (this.#keyPair) return this.#keyPair;
    const pair = generateKeyPair(this.random);
    const sealed = this.codec.seal(pair.secretKey);
    this.#keyPair = pair;
    try {
      await this.#save({ ...this.#settings, desktopKey: sealed });
    } catch (error) {
      this.#keyPair = undefined;
      throw error;
    }
    return pair;
  }

  async setEnabled(enabled: boolean): Promise<void> {
    await this.#save({ ...this.#settings, enabled });
  }

  async setPort(port: number): Promise<void> {
    if (this.#settings.port === port) return;
    await this.#save({ ...this.#settings, port });
  }

  /** Adds a phone. The oldest phone is dropped past the limit, so the file stays small. */
  async addDevice(device: StoredDevice): Promise<void> {
    const devices = [...this.#settings.devices.filter((entry) => entry.deviceId !== device.deviceId), device];
    await this.#save({ ...this.#settings, devices: devices.slice(-MAX_DEVICES) });
  }

  async removeDevice(deviceId: string): Promise<boolean> {
    const devices = this.#settings.devices.filter((entry) => entry.deviceId !== deviceId);
    if (devices.length === this.#settings.devices.length) return false;
    await this.#save({ ...this.#settings, devices });
    return true;
  }

  async touchDevice(deviceId: string, seenAt: string, route?: "lan" | "relay"): Promise<void> {
    if (!this.#settings.devices.some((entry) => entry.deviceId === deviceId)) return;
    const devices = this.#settings.devices.map((entry) =>
      entry.deviceId === deviceId ? { ...entry, lastSeenAt: seenAt, ...(route ? { lastRoute: route } : {}) } : entry,
    );
    await this.#save({ ...this.#settings, devices });
  }

  /** Sets or clears a phone's push token. Returns whether anything changed. */
  async setPush(deviceId: string, push: DevicePush | undefined): Promise<boolean> {
    const device = this.#settings.devices.find((entry) => entry.deviceId === deviceId);
    if (!device || samePush(device.push, push)) return false;
    const devices = this.#settings.devices.map((entry) => {
      if (entry.deviceId !== deviceId) return entry;
      const { push: _old, ...rest } = entry;
      return push ? { ...rest, push: { ...push } } : rest;
    });
    await this.#save({ ...this.#settings, devices });
    return true;
  }

  /** Resolves once every write started so far has finished. */
  async settled(): Promise<void> {
    await this.#writing;
  }

  async #save(next: StoredSettings): Promise<void> {
    if (this.#locked) throw new Error("Unlock the system keychain and restart ZLI to use phone access.");
    const snapshot = this.codec.protectSettings
      ? { protectedSettings: this.codec.seal(new TextEncoder().encode(JSON.stringify(next))) }
      : structuredClone(next);
    this.#settings = next;
    // Quick changes share one temporary file, so writes go one at a time.
    const write = this.#writing.then(() => writeJsonFile(this.path, snapshot, { mode: 0o600 }));
    this.#writing = write.catch(() => undefined);
    await write;
  }
}
