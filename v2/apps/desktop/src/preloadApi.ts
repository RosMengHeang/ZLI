import { ProjectionStore } from "@zli-v2/client-runtime";
import {
  AgentReachAnswer,
  AgentReachRequest,
  BrowserBounds,
  BrowserDesignCaptureInput,
  BrowserDesignMarkInput,
  BrowserFillInput,
  BrowserForgetSiteInput,
  BrowserNavigateInput,
  BrowserPressInput,
  BrowserProfileInput,
  BrowserReloadInput,
  BrowserRevealEvent,
  BrowserScreenshotInput,
  BrowserSelectorInput,
  BrowserSetBoundsInput,
  BrowserSetViewportInput,
  BrowserSite,
  BrowserTabCreateInput,
  BrowserTabIdInput,
  BrowserTabProjection,
  type BrowserViewport,
  BrowserWaitForNetworkIdleInput,
  ChatSwitchAction,
  type ChatSwitchAnswer,
  type ChatSwitchSummary,
  DesktopWarning,
  DesktopWarningAnswer,
  FreePorts,
  FreePortsInput,
  MachineChats,
  type MachineIdentity,
  MachineView,
  MobileAccessStatus,
  MobileAvdCreateInput,
  MobileAvdDeleteInput,
  MobileAvdList,
  MobileDevice,
  MobileDeviceIdInput,
  MobileIosHostTestInput,
  MobileIosHostTestResult,
  MobileLogLines,
  MobileOpenUrlResult,
  MobilePanelInput,
  MobilePanelLaunchInput,
  MobilePanelLogsInput,
  MobilePanelOpenUrlInput,
  MobilePopOutAspectInput,
  MobilePopOutList,
  MobilePopOutPinInput,
  MobileRevealEvent,
  MobileScreenshot,
  MobileSettings,
  MobileSetupPlan,
  MobileSetupProgress,
  MobileSetupRunInput,
  MobileSetupStatus,
  MobileSimulatorCatalog,
  MobileSimulatorCreated,
  MobileSimulatorCreateInput,
  MobileSimulatorDeleteInput,
  MobileStreamEvent,
  MobileStreamInfo,
  MobileWifiConnectInput,
  MobileWifiPairInput,
  MobileWifiQrPairInput,
  MobileWifiResult,
  MoveArrival,
  OpenInApp,
  OpenInRequest,
  PhoneRunAction,
  type PhoneRunAnswer,
  type PhoneRunGroup,
  RpcRequest,
  RpcResponse,
  RunPreviewReloadInput,
  RunPreviewsInput,
  RuntimeEventEnvelope,
  RuntimeProjection,
  TerminalAttachSnapshot,
  TerminalStreamMessage,
  UpdateStatus,
  WhatsNew,
} from "@zli-v2/contracts";

import { createMachineApi, remoteBridge } from "./machineBridge.js";
import { listenParsed, type PreloadIpc } from "./mobile/dev/preloadIpc.js";
import { createMobileDevApi } from "./mobileDevApi.js";
import {
  type NotificationSettings,
  parseNotificationSettings,
  parseNotificationSettingsPatch,
} from "./notifications/notificationSettings.js";
import { parsePresenceStatus } from "./security/presenceStatus.js";

