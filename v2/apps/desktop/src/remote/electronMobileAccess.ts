import { randomBytes } from "node:crypto";
import { hostname, networkInterfaces } from "node:os";

import { MobileAccessStatus, type RuntimeProjection, type ScratchAnswer } from "@zli-v2/contracts";
import { fromBase64Url, type RelayRoute, toBase64Url } from "@zli-v2/remote-protocol";
import { type BrowserWindow, dialog, ipcMain, nativeImage, safeStorage } from "electron";
import { WebSocket } from "ws";

import { type BrowserHostBackend, BrowserStreamHost } from "./BrowserStreamHost.js";
import { lanAddresses } from "./lanAddresses.js";
import { MobileAccessStore, type SecretCodec } from "./MobileAccessStore.js";
import { DEFAULT_MOBILE_PORT, MobileGateway, type UpstreamTarget } from "./MobileGateway.js";
import { PairingApprovals } from "./PairingApprovals.js";
import { PairingWindow } from "./PairingWindow.js";
import type { PhoneDeviceHost } from "./PhoneDevices.js";
import { type PhoneMachineSource, PhoneMachines } from "./PhoneMachines.js";
import { PhonePush, type PushFetch } from "./PhonePush.js";
import { savePhoneFile } from "./phoneFiles.js";
import { shrinkForPhone } from "./phoneImage.js";
import { RelayHost } from "./RelayHost.js";
import { RunRelay } from "./RunRelay.js";
import { desktopPairingCode, RelayLink, relayUrlFrom } from "./relayAccess.js";
import { SwitchRelay } from "./SwitchRelay.js";

const random = (length: number) => new Uint8Array(randomBytes(length));

const keychainError = "Unlock the system keychain and restart ZLI to use phone access.";

