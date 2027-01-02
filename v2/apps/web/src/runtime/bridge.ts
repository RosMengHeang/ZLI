import type {
  AgentReachAnswer,
  AgentReachRequest,
  BrowserTabProjection,
  BrowserViewport,
  ChatSwitchAction,
  ChatSwitchAnswer,
  ChatSwitchSummary,
  CloudCreateInput,
  CloudProviderId,
  CloudProviderStatus,
  CloudSandboxActionInput,
  CloudSandboxInfo,
  DesktopWarning,
  DesktopWarningAnswer,
  FolderCheck,
  FolderProgress,
  FolderRoute,
  FolderSend,
  HostKeyScan,
  MachineChat,
  MachineChats,
  MachineIdentity,
  MachineView,
  MobileAccessStatus,
  MobileAvdCreateInput,
  MobileAvdList,
  MobileDevice,
  MobileIosHostTestResult,
  MobileOpenUrlResult,
  MobilePanelInput,
  MobilePopOut,
  MobilePopOutAspectInput,
  MobileRevealEvent,
  MobileScreenshot,
  MobileSettings,
  MobileSetupPlan,
  MobileSetupProgress,
  MobileSetupStatus,
  MobileSimulatorCatalog,
  MobileSimulatorCreated,
  MobileSimulatorCreateInput,
  MobileStreamEvent,
  MobileStreamInfo,
  MobileWifiConnectInput,
  MobileWifiPairInput,
  MobileWifiQrPairInput,
  MobileWifiResult,
  MoveArrival,
  MoveCheck,
  MoveProgress,
  MoveRoute,
  MoveStart,
  NearbyComputer,
  OpenInApp,
  PeerApproveInput,
  PeerHostStatus,
  PeerInvitePreview,
  PeerJoinInput,
  PeerUpdateGrantInput,
  PhoneRunAction,
  PhoneRunAnswer,
  PhoneRunGroup,
  RemoteFeature,
  RemoteMachineId,
  RemotePort,
  RemotePreviewOpened,
  RemotePreviewPage,
  RpcResponse,
  RunPreview,
  RuntimeEventEnvelope,
  RuntimeProjection,
  SandboxAgent,
  SandboxConnections,
  SandboxCopy,
  SandboxPlan,
  SandboxPlanSave,
  SandboxSetup,
  SandboxSetupSave,
  SandboxSignInSave,
  SandboxStart,
  SandboxStartInput,
  SandboxStatus,
  SshDiscoveredHost,
  TerminalAttachSnapshot,
  TerminalStreamMessage,
  ThreadId,
  UpdateStatus,
  WhatsNew,
  WorktreeId,
} from "@zli-v2/contracts";
import type { MobileDevBridge } from "../mobile/dev/bridge.js";
import type { NotificationTone } from "../notifications/sounds.js";