export function createMobileApi(ipc: PreloadIpc) {
  const device = (deviceId: string) => MobileDeviceIdInput.parse({ deviceId });
  return {
    status: async (options: { recheckAcceleration?: boolean } = {}) =>
      MobileSetupStatus.parse(
        await ipc.invoke("zli:mobile:status", { recheckAcceleration: options.recheckAcceleration === true }),
      ),
    setupPlan: async () => MobileSetupPlan.parse(await ipc.invoke("zli:mobile:setup-plan")),
    setupProgress: async () => MobileSetupProgress.parse(await ipc.invoke("zli:mobile:setup-progress")),
    /** Resolves when setup ends; progress arrives through onSetupProgress meanwhile. */
    runSetup: async (acceptedLicenses: readonly string[]) => {
      await ipc.invoke("zli:mobile:setup-run", MobileSetupRunInput.parse({ acceptedLicenses: [...acceptedLicenses] }));
    },
    cancelSetup: async () => {
      await ipc.invoke("zli:mobile:setup-cancel");
    },
    onSetupProgress: listenParsed(ipc, "zli:mobile:setup", MobileSetupProgress),
    listAvds: async () => MobileAvdList.parse(await ipc.invoke("zli:mobile:avd-list")),
    createAvd: async (input: MobileAvdCreateInput) =>
      MobileAvdList.parse(await ipc.invoke("zli:mobile:avd-create", MobileAvdCreateInput.parse(input))),
    /** Refused while the device is booting or running. */
    deleteAvd: async (name: string) =>
      MobileAvdList.parse(await ipc.invoke("zli:mobile:avd-delete", MobileAvdDeleteInput.parse({ name }))),
    listSimulators: async () => MobileSimulatorCatalog.parse(await ipc.invoke("zli:mobile:sim-list")),
    createSimulator: async (input: MobileSimulatorCreateInput) =>
      MobileSimulatorCreated.parse(await ipc.invoke("zli:mobile:sim-create", MobileSimulatorCreateInput.parse(input))),
    /** Refused while the simulator is booting or running. */
    deleteSimulator: async (udid: string) => {
      await ipc.invoke("zli:mobile:sim-delete", MobileSimulatorDeleteInput.parse({ udid }));
    },
    devices: async () => MobileDevice.array().parse(await ipc.invoke("zli:mobile:devices")),
    onDevices: listenParsed(ipc, "zli:mobile:devices", MobileDevice.array()),
    boot: async (deviceId: string) => MobileDevice.parse(await ipc.invoke("zli:mobile:boot", device(deviceId))),
    shutdown: async (deviceId: string) => {
      await ipc.invoke("zli:mobile:shutdown", device(deviceId));
    },
    /** Pairs with a phone's Wireless debugging code, then connects to it. */
    pairWifi: async (input: MobileWifiPairInput) =>
      MobileWifiResult.parse(await ipc.invoke("zli:mobile:wifi-pair", MobileWifiPairInput.parse(input))),
    /** Waits for a phone to scan the pairing QR code, then pairs and connects to it. */
    pairWifiQr: async (input: MobileWifiQrPairInput) =>
      MobileWifiResult.parse(await ipc.invoke("zli:mobile:wifi-pair-qr", MobileWifiQrPairInput.parse(input))),
    cancelWifiQr: async () => {
      await ipc.invoke("zli:mobile:wifi-pair-qr-cancel");
    },
    connectWifi: async (input: MobileWifiConnectInput) =>
      MobileWifiResult.parse(await ipc.invoke("zli:mobile:wifi-connect", MobileWifiConnectInput.parse(input))),
    /** Only for a phone connected over Wi-Fi. */
    disconnectWifi: async (deviceId: string) => {
      await ipc.invoke("zli:mobile:wifi-disconnect", device(deviceId));
    },
    startStream: async (deviceId: string) =>
      MobileStreamInfo.parse(await ipc.invoke("zli:mobile:stream-start", device(deviceId))),
    stopStream: async (deviceId: string) => {
      await ipc.invoke("zli:mobile:stream-stop", device(deviceId));
    },
    onStream: listenParsed(ipc, "zli:mobile:stream", MobileStreamEvent),
    input: async (input: MobilePanelInput) => {
      await ipc.invoke("zli:mobile:input", MobilePanelInput.parse(input));
    },
    /** Resolves with the localhost port forwarded to an Android device, when the URL needed one. */
    openUrl: async (deviceId: string, url: string) =>
      MobileOpenUrlResult.parse(
        await ipc.invoke("zli:mobile:open-url", MobilePanelOpenUrlInput.parse({ deviceId, url })),
      ),
    logs: async (deviceId: string, query: { appId?: string; lines?: number; filter?: string } = {}) =>
      MobileLogLines.parse(await ipc.invoke("zli:mobile:logs", MobilePanelLogsInput.parse({ ...query, deviceId }))),
    launch: async (deviceId: string, appId: string, options: { stop?: boolean } = {}) => {
      await ipc.invoke("zli:mobile:launch", MobilePanelLaunchInput.parse({ ...options, deviceId, appId }));
    },
    takeOver: async (deviceId: string) => {
      await ipc.invoke("zli:mobile:take-over", device(deviceId));
    },
    release: async (deviceId: string) => {
      await ipc.invoke("zli:mobile:release", device(deviceId));
    },
    screenshot: async (deviceId: string) =>
      MobileScreenshot.parse(await ipc.invoke("zli:mobile:screenshot", device(deviceId))),
    getSettings: async () => MobileSettings.parse(await ipc.invoke("zli:mobile:settings-get")),
    setSettings: async (patch: Partial<MobileSettings>) =>
      MobileSettings.parse(await ipc.invoke("zli:mobile:settings-set", MobileSettings.partial().parse(patch))),
    testIosHost: async (host: string) =>
      MobileIosHostTestResult.parse(
        await ipc.invoke("zli:mobile:ios-host-test", MobileIosHostTestInput.parse({ host })),
      ),
    /** Fires when an agent boots or drives a device, so the renderer can show the Mobile panel with it. */
    onReveal: listenParsed(ipc, "zli:mobile:reveal", MobileRevealEvent),
    popOuts: async () => MobilePopOutList.parse(await ipc.invoke("zli:mobile:popout-list")),
    onPopOuts: listenParsed(ipc, "zli:mobile:popouts", MobilePopOutList),
    /** Opens the device in its own window, or focuses the window it already has. */
    popOut: async (deviceId: string) =>
      MobilePopOutList.parse(await ipc.invoke("zli:mobile:popout-open", device(deviceId))),
    closePopOut: async (deviceId: string) =>
      MobilePopOutList.parse(await ipc.invoke("zli:mobile:popout-close", device(deviceId))),
    pinPopOut: async (deviceId: string, pinned: boolean) =>
      MobilePopOutList.parse(
        await ipc.invoke("zli:mobile:popout-pin", MobilePopOutPinInput.parse({ deviceId, pinned })),
      ),
    setPopOutAspect: async (input: MobilePopOutAspectInput) => {
      await ipc.invoke("zli:mobile:popout-aspect", MobilePopOutAspectInput.parse(input));
    },
    dev: createMobileDevApi(ipc),
  };
}

/** What the page folds itself: a whole projection when main's copy was replaced, otherwise one event. */
export type ProjectionChangeMessage =
  | { kind: "replace"; projection: RuntimeProjection }
  | { kind: "event"; envelope: RuntimeEventEnvelope };

/** Where a page hears projection changes, and how it asks for the whole projection. A framed machine has its own. */
type ProjectionChannels = {
  onProjection: string;
  onEvent: string;
  fetch(): Promise<unknown>;
};

