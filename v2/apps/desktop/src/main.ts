import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type ProjectionChange, RuntimeClient, type RuntimeTransport } from "@zli-v2/client-runtime";
import {
  AGENT_SECRET_COMMAND_TYPES,
  AgentReachAnswer,
  BrowserDesignCaptureInput,
  BrowserDesignMarkInput,
  BrowserFillInput,
  BrowserForgetSiteInput,
  BrowserNavigateInput,
  BrowserPressInput,
  BrowserProfileInput,
  BrowserReloadInput,
  BrowserScreenshotInput,
  BrowserSelectorInput,
  BrowserSetBoundsInput,
  BrowserSetViewportInput,
  BrowserTabIdInput,
  BrowserWaitForNetworkIdleInput,
  CLOUD_PROVIDER_PLANS,
  DesktopWarningAnswer,
  DesktopWarningShown,
  FreePortsInput,
  LOCAL_MACHINE_ID,
  MobileTestInput,
  MoveArrival,
  type NearbyComputer,
  type OpenInApp,
  OpenInRequest,
  RpcRequest,
  RunPreviewReloadInput,
  type RuntimeProjection,
  remoteMachineId,
  TerminalId,
  withoutPrivateEnv,
} from "@zli-v2/contracts";
import { fromBase64Url, toBase64Url } from "@zli-v2/remote-protocol";
import {
  app,
  BrowserWindow,
  desktopCapturer,
  dialog,
  ipcMain,
  nativeTheme,
  net,
  powerSaveBlocker,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  WebContentsView,
} from "electron";
import { WebSocket } from "ws";
import {
  type AgentControlHost,
  createAgentControlActions,
  isAgentControlAction,
} from "./agents/AgentControlActions.js";
import { ReachRequests } from "./agents/ReachRequests.js";
import { leaveAppImage } from "./app/appImageEnvironment.js";
import { CrashReporter } from "./app/CrashReporter.js";
import { busyAgentCount, QuitController, quitWarning } from "./app/QuitController.js";
import { bringToFront, claimSingleInstance } from "./app/SingleInstance.js";
import { TrayHide } from "./app/TrayHide.js";
import { type WarningAsk, WarningRequests } from "./app/WarningRequests.js";
import { BrowserAutomation } from "./browser/BrowserAutomation.js";
import { createBrowserControlActions } from "./browser/BrowserControlActions.js";
import { BrowserControlServer } from "./browser/BrowserControlServer.js";
import { BrowserManager } from "./browser/BrowserManager.js";
import { type BrowserToolPaths, browserToolEnvironment, writeBrowserToolShims } from "./browser/BrowserToolShim.js";
import { CdpSession, type ElectronDebuggerLike } from "./browser/CdpSession.js";
import { DesignMode } from "./browser/DesignMode.js";
import {
  type CapturableWebContents,
  createCaptureFallback,
  createInputWaker,
  type WakeableWebContents,
} from "./browser/HiddenRendering.js";
import { createProjectCheckout } from "./browser/projectCheckout.js";
import { freePorts, type PreviewViewLike, RunPreviews, type RunPreviewsHost } from "./browser/RunPreviews.js";
import { worktreeBusy } from "./browser/TabParking.js";
import { createWindowCapture, hasSystemPicker, parseSourceId } from "./capture/WindowCapture.js";
import { DesktopDiagnostics } from "./diagnostics/DesktopDiagnostics.js";
import { FreezeLog, type FreezeTarget, readFreezes } from "./diagnostics/FreezeLog.js";
import { KeepAwake } from "./keepAwake.js";
import { CloudMachineManager, type CloudOpenResult, cloudHostAlias } from "./machines/cloud/CloudMachineManager.js";
import type { FetchLike as CloudFetch } from "./machines/cloud/CloudProvider.js";
import { CloudSecretStore } from "./machines/cloud/CloudSecretStore.js";
import { cloudProviders } from "./machines/cloud/providers.js";
import { HostKeyTrust } from "./machines/hostKeys.js";
import { MachineLog } from "./machines/MachineLog.js";
import { MachineStore } from "./machines/MachineStore.js";
import { type ApprovalRequest, localMachineLabel, MachineSwitcher } from "./machines/MachineSwitcher.js";
import { installMachineIpcGuard, registerMachineIpc } from "./machines/machineIpc.js";
import { MoveCoordinator } from "./machines/move/MoveCoordinator.js";
import { MoveJournal } from "./machines/move/MoveJournal.js";
import { localMoveMachine, remoteMoveMachine } from "./machines/move/moveMachines.js";
import { findNearby, NEARBY_PORT } from "./machines/peer/nearby.js";
import { PeerClientManager } from "./machines/peer/PeerClientManager.js";
import { PeerHostManager } from "./machines/peer/PeerHostManager.js";
import { PeerMachine } from "./machines/peer/PeerMachine.js";
import { PeerReconnector } from "./machines/peer/PeerReconnector.js";
import { PeerSecretStore } from "./machines/peer/PeerSecretStore.js";
import { RemoteMachine } from "./machines/RemoteMachine.js";
import { originOf } from "./machines/sandbox/gitOrigin.js";
import { MachinePreviewPages } from "./machines/sandbox/MachinePreviewPages.js";
import { RemotePreviews } from "./machines/sandbox/RemotePreviews.js";
import { SandboxConnectionStore } from "./machines/sandbox/SandboxConnectionStore.js";
import { SandboxKeeper } from "./machines/sandbox/SandboxKeeper.js";
import { SandboxPlanner } from "./machines/sandbox/SandboxPlanner.js";
import { SandboxSetupStore } from "./machines/sandbox/SandboxSetupStore.js";
import { isWorking, SandboxSetups, type SetupMachineLink } from "./machines/sandbox/SandboxSetups.js";
import { SandboxStarter, type StarterMachine } from "./machines/sandbox/SandboxStarter.js";
import { knownHostsOption } from "./machines/sshCommand.js";
import { discoverSshConfigHosts } from "./machines/sshConfigDiscovery.js";
import { spawnSystemSsh } from "./machines/sshProcess.js";
import { authorizeWithPassword, ZliSsh } from "./machines/zliSsh.js";
import type { MobileDevHost, MobileDevTestOp } from "./mobile/dev/host.js";
import { createMobileDev, type MobileDev } from "./mobile/dev/index.js";
import { ProposalStore } from "./mobile/dev/ProposalStore.js";
import type { FetchLike } from "./mobile/download.js";
import { hostArch, hostOs, nodeMobileFileSystem } from "./mobile/host.js";
import { createMobileControlActions, isMobileControlAction } from "./mobile/MobileControlActions.js";
import { createMobileService, type MobileService, type MobileServiceOptions } from "./mobile/MobileService.js";
import { MobileSettingsStore } from "./mobile/MobileSettingsStore.js";
import { mobileDevIpcHandlers, mobileIpcHandlers, streamViewer } from "./mobile/mobileIpc.js";
import { type PopOutWindowLike, PopOutWindows } from "./mobile/PopOutWindows.js";
import { createNodeProcessRunner, withDefaultEnv } from "./mobile/ProcessRunner.js";
import { createFakeMobileService } from "./mobile/testing/fakeMobileService.js";
import type { AgentNotifier } from "./notifications/AgentNotifier.js";
import { registerAgentNotifications } from "./notifications/electronNotifications.js";
import { detectApps, launchApp, nodeEnvironment, type ResolvedApp } from "./openIn/OpenInApps.js";
import { registerMobileAccess } from "./remote/electronMobileAccess.js";
import type { SecretCodec } from "./remote/MobileAccessStore.js";
import { shutdownDesktopDaemon } from "./runtime/DesktopDaemon.js";
import { EnvironmentProcess } from "./runtime/EnvironmentProcess.js";
import { ensureScratchFolder } from "./scratch/ScratchFolder.js";
import { ensureScratchProject } from "./scratch/scratchProject.js";
import {
  isAppPermissionAllowed,
  shouldOpenExternal,
  visualFrameResponse,
  withRendererPolicy,
} from "./security/NavigationPolicy.js";
import { presenceSettings, registerPresenceIpc } from "./security/presenceSettings.js";
import {
  handOffKey,
  type KeychainCodec,
  removeHandoffs,
  SECRETS_KEY_FILE_ENV,
  SECRETS_KEYCHAIN_SLOW_ENV,
  SECRETS_NO_KEYCHAIN_ENV,
  type SealingResult,
  secretsKey,
} from "./security/secretsKey.js";
import { windowsHello } from "./security/windowsHello.js";
import { DISK_CACHE_BYTES, trimCodeCaches } from "./storage/cacheLimits.js";
import { writeJsonFile } from "./storage/writeJsonFile.js";
import { createElectronTray } from "./tray/electronTray.js";
import { linuxTrayShown } from "./tray/linuxTray.js";
import { TrayController } from "./tray/TrayController.js";
import { registerUpdates, type ShowUpdates } from "./updates/electronUpdates.js";
import { resolveAppAsset } from "./window/ElectronProtocol.js";
import {
  applyWindowChrome,
  applyZoomKeys,
  type BrowserWindowConstructor,
  createMainWindow,
  fitTitleBar,
  nextZoomFactor,
  parseWindowChrome,
  type WindowChrome,
  type Zoom,
} from "./window/ElectronWindow.js";
import { pageInColor, startupChrome } from "./window/startupChrome.js";
import { videoResponse } from "./window/videoResponse.js";
import { windowsAppDetails, windowsAppId } from "./window/windowsTaskbar.js";

const DEFAULT_ENVIRONMENT_ID = "00000000-0000-4000-8000-000000000001";
const APP_ORIGIN = "zli-v2://app";
const DESKTOP_DIST = dirname(fileURLToPath(import.meta.url));
/** The longest the window waits for its page to load, and then for the page to say which theme it uses. */
const PAGE_WAIT_MS = 3_000;
/** The tray and dock icons take up to 90 ms of the main thread, which the page needs while it loads. */
const ICONS_DELAY_MS = 1_000;
const STARTUP_EPOCH_MS = Date.now();
const STARTUP_TIMING_ENABLED = process.env.ZLI_STARTUP_TIMING === "1";

function markStartup(stage: string): void {
  if (!STARTUP_TIMING_ENABLED) return;
  console.info(`[zli:startup] +${Date.now() - STARTUP_EPOCH_MS}ms ${stage}`);
}

/** Changes with every build, so code compiled for an older one is cleared. */
function appBuildId(): string {
  try {
    return `${app.getVersion()}:${statSync(fileURLToPath(import.meta.url)).mtimeMs}`;
  } catch {
    return app.getVersion();
  }
}

// Before anything starts a process, since every one of them inherits this environment.
leaveAppImage(process.env);

protocol.registerSchemesAsPrivileged([
  {
    scheme: "zli-v2",
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  },
]);

// Windows ties a window to a taskbar button when the window is created. Set any later, the window keeps
// Electron's own ID and shows as a second button with Electron's icon beside the pinned ZLI shortcut.
// Toasts also need this ID, since it matches the Start menu shortcut.
if (process.platform === "win32") app.setAppUserModelId(windowsAppId(process.execPath, app.isPackaged));