export type ZliBridge = {
  runtime: {
    dispatch(request: unknown): Promise<RpcResponse>;
    getProjection(): Promise<RuntimeProjection | undefined>;
    onProjection(listener: (projection: RuntimeProjection) => void): () => void;
    /**
     * Each projection change as it happens: the whole projection when it was replaced, otherwise the one event
     * to fold. Lets the page keep its own copy instead of receiving a copy of the whole projection per update.
     * Missing on older shells.
     */
    onProjectionChange?(
      listener: (
        change: { kind: "replace"; projection: RuntimeProjection } | { kind: "event"; envelope: RuntimeEventEnvelope },
      ) => void,
    ): () => void;
    /** Whether the background service is reachable now. Missing on older shells. */
    connected?(): Promise<boolean>;
    /** Each time the background service is lost or reached again. Missing on older shells. */
    onConnection?(listener: (connected: boolean) => void): () => void;
    attachTerminal(terminalId: string, afterSequence?: number): Promise<unknown>;
    onTerminal(
      listener: (
        message:
          | { kind: "snapshot"; snapshot: TerminalAttachSnapshot }
          | { kind: "stream"; message: TerminalStreamMessage },
      ) => void,
    ): () => void;
  };
  /** Missing outside the desktop app. */
  previews?: {
    /** Shows exactly these pages; one left out is closed. */
    set(input: { previews: readonly (Omit<RunPreview, "worktreeId"> & { worktreeId: string })[] }): Promise<void>;
    reload(worktreeId: string): Promise<void>;
    freePorts(count: number): Promise<number[]>;
  };
  browser: {
    create(input: unknown): Promise<BrowserTabProjection>;
    close(browserTabId: string): Promise<void>;
    activate(browserTabId: string): Promise<BrowserTabProjection>;
    navigate(browserTabId: string, url: string): Promise<BrowserTabProjection>;
    hide(): Promise<void>;
    setBounds(browserTabId: string, bounds: unknown): Promise<void>;
    back(browserTabId: string): Promise<void>;
    forward(browserTabId: string): Promise<void>;
    reload(browserTabId: string, hard?: boolean): Promise<void>;
    stop(browserTabId: string): Promise<void>;
    openDevTools(browserTabId: string): Promise<void>;
    /** The sites that keep sign-ins in a worktree's browser profile. Missing on older shells. */
    sites?(worktreeId: string, profileId: string): Promise<readonly { site: string; cookies: number }[]>;
    /** Signs that profile out of one site, or every site when none is named. */
    forgetSite?(worktreeId: string, profileId: string, site?: string): Promise<void>;
    setViewport(browserTabId: string, viewport: BrowserViewport | null): Promise<BrowserTabProjection>;
    onReveal(listener: (event: { browserTabId: string; worktreeId: string }) => void): () => void;
    snapshot(browserTabId: string): Promise<unknown>;
    click(input: unknown): Promise<void>;
    fill(input: unknown): Promise<void>;
    press(input: unknown): Promise<void>;
    waitForNetworkIdle(input: unknown): Promise<{ idle: boolean }>;
    screenshot(input: unknown): Promise<unknown>;
    inspectElement(input: unknown): Promise<unknown>;
    designInspect(input: unknown): Promise<unknown>;
    /**
     * Resolves with the next thing done in the page's annotate session (a pick, a saved note, a
     * removal, or a change of step), starting the session if needed, or null when it ends.
     */
    designPick?(browserTabId: string): Promise<unknown>;
    /** Ends the annotate session and removes its overlay from the page. */
    designCancel?(browserTabId: string): Promise<unknown>;
    /** Draws numbered pins for the annotations on the page; `drop` closes notes the panel turned down. */
    designMark?(input: { browserTabId: string; marks: unknown; drop?: unknown }): Promise<unknown>;
    /** A screenshot of a drawn region with its sketch on top. */
    designCapture?(input: { browserTabId: string; bounds: unknown; strokes: unknown }): Promise<unknown>;
    consoleEntries(browserTabId: string): Promise<readonly unknown[]>;
    networkEntries(browserTabId: string): Promise<readonly unknown[]>;
  };
  /** Present in the desktop app, which runs the emulators and simulators. */
  mobile?: MobileBridge;
  dialog: {
    openProject(): Promise<string | undefined>;
    saveSupportBundle(): Promise<string | undefined>;
    openLegacySnapshot(): Promise<string | undefined>;
  };
  scratch?: { folder(): Promise<string | undefined> };
  /** Present in the desktop app. The path on disk of a dropped or picked file, or "" when it has none. */
  pathForFile?(file: File): string;
  /** Present in the desktop app, which can start other apps on a worktree folder. */
  openIn?: { apps(): Promise<OpenInApp[]>; open(worktreeId: string, appId: string): Promise<void> };
  capture?: {
    sources(): Promise<CaptureSource[]>;
    take(id: string): Promise<{ name: string; dataBase64: string }>;
  };
  menu: { trigger(command: string): Promise<unknown> };
  app: {
    getVersion(): Promise<string>;
    quit(): Promise<void>;
    openExternal?(url: string): Promise<unknown>;
    /** Present in the desktop app: recolors the window background and its native title bar controls. */
    /** `draft`: a theme still open in the editor, shown on the window but not remembered for the next launch. */
    setChrome?(colors: { background: string; symbols: string; controls?: string; draft?: boolean }): Promise<unknown>;
    zoom?(zoom: "in" | "out" | "reset"): Promise<unknown>;
  };
  test?: {
    restartRuntime(): Promise<unknown>;
    crashMain(): Promise<unknown>;
    takeExternalUrl?(): Promise<unknown>;
    takeOpenIn?(): Promise<unknown>;
    /** Only with ZLI_TEST_MOBILE=fake: drives the fake mobile service, such as op "propose". */
    mobile?(op: string, input?: unknown): Promise<unknown>;
  };
  /** Present in the desktop app. Only statuses and error text cross over, never key material. */
  security?: {
    presenceStatus(): Promise<PresenceStatus>;
    turnOnPresence(): Promise<PresenceStatus>;
    turnOffPresence(): Promise<PresenceStatus>;
  };
  notifications?: {
    getSettings(): Promise<NotificationSettings>;
    setSettings(patch: Partial<NotificationSettings>): Promise<NotificationSettings>;
    setViewing(sessionIds: readonly string[]): Promise<unknown>;
    /** Each chat's buddy as a PNG data URL, shown as the icon of that chat's notifications. */
    setFaces?(faces: Readonly<Record<string, string>>): Promise<unknown>;
    onActivate(listener: (event: { sessionId: string }) => void): () => void;
    /** Fires when a notification uses one of ZLI's own sounds, which the window plays. */
    onPlaySound?(listener: (event: { tone: string; volume: number }) => void): () => void;
    /** Fires when the person clicks an agent's request to connect a service. */
    onOpenConnector?(listener: (event: { connectorId: string }) => void): () => void;
  };
  mobileAccess?: {
    getStatus(): Promise<MobileAccessStatus>;
    setEnabled(enabled: boolean): Promise<MobileAccessStatus>;
    startPairing(): Promise<MobileAccessStatus>;
    cancelPairing(): Promise<MobileAccessStatus>;
    revoke(deviceId: string): Promise<MobileAccessStatus>;
    setRelayEnabled(enabled: boolean): Promise<MobileAccessStatus>;
    setRemoteTerminalInput(enabled: boolean): Promise<MobileAccessStatus>;
    setPreviewTunnel?(enabled: boolean): Promise<MobileAccessStatus>;
    setOtherMachines?(enabled: boolean): Promise<MobileAccessStatus>;
    retryRelay(): Promise<MobileAccessStatus>;
    respondToPairing(id: string, allow: boolean): Promise<MobileAccessStatus>;
    onStatus(listener: (status: MobileAccessStatus) => void): () => void;
  };
  /** Present in the desktop app. Shares the waiting agent switches with the paired phones. */
  chatSwitches?: {
    publish(switches: ChatSwitchSummary[]): Promise<void>;
    /** What a phone asked for. The listener does it and answers. */
    onRequest(listener: (action: ChatSwitchAction) => ChatSwitchAnswer | Promise<ChatSwitchAnswer>): () => void;
    /** The bytes of a queued message's file as base64, or undefined when it cannot be read. */
    readFile(threadId: string, path: string): Promise<string | undefined>;
  };
  /** Present in the desktop app. Shows best-of runs to the paired phones and takes their requests. */
  phoneRuns?: {
    publish(groups: PhoneRunGroup[]): Promise<void>;
    /** Whether a phone lists the runs, now and each time that changes. */
    onFollow(listener: (following: boolean) => void): () => void;
    /** What a phone asked for. The listener does it and answers. */
    onRequest(listener: (action: PhoneRunAction) => PhoneRunAnswer | Promise<PhoneRunAnswer>): () => void;
  };
  /** Present in the desktop app: which machine the window shows, and the remote host beside this computer. */
  machine?: MachineBridge;
  /** Present in the desktop app. Questions from agents that want to reach other projects. */
  agentReach?: {
    current(): Promise<AgentReachRequest | undefined>;
    answer(answer: AgentReachAnswer): Promise<void>;
    /** Fires with a new question, and with undefined once it is answered. */
    onRequest(listener: (request: AgentReachRequest | undefined) => void): () => void;
  };
  /** Present in the desktop app. Its own questions before work stops or something is deleted. */
  warnings?: {
    current(): Promise<DesktopWarning | undefined>;
    /** Says the question is on screen; without it the app asks in a system dialog. */
    shown(requestId: string): Promise<void>;
    answer(answer: DesktopWarningAnswer): Promise<void>;
    /** Fires with a new question, and with undefined once it is settled. */
    onRequest(listener: (warning: DesktopWarning | undefined) => void): () => void;
  };
  updates?: {
    getStatus(): Promise<UpdateStatus>;
    onStatus(listener: (status: UpdateStatus) => void): () => void;
    /** "Check for Updates…" was picked in the app's menu or the tray's. Older desktop apps lack it. */
    onShow?(listener: () => void): () => void;
    check(): Promise<UpdateStatus>;
    download(): Promise<UpdateStatus>;
    quitAndInstall(): Promise<boolean>;
    openReleasePage(): Promise<void>;
    setAutoInstall(autoInstall: boolean): Promise<UpdateStatus>;
    whatsNew(): Promise<WhatsNew | undefined>;
    dismissWhatsNew(): Promise<void>;
  };
};