function canProtectSettings(): boolean {
  return (
    safeStorage.isEncryptionAvailable() &&
    (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text")
  );
}

const keychainCodec: SecretCodec = {
  protectSettings: true,
  seal(secret) {
    if (!canProtectSettings()) throw new Error(keychainError);
    return `safe:${safeStorage.encryptString(toBase64Url(secret)).toString("base64")}`;
  },
  open(sealed) {
    if (!canProtectSettings()) throw new Error(keychainError);
    if (sealed.startsWith("safe:")) {
      return fromBase64Url(safeStorage.decryptString(Buffer.from(sealed.slice(5), "base64")));
    }
    if (sealed.startsWith("plain:")) return fromBase64Url(sealed.slice(6));
    throw new Error("Unknown key format.");
  },
};

function desktopName(): string {
  return (
    hostname()
      .replace(/\.local$/iu, "")
      .slice(0, 80) || "ZLI desktop"
  );
}

function reachableHosts(): string[] {
  return lanAddresses(networkInterfaces());
}

/**
 * Wires Settings to the phone gateway. Nothing listens on the network until the person turns
 * phone access on, and turning it off closes every phone connection.
 */
export async function registerMobileAccess(options: {
  devices: () => Pick<PhoneDeviceHost, "manager" | "subscribe"> | undefined;
  window: BrowserWindow;
  settingsPath: string;
  upstream: () => Promise<UpstreamTarget>;
  projection: () => RuntimeProjection | undefined;
  subscribe: (listener: (projection: RuntimeProjection) => void) => () => void;
  /** Reaches Expo's push service, for phones that are not connected. */
  fetch: PushFetch;
  /** Desktop browser manager for streaming tabs to phones. */
  browser?: () => BrowserHostBackend | undefined;
  /** The project for chats without a project, added when it is missing. */
  scratch?: () => Promise<ScratchAnswer>;
  /** Where documents sent from phones are kept. */
  filesFolder?: string;
  /** The other machines the desktop is connected to. */
  machines?: PhoneMachineSource | undefined;
  log?: (level: "info" | "warn" | "error", message: string, detail?: Record<string, unknown>) => void;
}): Promise<{ stop(): Promise<void> }> {
  const { window, filesFolder } = options;
  const store = new MobileAccessStore(options.settingsPath, keychainCodec, random);
  await store.load();
  const pairing = new PairingWindow(random);
  let state: MobileAccessStatus["state"] = "off";
  let errorMessage: string | undefined;
  // The keychain is probed only when phone access is used (seal/open and the enable switch) because
  // safeStorage is synchronous: a keychain waiting on a prompt would block app startup otherwise.
  if (store.locked) {
    state = "failed";
    errorMessage = keychainError;
  }
  let port: number | undefined;
  let expiryTimer: NodeJS.Timeout | undefined;

  const status = async (): Promise<MobileAccessStatus> => {
    const connected = gateway.connectedDeviceIds();
    const hosts = state === "listening" ? reachableHosts() : [];
    const pending = pairing.current();
    const request = approvals.current();
    let pairingStatus: MobileAccessStatus["pairing"];
    if (pending && state === "listening" && port && hosts.length > 0) {
      const route = relay.route();
      pairingStatus = {
        code: desktopPairingCode({
          name: desktopName(),
          hosts,
          port,
          key: toBase64Url((await store.keyPair()).publicKey),
          pending,
          ...(route ? { relay: route } : {}),
        }),
        expiresAt: new Date(pending.expiresAt).toISOString(),
      };
    }
    return MobileAccessStatus.parse({
      enabled: store.enabled,
      state,
      ...(errorMessage ? { errorMessage } : {}),
      hosts,
      ...(port ? { port } : {}),
      ...(pairingStatus ? { pairing: pairingStatus } : {}),
      ...(request
        ? {
            pairingRequest: {
              id: request.id,
              deviceName: request.deviceName,
              code: request.code,
              expiresAt: new Date(request.expiresAt).toISOString(),
            },
          }
        : {}),
      devices: store.devices().map((device) => ({
        deviceId: device.deviceId,
        name: device.name,
        lastRoute: device.lastRoute,
        pairedAt: device.pairedAt,
        ...(device.lastSeenAt ? { lastSeenAt: device.lastSeenAt } : {}),
        connected: connected.has(device.deviceId),
        push: device.push !== undefined,
      })),
      previewTunnel: store.previewTunnel,
      otherMachines: store.otherMachines,
      relay: {
        available: relay.available,
        enabled: store.relay.enabled,
        state: relay.state,
        remoteTerminalInput: store.relay.remoteTerminalInput,
        ...(relay.errorMessage ? { errorMessage: relay.errorMessage } : {}),
      },
    });
  };

  const publish = () => {
    void status()
      .then((value) => {
        if (!window.isDestroyed()) window.webContents.send("zli:remote:status", value);
      })
      .catch(() => undefined);
  };

  const switches = new SwitchRelay({
    send: (request) => {
      if (window.isDestroyed()) return false;
      window.webContents.send("zli:switches:request", request);
      return true;
    },
    projection: options.projection,
    onChange: (list) => gateway.publishSwitches(list),
  });
  ipcMain.handle("zli:switches:publish", (_event, input: unknown) => switches.publish(input));
  ipcMain.handle("zli:switches:answer", (_event, input: unknown) => switches.answer(input));
  ipcMain.handle("zli:switches:read-file", (_event, input: unknown) => switches.readFile(input));

  const sendToWindow = (channel: string, value: unknown) => {
    if (window.isDestroyed()) return false;
    window.webContents.send(channel, value);
    return true;
  };
  const runs = new RunRelay({
    send: (request) => sendToWindow("zli:runs:request", request),
    sendFollowing: (following) => sendToWindow("zli:runs:follow", following),
    onChange: (groups) => gateway.publishRuns(groups),
  });
  ipcMain.handle("zli:runs:publish", (_event, input: unknown) => runs.publish(input));
  ipcMain.handle("zli:runs:answer", (_event, input: unknown) => runs.answer(input));
  ipcMain.handle("zli:runs:following", () => runs.following());

  // The person is already in Settings, looking at the code, so the request shows there and needs no notification.
  const approvals = new PairingApprovals({ random, onChange: () => publish() });

  const phoneMachines = options.machines ? new PhoneMachines(options.machines, () => store.otherMachines) : undefined;
  const trustedPhones = new Set<string>();
  const browserHost = options.browser ? new BrowserStreamHost(options.browser) : undefined;
  const gateway: MobileGateway = new MobileGateway({
    devices: () => {
      const devices = options.devices();
      if (!devices) return;
      return {
        ...devices,
        approve: async (name, phoneId) => {
          if (trustedPhones.has(phoneId)) return true;
          const result = await dialog.showMessageBox(window, {
            type: "question",
            buttons: ["Cancel", "Allow"],
            defaultId: 0,
            cancelId: 0,
            checkboxLabel: "Remember until ZLI quits or phone access is turned off",
            checkboxChecked: false,
            message: `Allow ${name} to control virtual devices?`,
            detail:
              "This phone can view, start, stop and control Android emulators and iOS simulators until it closes Devices or disconnects.",
          });
          if (result.response !== 1 || !store.enabled || !store.device(phoneId)) return false;
          if (result.checkboxChecked) trustedPhones.add(phoneId);
          return true;
        },
        jpeg: (png) => nativeImage.createFromBuffer(png).toJPEG(75).toString("base64"),
      };
    },
    store,
    pairing,
    approvePairing: (request) => approvals.ask(request),
    random,
    upstream: options.upstream,
    projection: options.projection,
    switches,
    runs,
    ...(options.scratch ? { scratch: options.scratch } : {}),
    ...(filesFolder ? { saveFile: (name: string, data: Buffer) => savePhoneFile(filesFolder, name, data) } : {}),
    ...(phoneMachines ? { machines: phoneMachines } : {}),
    desktopName,
    hosts: reachableHosts,
    onChange: publish,
    // Read when a phone connects, so a phone paired before the relay was on, or before its room changed, learns it.
    relayRoute: (): RelayRoute | undefined => relay.route(),
    shrinkAttachment: shrinkForPhone,
    ...(browserHost ? { browser: browserHost } : {}),
    log: (message, detail) => options.log?.("info", message, detail),
  });

  // Nothing connects to the relay until the person turns on Connect from anywhere.
  const relay = new RelayLink({
    url: relayUrlFrom(process.env.ZLI_RELAY_URL),
    store,
    gateway,
    createHost: ({ route, secret, onState }) =>
      new RelayHost({
        route,
        secret,
        gateway,
        createSocket: (url, socketOptions) => new WebSocket(url, socketOptions),
        onState,
      }),
    onChange: publish,
  });

  const push = new PhonePush({
    store,
    attentive: () => gateway.attentiveDeviceIds(),
    fetch: options.fetch,
    onChange: publish,
    log: (message, detail) => options.log?.("warn", message, detail),
  });
  const initial = options.projection();
  if (initial) push.update(initial);
  options.subscribe((projection) => push.update(projection));
  phoneMachines?.watch((machines) => push.updateMachines(machines));

  const start = async () => {
    if (gateway.listening) return;
    state = "starting";
    errorMessage = undefined;
    publish();
    try {
      port = await gateway.start({ port: store.port ?? DEFAULT_MOBILE_PORT });
      await store.setPort(port);
      state = "listening";
    } catch (error) {
      state = "failed";
      port = undefined;
      errorMessage = `Phone access could not start: ${error instanceof Error ? error.message : String(error)}`;
      options.log?.("error", "phone gateway failed to start", { error: String(error) });
    }
    // Outside the try: a relay that fails reports its own error and leaves the gateway as it is.
    relay.sync();
    publish();
  };

  const stop = async () => {
    trustedPhones.clear();
    pairing.close();
    approvals.deny();
    if (expiryTimer) clearTimeout(expiryTimer);
    relay.stop();
    await gateway.stop();
    state = "off";
    port = undefined;
    errorMessage = undefined;
    publish();
  };

  if (store.enabled) await start();

  ipcMain.handle("zli:remote:get-status", () => status());
  ipcMain.handle("zli:remote:set-enabled", async (_event, input: unknown) => {
    const enabled = (input as { enabled?: unknown } | null)?.enabled === true;
    if (enabled && (store.locked || !canProtectSettings())) throw new Error(keychainError);
    await store.setEnabled(enabled);
    if (enabled) await start();
    else await stop();
    return status();
  });
  ipcMain.handle("zli:remote:set-relay-enabled", async (_event, input: unknown) => {
    const enabled = (input as { enabled?: unknown } | null)?.enabled === true;
    if (enabled && !relay.available) throw new Error("The relay is turned off for this PC.");
    await store.setRelayEnabled(enabled);
    relay.sync();
    return status();
  });
  ipcMain.handle("zli:remote:set-remote-terminal-input", async (_event, input: unknown) => {
    const enabled = (input as { enabled?: unknown } | null)?.enabled === true;
    if (enabled && !store.relay.enabled) throw new Error("Turn on Connect from anywhere first.");
    await store.setRemoteTerminalInput(enabled);
    return status();
  });
  ipcMain.handle("zli:remote:set-preview-tunnel", async (_event, input: unknown) => {
    const enabled = (input as { enabled?: unknown } | null)?.enabled === true;
    await store.setPreviewTunnel(enabled);
    if (!enabled) gateway.disablePreviewTunnels();
    return status();
  });
  ipcMain.handle("zli:remote:set-other-machines", async (_event, input: unknown) => {
    const enabled = (input as { enabled?: unknown } | null)?.enabled === true;
    if (enabled === store.otherMachines) return status();
    await store.setOtherMachines(enabled);
    phoneMachines?.settingChanged();
    if (enabled) gateway.reconnectPhones();
    return status();
  });
  ipcMain.handle("zli:remote:retry-relay", () => {
    relay.retry();
    return status();
  });
  ipcMain.handle("zli:remote:start-pairing", async () => {
    if (!store.enabled) throw new Error("Turn on phone access first.");
    if (!gateway.listening) await start();
    if (state !== "listening") return status();
    if (reachableHosts().length === 0) {
      errorMessage = "This computer has no network address a phone can reach. Connect to Wi-Fi or Ethernet.";
      return status();
    }
    errorMessage = undefined;
    const pending = pairing.open();
    if (expiryTimer) clearTimeout(expiryTimer);
    expiryTimer = setTimeout(publish, pending.expiresAt - Date.now() + 50);
    // The code holds the desktop key, so the key exists before the first code is shown.
    await store.keyPair();
    return status();
  });
  ipcMain.handle("zli:remote:cancel-pairing", () => {
    pairing.close();
    approvals.deny();
    if (expiryTimer) clearTimeout(expiryTimer);
    return status();
  });
  ipcMain.handle("zli:remote:respond-to-pairing", (_event, input: unknown) => {
    const { id, allow } = (input ?? {}) as { id?: unknown; allow?: unknown };
    if (typeof id !== "string" || id.length === 0 || id.length > 100) throw new Error("Choose a pairing request.");
    // An answer for a request that already ended is ignored; the status shows what is waiting now.
    approvals.respond(id, allow === true);
    return status();
  });
  ipcMain.handle("zli:remote:revoke", async (_event, input: unknown) => {
    const deviceId = (input as { deviceId?: unknown } | null)?.deviceId;
    if (typeof deviceId !== "string" || deviceId.length === 0 || deviceId.length > 100) {
      throw new Error("Choose a phone to remove.");
    }
    await store.removeDevice(deviceId);
    gateway.disconnect(deviceId);
    return status();
  });

  return { stop };
}