// Integration tests turn motion off so a click never lands on a dialog that is still animating in.
if (process.env.ZLI_REDUCED_MOTION === "1") app.commandLine.appendSwitch("force-prefers-reduced-motion");

// Integration tests give each launch its own Chromium profile (localStorage, cookies, browser tabs) so tests
// running side by side never read each other's saved layout.
if (process.env.ZLI_SESSION_DATA_PATH) app.setPath("sessionData", process.env.ZLI_SESSION_DATA_PATH);

const defaultUserData = app.getPath("userData");
// Electron keys the single-instance lock by userData, but the terminal daemon and the agents' control file
// belong to the database. A launch with its own database gets its own userData, so it neither blocks nor
// is blocked by a copy on other data, such as an installed ZLI or another test. This must run before the lock.
if (process.env.ZLI_DATABASE_PATH) app.setPath("userData", `${resolve(process.env.ZLI_DATABASE_PATH)}.user-data`);

// Chromium would otherwise size its caches from free disk space. This runs before the profile opens.
app.commandLine.appendSwitch("disk-cache-size", String(DISK_CACHE_BYTES));

let environment: EnvironmentProcess | undefined;
let runtime: RuntimeClient | undefined;
const agentCallerKey = randomBytes(32).toString("base64url");
let runtimeReady: Promise<RuntimeClient> | undefined;
let sealingState: SealingResult = {};
const runtimeListeners = new Set<(projection: RuntimeProjection, change: ProjectionChange) => void>();
const runtimeFeed: Pick<RuntimeClient, "projection" | "subscribe"> = {
  projection: () => runtime?.projection(),
  subscribe: (listener) => {
    runtimeListeners.add(listener);
    return () => {
      runtimeListeners.delete(listener);
    };
  },
};
let browserManager: BrowserManager | undefined;
let trayHide: TrayHide | undefined;
let runPreviews: RunPreviews | undefined;
/** Apps of other machines, drawn over their pages. Kept apart so Compare's list does not close them. */
let machinePreviews: MachinePreviewPages | undefined;
let arriveOnMachine: ReturnType<typeof registerMachineIpc>["arrive"] | undefined;
let browserControl: BrowserControlServer | undefined;
let mobile: MobileService | undefined;
const phoneStreams = new Set<(event: import("@zli-v2/contracts").MobileStreamEvent) => void>();
let mobileSettings: MobileSettingsStore | undefined;
let mobileDev: MobileDev | undefined;
/** What zli:test:mobile can call. Empty unless a mock test launch asked for the fake mobile service. */
let mobileTestOps: Record<string, MobileDevTestOp> = {};
let popOuts: PopOutWindows | undefined;
let mainWindow: BrowserWindow | undefined;
let tray: TrayController | undefined;
const keepAwake = new KeepAwake(powerSaveBlocker);
let notifier: AgentNotifier | undefined;
let mobileAccess: Awaited<ReturnType<typeof registerMobileAccess>> | undefined;
/** What agents ask to run. Phones can connect before it is there. */
let agentProposals: ProposalStore | undefined;
let peerHost: PeerHostManager | undefined;
let peerUpstreamResolver: (() => Promise<{ url: string; token: string; environmentId: string }>) | undefined;
/** Which machine the main window shows: this computer, or the one remote host. */
let machines: MachineSwitcher | undefined;
// Installed before any handler is registered, so every channel that acts on this computer is refused while the
// window shows a remote machine, and runtime requests from a page loaded for another machine are dropped.
installMachineIpcGuard(ipcMain as unknown as Parameters<typeof installMachineIpcGuard>[0], {
  isMainWindow: (sender) => sender !== undefined && sender === mainWindow?.webContents,
  remoteActive: () => machines?.isRemoteActive() ?? false,
  epochIsCurrent: (epoch) => (machines ? machines.epochIsCurrent(epoch) : epoch === 0),
});
let reachRequests: ReachRequests | undefined;
let approvedSupportBundleRoot: string | undefined;
let scratchFolderPath: string | undefined;
let daemonEndpointPath: string | undefined;
/** Test launches record links instead of starting the system browser. */
let lastExternalUrl: string | undefined;
/** Test launches record which app a folder would open in instead of starting it. */
let lastOpenIn: { appId: string; path: string } | undefined;
let openInApps: { at: number; apps: Promise<ResolvedApp[]> } | undefined;
const openInIcons = new Map<string, Promise<string | undefined>>();
/** Apps are installed and removed while ZLI runs, so the list is looked up again after a minute. */
const OPEN_IN_TTL_MS = 60_000;

// app.exit skips before-quit and will-quit, whose shutdown would stop the daemon the first copy still uses.
const firstInstance = claimSingleInstance(app, () => {
  trayHide?.cancel();
  return mainWindow;
});
if (!firstInstance) app.exit(0);
// Before the profile opens, and only with the lock: a second launch must not delete caches the first copy is using.
else trimCodeCaches(app.getPath("sessionData"), appBuildId());

/** An icon from apps/desktop/build, which packaged builds carry next to dist. */
function appIcon(name: string): string | undefined {
  const path = resolve(DESKTOP_DIST, "..", "build", name);
  return existsSync(path) ? path : undefined;
}