/** The page of a machine's app as the window wants it drawn. */

export type MachineBridge = {
  /** The machine this page was loaded for. Switching machines reloads the page. */
  current(): MachineIdentity;
  view(): Promise<MachineView>;
  onView(listener: (view: MachineView) => void): () => void;
  add(input: { host: string; label?: string; launcher?: string }): Promise<MachineView>;
  remove(machineId: string): Promise<MachineView>;
  /** Asks the person in a system dialog before it runs anything on the host. */
  connect(machineId: string): Promise<MachineView>;
  /** Closes the SSH link; the runtime and its agents keep running on the host. */
  disconnect(machineId: string): Promise<MachineView>;
  start(machineId: string): Promise<MachineView>;
  stop(machineId: string): Promise<MachineView>;
  switchTo(machineId: string): Promise<MachineView>;
  /**
   * Another machine's workspace shown beside this computer's chats, without reloading the window. Missing on
   * older shells, which switch the whole window instead.
   */
  frames?: {
    /** Builds what a framed machine's page runs on. The parent page calls this before the frame loads. */
    bridge(machineId: string): { identity: MachineIdentity; bridge: ZliBridge };
    /** Fires when a page of this window asks to show a machine beside this computer's chats. */
    onShow(listener: (show: { machineId: string; arrival?: MoveArrival }) => void): () => void;
    /** Shows a machine beside this computer's chats, with what its page opens first. */
    show(machineId: string, arrival?: MoveArrival): Promise<MachineView>;
    /** Says which machine is in front, so a notification about a chat in view is skipped. None is this computer. */
    front?(machineId: string | undefined): Promise<void>;
    /** Stops a framed machine's messages crossing, once its frame is gone. */
    release(machineId: string): void;
    /** A machine's chats for the sidebar, newest first. Changes follow through `onChats`. */
    chats(machineId: string): Promise<MachineChat[]>;
    onChats(listener: (list: MachineChats) => void): () => void;
    /** Asks a connected machine something for the sidebar, such as a branch's pull request, without opening it. */
    dispatch?(machineId: string, request: unknown): Promise<RpcResponse>;
  };
  scanHostKey(host: string): Promise<HostKeyScan>;
  trustHostKey(host: string, fingerprint: string): Promise<void>;
  /** For a host added by address: signs in with its password once to add ZLI's key, then connects. */
  signIn(machineId: string, password: string): Promise<MachineView>;
  /** Named Host entries discovered read-only from ~/.ssh/config. Missing on older shells. */
  discoverSshHosts?(): Promise<SshDiscoveredHost[]>;
  /** Direct cloud sandbox providers (see CloudProviderId). Missing on older shells. */
  cloud?: {
    status(provider: CloudProviderId): Promise<CloudProviderStatus>;
    saveKey(provider: CloudProviderId, apiKey: string): Promise<CloudProviderStatus>;
    clearKey(provider: CloudProviderId): Promise<CloudProviderStatus>;
    list(provider: CloudProviderId): Promise<CloudSandboxInfo[]>;
    create(input: CloudCreateInput): Promise<{
      sandbox: CloudSandboxInfo;
      view: MachineView;
      connected?: boolean;
      note?: string;
      /** Why the machine that was just made is not connected. It exists and is in the list. */
      problem?: string;
    }>;
    resume(
      input: CloudSandboxActionInput,
    ): Promise<{ sandbox: CloudSandboxInfo; view: MachineView; connected?: boolean; note?: string }>;
    pause(input: CloudSandboxActionInput): Promise<{ sandbox: CloudSandboxInfo; view: MachineView }>;
    stop(input: CloudSandboxActionInput): Promise<{ sandbox: CloudSandboxInfo; view: MachineView }>;
    delete(input: CloudSandboxActionInput): Promise<MachineView>;
  };
  /** Moving chats between machines. Missing on older shells. */
  move?: {
    list(): Promise<MoveProgress[]>;
    onChange(listener: (moves: MoveProgress[]) => void): () => void;
    check(route: MoveRoute): Promise<MoveCheck>;
    /** Undefined when the person said no to sending to this machine. */
    start(input: MoveStart): Promise<MoveProgress | undefined>;
    checkFolder(route: FolderRoute): Promise<FolderCheck>;
    /** Copies a folder's work there. Undefined when the person said no to sending to this machine. */
    sendFolder(input: FolderSend): Promise<{ worktreeId: WorktreeId } | undefined>;
    cancelFolder(moveId: string): Promise<void>;
    onFolder(listener: (progress: FolderProgress) => void): () => void;
    cancel(moveId: string): Promise<void>;
    dismiss(moveId: string): Promise<void>;
    retry(): Promise<void>;
    /** The agent that carries a moved chat on over there. */
    find(moveId: string, on: string): Promise<ThreadId>;
    /** Switches the window to the machine and opens the chat or page there. The window reloads. */
    open(arrival: MoveArrival): Promise<MachineView>;
    /** Something this page was opened to show, oldest first, and nothing once all were given. */
    arrival(): Promise<MoveArrival | undefined>;
    /** Says a draft is in its message box here. Until then, closing this page keeps the draft for the next one. */
    arrived(show: MoveArrival["show"]): Promise<void>;
  };
  /** ZLI-to-ZLI desktop peer sharing (host sharing + client joining over LAN or E2E relay). */
  peer?: {
    hostStatus(): Promise<PeerHostStatus>;
    onHostStatus(listener: (status: PeerHostStatus) => void): () => void;
    setEnabled(enabled: boolean): Promise<PeerHostStatus>;
    setRelayUrl(relayUrl: string | null): Promise<PeerHostStatus>;
    createInvite(): Promise<PeerHostStatus>;
    cancelInvite(): Promise<PeerHostStatus>;
    approve(input: PeerApproveInput): Promise<PeerHostStatus>;
    reject(requestId: string, reason?: string): Promise<PeerHostStatus>;
    updateGrant(input: PeerUpdateGrantInput): Promise<PeerHostStatus>;
    revoke(peerId: string): Promise<PeerHostStatus>;
    previewInvite(inviteCode: string): Promise<PeerInvitePreview>;
    join(input: PeerJoinInput): Promise<{ machineId: RemoteMachineId; view: MachineView }>;
    onJoinState(
      listener: (event: {
        state: "connecting" | "code" | "pending" | "approved" | "failed";
        message: string;
        code?: string | undefined;
      }) => void,
    ): () => void;
    /** Other computers on this network that run ZLI with sharing on. Missing on older shells. */
    nearby?(): Promise<NearbyComputer[]>;
    /** Asks one of them to let this computer in. `onJoinState` brings the code to compare. */
    ask?(key: string): Promise<{ machineId: RemoteMachineId; view: MachineView }>;
    answerCode?(same: boolean): Promise<void>;
  };
  /** Saved setups by repository, and running one on a machine. Missing on older shells. */
  setup?: {
    list(): Promise<SandboxSetup[]>;
    save(input: SandboxSetupSave): Promise<SandboxSetup>;
    remove(repo: string): Promise<void>;
    status(machineId: string): Promise<SandboxStatus>;
    onChange(listener: (status: SandboxStatus) => void): () => void;
    /** Asks for the setup window to open when the machine is shown, or says it was seen. */
    want(machineId: string, wanted: boolean): Promise<void>;
    /** Settles once the setup ended, well or not; `onChange` tells how it goes. */
    apply(machineId: string, repo: string, options?: { anyWebsite?: boolean }): Promise<SandboxStatus>;
  };
  /** New chats on a sandbox that does not exist yet, and what is saved once for all of them. Missing on older shells. */
  sandbox?: {
    connections(): Promise<SandboxConnections>;
    setProvider(provider: CloudProviderId): Promise<SandboxConnections>;
    saveSignIn(input: SandboxSignInSave): Promise<SandboxConnections>;
    removeSignIn(agent: SandboxAgent): Promise<SandboxConnections>;
    /** Without a token the saved one is removed. */
    saveGitHub(token?: string): Promise<SandboxConnections>;
    setKeepCopies(keepCopies: boolean): Promise<SandboxConnections>;
    /** Deletes the copy at the service too. */
    deleteCopy(copy: Pick<SandboxCopy, "provider" | "copyId">): Promise<SandboxConnections>;
    plan(worktreeId: string): Promise<SandboxPlan>;
    savePlan(input: SandboxPlanSave): Promise<SandboxPlan>;
    list(): Promise<SandboxStart[]>;
    onChange(listener: (starts: SandboxStart[]) => void): () => void;
    /** Settles once it is on its way; `onChange` tells how it goes. */
    start(input: SandboxStartInput): Promise<SandboxStart>;
    cancel(startId: string): Promise<void>;
    retry(startId: string, options?: { skipSetup?: boolean }): Promise<void>;
    dismiss(startId: string): Promise<void>;
    /** The message as it was typed. */
    text(startId: string): Promise<string | undefined>;
    /** Shows the sandbox beside this computer's chats. */
    open(startId: string): Promise<void>;
  };
  /** Apps running on a machine, opened on this computer over SSH. Missing on older shells. */
  preview?: {
    ports(machineId: string): Promise<RemotePort[]>;
    open(machineId: string, port: number): Promise<RemotePreviewOpened>;
    show(machineId: string, preview: RemotePreviewPage | undefined): Promise<void>;
    reload(machineId: string): Promise<void>;
    openExternal(url: string): Promise<void>;
  };
  /** The chats this machine's page has on screen. */
  setViewing?(sessionIds: readonly string[]): Promise<void>;
  unsupported: Readonly<Record<RemoteFeature, string>>;
};