/** Only legacy onProjection subscribers need a full copy in preload. */
function createProjectionMirror(ipc: PreloadIpc, onEmpty: () => void, channels?: ProjectionChannels) {
  const wire = channels ?? {
    onProjection: "zli:runtime:projection",
    onEvent: "zli:runtime:projection-event",
    fetch: () => ipc.invoke("zli:runtime:projection"),
  };
  const store = new ProjectionStore();
  const listeners = new Set<(projection: RuntimeProjection) => void>();
  let detach: (() => void) | undefined;
  let newestSequence = 0;
  let refreshing = false;

  const refresh = async () => {
    if (refreshing) return;
    refreshing = true;
    try {
      // Events that arrive while the request is in flight can be newer than its answer.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const value = await wire.fetch();
        if (value === null || value === undefined) return;
        const current = store.current();
        const parsed = RuntimeProjection.safeParse(value);
        if (!parsed.success) return;
        if (!current || parsed.data.lastSequence > current.lastSequence) store.replaceValidated(parsed.data);
        if ((store.current()?.lastSequence ?? 0) >= newestSequence) return;
      }
    } catch {
      // The next event that does not fold asks again.
    } finally {
      refreshing = false;
    }
  };

  const attach = () => {
    let pendingProjection: RuntimeProjection | undefined;
    let frameHandle: number | undefined;
    let immediate = false;
    const emit = (projection: RuntimeProjection) => {
      for (const listener of listeners) listener(projection);
    };
    const cancelFrame = () => {
      if (frameHandle !== undefined) {
        cancelAnimationFrame(frameHandle);
        frameHandle = undefined;
      }
      pendingProjection = undefined;
    };
    const scheduleFrame = () => {
      frameHandle = requestAnimationFrame(() => {
        frameHandle = undefined;
        const next = pendingProjection;
        pendingProjection = undefined;
        if (next) {
          emit(next);
          scheduleFrame();
        }
      });
    };
    const unsubscribeStore = store.subscribe((projection) => {
      if (immediate || typeof requestAnimationFrame !== "function") {
        cancelFrame();
        emit(projection);
        return;
      }
      // Leading-edge + frame-coalesced delivery: single updates cross contextBridge immediately,
      // while high-frequency streaming bursts fold in-place and cross at most once per frame.
      if (frameHandle === undefined) {
        emit(projection);
        scheduleFrame();
        return;
      }
      pendingProjection = projection;
    });
    const offProjection = ipc.on(wire.onProjection, (_event, value) => {
      immediate = true;
      try {
        store.replace(value);
      } catch {
        // Invalid projections from main are ignored.
      } finally {
        immediate = false;
      }
    });
    const offEvent = ipc.on(wire.onEvent, (_event, value) => {
      const parsed = RuntimeEventEnvelope.safeParse(value);
      if (!parsed.success) return;
      newestSequence = Math.max(newestSequence, parsed.data.sequence);
      if (store.applyValidated(parsed.data) === "gap") void refresh();
    });
    return () => {
      cancelFrame();
      unsubscribeStore();
      offProjection();
      offEvent();
    };
  };

  return {
    /** Keeps a fetched projection when it is newer, so the next event folds instead of refetching. */
    offer(projection: RuntimeProjection): RuntimeProjection {
      if (!detach) return projection;
      const current = store.current();
      if (current && current.lastSequence >= projection.lastSequence) return current;
      return store.replaceValidated(projection);
    },
    subscribe(listener: (projection: RuntimeProjection) => void): () => void {
      listeners.add(listener);
      detach ??= attach();
      return () => {
        if (!listeners.delete(listener)) return;
        if (listeners.size === 0) {
          detach?.();
          detach = undefined;
          onEmpty();
        }
      };
    },
  };
}

type CaptureSource = { id: string; name: string; kind: "window" | "screen"; thumbnail?: string };

function parseCaptureSources(value: unknown): CaptureSource[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const { id, name, kind, thumbnail } = (entry ?? {}) as Record<string, unknown>;
    if (typeof id !== "string" || typeof name !== "string" || (kind !== "window" && kind !== "screen")) return [];
    return [{ id, name, kind, ...(typeof thumbnail === "string" ? { thumbnail } : {}) }];
  });
}

function parseCapture(value: unknown): { name: string; dataBase64: string } {
  const { name, dataBase64 } = (value ?? {}) as Record<string, unknown>;
  if (typeof name !== "string" || typeof dataBase64 !== "string") throw new Error("The capture could not be read.");
  return { name, dataBase64 };
}

export function createAppApi(ipc: PreloadIpc) {
  return {
    getVersion: () => ipc.invoke("zli:app:version"),
    quit: () => ipc.invoke("zli:app:quit"),
    zoom: (zoom: "in" | "out" | "reset") => ipc.invoke("zli:app:zoom", { zoom }),
    openExternal: (url: string) => ipc.invoke("zli:app:open-external", { url }),
    setChrome: (colors: { background: string; symbols: string; controls?: string; draft?: boolean }) =>
      ipc.invoke("zli:app:set-chrome", colors),
  };
}