async function main(): Promise<void> {
  await app.whenReady();
  markStartup("app-ready");
  const rendererRoot = process.env.ZLI_RENDERER_ROOT ?? defaultRendererRoot();
  const rendererUrl = process.env.ZLI_RENDERER_URL ?? `${APP_ORIGIN}/index.html`;
  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback, details) => {
    callback(isAppPermissionAllowed(permission, details.requestingUrl, rendererUrl));
  });
  session.defaultSession.setPermissionCheckHandler((_webContents, permission, _origin, details) =>
    isAppPermissionAllowed(permission, details.requestingUrl, rendererUrl),
  );
  // The window starts loading while the handlers are still being registered, so its renderer process and preload
  // start in the meantime. The page's scripts are held until every channel they can call exists.
  let openScripts: () => void = () => undefined;
  const scriptsOpen = new Promise<void>((resolveOpen) => {
    openScripts = resolveOpen;
  });
  const databasePath = process.env.ZLI_DATABASE_PATH ?? join(app.getPath("userData"), "runtime.sqlite");
  const droidHomes = { userHome: homedir(), accountsDir: join(dirname(databasePath), "accounts") };
  protocol.handle("zli-v2", async (request) => {
    const frame = visualFrameResponse(request.url);
    if (frame) return frame;
    // A remote machine's worktree paths mean nothing on this computer's disk.
    const video = await videoResponse(
      request,
      (worktreeId) =>
        machines?.isRemoteActive()
          ? undefined
          : runtime
              ?.projection()
              ?.worktrees.find((entry) => entry.worktreeId === worktreeId && entry.status !== "cancelled")?.path,
      droidHomes,
    );
    if (video) return video;
    const asset = resolveAppAsset(rendererRoot, request.url);
    if (!asset) return new Response("Not found", { status: 404 });
    if (asset.endsWith(".js")) await scriptsOpen;
    const response = await net.fetch(pathToFileURL(asset).toString());
    if (!asset.endsWith(".html") || !response.ok) return withRendererPolicy(response);
    const { status, headers } = response;
    return withRendererPolicy(new Response(pageInColor(await response.text(), windowChrome), { status, headers }));
  });
  // Test launches keep scratch chats next to their throwaway database.
  scratchFolderPath = join(process.env.ZLI_DATABASE_PATH ? dirname(databasePath) : app.getPath("userData"), "Scratch");
  daemonEndpointPath = `${databasePath}.daemon.json`;
  const environmentId = process.env.ZLI_ENVIRONMENT_ID ?? DEFAULT_ENVIRONMENT_ID;
  const keyPath = join(dirname(databasePath), "secrets-key.bin");
  const keychain = {
    available: () => safeStorage.isAsyncEncryptionAvailable(),
    encrypt: (text: string) => safeStorage.encryptStringAsync(text),
    decrypt: async (sealed: Buffer) => (await safeStorage.decryptStringAsync(sealed)).result,
    weak: () => process.platform === "linux" && safeStorage.getSelectedStorageBackend() === "basic_text",
  };
  const presence = process.platform === "win32" ? windowsHello() : undefined;
  const desktopDiagnostics = new DesktopDiagnostics({
    app: {
      version: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
      electron: process.versions.electron,
      packaged: app.isPackaged,
    },
  });
  const crashReporter = new CrashReporter({
    showMessageBox: (options) =>
      mainWindow && !mainWindow.isDestroyed()
        ? dialog.showMessageBox(mainWindow, options)
        : dialog.showMessageBox(options),
    openExternal: openExternalUrl,
    getVersion: () => app.getVersion(),
    platform: `${process.platform}-${process.arch}`,
    log: (level, message) => desktopDiagnostics.record(level, message, { component: "crash-reporter" }),
    isTest: process.env.ZLI_TEST_PROVIDER === "mock",
  });
  process.on("uncaughtException", (error) => {
    console.error("Uncaught exception in ZLI main process", error);
    void crashReporter.report({ source: "Main process", error });
  });
  process.on("unhandledRejection", (reason) => {
    console.error("Unhandled promise rejection in ZLI main process", reason);
    const detail = reason instanceof Error ? reason.message : String(reason);
    desktopDiagnostics.record("error", `Unhandled promise rejection: ${detail}`, { component: "crash-reporter" });
  });
  chromePath = process.env.ZLI_DATABASE_PATH
    ? `${databasePath}.window-chrome.json`
    : join(app.getPath("userData"), "window-chrome.json");
  const startup = startupChrome(readSavedChrome(chromePath), nativeTheme.shouldUseDarkColors);
  windowChrome = startup.chrome;
  registerIpc(desktopDiagnostics);
  // Before the window loads: its preload reads which machine it shows as the page starts.
  registerMachines(process.env.ZLI_DATABASE_PATH ? dirname(databasePath) : app.getPath("userData"), keychain);
  registerPresenceIpc(
    ipcMain,
    presenceSettings({ presence, codec: keychain, path: keyPath, key: () => sealingState.key }),
  );
  // Creating the window holds this thread for about 100 ms. The keychain and the disk answer meanwhile, so the
  // runtime starts right after it.
  const browserToolsReady = startBrowserControl(databasePath).then((result) => {
    markStartup("browser-control-ready");
    return result;
  });
  const sealingReady = secretsKey(keyPath, keychain, undefined, presence).then((result) => {
    markStartup("keychain-ready");
    return result;
  });
  const window = createMainWindow(
    BrowserWindow as unknown as BrowserWindowConstructor,
    join(DESKTOP_DIST, "preload.js"),
    APP_ORIGIN,
    process.platform,
    appIcon("icon-square.png"),
    windowChrome,
    () => {
      void crashReporter.report({
        source: "Renderer crash",
        error: new Error("The ZLI window crashed repeatedly and could not reload automatically."),
        onReload: () => {
          if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.reload();
        },
      });
    },
  );
  const electronWindow = window as unknown as BrowserWindow;
  mainWindow = electronWindow;
  markStartup("window-created");
  applyZoomKeys(window, zoomApp);
  // A dev server serves its pages itself, without waiting for openScripts, so they load once the handlers exist.
  const pageLoaded = process.env.ZLI_RENDERER_URL ? undefined : window.loadURL?.(rendererUrl);
  // The load is awaited below; until then a failure must not count as unhandled.
  void pageLoaded?.catch(() => undefined);
  popOuts = new PopOutWindows({
    create: (options) => new BrowserWindow(options) as unknown as PopOutWindowLike,
    preloadPath: join(DESKTOP_DIST, "device-preload.js"),
    appOrigin: APP_ORIGIN,
    rendererUrl,
    platform: process.platform,
    storePath: process.env.ZLI_DATABASE_PATH
      ? `${databasePath}.mobile-popouts.json`
      : join(app.getPath("userData"), "mobile-popouts.json"),
    icon: appIcon("icon-square.png"),
    deviceName: (deviceId) => mobile?.manager.cached().find((device) => device.deviceId === deviceId)?.name,
    viewerFor: streamViewer,
    stopViewer: async (deviceId, viewer) => mobile?.manager.stopStream(deviceId, viewer),
    onChange: (list) => sendToMobileWindows("zli:mobile:popouts", list),
    workAreas: () => screen.getAllDisplays().map((display) => display.workArea),
    log: (message, error) => console.error(message, error),
  });
  const taskbarDetails = process.platform === "win32" ? windowsAppDetails(process.execPath, app.isPackaged) : undefined;
  if (taskbarDetails) electronWindow.setAppDetails(taskbarDetails);
  // Closing hides ZLI to the tray so it keeps running in the background until quit from the tray menu.
  electronWindow.on("close", (event) => {
    if (quitController.exiting) return;
    event.preventDefault();
    const hideOrQuit = () => {
      // Closed before ICONS_DELAY_MS has passed, there is no tray icon yet.
      if (!tray?.active) tray?.update(runtime?.projection());
      if (!tray?.hideOnClose()) app.quit();
    };
    if (process.platform !== "linux") hideOrQuit();
    else void linuxTrayShown().then((shown) => (shown ? hideOrQuit() : app.quit()));
  });
  trayHide = new TrayHide(electronWindow, (shown) => browserManager?.setWindowShown(shown));
  electronWindow.on("show", () => trayHide?.cancel());
  electronWindow.on("hide", () => warnings.windowHidden());
  electronWindow.on("unresponsive", () => warnings.pageLost());
  electronWindow.webContents.on("render-process-gone", () => warnings.pageLost());
  let showUpdates: ShowUpdates | undefined;
  tray = new TrayController({
    createTray: () =>
      createElectronTray(
        // Packaged builds carry only the square icon.
        (process.platform === "darwin" ? appIcon("icon.png") : undefined) ?? appIcon("icon-square.png"),
      ),
    showWindow: () => showMainWindow(),
    hideWindow: () => trayHide?.start(),
    checkForUpdates: () => showUpdates?.(),
    quit: () => app.quit(),
    command: (command) =>
      runtime
        ? runtime.command({ protocolVersion: 1, commandId: randomUUID(), command })
        : Promise.reject(new Error("ZLI's runtime is still starting.")),
  });
  browserManager = new BrowserManager(
    {
      create: ({ session: browserSession }) =>
        new WebContentsView({
          webPreferences: {
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            // Agents drive tabs while the Browser panel is closed; throttled pages stall their timers.
            backgroundThrottling: false,
            ...(browserSession ? { session: browserSession as Electron.Session } : {}),
          },
        }) as unknown as import("./browser/BrowserManager.js").BrowserViewLike,
    },
    {
      addChildView: (view) => electronWindow.contentView.addChildView(view as unknown as WebContentsView),
      removeChildView: (view) => electronWindow.contentView.removeChildView(view as unknown as WebContentsView),
    },
    {
      sessionModule: session,
      parking: { inUse: (worktreeId) => worktreeBusy(runtime?.projection(), worktreeId) },
      zoomFactor: () => (electronWindow.webContents.isDestroyed() ? 1 : electronWindow.webContents.getZoomFactor()),
      onProjection: (tab) => {
        void runtime
          ?.command({
            protocolVersion: 1,
            commandId: randomUUID(),
            command: { type: "browser.updated", tab },
          })
          .catch(() => undefined);
      },
      onClose: (tab) => {
        void runtime
          ?.command({
            protocolVersion: 1,
            commandId: randomUUID(),
            command: { type: "browser.closed", browserTabId: tab.browserTabId },
          })
          .catch(() => undefined);
      },
      automationFactory: (view) => {
        const debuggerLike = (view.webContents as unknown as { debugger: ElectronDebuggerLike }).debugger;
        const cdp = new CdpSession(debuggerLike);
        const captureFallback = createCaptureFallback(view.webContents as unknown as CapturableWebContents);
        const automation = new BrowserAutomation(cdp, {
          prepareInput: createInputWaker(view.webContents as unknown as WakeableWebContents),
          ...(captureFallback ? { captureFallback } : {}),
        });
        return { cdp, automation, designMode: new DesignMode(automation) };
      },
    },
  );

  const previewsHost: RunPreviewsHost = {
    createView: (previewSession) =>
      new WebContentsView({
        webPreferences: {
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          session: previewSession as Electron.Session,
        },
      }) as unknown as PreviewViewLike,
    addView: (view) => electronWindow.contentView.addChildView(view as unknown as WebContentsView),
    removeView: (view) => {
      if (!electronWindow.isDestroyed()) electronWindow.contentView.removeChildView(view as unknown as WebContentsView);
    },
    sessionModule: session,
    zoomFactor: () => (electronWindow.webContents.isDestroyed() ? 1 : electronWindow.webContents.getZoomFactor()),
  };
  runPreviews = new RunPreviews(previewsHost);
  machinePreviews = new MachinePreviewPages(new RunPreviews(previewsHost));
  // A reloaded or crashed app page has no Compare window or machine page to take its previews down.
  const closePreviews = () => {
    runPreviews?.closeAll();
    machinePreviews?.closeAll();
  };
  electronWindow.webContents.on("did-navigate", closePreviews);
  electronWindow.webContents.on("render-process-gone", closePreviews);
  watchForFreezes(electronWindow, join(dirname(databasePath), "freezes.log"), desktopDiagnostics);

  // The runtime starts or adopts the terminal daemon on the first PTY, including restored terminals.
  let latestDescriptor: { url: string; token: string } | undefined;
  const bootBackend = (async (): Promise<RuntimeClient> => {
    const [browserToolPaths, sealing] = await Promise.all([browserToolsReady, sealingReady]);
    sealingState = sealing;
    if (quitController.exiting) throw new Error("ZLI is shutting down.");
    // The server deletes the handoff file once it reads it, so every server start (a restart too) gets a new one.
    // Files no server read, from a failed start or an earlier launch that was killed, are deleted.
    const handoffDir = dirname(databasePath);
    removeHandoffs(handoffDir);
    environment = new EnvironmentProcess({
      serverEntryPath: process.env.ZLI_SERVER_ENTRY ?? join(DESKTOP_DIST, "server-entry.js"),
      databasePath,
      onExit: () => removeHandoffs(handoffDir),
      extraEnv: () => {
        const keyFile = sealing.key ? handOffKeyOrNothing(handoffDir, sealing.key) : undefined;
        return {
          ...browserToolEnvironment(browserToolPaths),
          ZLI_CALLER_KEY: agentCallerKey,
          ...(keyFile ? { [SECRETS_KEY_FILE_ENV]: keyFile } : {}),
          // A cancelled Hello prompt is handled like a slow keychain: the runtime refuses to save secrets unsealed.
          // So is a handoff file that could not be written (a full disk): the server still starts.
          ...(sealing.slow || sealing.locked || (sealing.key && !keyFile) ? { [SECRETS_KEYCHAIN_SLOW_ENV]: "1" } : {}),
          ...(sealing.noKeychain ? { [SECRETS_NO_KEYCHAIN_ENV]: "1" } : {}),
          // Test and development launches must leave the user's real agent settings alone.
          ...(process.env.ZLI_DATABASE_PATH ? { ZLI_BROWSER_USER_SETTINGS: "0" } : {}),
        };
      },
    });
    const descriptor = await environment.start();
    markStartup("server-ready");
    latestDescriptor = descriptor;
    if (quitController.exiting) {
      await environment.shutdown();
      throw new Error("ZLI is shutting down.");
    }
    const client = await RuntimeClient.connect({
      token: descriptor.token,
      environmentId,
      connectTransport: async () => {
        if (quitController.exiting) throw new Error("ZLI is shutting down.");
        return connectWebSocket(((await environment?.start()) ?? descriptor).url);
      },
      parkedSteps: true,
    });
    if (quitController.exiting) {
      client.close();
      await environment.shutdown();
      throw new Error("ZLI is shutting down.");
    }
    await registerTestProject(client);
    runtime = client;
    client.subscribe((projection, change) => {
      for (const listener of runtimeListeners) listener(projection, change);
      // While a remote machine is shown, this computer's runtime keeps working but stays out of the window.
      if (!localForwards()) return;
      if (window.webContents.isDestroyed?.() || !window.webContents.send) return;
      // The page folds events into its own copy; whole projections cross only when main's was replaced.
      if (change.kind === "event") window.webContents.send("zli:runtime:projection-event", change.envelope);
      else window.webContents.send("zli:runtime:projection", projection);
    });
    client.subscribeConnection((connected) => {
      if (!window.webContents.isDestroyed?.() && window.webContents.send)
        window.webContents.send("zli:runtime:connection", connected);
    });
    client.subscribeTerminal((message) => {
      if (localForwards() && !window.webContents.isDestroyed?.() && window.webContents.send) {
        window.webContents.send("zli:runtime:terminal", message);
      }
    });
    const initial = client.projection();
    if (initial) {
      markStartup("first-projection");
      for (const listener of runtimeListeners) listener(initial, { kind: "replace" });
      if (localForwards() && !window.webContents.isDestroyed?.() && window.webContents.send) {
        window.webContents.send("zli:runtime:projection", initial);
      }
    }
    return client;
  })();
  runtimeReady = bootBackend;
  void bootBackend.catch((error: unknown) => {
    if (quitController.exiting) return;
    console.error("ZLI runtime failed to start", error);
    void crashReporter.report({
      source: "Startup",
      error,
      fatal: true,
      onQuit: () => app.quit(),
    });
  });

  // Register lightweight window-bound IPC services in parallel before loading the renderer so every
  // channel exists on first render without waiting for the backend server.
  peerUpstreamResolver = async () => {
    await bootBackend;
    const current = (await environment?.start()) ?? latestDescriptor;
    if (!current) throw new Error("ZLI runtime is not running.");
    return { url: current.url, token: current.token, environmentId };
  };
  void peerHost?.init().catch((error: unknown) => {
    console.error("Desktop peer sharing could not start", error);
  });

  const [registeredNotifier, registeredUpdates, registeredMobileAccess] = await Promise.all([
    registerAgentNotifications({
      window: electronWindow,
      runtime: runtimeFeed,
      settingsPath: process.env.ZLI_DATABASE_PATH
        ? `${databasePath}.notifications.json`
        : join(app.getPath("userData"), "notification-settings.json"),
      showMachine,
    }).catch((error: unknown) => {
      console.error("Agent notifications could not start", error);
      return undefined;
    }),
    registerUpdates({
      window: electronWindow,
      settingsPath: process.env.ZLI_DATABASE_PATH
        ? `${databasePath}.updates.json`
        : join(app.getPath("userData"), "update-settings.json"),
      openExternal: openExternalUrl,
      prepareToInstall: () => quitController.stop(),
      showWindow: () => showMainWindow(),
      log: (level, message) => desktopDiagnostics.record(level, message, { component: "updates" }),
    }).catch((error: unknown) => {
      console.error("Update checks could not start", error);
      return undefined;
    }),
    registerMobileAccess({
      devices: () =>
        mobile && {
          manager: mobile.manager,
          subscribe: (listener) => {
            phoneStreams.add(listener);
            return () => phoneStreams.delete(listener);
          },
        },
      window: electronWindow,
      settingsPath: process.env.ZLI_DATABASE_PATH
        ? `${databasePath}.mobile-access.json`
        : join(app.getPath("userData"), "mobile-access.json"),
      upstream: async () => {
        await bootBackend;
        const current = (await environment?.start()) ?? latestDescriptor;
        if (!current) throw new Error("ZLI runtime is not running.");
        return { url: current.url, token: current.token, environmentId };
      },
      projection: () => runtime?.projection(),
      subscribe: (listener) => runtimeFeed.subscribe((projection) => listener(projection)),
      fetch: (url, init) => net.fetch(url, init),
      browser: () => browserManager,
      machines,
      filesFolder: process.env.ZLI_DATABASE_PATH
        ? `${databasePath}.phone-files`
        : join(app.getPath("userData"), "phone-files"),
      proposals: () => agentProposals,
      scratch: async () => {
        const client = runtime;
        if (!client || !scratchFolderPath) return { error: "ZLI is still starting. Try again in a moment." };
        return ensureScratchProject(scratchFolderPath, {
          ...runtimeFeed,
          command: (request) => client.command(request),
        });
      },
      log: (level, message, detail) => desktopDiagnostics.record(level, message, { component: "mobile", ...detail }),
    }).catch((error: unknown) => {
      console.error("Phone access could not start", error);
      return undefined;
    }),
  ]);
  notifier = registeredNotifier;
  showUpdates = registeredUpdates;
  mobileAccess = registeredMobileAccess;
  markStartup("ipc-ready");
  openScripts();
  const loaded = pageLoaded ?? window.loadURL?.(rendererUrl);
  // One picture that never arrives must not keep the window shut.
  await Promise.race([loaded, new Promise((done) => setTimeout(done, PAGE_WAIT_MS))]);
  markStartup("page-loaded");
  if (!startup.certain) await Promise.race([themeApplied, new Promise((done) => setTimeout(done, PAGE_WAIT_MS))]);
  if (electronWindow.isDestroyed()) return;
  // Chromium restores the last zoom for the app's origin, so the native controls are fitted to it first.
  fitTitleBar(window, process.platform, window.webContents.getZoomFactor?.() ?? 1);
  // Shown in the theme's own background color, which the page then paints over. Drawing the window holds this thread
  // for about 65 ms, so any earlier it would hold up the scripts the page asks this process for.
  window.show?.();
  markStartup("window-shown");
  setTimeout(() => {
    if (quitController.exiting) return;
    tray?.update(runtime?.projection());
    keepAwake.update(runtime?.projection());
    runtimeFeed.subscribe((projection) => {
      tray?.update(projection);
      keepAwake.update(projection);
    });
    // Packaged macOS builds take the dock icon from the bundle. A development launch shows Electron's until here.
    const dockIcon = process.platform === "darwin" && !app.isPackaged ? appIcon("icon.png") : undefined;
    if (dockIcon) app.dock?.setIcon(dockIcon);
  }, ICONS_DELAY_MS);
}