export type MobileBridge = {
  status(options?: { recheckAcceleration?: boolean }): Promise<MobileSetupStatus>;
  setupPlan(): Promise<MobileSetupPlan>;
  setupProgress(): Promise<MobileSetupProgress>;
  runSetup(acceptedLicenses: readonly string[]): Promise<void>;
  cancelSetup(): Promise<void>;
  onSetupProgress(listener: (progress: MobileSetupProgress) => void): () => void;
  /** Android virtual devices, the installed system images, and the hardware profiles to create one with. */
  listAvds(): Promise<MobileAvdList>;
  createAvd(input: MobileAvdCreateInput): Promise<MobileAvdList>;
  /** Refused while the device is booting or running. */
  deleteAvd(name: string): Promise<MobileAvdList>;
  /** iPhone and iPad models and the iOS versions installed for them. Absent where the bridge predates them. */
  listSimulators?(): Promise<MobileSimulatorCatalog>;
  createSimulator?(input: MobileSimulatorCreateInput): Promise<MobileSimulatorCreated>;
  /** Refused while the simulator is booting or running. */
  deleteSimulator?(udid: string): Promise<void>;
  devices(): Promise<MobileDevice[]>;
  onDevices(listener: (devices: MobileDevice[]) => void): () => void;
  boot(deviceId: string): Promise<MobileDevice>;
  shutdown(deviceId: string): Promise<void>;
  /** Wireless debugging for Android 11 and newer phones. Absent in test bridges without it. */
  pairWifi?(input: MobileWifiPairInput): Promise<MobileWifiResult>;
  /** Waits for a phone to scan the pairing QR code, then pairs and connects to it. */
  pairWifiQr?(input: MobileWifiQrPairInput): Promise<MobileWifiResult>;
  cancelWifiQr?(): Promise<void>;
  connectWifi?(input: MobileWifiConnectInput): Promise<MobileWifiResult>;
  /** Only for a phone connected over Wi-Fi. */
  disconnectWifi?(deviceId: string): Promise<void>;
  startStream(deviceId: string): Promise<MobileStreamInfo>;
  stopStream(deviceId: string): Promise<void>;
  onStream(listener: (event: MobileStreamEvent) => void): () => void;
  input(input: MobilePanelInput): Promise<void>;
  /** Refused while an agent holds the device, like input. */
  openUrl(deviceId: string, url: string): Promise<MobileOpenUrlResult>;
  logs(deviceId: string, query?: { appId?: string; lines?: number; filter?: string }): Promise<string[]>;
  launch(deviceId: string, appId: string, options?: { stop?: boolean }): Promise<void>;
  takeOver(deviceId: string): Promise<void>;
  release(deviceId: string): Promise<void>;
  screenshot(deviceId: string): Promise<MobileScreenshot>;
  getSettings(): Promise<MobileSettings>;
  setSettings(patch: Partial<MobileSettings>): Promise<MobileSettings>;
  /** Signs in to a Mac over SSH and lists its simulators. Absent in bridges without the desktop app's ssh. */
  testIosHost?(host: string): Promise<MobileIosHostTestResult>;
  onReveal(listener: (event: MobileRevealEvent) => void): () => void;
  /** Pop-out windows exist only in the desktop app; without them the panel offers no Pop out. */
  popOuts?(): Promise<MobilePopOut[]>;
  onPopOuts?(listener: (popOuts: MobilePopOut[]) => void): () => void;
  /** Opens the device in its own window, or focuses the window it already has. */
  popOut?(deviceId: string): Promise<MobilePopOut[]>;
  closePopOut?(deviceId: string): Promise<MobilePopOut[]>;
  /** Keeps the device's window above other windows. */
  pinPopOut?(deviceId: string, pinned: boolean): Promise<MobilePopOut[]>;
  /** Tells the window the device's shape, so resizing keeps it. */
  setPopOutAspect?(input: MobilePopOutAspectInput): Promise<void>;
  /** Proposals and the mobile dev features. Absent in builds and test bridges without them. */
  dev?: MobileDevBridge;
};

/** "Unlock connected apps with Windows Hello": unsupported off Windows, unavailable when Hello isn't set up. */
export type PresenceStatus = { status: "unsupported" | "unavailable" | "off" | "on"; error?: string };

/** The window plays `tone` itself at `volume` (0 to 100); the system notification stays silent. */
export type NotificationSettings = { enabled: boolean; sound: boolean; tone?: NotificationTone; volume?: number };

/** A window or screen that can be attached as a picture. The thumbnail is a data URL. */
export type CaptureSource = { id: string; name: string; kind: "window" | "screen"; thumbnail?: string };

declare global {
  interface Window {
    zli?: ZliBridge;
  }
}

export function getBridge(): ZliBridge | undefined {
  return typeof window === "undefined" ? undefined : window.zli;
}