export function createPreloadApi(
  ipc: PreloadIpc,
  options: {
    testMode?: boolean;
    machine?: MachineIdentity | undefined;
    /** Present when the desktop app can frame another machine's workspace beside this computer's chats. */
    frames?: { identityOf(machineId: string): MachineIdentity };
  } = {},
) {
  let projections: ReturnType<typeof createProjectionMirror> | undefined;
  const bridge = {
    runtime: {
      dispatch: async (request: unknown) => {
        const parsed = RpcRequest.parse(request);
        return RpcResponse.parse(await ipc.invoke("zli:runtime:dispatch", parsed));
      },
      getProjection: async () => {
        const projection = await ipc.invoke("zli:runtime:projection");
        if (projection === null) return undefined;
        const parsed = RuntimeProjection.parse(projection);
        return projections?.offer(parsed) ?? parsed;
      },
      onProjection: (listener: (projection: RuntimeProjection) => void) => {
        projections ??= createProjectionMirror(ipc, () => {
          projections = undefined;
        });
        return projections.subscribe(listener);
      },
      /** Each change as it happens, for a page that keeps its own copy of the projection. */
      onProjectionChange: (listener: (change: ProjectionChangeMessage) => void) => {
        const offProjection = listenParsed(
          ipc,
          "zli:runtime:projection",
          RuntimeProjection,
        )((projection) => listener({ kind: "replace", projection }));
        const offEvent = listenParsed(
          ipc,
          "zli:runtime:projection-event",
          RuntimeEventEnvelope,
        )((envelope) => listener({ kind: "event", envelope }));
        return () => {
          offProjection();
          offEvent();
        };
      },
      attachTerminal: (terminalId: string, afterSequence = 0) =>
        ipc.invoke("zli:runtime:terminal:attach", { terminalId, afterSequence }),
      onTerminal: (
        listener: (message: { kind: "snapshot"; snapshot: unknown } | { kind: "stream"; message: unknown }) => void,
      ) =>
        ipc.on("zli:runtime:terminal", (_event, value) => {
          if (!value || typeof value !== "object" || !("kind" in value)) return;
          const message = value as { kind: unknown; snapshot?: unknown; message?: unknown };
          if (message.kind === "snapshot") {
            const parsed = TerminalAttachSnapshot.safeParse(message.snapshot);
            if (parsed.success) listener({ kind: "snapshot", snapshot: parsed.data });
          } else if (message.kind === "stream") {
            const parsed = TerminalStreamMessage.safeParse(message.message);
            if (parsed.success) listener({ kind: "stream", message: parsed.data });
          }
        }),
      connected: async () => (await ipc.invoke("zli:runtime:connected")) !== false,
      onConnection: (listener: (connected: boolean) => void) =>
        ipc.on("zli:runtime:connection", (_event, value) => {
          if (typeof value === "boolean") listener(value);
        }),
      onEvent: (listener: (event: RuntimeEventEnvelope) => void) =>
        ipc.on("zli:runtime:event", (_event, value) => {
          const parsed = RuntimeEventEnvelope.safeParse(value);
          if (parsed.success) listener(parsed.data);
        }),
    },
    /** The runs' apps shown side by side in Compare. */
    previews: {
      set: async (input: unknown) => {
        await ipc.invoke("zli:previews:set", RunPreviewsInput.parse(input));
      },
      reload: async (worktreeId: string) => {
        await ipc.invoke("zli:previews:reload", RunPreviewReloadInput.parse({ worktreeId }));
      },
      freePorts: async (count: number) =>
        FreePorts.parse(await ipc.invoke("zli:previews:free-ports", FreePortsInput.parse({ count }))),
    },
    browser: {
      create: async (input: unknown) =>
        BrowserTabProjection.parse(await ipc.invoke("zli:browser:create", BrowserTabCreateInput.parse(input))),
      close: (browserTabId: string) => ipc.invoke("zli:browser:close", BrowserTabIdInput.parse({ browserTabId })),
      activate: async (browserTabId: string) =>
        BrowserTabProjection.parse(await ipc.invoke("zli:browser:activate", BrowserTabIdInput.parse({ browserTabId }))),
      navigate: async (browserTabId: string, url: string) =>
        BrowserTabProjection.parse(
          await ipc.invoke("zli:browser:navigate", BrowserNavigateInput.parse({ browserTabId, url })),
        ),
      hide: async () => {
        await ipc.invoke("zli:browser:hide");
      },
      setBounds: (browserTabId: string, bounds: unknown) =>
        ipc.invoke(
          "zli:browser:set-bounds",
          BrowserSetBoundsInput.parse({ browserTabId, bounds: BrowserBounds.parse(bounds) }),
        ),
      back: (browserTabId: string) => ipc.invoke("zli:browser:back", BrowserTabIdInput.parse({ browserTabId })),
      forward: (browserTabId: string) => ipc.invoke("zli:browser:forward", BrowserTabIdInput.parse({ browserTabId })),
      reload: (browserTabId: string, hard = false) =>
        ipc.invoke("zli:browser:reload", BrowserReloadInput.parse({ browserTabId, hard })),
      stop: (browserTabId: string) => ipc.invoke("zli:browser:stop", BrowserTabIdInput.parse({ browserTabId })),
      openDevTools: (browserTabId: string) =>
        ipc.invoke("zli:browser:devtools", BrowserTabIdInput.parse({ browserTabId })),
      /** The sites that keep sign-ins in a worktree's browser profile. */
      sites: async (worktreeId: string, profileId: string) =>
        BrowserSite.array().parse(
          await ipc.invoke("zli:browser:sites", BrowserProfileInput.parse({ worktreeId, profileId })),
        ),
      /** Signs that profile out of one site, or every site when none is named. */
      forgetSite: (worktreeId: string, profileId: string, site?: string) =>
        ipc.invoke(
          "zli:browser:forget-site",
          BrowserForgetSiteInput.parse({ worktreeId, profileId, ...(site ? { site } : {}) }),
        ),
      setViewport: async (browserTabId: string, viewport: BrowserViewport | null) =>
        BrowserTabProjection.parse(
          await ipc.invoke("zli:browser:set-viewport", BrowserSetViewportInput.parse({ browserTabId, viewport })),
        ),
      /** Fires when an agent opens a tab, so the renderer can show the Browser panel with that tab. */
      onReveal: (listener: (event: BrowserRevealEvent) => void) =>
        ipc.on("zli:browser:reveal", (_event, value) => {
          const parsed = BrowserRevealEvent.safeParse(value);
          if (parsed.success) listener(parsed.data);
        }),
      snapshot: (browserTabId: string) => ipc.invoke("zli:browser:snapshot", BrowserTabIdInput.parse({ browserTabId })),
      click: (input: { browserTabId: string; selector: string }) =>
        ipc.invoke("zli:browser:click", BrowserSelectorInput.parse(input)),
      fill: (input: { browserTabId: string; selector: string; value: string }) =>
        ipc.invoke("zli:browser:fill", BrowserFillInput.parse(input)),
      press: (input: { browserTabId: string; key: string }) =>
        ipc.invoke("zli:browser:press", BrowserPressInput.parse(input)),
      waitForNetworkIdle: (input: { browserTabId: string; idleMs?: number; timeoutMs?: number }) =>
        ipc.invoke("zli:browser:wait-network-idle", BrowserWaitForNetworkIdleInput.parse(input)),
      screenshot: (input: { browserTabId: string; format?: "png" | "jpeg"; thumbnail?: boolean }) =>
        ipc.invoke("zli:browser:screenshot", BrowserScreenshotInput.parse(input)),
      inspectElement: (input: { browserTabId: string; selector: string }) =>
        ipc.invoke("zli:browser:inspect", BrowserSelectorInput.parse(input)),
      designInspect: (input: { browserTabId: string; selector: string }) =>
        ipc.invoke("zli:browser:design-inspect", BrowserSelectorInput.parse(input)),
      /**
       * Waits for the next element clicked or region drawn in the page's annotate session, starting
       * the session if needed; null when the session ends.
       */
      designPick: (browserTabId: string) =>
        ipc.invoke("zli:browser:design-pick", BrowserTabIdInput.parse({ browserTabId })),
      /** Ends the annotate session and removes its overlay from the page. */
      designCancel: (browserTabId: string) =>
        ipc.invoke("zli:browser:design-cancel", BrowserTabIdInput.parse({ browserTabId })),
      designMark: (input: { browserTabId: string; marks: unknown; drop?: unknown }) =>
        ipc.invoke("zli:browser:design-mark", BrowserDesignMarkInput.parse(input)),
      designCapture: (input: { browserTabId: string; bounds: unknown; strokes: unknown }) =>
        ipc.invoke("zli:browser:design-capture", BrowserDesignCaptureInput.parse(input)),
      consoleEntries: (browserTabId: string) =>
        ipc.invoke("zli:browser:console", BrowserTabIdInput.parse({ browserTabId })),
      networkEntries: (browserTabId: string) =>
        ipc.invoke("zli:browser:network", BrowserTabIdInput.parse({ browserTabId })),
    },
    mobile: createMobileApi(ipc),
    dialog: {
      openProject: () => ipc.invoke("zli:dialog:open-project"),
      saveSupportBundle: async () => {
        const path = await ipc.invoke("zli:dialog:save-support-bundle");
        return typeof path === "string" ? path : undefined;
      },
      openLegacySnapshot: async () => {
        const path = await ipc.invoke("zli:dialog:open-legacy-snapshot");
        return typeof path === "string" ? path : undefined;
      },
    },
    scratch: {
      /** The scratch chats folder, created on first use. */
      folder: async () => {
        const path = await ipc.invoke("zli:scratch:folder");
        return typeof path === "string" ? path : undefined;
      },
    },
    openIn: {
      /** Editors, agent apps, terminals, and the file manager found on this computer. */
      apps: async () => OpenInApp.array().parse(await ipc.invoke("zli:open-in:apps")),
      open: async (worktreeId: string, appId: string) => {
        await ipc.invoke("zli:open-in:open", OpenInRequest.parse({ worktreeId, appId }));
      },
    },
    capture: {
      sources: async () => parseCaptureSources(await ipc.invoke("zli:capture:sources")),
      take: async (id: string) => parseCapture(await ipc.invoke("zli:capture:take", { id })),
    },
    menu: {
      trigger: (command: string) => ipc.invoke("zli:menu:trigger", { command }),
    },
    app: createAppApi(ipc),
    /** "Unlock connected apps with Windows Hello". Only the status and an error come back, never key material. */
    security: {
      presenceStatus: async () => parsePresenceStatus(await ipc.invoke("zli:security:presence-status")),
      turnOnPresence: async () => parsePresenceStatus(await ipc.invoke("zli:security:presence-on")),
      turnOffPresence: async () => parsePresenceStatus(await ipc.invoke("zli:security:presence-off")),
    },
    notifications: {
      getSettings: async () => parseNotificationSettings(await ipc.invoke("zli:notifications:get-settings")),
      setSettings: async (patch: Partial<NotificationSettings>) =>
        parseNotificationSettings(
          await ipc.invoke("zli:notifications:set-settings", parseNotificationSettingsPatch(patch)),
        ),
      /** Sessions whose tiles are on screen; main skips their alerts while the window has focus. */
      setViewing: (sessionIds: readonly string[]) =>
        ipc.invoke("zli:notifications:set-viewing", {
          sessionIds: sessionIds.filter((id) => typeof id === "string").slice(0, 200),
        }),
      /** Each chat's animal as a PNG data URL, which its notifications show as their icon. */
      setFaces: (faces: Readonly<Record<string, string>>) =>
        ipc.invoke("zli:notifications:set-faces", {
          faces: Object.fromEntries(
            Object.entries(faces)
              .filter(([id, icon]) => typeof icon === "string" && icon.startsWith("data:image/png;base64,") && id)
              .slice(0, 200),
          ),
        }),
      /** Fires when a notification uses one of ZLI's own sounds, which the window plays. */
      onPlaySound: (listener: (event: { tone: string; volume: number }) => void) =>
        ipc.on("zli:notifications:play-sound", (_event, value) => {
          const { tone, volume } = (value ?? {}) as { tone?: unknown; volume?: unknown };
          if (typeof tone === "string" && typeof volume === "number") listener({ tone, volume });
        }),
      /** Fires when the person clicks a notification, with the session to select. */
      onActivate: (listener: (event: { sessionId: string }) => void) =>
        ipc.on("zli:notifications:activate", (_event, value) => {
          const sessionId = (value as { sessionId?: unknown } | null)?.sessionId;
          if (typeof sessionId === "string" && sessionId.length > 0) listener({ sessionId });
        }),
      /** Fires when the person clicks an agent's request to connect a service, with its catalog id or server name. */
      onOpenConnector: (listener: (event: { connectorId: string }) => void) =>
        ipc.on("zli:connectors:open", (_event, value) => {
          const connectorId = (value as { connectorId?: unknown } | null)?.connectorId;
          if (typeof connectorId === "string" && connectorId.length > 0 && connectorId.length <= 100)
            listener({ connectorId });
        }),
    },
    mobileAccess: {
      getStatus: async () => MobileAccessStatus.parse(await ipc.invoke("zli:remote:get-status")),
      setEnabled: async (enabled: boolean) =>
        MobileAccessStatus.parse(await ipc.invoke("zli:remote:set-enabled", { enabled: enabled === true })),
      /** Opens a new one-time pairing code, replacing any code still open. */
      startPairing: async () => MobileAccessStatus.parse(await ipc.invoke("zli:remote:start-pairing")),
      cancelPairing: async () => MobileAccessStatus.parse(await ipc.invoke("zli:remote:cancel-pairing")),
      /** Forgets a paired phone and closes its connections. */
      revoke: async (deviceId: string) =>
        MobileAccessStatus.parse(await ipc.invoke("zli:remote:revoke", { deviceId: String(deviceId).slice(0, 100) })),
      /** Connect from anywhere. Turning it off ends the relay room, so phones need a new code to use the relay again. */
      setRelayEnabled: async (enabled: boolean) =>
        MobileAccessStatus.parse(await ipc.invoke("zli:remote:set-relay-enabled", { enabled: enabled === true })),
      setRemoteTerminalInput: async (enabled: boolean) =>
        MobileAccessStatus.parse(
          await ipc.invoke("zli:remote:set-remote-terminal-input", { enabled: enabled === true }),
        ),
      setOtherMachines: async (enabled: boolean) =>
        MobileAccessStatus.parse(await ipc.invoke("zli:remote:set-other-machines", { enabled: enabled === true })),
      setPreviewTunnel: async (enabled: boolean) =>
        MobileAccessStatus.parse(await ipc.invoke("zli:remote:set-preview-tunnel", { enabled: enabled === true })),
      /** Dials the relay again, for example after another PC took the room. */
      retryRelay: async () => MobileAccessStatus.parse(await ipc.invoke("zli:remote:retry-relay")),
      /** Answers a pairing that came through the relay. Only `true` allows it. */
      respondToPairing: async (id: string, allow: boolean) =>
        MobileAccessStatus.parse(
          await ipc.invoke("zli:remote:respond-to-pairing", { id: String(id).slice(0, 100), allow: allow === true }),
        ),
      onStatus: (listener: (status: MobileAccessStatus) => void) =>
        ipc.on("zli:remote:status", (_event, value) => {
          const parsed = MobileAccessStatus.safeParse(value);
          if (parsed.success) listener(parsed.data);
        }),
    },
    /** Waiting agent switches: the window keeps them, and phones see and change them through the main process. */
    chatSwitches: {
      publish: async (switches: ChatSwitchSummary[]) => {
        await ipc.invoke("zli:switches:publish", { switches });
      },
      onRequest: (listener: (action: ChatSwitchAction) => ChatSwitchAnswer | Promise<ChatSwitchAnswer>) =>
        ipc.on("zli:switches:request", (_event, value) => {
          const { requestId, action } = (value ?? {}) as { requestId?: unknown; action?: unknown };
          const parsed = ChatSwitchAction.safeParse(action);
          if (typeof requestId !== "number" || !parsed.success) return;
          void Promise.resolve(listener(parsed.data)).then((answer) =>
            ipc.invoke("zli:switches:answer", { requestId, answer }),
          );
        }),
      /** The bytes of a queued message's file as base64, or undefined when it cannot be read. */
      readFile: async (threadId: string, path: string) => {
        const data = await ipc.invoke("zli:switches:read-file", { threadId, path });
        return typeof data === "string" ? data : undefined;
      },
    },
    /** Best-of runs: the window starts, lists and keeps them, and phones ask for them through the main process. */
    phoneRuns: {
      publish: async (groups: PhoneRunGroup[]) => {
        await ipc.invoke("zli:runs:publish", { groups });
      },
      /** Whether a phone lists the runs, now and each time that changes. */
      onFollow: (listener: (following: boolean) => void) => {
        let live = true;
        const stop = ipc.on("zli:runs:follow", (_event, value) => {
          live = false;
          listener(value === true);
        });
        void ipc.invoke("zli:runs:following").then(
          (value) => {
            // A change that arrived meanwhile is newer than this answer.
            if (live) listener(value === true);
          },
          () => undefined,
        );
        return () => {
          live = false;
          stop();
        };
      },
      onRequest: (listener: (action: PhoneRunAction) => PhoneRunAnswer | Promise<PhoneRunAnswer>) =>
        ipc.on("zli:runs:request", (_event, value) => {
          const { requestId, action } = (value ?? {}) as { requestId?: unknown; action?: unknown };
          const parsed = PhoneRunAction.safeParse(action);
          if (typeof requestId !== "number" || !parsed.success) return;
          void Promise.resolve(listener(parsed.data)).then((answer) =>
            ipc.invoke("zli:runs:answer", { requestId, answer }),
          );
        }),
    },
    agentReach: {
      /** The open question whether agents may reach other projects, if an agent is waiting on one. */
      current: async () => {
        const parsed = AgentReachRequest.safeParse(await ipc.invoke("zli:agents:reach-current"));
        return parsed.success ? parsed.data : undefined;
      },
      answer: async (answer: AgentReachAnswer) => {
        await ipc.invoke("zli:agents:reach-answer", AgentReachAnswer.parse(answer));
      },
      /** Fires with a new question, and with undefined once it is answered. */
      onRequest: (listener: (request: AgentReachRequest | undefined) => void) =>
        ipc.on("zli:agents:reach-request", (_event, value) => {
          if (value === null) {
            listener(undefined);
            return;
          }
          const parsed = AgentReachRequest.safeParse(value);
          if (parsed.success) listener(parsed.data);
        }),
    },
    /** Questions from the app itself before work stops or something is deleted. */
    warnings: {
      current: async () => {
        const parsed = DesktopWarning.safeParse(await ipc.invoke("zli:warnings:current"));
        return parsed.success ? parsed.data : undefined;
      },
      /** Says the question is on screen. Without it, the app asks in a system dialog instead. */
      shown: async (requestId: string) => {
        await ipc.invoke("zli:warnings:shown", { requestId });
      },
      answer: async (answer: DesktopWarningAnswer) => {
        await ipc.invoke("zli:warnings:answer", DesktopWarningAnswer.parse(answer));
      },
      /** Fires with a new question, and with undefined once it is settled. */
      onRequest: (listener: (warning: DesktopWarning | undefined) => void) =>
        ipc.on("zli:warnings:request", (_event, value) => {
          if (value === null) {
            listener(undefined);
            return;
          }
          const parsed = DesktopWarning.safeParse(value);
          if (parsed.success) listener(parsed.data);
        }),
    },
    updates: {
      getStatus: async () => UpdateStatus.parse(await ipc.invoke("zli:updates:get-status")),
      onStatus: (listener: (status: UpdateStatus) => void) =>
        ipc.on("zli:updates:status", (_event, value) => {
          const parsed = UpdateStatus.safeParse(value);
          if (parsed.success) listener(parsed.data);
        }),
      /** "Check for Updates…" was picked in the app's menu or the tray's. */
      onShow: (listener: () => void) => ipc.on("zli:updates:show", () => listener()),
      check: async () => UpdateStatus.parse(await ipc.invoke("zli:updates:check")),
      /** Downloads the offered update, or opens its release page where ZLI cannot install it. */
      download: async () => UpdateStatus.parse(await ipc.invoke("zli:updates:download")),
      /** Restarts ZLI into the downloaded update. Resolves false when none is ready. */
      quitAndInstall: async () => (await ipc.invoke("zli:updates:install")) === true,
      openReleasePage: async () => {
        await ipc.invoke("zli:updates:open-release");
      },
      setAutoInstall: async (autoInstall: boolean) =>
        UpdateStatus.parse(await ipc.invoke("zli:updates:set-auto-install", { autoInstall: autoInstall === true })),
      /** The release this launch was updated to, once, or undefined. */
      whatsNew: async () => {
        const parsed = WhatsNew.safeParse(await ipc.invoke("zli:updates:whats-new"));
        return parsed.success ? parsed.data : undefined;
      },
      dismissWhatsNew: async () => {
        await ipc.invoke("zli:updates:dismiss-whats-new");
      },
    },
  };
  const machine = options.machine;
  // What the parent page needs to open a machine beside this computer's chats, without reloading the window.
  const releaseFrames = new Map<string, () => void>();
  const frames = options.frames
    ? {
        bridge: (machineId: string) => {
          releaseFrames.get(machineId)?.();
          const { release, ...handed } = createFrameBridge(ipc, bridge, machineId, options.frames!.identityOf);
          releaseFrames.set(machineId, release);
          return handed;
        },
        onShow: (listener: (show: { machineId: string; arrival?: MoveArrival }) => void) =>
          ipc.on("zli:machineframe:show", (_event, value) => {
            const show = frameShowOf(value);
            if (show) listener(show);
          }),
        release: (machineId: string) => {
          releaseFrames.get(machineId)?.();
          releaseFrames.delete(machineId);
          void ipc.invoke("zli:machineframe:close", { machineId });
        },
        front: async (machineId: string | undefined) => {
          await ipc.invoke("zli:machineframe:front", machineId ? { machineId } : {});
        },
        chats: async (machineId: string) =>
          MachineChats.parse(await ipc.invoke("zli:machineframe:chats", { machineId })).chats,
        onChats: listenParsed(ipc, "zli:machineframe:chats", MachineChats),
        dispatch: async (machineId: string, request: unknown) =>
          RpcResponse.parse(
            await ipc.invoke("zli:machineframe:dispatch", { machineId, request: RpcRequest.parse(request) }),
          ),
        show: async (machineId: string, arrival?: MoveArrival) =>
          MachineView.parse(await ipc.invoke("zli:machineframe:show", { machineId, ...(arrival ? { arrival } : {}) })),
      }
    : undefined;
  // A remote page lacks the members that act on this computer; the page already treats them as optional.
  const shown: typeof bridge & { machine?: ReturnType<typeof createMachineApi> } = machine
    ? {
        ...(machine.kind !== "local" ? (remoteBridge(bridge) as unknown as typeof bridge) : bridge),
        machine: createMachineApi(ipc, machine, frames),
      }
    : bridge;
  return options.testMode
    ? {
        ...shown,
        test: {
          restartRuntime: () => ipc.invoke("zli:test:restart-runtime"),
          crashMain: () => ipc.invoke("zli:test:crash-main"),
          takeExternalUrl: () => ipc.invoke("zli:test:take-external-url"),
          takeOpenIn: () => ipc.invoke("zli:test:take-open-in"),
          /** Drives the fake mobile service of a launch with ZLI_TEST_MOBILE=fake, such as op "propose". */
          mobile: (op: string, input?: unknown) => ipc.invoke("zli:test:mobile", { op, input }),
        },
      }
    : shown;
}