/**
 * Starts the agent browser control service and the zli-browser shims before the runtime server,
 * so agents the server launches always find the endpoint file and command.
 */
async function startBrowserControl(databasePath: string): Promise<BrowserToolPaths> {
  const userData = app.getPath("userData");
  const paths: BrowserToolPaths = {
    // Test and development launches pass their own database; keep their endpoint beside it so
    // they never replace the endpoint of an installed ZLI that shares the same userData folder.
    controlFile: process.env.ZLI_DATABASE_PATH
      ? `${databasePath}.browser-control.json`
      : join(userData, "browser-control.json"),
    command: process.execPath,
    script: join(DESKTOP_DIST, "zli-browser.js"),
    agentScript: join(DESKTOP_DIST, "zli.js"),
    mobileScript: join(DESKTOP_DIST, "zli-mobile.js"),
    connectScript: join(DESKTOP_DIST, "zli-connect.js"),
    toolHostScript: join(DESKTOP_DIST, "zli-tool-host.js"),
    shimDir: process.env.ZLI_DATABASE_PATH ? `${databasePath}.bin` : join(userData, "bin"),
  };
  const runtimeCommand: AgentControlHost["command"] = (request) =>
    runtime ? runtime.command(request) : Promise.reject(new Error("ZLI's runtime is still starting."));
  const browserActions = createBrowserControlActions({
    manager: () => browserManager,
    worktrees: () => runtime?.projection()?.worktrees ?? [],
    reveal: (event) => {
      if (mainWindow && !mainWindow.webContents.isDestroyed()) mainWindow.webContents.send("zli:browser:reveal", event);
    },
    checkoutFor: createProjectCheckout({ projection: () => runtime?.projection(), command: runtimeCommand }),
  });
  const sendToWindow = (channel: string, payload: unknown) => {
    if (mainWindow && !mainWindow.webContents.isDestroyed()) mainWindow.webContents.send(channel, payload);
  };
  const testLaunch = Boolean(process.env.ZLI_DATABASE_PATH);
  mobileSettings = new MobileSettingsStore(
    testLaunch ? `${databasePath}.mobile-settings.json` : join(userData, "mobile-settings.json"),
  );
  const mobileEnv = withoutPrivateEnv(process.env);
  const mobileEvents: NonNullable<MobileServiceOptions["events"]> = {
    devices: (devices) => sendToMobileWindows("zli:mobile:devices", devices),
    stream: (message, viewers) => {
      for (const window of BrowserWindow.getAllWindows())
        if (!window.webContents.isDestroyed() && viewers.has(streamViewer(window.webContents.id)))
          window.webContents.send("zli:mobile:stream", message);
      // Phones pick out the device they watch themselves.
      for (const listener of phoneStreams) listener(message);
    },
    setup: (progress) => sendToMobileWindows("zli:mobile:setup", progress),
  };
  // End-to-end tests drive a fake emulator, so they need no Android SDK, adb, or network.
  const fakeMobile =
    process.env.ZLI_TEST_PROVIDER === "mock" && process.env.ZLI_TEST_MOBILE === "fake"
      ? createFakeMobileService({ os: hostOs(), arch: hostArch(), events: mobileEvents })
      : undefined;
  mobile =
    fakeMobile?.service ??
    createMobileService({
      os: hostOs(),
      // An x64 build that an ARM computer translates still needs ARM tools and system images.
      arch: app.runningUnderARM64Translation ? "arm64" : hostArch(),
      env: mobileEnv,
      home: app.getPath("home"),
      // The Android SDK and Java ZLI installs are large, so test launches share the real folder instead of
      // downloading their own; only settings stay beside the throwaway database.
      mobileDir: join(defaultUserData, "mobile"),
      events: mobileEvents,
      iosHost: async () => (await mobileSettings?.get())?.iosRemoteHost || undefined,
      emulatorGraphicsCard: async () => (await mobileSettings?.get())?.emulatorGraphicsCard ?? true,
    });
  const settingsStore = mobileSettings;
  const liveWorktrees = () => (runtime?.projection()?.worktrees ?? []).filter((entry) => entry.status !== "cancelled");
  const proposals = new ProposalStore({
    worktrees: liveWorktrees,
    command: runtimeCommand,
    onChange: (list) => {
      sendToMobileWindows("zli:mobile:proposals", list);
      mobileAccess?.proposalsChanged(list);
    },
  });
  agentProposals = proposals;
  const devHost: MobileDevHost = {
    runner: fakeMobile?.runner ?? withDefaultEnv(createNodeProcessRunner(), mobileEnv),
    fs: nodeMobileFileSystem,
    fetch: fakeMobile?.fetch ?? (globalThis.fetch as unknown as FetchLike),
    os: hostOs(),
    env: mobileEnv,
    home: app.getPath("home"),
    worktrees: liveWorktrees,
    worktreePath: (worktreeId) => liveWorktrees().find((entry) => entry.worktreeId === worktreeId)?.path,
    manager: () => mobile?.manager,
    settings: () => settingsStore.get(),
    proposals,
    send: sendToMobileWindows,
    now: () => new Date(),
  };
  const dev = createMobileDev(devHost);
  mobileDev = dev;
  registerMobileDevIpc(dev);
  mobileTestOps = fakeMobile ? { ...fakeMobile.testOps, ...dev.testOps } : {};
  const mobileActions = createMobileControlActions({
    manager: () => mobile?.manager,
    worktrees: () => runtime?.projection()?.worktrees ?? [],
    settings: () => settingsStore.get(),
    status: () => (mobile ? mobile.status() : Promise.reject(new Error("ZLI's mobile service is not running."))),
    reveal: (event) => sendToWindow("zli:mobile:reveal", event),
    dev,
  });
  const reach = new ReachRequests({
    show: (request) => sendToWindow("zli:agents:reach-request", request ?? null),
    notify: (request) =>
      notifier?.reachRequest({
        title: request.project,
        body: request.target
          ? `${request.agent} wants to message ${request.target.agent} in ${request.target.project}. Open ZLI to allow it.`
          : `${request.agent} wants to reach agents in your other projects. Open ZLI to allow it.`,
      }),
    allow: async () => {
      const response = await runtimeCommand({
        protocolVersion: 1,
        commandId: randomUUID(),
        command: { type: "mcp.agentScope", scope: "all" },
      });
      if (!response.accepted) throw new Error(response.error.message);
    },
    // End-to-end tests check what an agent hears when nobody answers without waiting the full time.
    ...(process.env.ZLI_TEST_PROVIDER === "mock" && process.env.ZLI_TEST_REACH_WAIT_MS
      ? { waitMs: Number(process.env.ZLI_TEST_REACH_WAIT_MS) }
      : {}),
  });
  reachRequests = reach;
  const agentActions = createAgentControlActions({
    callerKey: agentCallerKey,
    projection: () => runtime?.projection(),
    subscribe: (listener) => runtime?.subscribe(() => listener()) ?? (() => undefined),
    command: runtimeCommand,
    askToConnect: (request) => notifier?.connectorRequest(request),
    askToReach: (request) => reach.ask(request),
  });
  // The zli agent tool shares this service and endpoint file with zli-browser, so agents need one variable.
  browserControl = new BrowserControlServer({
    endpointPath: paths.controlFile,
    dispatch: (action, input) =>
      isAgentControlAction(action)
        ? agentActions(action, input)
        : isMobileControlAction(action)
          ? mobileActions(action, input)
          : browserActions(action, input),
  });
  try {
    await browserControl.start();
  } catch (error) {
    console.error("Browser control service failed to start", error);
  }
  await writeBrowserToolShims(paths).catch((error: unknown) =>
    console.error("zli-browser shims could not be written", error),
  );
  return paths;
}

async function registerTestProject(client: RuntimeClient): Promise<void> {
  const projectPath = process.env.ZLI_TEST_PROJECT_PATH;
  if (!projectPath) return;
  const response = await client.command({
    protocolVersion: 1,
    commandId: randomUUID(),
    command: { type: "project.register", path: projectPath },
  });
  if (!response.accepted && !response.error.message.startsWith("Project is already registered:")) {
    throw new Error(`Test project bootstrap failed: ${response.error.message}`);
  }
}

let chromePath: string | undefined;
let windowChrome: WindowChrome;
let onThemeApplied: () => void = () => undefined;
const themeApplied = new Promise<void>((resolveApplied) => {
  onThemeApplied = resolveApplied;
});

/** The colors of the theme the renderer last applied, so the next launch opens without a flash. */
function readSavedChrome(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

/** Whether this computer's runtime messages may reach the main window. */
function localForwards(): boolean {
  return machines ? machines.forwards(LOCAL_MACHINE_ID) : true;
}

/**
 * Remote machines over the person's own OpenSSH. Saved names live in machines.json; hosts trusted from ZLI go
 * to a known_hosts file of ZLI's own, beside the person's files, which ZLI never edits.
 */
function registerMachines(dataDir: string, keychain: KeychainCodec): void {
  const sshDir = join(homedir(), ".ssh");
  const userKnownHosts = [join(sshDir, "known_hosts"), join(sshDir, "known_hosts2")];
  const zliKnownHosts = join(dataDir, "ssh", "known_hosts");
  const knownHosts = knownHostsOption(userKnownHosts, zliKnownHosts);
  const send = (channel: string, payload: unknown) => {
    if (mainWindow && !mainWindow.webContents.isDestroyed()) mainWindow.webContents.send(channel, payload);
  };
  // Machines added by address use an SSH config and key of ZLI's own, never the person's ~/.ssh files.
  const zliSsh = new ZliSsh(dataDir, { spawner: spawnSystemSsh, env: process.env });
  const store = new MachineStore(join(dataDir, "machines.json"));
  void zliSsh.writeConfig(store.list()).catch(() => undefined);
  const confirmAction = async (request: ApprovalRequest, detailLead = "") => {
    const { title, message, confirmLabel, tone } = request;
    if (tone) return warnings.ask({ tone, title, message, note: request.detail, confirmLabel });
    const options = {
      type: "question" as const,
      buttons: [request.confirmLabel, "Cancel"],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
      title: request.title,
      message: request.title,
      detail: `${request.message}\n\n${detailLead}${request.detail}`,
    };
    const result = mainWindow ? await dialog.showMessageBox(mainWindow, options) : await dialog.showMessageBox(options);
    return result.response === 0;
  };
  const peerRandom = (length: number) => new Uint8Array(randomBytes(length));
  const peerCodec: SecretCodec = {
    seal(secret) {
      if (safeStorage.isEncryptionAvailable()) {
        return `safe:${safeStorage.encryptString(toBase64Url(secret)).toString("base64")}`;
      }
      return `plain:${toBase64Url(secret)}`;
    },
    open(sealed) {
      if (sealed.startsWith("safe:")) {
        return fromBase64Url(safeStorage.decryptString(Buffer.from(sealed.slice(5), "base64")));
      }
      if (sealed.startsWith("plain:")) return fromBase64Url(sealed.slice(6));
      throw new Error("Unknown peer key format.");
    },
  };
  const peerSecrets = new PeerSecretStore(join(dataDir, "peer-client.json"), peerCodec, peerRandom);
  let cloudManager: CloudMachineManager | undefined;
  const labelOf = (machineId: string) => machines?.remote(machineId)?.config.label ?? "The machine";
  /** Machines whose setup runs now, which the service must not put to sleep either. */
  const settingUp = new Set<string>();
  const keeper = new SandboxKeeper({
    keepAwake: async (machineId) => (await cloudManager?.keepAwake(machineId)) ?? false,
    letSleep: async (machineId) => cloudManager?.letSleep(machineId),
    changed: (machineId) => setups.refresh(machineId),
    warn: (machineId, message) =>
      notifier?.machineNotice(machineId, {
        title: `${labelOf(machineId)} may go to sleep during work`,
        body: message,
      }),
  });
  const watchAwake = (machineId: string) => {
    const remote = machines?.remote(machineId);
    if (!remote?.config.cloud) return;
    keeper.update(machineId, {
      connected: remote.summary().link === "connected",
      working: settingUp.has(machineId) || isWorking(remote.projection()),
    });
  };
  const sshMachine = (machineId: string) => {
    const remote = machines?.remote(machineId);
    return remote instanceof RemoteMachine && remote.summary().link === "connected" ? remote : undefined;
  };
  const setupMachine = (machineId: string): SetupMachineLink | undefined => {
    const remote = sshMachine(machineId);
    if (!remote?.config.cloud) return undefined;
    return {
      provider: remote.config.cloud.provider,
      label: remote.config.label,
      runScript: (script, timeoutMs) => remote.runScript(script, timeoutMs),
      command: (request) => remote.command(request),
      projection: () => remote.projection(),
      restart: async (whileStopped) => {
        await remote.stop();
        await whileStopped?.();
        await remote.start();
        await remote.connect();
      },
    };
  };
  const busy = (machineId: string, working: boolean) => {
    if (working) settingUp.add(machineId);
    else settingUp.delete(machineId);
    watchAwake(machineId);
  };
  const setups: SandboxSetups = new SandboxSetups({
    store: new SandboxSetupStore(join(dataDir, "sandbox-setups.json"), keychain),
    fetch: globalThis.fetch as unknown as CloudFetch,
    machine: setupMachine,
    setWebsites: async (machineId, domains) => cloudManager?.setWebsites(machineId, domains),
    awake: (machineId) => keeper.state(machineId),
    busy,
    changed: (status) => send("zli:machine:setup:changed", status),
  });
  const previews = new RemotePreviews({
    machine: (machineId) => {
      const remote = sshMachine(machineId);
      return (
        remote && {
          label: remote.config.label,
          runScript: (script, timeoutMs) => remote.runScript(script, timeoutMs),
          forward: (localPort, remotePort) => remote.forward(localPort, remotePort),
        }
      );
    },
    freePort: async () => {
      const [port] = await freePorts(1);
      if (!port) throw new Error("This computer has no free port.");
      return port;
    },
  });
  const moveJournal = new MoveJournal(join(dataDir, "chat-moves.json"));
  const moves = new MoveCoordinator({
    journal: moveJournal,
    machine: (machineId) =>
      machineId === LOCAL_MACHINE_ID
        ? localMoveMachine(localMachineLabel(), runtime)
        : remoteMoveMachine(machines?.remote(machineId)),
    connected: (machineId) =>
      machineId === LOCAL_MACHINE_ID
        ? runtime?.connected() === true
        : machines?.remote(machineId)?.summary().link === "connected",
    changed: (list) => send("zli:machine:moves", list),
    folderChanged: (progress) => {
      starter.folderProgress(progress);
      send("zli:machine:folder", progress);
    },
  });
  machines = new MachineSwitcher({
    store,
    makeRemote: (config) =>
      config.peer
        ? new PeerMachine(config, {
            secrets: peerSecrets,
            connectClient: (options) => RuntimeClient.connect(options),
            onConfigUpdated: async (next) => {
              await machines?.updatePeerConfig(next);
            },
          })
        : new RemoteMachine(config, {
            spawner: spawnSystemSsh,
            env: process.env,
            knownHosts,
            connectClient: (options) => RuntimeClient.connect(options),
            hostDir: join(DESKTOP_DIST, "host"),
            sshConfigFile: zliSsh.configFor(config),
            prepareSsh: () => cloudManager?.refreshSshBeforeReconnect(config.machineId) ?? Promise.resolve(),
          }),
    machinesChanged: (list) => zliSsh.writeConfig(list),
    beforeRemove: (machineId) => moves.forget(machineId),
    onProjection: (machine, projection) => {
      notifier?.updateRemote(machine.machineId, machine.label, projection);
      watchAwake(machine.machineId);
    },
    onRemoved: async (removed) => {
      notifier?.forgetRemote(removed.machineId);
      keeper.forget(removed.machineId);
      previews.close(removed.machineId);
      starter.forget(removed.machineId);
      await setups.forget(removed.machineId);
      if (removed.cloud) cloudManager?.forget(removed.host);
      if (removed.peer) await peerSecrets.removeCredential(removed.peer.peerId);
    },
    beforeConnect: (config, renew) => cloudManager?.ensureSshReady(config, { renew }) ?? Promise.resolve(undefined),
    authorizeKey: async (config, password) => {
      if (!config.direct) throw new Error("This machine was not added by address.");
      await authorizeWithPassword({
        target: config.direct,
        password,
        publicKey: await zliSsh.publicKey(),
        trusted: await zliSsh.trustedKeys(config.direct, [...userKnownHosts, zliKnownHosts]),
      });
    },
    confirm: (request) => confirmAction(request, "Runs on the host:\n"),
    reloadWindow: () => {
      if (mainWindow && !mainWindow.webContents.isDestroyed()) mainWindow.webContents.reload();
    },
    hideLocalViews: () => {
      void Promise.resolve(browserManager?.hide()).catch(() => undefined);
    },
    send,
    localPlatform: process.platform === "win32" ? "windows" : "posix",
  });
  machines.onView((view) => send("zli:machine:view", view));
  const machineLog = new MachineLog(join(dataDir, "machines.log"));
  machines.onView((view) => machineLog.view(view));
  machines.onView((view) => {
    for (const machine of view.machines) {
      if (machine.kind === "local") continue;
      watchAwake(machine.machineId);
      if (machine.link !== "connected") previews.close(machine.machineId);
    }
  });
  // A machine that connects again may hold one half of a move that was cut off.
  let connectedBefore = "";
  machines.onView((view) => {
    const connected = view.machines
      .filter((machine) => machine.link === "connected")
      .map((machine) => machine.machineId)
      .join();
    if (connected === connectedBefore) return;
    connectedBefore = connected;
    void moves.recover();
  });
  const hostKeys = new HostKeyTrust({
    spawner: spawnSystemSsh,
    env: process.env,
    userKnownHosts,
    zliKnownHosts,
    configFor: (host) => zliSsh.configFor(store.list().find((machine) => machine.host === host) ?? {}),
  });
  cloudManager = new CloudMachineManager({
    secrets: new CloudSecretStore(join(dataDir, "cloud-keys.json"), keychain),
    providers: cloudProviders({ env: process.env }),
    switcher: machines,
    zliSsh,
    zliKnownHostsPath: zliKnownHosts,
    confirm: confirmAction,
    hostKeys,
    log: (subject, text) => void machineLog.write(subject, text),
  });
  const cloud = cloudManager;
  const connections = new SandboxConnectionStore(join(dataDir, "sandbox-connections.json"), keychain);
  const planner = new SandboxPlanner({
    setups,
    connections,
    folder: (worktreeId) => {
      const projection = runtime?.projection();
      const worktree = projection?.worktrees.find((entry) => entry.worktreeId === worktreeId);
      const project = projection?.projects.find((entry) => entry.projectId === worktree?.projectId);
      return worktree && project && { projectId: project.projectId, name: project.name, path: worktree.path };
    },
    remote: originOf,
  });
  const opened = ({ sandbox, connected, problem, note }: CloudOpenResult): StarterMachine => ({
    machineId: remoteMachineId(cloudHostAlias(sandbox.provider, sandbox.remoteId)),
    ...(connected ? {} : { problem: problem ?? note ?? "The sandbox was made, but ZLI could not connect to it." }),
  });
  const starter: SandboxStarter = new SandboxStarter({
    cloud: {
      confirm: (provider, savesCopy) =>
        cloud.confirmCreate(
          { provider },
          `ZLI asks this once for ${CLOUD_PROVIDER_PLANS[provider].displayName}. After that, New sandbox makes one as soon as you press Send.${
            savesCopy
              ? " It also saves a copy of the first sandbox with its tools, without your code or sign-ins, which the service may bill as storage."
              : ""
          }`,
        ),
      create: async ({ provider, name, copyId }) =>
        opened(
          await cloud.createAndOpen(
            { provider, name, consentConfirmed: true },
            { approved: true, ...(copyId ? { copyId } : {}) },
          ),
        ),
      reopen: async (machineId) => {
        const config = machines?.remote(machineId)?.config;
        if (!config?.cloud) throw new Error("The sandbox is not in ZLI's list any more.");
        const { provider, remoteId } = config.cloud;
        return opened(await cloud.resumeAndOpen({ provider, remoteId, label: config.label }));
      },
      saveCopy: (machineId, name) => cloud.saveCopy(machineId, name),
      copyIsGone: (error) => CloudMachineManager.copyIsGone(error),
    },
    connections,
    planner,
    setups,
    machine: setupMachine,
    sendFolder: (input) => moves.sendFolder(input),
    cancelFolder: (moveId) => moves.cancelFolder(moveId),
    setWebsites: async (machineId, domains) => cloud.setWebsites(machineId, domains),
    busy,
    fetch: globalThis.fetch as unknown as CloudFetch,
    changed: (starts) => send("zli:machine:sandbox:changed", starts),
    log: (subject, text) => void machineLog.write(subject, text),
  });
  // A test never speaks to the real network, and names its own port so tests side by side do not meet.
  const mockNetwork = process.env.ZLI_TEST_PROVIDER === "mock";
  const mockNearbyPort = { nearbyPort: Number(process.env.ZLI_TEST_NEARBY_PORT) || NEARBY_PORT };
  peerHost = new PeerHostManager({
    ...(mockNetwork ? { bindHost: "127.0.0.1", hosts: () => ["127.0.0.1"], ...mockNearbyPort } : {}),
    settingsPath: join(dataDir, "peer-host.json"),
    codec: peerCodec,
    upstream: () =>
      peerUpstreamResolver ? peerUpstreamResolver() : Promise.reject(new Error("ZLI runtime is still starting.")),
    projection: () => runtime?.projection(),
    random: peerRandom,
  });
  peerHost.onStatus((status) => send("zli:machine:peer:host-status", status));
  const peerClient = new PeerClientManager({
    secrets: peerSecrets,
    switcher: machines,
    random: peerRandom,
    onJoinState: (event) => send("zli:machine:peer:join-state", event),
  });
  const lookAround = () => findNearby(mockNetwork ? { targets: ["127.0.0.1"], port: mockNearbyPort.nearbyPort } : {});
  /** Found last, so asking one needs only its key and the window cannot name an address. */
  let nearbyNow: NearbyComputer[] = [];
  const nearby = {
    find: async () => {
      const [found, own] = await Promise.all([lookAround(), peerHost?.ownKey()]);
      const known = new Map(store.list().map((config) => [config.peer?.serverPublicKey, config.machineId]));
      nearbyNow = found
        .filter((computer) => computer.key !== own)
        .map((computer) => {
          const machineId = known.get(computer.key);
          return machineId ? { ...computer, machineId } : computer;
        });
      return nearbyNow;
    },
    ask: async (key: string) => {
      const computer = nearbyNow.find((entry) => entry.key === key);
      if (!computer) throw new Error("That computer is not on this network any more.");
      return peerClient.ask(computer);
    },
    wanted: (machineId: string, wanted: boolean) => reconnector.wanted(machineId, wanted),
  };
  const reconnector = new PeerReconnector({
    peers: () =>
      store.list().flatMap((config) => {
        const summary = config.peer && machines?.view().machines.find((entry) => entry.machineId === config.machineId);
        return summary ? [{ config, link: summary.link, revoked: summary.problem?.code === "revoked" }] : [];
      }),
    find: lookAround,
    moved: async (config) => machines?.updatePeerConfig(config),
    connect: async (machineId) => machines?.connect(machineId),
  });
  reconnector.start();
  const machineIpc = registerMachineIpc(
    ipcMain as unknown as Parameters<typeof registerMachineIpc>[0],
    machines,
    hostKeys,
    (sender) => sender !== undefined && sender === mainWindow?.webContents,
    {
      discoverSshHosts: () => discoverSshConfigHosts(sshDir),
      cloud: cloudManager,
      peerHost,
      peerClient,
      nearby,
      moves,
      setups,
      sandbox: { starter, planner, connections, cloud, fetch: globalThis.fetch as unknown as CloudFetch },
      previews,
      previewView: {
        show: (machineId, preview) => machinePreviews?.show(machineId, preview),
        reload: (machineId) => machinePreviews?.reload(machineId),
        openExternal: openExternalUrl,
      },
    },
  );
  arriveOnMachine = machineIpc.arrive;
  // Closing ZLI ends the SSH links only; runtimes on hosts keep running.
  app.once("will-quit", () => {
    keeper.dispose();
    reconnector.stop();
    previews.closeAll();
    machines?.dispose();
  });
}

/** Opens another machine in the main window, at one of its chats when there is one to show. */
function showMachine(machineId: string, threadId: string | undefined): void {
  if (!mainWindow || mainWindow.webContents.isDestroyed()) return;
  const arrival = threadId ? MoveArrival.safeParse({ machineId, show: { threadId } }).data : undefined;
  if (arrival) arriveOnMachine?.(arrival.machineId, arrival);
  mainWindow.webContents.send("zli:machineframe:show", { machineId, ...(arrival ? { arrival } : {}) });
}

/** Saves freezes and crashed processes to a file, and adds the ones from earlier launches to the support bundle. */
function watchForFreezes(window: BrowserWindow, path: string, diagnostics: DesktopDiagnostics): void {
  for (const { what, event, ...details } of readFreezes(path))
    diagnostics.record("warn", `Earlier: ${what} ${event}`, { component: "freeze-log", ...details });
  const freezeLog = new FreezeLog({
    path,
    version: app.getVersion(),
    targets: () => {
      if (window.isDestroyed() || !window.isFocused()) return [];
      const pages: FreezeTarget[] = [{ page: window.webContents, what: "ZLI window" }];
      for (const view of window.contentView.children) {
        if (!(view instanceof WebContentsView) || !view.getVisible() || !view.webContents) continue;
        // Only the site: a full address can hold private details.
        const site = URL.canParse(view.webContents.getURL()) ? new URL(view.webContents.getURL()).origin : "";
        pages.push({ page: view.webContents, what: "Browser page", details: { site } });
      }
      return pages;
    },
    appDetails: () => ({
      processes: app.getAppMetrics().map((metric) => ({
        type: metric.type,
        cpuPercent: Math.round(metric.cpu.percentCPUUsage),
        memoryMb: Math.round(metric.memory.workingSetSize / 1024),
      })),
    }),
  });
  app.on("render-process-gone", (_event, contents, { reason, exitCode }) => {
    if (reason !== "clean-exit")
      freezeLog.record(contents === window.webContents ? "ZLI window" : "Page", "crashed", { reason, exitCode });
  });
  app.on("child-process-gone", (_event, { type, name, reason, exitCode }) => {
    if (reason !== "clean-exit") freezeLog.record(name ?? type, "crashed", { reason, exitCode });
  });
  freezeLog.start();
}

function registerIpc(desktopDiagnostics: DesktopDiagnostics): void {
  ipcMain.handle("zli:runtime:dispatch", async (_event, request: unknown) => {
    // The guard already checked the page's epoch, so this request was made for the machine shown now.
    if (machines?.isRemoteActive()) return machines.dispatchRemote(request);
    const client = runtime ?? (runtimeReady ? await runtimeReady : undefined);
    if (!client) throw new Error("Runtime is not ready.");
    const parsed = RpcRequest.safeParse(request);
    if (parsed.success && AGENT_SECRET_COMMAND_TYPES.includes(parsed.data.command.type))
      throw new Error("ZLI's windows cannot read secrets.");
    if (!parsed.success) {
      const commandId =
        request && typeof request === "object" && "commandId" in request && typeof request.commandId === "string"
          ? request.commandId
          : randomUUID();
      return {
        commandId,
        accepted: false,
        error: { code: "invalid_request", message: "RPC request failed validation.", retryable: false },
      };
    }
    desktopDiagnostics.record("info", "renderer command received", {
      commandId: parsed.data.commandId,
    });
    if (parsed.data.command.type === "diagnostics.createSupportBundle") {
      const allowedRoot = approvedSupportBundleRoot;
      approvedSupportBundleRoot = undefined;
      if (!allowedRoot) {
        throw new Error("Support bundle destination must stay inside the export directory.");
      }
      return client.command({
        ...parsed.data,
        command: {
          type: "diagnostics.createSupportBundle",
          destinationPath: parsed.data.command.destinationPath,
          allowedRoot,
          desktopLogs: desktopDiagnostics.snapshot(),
          desktopApp: desktopDiagnostics.app,
        },
      });
    }
    return client.command(parsed.data);
  });
  ipcMain.handle("zli:runtime:projection", () =>
    machines?.isRemoteActive() ? (machines.remoteProjection() ?? null) : (runtime?.projection() ?? null),
  );
  // Before the runtime has started there is nothing to have lost, so the page reads that as connected.
  ipcMain.handle("zli:runtime:connected", () =>
    machines?.isRemoteActive() ? machines.remoteProjection() !== null : (runtime?.connected() ?? true),
  );
  ipcMain.handle("zli:runtime:terminal:attach", async (_event, input: unknown) => {
    if (!input || typeof input !== "object" || !("terminalId" in input)) throw new Error("Terminal id is required.");
    const terminalId = TerminalId.parse((input as { terminalId: unknown }).terminalId);
    const afterSequence =
      "afterSequence" in input && typeof (input as { afterSequence?: unknown }).afterSequence === "number"
        ? (input as { afterSequence: number }).afterSequence
        : 0;
    if (machines?.isRemoteActive()) {
      machines.attachRemoteTerminal(terminalId, afterSequence);
      return { accepted: true };
    }
    const client = runtime ?? (runtimeReady ? await runtimeReady : undefined);
    if (!client) throw new Error("Runtime is not ready.");
    client.attachTerminal(terminalId, afterSequence);
    return { accepted: true };
  });
  ipcMain.handle("zli:agents:reach-current", () => reachRequests?.current() ?? null);
  ipcMain.handle("zli:agents:reach-answer", (_event, input: unknown) =>
    reachRequests?.answer(AgentReachAnswer.parse(input)),
  );
  const fromMainWindow = (event: Electron.IpcMainInvokeEvent) => event.sender === mainWindow?.webContents;
  ipcMain.handle("zli:warnings:current", (event) => (fromMainWindow(event) ? (warnings.current() ?? null) : null));
  ipcMain.handle("zli:warnings:shown", (event, input: unknown) => {
    if (fromMainWindow(event)) warnings.shown(DesktopWarningShown.parse(input).requestId);
  });
  ipcMain.handle("zli:warnings:answer", (event, input: unknown) => {
    if (fromMainWindow(event)) warnings.answer(DesktopWarningAnswer.parse(input));
  });
  ipcMain.handle("zli:app:version", () => app.getVersion());
  ipcMain.handle("zli:app:set-chrome", async (event, input: unknown) => {
    const chrome = parseWindowChrome(input);
    if (!chrome) throw new Error("Window colors must be two #rrggbb values.");
    const window = BrowserWindow.fromWebContents(event.sender);
    if (window && !window.isDestroyed()) applyWindowChrome(window, chrome, process.platform);
    // Only the main window's theme is remembered; pop-outs follow the same setting anyway.
    if (window === mainWindow) onThemeApplied();
    const isDraft = (input as { draft?: unknown }).draft === true;
    if (chromePath && window === mainWindow && !isDraft) {
      windowChrome = chrome;
      await writeJsonFile(chromePath, chrome).catch(() => undefined);
    }
    return { accepted: true };
  });
  ipcMain.handle("zli:app:quit", () => {
    app.quit();
  });
  ipcMain.handle("zli:app:zoom", (_event, input: { zoom?: unknown }) => {
    if (input?.zoom !== "in" && input?.zoom !== "out" && input?.zoom !== "reset") throw new Error("Unknown zoom.");
    zoomApp(input.zoom);
  });
  ipcMain.handle("zli:test:restart-runtime", () => {
    if (process.env.ZLI_TEST_PROVIDER !== "mock") throw new Error("Test runtime controls are disabled.");
    environment?.stop();
    return { accepted: true };
  });
  ipcMain.handle("zli:test:crash-main", async () => {
    if (process.env.ZLI_TEST_PROVIDER !== "mock") throw new Error("Test runtime controls are disabled.");
    await environment?.stopAndWait();
    setTimeout(() => app.exit(86), 50);
    return { accepted: true };
  });
  ipcMain.handle("zli:dialog:open-project", async () => {
    const result = await dialog.showOpenDialog({ properties: ["openDirectory", "createDirectory"] });
    return result.canceled ? undefined : result.filePaths[0];
  });
  ipcMain.handle("zli:dialog:save-support-bundle", async () => {
    const result = await dialog.showSaveDialog({
      defaultPath: "zli-support-bundle.zip",
      filters: [{ name: "ZLI support bundle", extensions: ["zip"] }],
    });
    if (result.canceled || !result.filePath) return undefined;
    const destination = resolve(result.filePath);
    approvedSupportBundleRoot = dirname(destination);
    return destination;
  });
  ipcMain.handle("zli:dialog:open-legacy-snapshot", async () => {
    if (process.env.ZLI_TEST_PROVIDER === "mock" && process.env.ZLI_TEST_LEGACY_SNAPSHOT_PATH) {
      return process.env.ZLI_TEST_LEGACY_SNAPSHOT_PATH;
    }
    const result = await dialog.showOpenDialog({
      properties: ["openFile"],
      filters: [{ name: "ZLI legacy snapshot", extensions: ["json"] }],
    });
    return result.canceled ? undefined : result.filePaths[0];
  });
  ipcMain.handle("zli:scratch:folder", async () => {
    if (!scratchFolderPath) throw new Error("ZLI is still starting.");
    return ensureScratchFolder(scratchFolderPath);
  });
  const captureDependencies = {
    getSources: (options: Electron.SourcesOptions) => desktopCapturer.getSources(options),
    largestDisplay: () =>
      screen.getAllDisplays().reduce(
        (largest, display) => {
          const width = Math.round(display.size.width * display.scaleFactor);
          const height = Math.round(display.size.height * display.scaleFactor);
          return width * height > largest.width * largest.height ? { width, height } : largest;
        },
        { width: 1, height: 1 },
      ),
  };
  const capture = createWindowCapture(captureDependencies, hasSystemPicker(process.platform, process.env));
  ipcMain.handle("zli:capture:sources", () => capture.list());
  ipcMain.handle("zli:capture:take", (_event, input: unknown) => capture.take(parseSourceId(input)));
  ipcMain.handle("zli:menu:trigger", (_event, input: { command?: string }) => {
    if (!input || !["new-project", "settings", "toggle-sidebar"].includes(input.command ?? "")) {
      throw new Error("Unknown menu command.");
    }
    return { accepted: true };
  });
  ipcMain.handle("zli:browser:create", async (_event, input: unknown) => {
    if (!browserManager) throw new Error("Browser is not ready.");
    return browserManager.create(input, { untilLoaded: false });
  });
  ipcMain.handle("zli:browser:close", (_event, input: unknown) =>
    browserManager?.close(BrowserTabIdInput.parse(input).browserTabId),
  );
  ipcMain.handle("zli:browser:activate", async (_event, input: unknown) =>
    browserManager?.activate(BrowserTabIdInput.parse(input).browserTabId),
  );
  ipcMain.handle("zli:browser:navigate", async (_event, input: unknown) =>
    browserManager?.navigate(BrowserNavigateInput.parse(input)),
  );
  ipcMain.handle("zli:browser:hide", () => browserManager?.hide());
  ipcMain.handle("zli:previews:set", (_event, input: unknown) => runPreviews?.set(input));
  ipcMain.handle("zli:previews:reload", (_event, input: unknown) =>
    runPreviews?.reload(RunPreviewReloadInput.parse(input).worktreeId),
  );
  ipcMain.handle("zli:previews:free-ports", (_event, input: unknown) => freePorts(FreePortsInput.parse(input).count));
  ipcMain.handle("zli:browser:set-bounds", async (_event, input: unknown) => {
    const parsed = BrowserSetBoundsInput.parse(input);
    return browserManager?.setBounds(parsed.browserTabId, parsed.bounds);
  });
  ipcMain.handle("zli:browser:back", (_event, input: unknown) =>
    browserManager?.back(BrowserTabIdInput.parse(input).browserTabId),
  );
  ipcMain.handle("zli:browser:forward", (_event, input: unknown) =>
    browserManager?.forward(BrowserTabIdInput.parse(input).browserTabId),
  );
  ipcMain.handle("zli:browser:reload", (_event, input: unknown) => {
    const parsed = BrowserReloadInput.parse(input);
    return browserManager?.reload(parsed.browserTabId, parsed.hard);
  });
  ipcMain.handle("zli:browser:stop", (_event, input: unknown) =>
    browserManager?.stop(BrowserTabIdInput.parse(input).browserTabId),
  );
  ipcMain.handle("zli:browser:sites", async (_event, input: unknown) => {
    const parsed = BrowserProfileInput.parse(input);
    return browserManager ? browserManager.sites(parsed.worktreeId, parsed.profileId) : [];
  });
  ipcMain.handle("zli:browser:forget-site", async (_event, input: unknown) => {
    const parsed = BrowserForgetSiteInput.parse(input);
    await browserManager?.forgetSite(parsed.worktreeId, parsed.profileId, parsed.site);
  });
  ipcMain.handle("zli:browser:devtools", (_event, input: unknown) =>
    browserManager?.openDevTools(BrowserTabIdInput.parse(input).browserTabId),
  );
  ipcMain.handle("zli:browser:set-viewport", async (_event, input: unknown) => {
    if (!browserManager) throw new Error("Browser is not ready.");
    const parsed = BrowserSetViewportInput.parse(input);
    return browserManager.setViewport(parsed.browserTabId, parsed.viewport);
  });
  ipcMain.handle("zli:browser:snapshot", (_event, input: unknown) =>
    browserManager?.snapshot(BrowserTabIdInput.parse(input).browserTabId),
  );
  ipcMain.handle("zli:browser:click", (_event, input: unknown) => {
    const parsed = BrowserSelectorInput.parse(input);
    return browserManager?.click(parsed.browserTabId, { selector: parsed.selector });
  });
  ipcMain.handle("zli:browser:fill", (_event, input: unknown) => {
    const parsed = BrowserFillInput.parse(input);
    return browserManager?.fill(parsed.browserTabId, { selector: parsed.selector, value: parsed.value });
  });
  ipcMain.handle("zli:browser:press", (_event, input: unknown) => {
    const parsed = BrowserPressInput.parse(input);
    return browserManager?.press(parsed.browserTabId, { key: parsed.key });
  });
  ipcMain.handle("zli:browser:wait-network-idle", (_event, input: unknown) => {
    const parsed = BrowserWaitForNetworkIdleInput.parse(input);
    return browserManager?.waitForNetworkIdle(parsed.browserTabId, {
      ...(parsed.idleMs === undefined ? {} : { idleMs: parsed.idleMs }),
      ...(parsed.timeoutMs === undefined ? {} : { timeoutMs: parsed.timeoutMs }),
    });
  });
  ipcMain.handle("zli:browser:screenshot", (_event, input: unknown) => {
    const parsed = BrowserScreenshotInput.parse(input);
    return browserManager?.screenshot(parsed.browserTabId, {
      ...(parsed.format === undefined ? {} : { format: parsed.format }),
      ...(parsed.thumbnail ? { thumbnail: true } : {}),
    });
  });
  ipcMain.handle("zli:browser:inspect", (_event, input: unknown) => {
    const parsed = BrowserSelectorInput.parse(input);
    return browserManager?.inspectElement(parsed.browserTabId, { selector: parsed.selector });
  });
  ipcMain.handle("zli:browser:design-inspect", (_event, input: unknown) => {
    const parsed = BrowserSelectorInput.parse(input);
    return browserManager?.designInspect(parsed.browserTabId, { selector: parsed.selector });
  });
  ipcMain.handle("zli:browser:design-pick", (_event, input: unknown) =>
    browserManager?.designPick(BrowserTabIdInput.parse(input).browserTabId),
  );
  ipcMain.handle("zli:browser:design-cancel", (_event, input: unknown) =>
    browserManager?.designCancel(BrowserTabIdInput.parse(input).browserTabId),
  );
  ipcMain.handle("zli:browser:design-mark", (_event, input: unknown) => {
    const parsed = BrowserDesignMarkInput.parse(input);
    return browserManager?.designMark(parsed.browserTabId, parsed.marks, parsed.drop);
  });
  ipcMain.handle("zli:browser:design-capture", (_event, input: unknown) => {
    const parsed = BrowserDesignCaptureInput.parse(input);
    return browserManager?.designCapture(parsed.browserTabId, { bounds: parsed.bounds, strokes: parsed.strokes });
  });
  ipcMain.handle("zli:browser:console", (_event, input: unknown) =>
    browserManager?.consoleEntries(BrowserTabIdInput.parse(input).browserTabId),
  );
  ipcMain.handle("zli:browser:network", (_event, input: unknown) =>
    browserManager?.networkEntries(BrowserTabIdInput.parse(input).browserTabId),
  );
  registerMobileIpc();
  ipcMain.handle("zli:app:open-external", async (_event, input: unknown) => {
    const url = input && typeof input === "object" && "url" in input ? (input as { url: unknown }).url : undefined;
    if (typeof url !== "string" || !shouldOpenExternal(url))
      throw new Error("Only http and https links can be opened.");
    await openExternalUrl(url);
    return { accepted: true };
  });
  ipcMain.handle("zli:open-in:apps", async (): Promise<OpenInApp[]> => {
    const apps = await installedApps();
    return Promise.all(
      apps.map(async (entry) => {
        const icon = await appIconUrl(entry.executable);
        return { id: entry.id, name: entry.name, kind: entry.kind, ...(icon ? { icon } : {}) };
      }),
    );
  });
  ipcMain.handle("zli:open-in:open", async (_event, input: unknown) => {
    const request = OpenInRequest.parse(input);
    // Only folders ZLI already manages can be opened, so the renderer cannot start an app on any path.
    const worktree = runtime
      ?.projection()
      ?.worktrees.find((entry) => entry.worktreeId === request.worktreeId && entry.status !== "cancelled");
    if (!worktree) throw new Error("This worktree is no longer in ZLI.");
    if (!existsSync(worktree.path)) throw new Error(`The folder is missing: ${worktree.path}`);
    const target = (await installedApps()).find((entry) => entry.id === request.appId);
    if (!target) throw new Error("That app is no longer installed.");
    if (process.env.ZLI_TEST_PROVIDER === "mock") {
      lastOpenIn = { appId: target.id, path: worktree.path };
      return { accepted: true };
    }
    await launchApp(target, worktree.path, nodeEnvironment().platform, (path) => shell.openPath(path));
    return { accepted: true };
  });
  ipcMain.handle("zli:test:take-open-in", () => {
    if (process.env.ZLI_TEST_PROVIDER !== "mock") throw new Error("Test runtime controls are disabled.");
    const opened = lastOpenIn ?? null;
    lastOpenIn = undefined;
    return opened;
  });
  ipcMain.handle("zli:test:mobile", (_event, input: unknown) => {
    if (process.env.ZLI_TEST_PROVIDER !== "mock") throw new Error("Test runtime controls are disabled.");
    if (process.env.ZLI_TEST_MOBILE !== "fake")
      throw new Error("Launch with ZLI_TEST_MOBILE=fake to use mobile test controls.");
    const request = MobileTestInput.parse(input);
    const operation = mobileTestOps[request.op];
    if (!operation) throw new Error(`There is no mobile test operation named ${request.op}.`);
    return operation(request.input);
  });
  ipcMain.handle("zli:test:take-external-url", () => {
    if (process.env.ZLI_TEST_PROVIDER !== "mock") throw new Error("Test runtime controls are disabled.");
    const url = lastExternalUrl ?? null;
    lastExternalUrl = undefined;
    return url;
  });
}

function registerMobileIpc(): void {
  const handlers = mobileIpcHandlers({
    service: () => mobile,
    settings: () => mobileSettings,
    popOuts: () => popOuts,
  });
  for (const [channel, handle] of Object.entries(handlers))
    ipcMain.handle(channel, (event, input: unknown) => handle(input, { viewer: streamViewer(event.sender.id) }));
}

function registerMobileDevIpc(dev: MobileDev): void {
  for (const [channel, handle] of Object.entries(mobileDevIpcHandlers(dev))) {
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, (event, input: unknown) => handle(input, { viewer: streamViewer(event.sender.id) }));
  }
}