/** What a `zli:machineframe:show` event says, or undefined when it cannot be read. */
function frameShowOf(value: unknown): { machineId: string; arrival?: MoveArrival } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { machineId, arrival } = value as { machineId?: unknown; arrival?: unknown };
  if (typeof machineId !== "string" || machineId.length === 0) return undefined;
  if (arrival === undefined) return { machineId };
  const parsed = MoveArrival.safeParse(arrival);
  return parsed.success ? { machineId, arrival: parsed.data } : undefined;
}

/** The runtime of a machine framed beside this computer's chats, reached on channels that name the machine. */
function createFrameRuntime(ipc: PreloadIpc, machineId: string) {
  const channel = (name: string) => `zli:machineframe:${machineId}:${name}`;
  let projections: ReturnType<typeof createProjectionMirror> | undefined;
  const mirrorChannels = () => ({
    onProjection: channel("projection"),
    onEvent: channel("projection-event"),
    fetch: () => ipc.invoke("zli:machineframe:projection", { machineId }),
  });
  return {
    dispatch: async (request: unknown) => {
      const parsed = RpcRequest.parse(request);
      return RpcResponse.parse(await ipc.invoke("zli:machineframe:dispatch", { machineId, request: parsed }));
    },
    getProjection: async () => {
      const projection = await ipc.invoke("zli:machineframe:projection", { machineId });
      if (projection === null || projection === undefined) return undefined;
      const parsed = RuntimeProjection.parse(projection);
      return projections?.offer(parsed) ?? parsed;
    },
    onProjection: (listener: (projection: RuntimeProjection) => void) => {
      projections ??= createProjectionMirror(
        ipc,
        () => {
          projections = undefined;
        },
        mirrorChannels(),
      );
      return projections.subscribe(listener);
    },
    onProjectionChange: (listener: (change: ProjectionChangeMessage) => void) => {
      const offProjection = listenParsed(
        ipc,
        channel("projection"),
        RuntimeProjection,
      )((projection) => listener({ kind: "replace", projection }));
      const offEvent = listenParsed(
        ipc,
        channel("projection-event"),
        RuntimeEventEnvelope,
      )((envelope) => listener({ kind: "event", envelope }));
      return () => {
        offProjection();
        offEvent();
      };
    },
    attachTerminal: (terminalId: string, afterSequence = 0) =>
      ipc.invoke("zli:machineframe:terminal:attach", { machineId, terminalId, afterSequence }),
    onTerminal: (
      listener: (message: { kind: "snapshot"; snapshot: unknown } | { kind: "stream"; message: unknown }) => void,
    ) =>
      ipc.on(channel("terminal"), (_event, value) => {
        if (!value || typeof value !== "object" || !("kind" in value)) return;
        const message = value as { kind: unknown; snapshot?: unknown; message?: unknown };
        if (message.kind === "snapshot") {
          const parsed = TerminalAttachSnapshot.safeParse(message.snapshot);
          if (parsed.success) listener({ kind: "snapshot", snapshot: parsed.data });
        } else if (message.kind === "stream") {
          const parsed = TerminalStreamMessage.safeParse(message.message);
          if (parsed.success) listener({ kind: "stream", message: parsed.data });
        }
      }),
    connected: async () => (await ipc.invoke("zli:machineframe:connected", { machineId })) === true,
    onConnection: (listener: (connected: boolean) => void) =>
      ipc.on("zli:machine:view", (_event, value) => {
        const parsed = MachineView.safeParse(value);
        if (!parsed.success) return;
        const machine = parsed.data.machines.find((entry) => entry.machineId === machineId);
        if (machine) listener(machine.link === "connected");
      }),
    onEvent: (listener: (event: RuntimeEventEnvelope) => void) =>
      listenParsed(ipc, channel("projection-event"), RuntimeEventEnvelope)(listener),
  };
}