/**
 * Chromium shares a page zoom across windows on the same origin, so pop-outs follow the main window and
 * every window's native controls are refitted.
 */
function zoomApp(zoom: Zoom): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const factor = nextZoomFactor(mainWindow.webContents.getZoomFactor(), zoom);
  mainWindow.webContents.setZoomFactor(factor);
  fitTitleBar(mainWindow, process.platform, factor);
  popOuts?.fitTitleBars(factor);
  void browserManager?.relayout();
}

/** Device events go to the main window and to every pop-out window showing a device. */
function sendToMobileWindows(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.webContents.isDestroyed()) mainWindow.webContents.send(channel, payload);
  for (const target of popOuts?.targets() ?? []) target.send?.(channel, payload);
}

function installedApps(): Promise<ResolvedApp[]> {
  if (!openInApps || Date.now() - openInApps.at > OPEN_IN_TTL_MS) {
    openInApps = { at: Date.now(), apps: detectApps(nodeEnvironment()).catch(() => []) };
  }
  return openInApps.apps;
}

/** The app's own icon. Linux has no per-app file icons, so the menu shows a generic one there. */
function appIconUrl(executable: string): Promise<string | undefined> {
  if (process.platform === "linux" || !executable) return Promise.resolve(undefined);
  let icon = openInIcons.get(executable);
  if (!icon) {
    icon = app
      .getFileIcon(executable, { size: "normal" })
      .then((image) => (image.isEmpty() ? undefined : image.toDataURL()))
      .catch(() => undefined);
    openInIcons.set(executable, icon);
  }
  return icon;
}