/**
 * The bridge handed to a framed machine's page: the remote bridge a switched page gets, without the members that
 * belong to this window alone (its updates, phone pairing, connected-app locks, and notifications), with a runtime
 * scoped to the machine and a machine api whose switching is routed back to the parent page.
 */
export function createFrameBridge<
  T extends {
    app: Record<string, unknown>;
    browser: Record<string, unknown>;
    dialog: Record<string, unknown>;
    notifications: Record<string, unknown>;
  },
>(
  windowIpc: PreloadIpc,
  local: T,
  machineId: string,
  identityOf: (id: string) => MachineIdentity,
): { identity: MachineIdentity; bridge: unknown; release(): void } {
  // A page whose frame is removed never unsubscribes, so what it listened to is dropped for it.
  const listening = new Set<() => void>();
  const ipc: PreloadIpc = {
    ...windowIpc,
    on: (channel, listener) => {
      const off = windowIpc.on(channel, listener);
      const drop = () => {
        listening.delete(drop);
        off();
      };
      listening.add(drop);
      return drop;
    },
  };
  const identity = identityOf(machineId);
  const machineApi = createMachineApi(ipc, identity);
  // From inside the frame, switching machines and opening a moved chat ask the parent page to show them instead.
  machineApi.switchTo = async (next: string) =>
    MachineView.parse(await ipc.invoke("zli:machineframe:show", { machineId: next }));
  machineApi.move.open = async (arrival: MoveArrival) => {
    await ipc.invoke("zli:machineframe:show", { machineId: arrival.machineId, arrival });
    return machineApi.view();
  };
  const stripped = remoteBridge(local) as T & Record<string, unknown>;
  const {
    updates: _updates,
    warnings: _warnings,
    chatSwitches: _chatSwitches,
    phoneRuns: _phoneRuns,
    previews: _previews,
    security: _security,
    notifications: _notifications,
    ...rest
  } = stripped;
  return {
    identity,
    release: () => {
      for (const drop of [...listening]) drop();
    },
    bridge: {
      ...rest,
      // The title bar's colors are the window's, which this computer's page sets.
      app: { ...local.app, setChrome: async () => undefined },
      runtime: createFrameRuntime(ipc, machineId),
      machine: machineApi,
    },
  };
}