async function openExternalUrl(url: string): Promise<void> {
  if (process.env.ZLI_TEST_PROVIDER === "mock") lastExternalUrl = url;
  else await shell.openExternal(url);
}

function connectWebSocket(url: string): Promise<RuntimeTransport> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const listeners = new Set<(message: unknown) => void>();
    const closeListeners = new Set<() => void>();
    socket.once("open", () => {
      resolve({
        send: (message) => socket.send(JSON.stringify(message)),
        close: () => socket.close(),
        onMessage: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        onClose: (listener) => {
          closeListeners.add(listener);
          return () => closeListeners.delete(listener);
        },
      });
    });
    socket.on("message", (value) => {
      let message: unknown;
      try {
        message = JSON.parse(value.toString()) as unknown;
      } catch {
        return;
      }
      for (const listener of listeners) listener(message);
    });
    socket.on("close", () => {
      for (const listener of closeListeners) listener();
    });
    socket.once("error", reject);
  });
}

if (firstInstance) {
  void main().catch((error) => {
    console.error(error);
    app.quit();
  });
}

app.on("will-quit", () => {
  tray?.destroy();
  keepAwake.dispose();
  browserControl?.stop();
});

const warnings = new WarningRequests({
  canShow: () => mainWindow !== undefined && !mainWindow.isDestroyed() && mainWindow.isVisible(),
  show: (warning) => {
    if (mainWindow && !mainWindow.webContents.isDestroyed())
      mainWindow.webContents.send("zli:warnings:request", warning ?? null);
  },
  askNatively: askWarningNatively,
});

const quitController = new QuitController({
  quit: () => app.quit(),
  // Test launches quit without asking, because nobody is there to answer, unless the test is about the question.
  busyAgents: () =>
    process.env.ZLI_TEST_PROVIDER === "mock" && process.env.ZLI_TEST_ASK_QUIT !== "1"
      ? 0
      : busyAgentCount(runtime?.projection()),
  confirm: confirmQuit,
  shutdown: shutdownRuntime,
  log: (message, error) => console.error(message, error),
});

app.on("before-quit", (event) => {
  // Quitting again while a question is open would do nothing; the window holding it may be behind others.
  if (warnings.current()) showMainWindow();
  quitController.beforeQuit(event);
});

app.on("activate", showMainWindow);

// ZLI has one window, and nothing reopens it once destroyed, so closing all windows quits on every platform.
app.on("window-all-closed", () => app.quit());

function showMainWindow(): void {
  trayHide?.cancel();
  bringToFront(mainWindow);
}

function confirmQuit(busyCount: number): Promise<boolean> {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) showMainWindow();
  return warnings.ask({
    tone: "caution",
    title: "Quit ZLI?",
    message: quitWarning(busyCount),
    confirmLabel: "Quit anyway",
  });
}

async function askWarningNatively(ask: WarningAsk): Promise<boolean> {
  const options: Electron.MessageBoxOptions = {
    type: "warning",
    message: ask.title,
    detail: ask.note ? `${ask.message}\n\n${ask.note}` : ask.message,
    buttons: [ask.confirmLabel, "Cancel"],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
  const { response } =
    mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()
      ? await dialog.showMessageBox(mainWindow, options)
      : await dialog.showMessageBox(options);
  return response === 0;
}

/** Stops chats, agent CLIs, and terminals, so nothing ZLI started keeps running after it quits. */
async function shutdownRuntime(): Promise<void> {
  browserManager?.closeAll({ persist: false });
  runPreviews?.closeAll();
  await mobileAccess?.stop().catch(() => undefined);
  await peerHost?.stop().catch(() => undefined);
  // Before the mobile service, so each window's bounds are saved and its stream share is let go first.
  await popOuts?.closeAll().catch((error: unknown) => console.error("Pop-out windows did not close cleanly", error));
  await mobileDev
    ?.dispose()
    .catch((error: unknown) => console.error("Mobile dev features did not stop cleanly", error));
  mobileDev = undefined;
  // Emulators ZLI started would otherwise keep running, and scrcpy servers keep the device awake.
  await mobile?.dispose().catch((error: unknown) => console.error("Mobile devices did not stop cleanly", error));
  mobile = undefined;
  // Closed first: a client that sees the server go away starts it again to reconnect.
  runtime?.close();
  runtime = undefined;
  await environment?.shutdown();
  // After the server, which would otherwise start a new daemon when this one goes away.
  if (daemonEndpointPath) await shutdownDesktopDaemon({ endpointPath: daemonEndpointPath });
}

/**
 * Packaged builds keep renderer/ beside the app root. `electron apps/desktop/dist/main.js`
 * makes the app path dist/, while Vite writes the renderer one level up.
 */
function defaultRendererRoot(): string {
  const candidates = [join(app.getAppPath(), "renderer"), resolve(DESKTOP_DIST, "..", "renderer")];
  return candidates.find((candidate) => existsSync(join(candidate, "index.html"))) ?? candidates[0] ?? "renderer";
}

/** The handoff file's path, or undefined when it cannot be written; the server then starts without the key. */
function handOffKeyOrNothing(dir: string, key: string): string | undefined {
  try {
    return handOffKey(dir, key);
  } catch {
    return undefined;
  }
}
