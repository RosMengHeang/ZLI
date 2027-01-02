import { randomUUID } from "node:crypto";
import { hostname } from "node:os";

import { machineChats, type ProjectionChange, type TerminalClientMessage } from "@zli-v2/client-runtime";
import {
  CLOUD_PROVIDER_PLANS,
  CommandId,
  LOCAL_MACHINE_ID,
  type MachineChats,
  type MachineId,
  type MachineIdentity,
  type MachineSummary,
  type MachineView,
  type RemoteMachineConfig,
  type RemoteMachineInput,
  RpcRequest,
  type RpcResponse,
  type RuntimeProjection,
  remoteCommandVerdict,
} from "@zli-v2/contracts";
import type { PeerSession } from "@zli-v2/remote-protocol";

import { type HostPlan, SANDBOX_NODE } from "./hostSetup.js";
import type { MachineStore } from "./MachineStore.js";
import type { PeerMachine } from "./peer/PeerMachine.js";
import type { RemoteMachine } from "./RemoteMachine.js";

export type ManagedRemoteMachine = RemoteMachine | PeerMachine;

/** This computer is named the way the system names it, so it reads like the host beside it. */
export function localMachineLabel(): string {
  const name = hostname().trim().slice(0, 60);
  return name || "This computer";
}

/** A question the person answers before ZLI does something on a host. */
export type ApprovalRequest = {
  title: string;
  message: string;
  /** The exact command line run on the host. */
  detail: string;
  confirmLabel: string;
  /**
   * Set when a yes stops work ("caution") or deletes something ("danger"), so it shows as a warning in the window.
   * Permission to connect or to run something new stays in a system dialog, which no page can answer.
   */
  tone?: "danger" | "caution";
};

export type MachineSwitcherOptions = {
  store: MachineStore;
  makeRemote(config: RemoteMachineConfig): ManagedRemoteMachine;
  confirm(request: ApprovalRequest): Promise<boolean>;
  /** Reloads the main window, which throws away every view, callback, and subscription of the old machine. */
  reloadWindow(): void;
  /** Hides views that belong to this computer only, such as embedded browser tabs. */
  hideLocalViews(): void;
  /** Sends a runtime message to the main window. */
  send(channel: string, payload: unknown): void;
  localPlatform: "windows" | "posix";
  /** Called with every saved machine after one is added or removed, so ZLI's own SSH config stays in step. */
  machinesChanged?(machines: readonly RemoteMachineConfig[]): Promise<void>;
  /** Called before a machine is removed, while it can still be reached. */
  beforeRemove?(machineId: MachineId): Promise<void>;
  /** Called after a saved machine is removed so companion secrets (e.g. peer credentials) can be cleared. */
  onRemoved?(machine: RemoteMachineConfig): Promise<void>;
  /** Adds ZLI's key to a host added by address, signing in with its password this once. */
  authorizeKey?(machine: RemoteMachineConfig, password: string): Promise<void>;
  /**
   * Gets a cloud sandbox running and its SSH access valid before ZLI connects. `renew` asks for new access even
   * when the saved one looks valid, after the sandbox refused it.
   */
  beforeConnect?(machine: RemoteMachineConfig, renew: boolean): Promise<RemoteMachineConfig | undefined>;
  /** Called with every change on another machine, whether or not the window shows it. */
  onProjection?(machine: RemoteMachineConfig, projection: RuntimeProjection): void;
  /** Waits between tries while a sandbox that just woke does not answer SSH yet. */
  sandboxRetryDelaysMs?: readonly number[];
};

const CHATS_INTERVAL_MS = 1_000;
const KEY_SPREAD_MS = 150_000;
const KEY_RETRY_MS = 10_000;
const SANDBOX_RETRY_DELAYS_MS: readonly number[] = [2_000, 4_000, 8_000];

export class MachineEpochError extends Error {
  constructor() {
    super("ZLI switched machines while this was in flight, so it was not sent.");
  }
}

/**
 * Which machine the main window shows. Exactly one at a time. Every switch bumps `epoch` and reloads the
 * window; requests carry the epoch the page was loaded with, and messages from a machine reach the window only
 * while it is the one shown and the reloaded page has said which epoch it runs.
 */
export class MachineSwitcher {
  #active: MachineId = LOCAL_MACHINE_ID;
  #epoch = 0;
  /** The epoch the main window's page loaded with. Undefined between a switch and the page loading. */
  #rendererEpoch: number | undefined = 0;
  readonly #remotes = new Map<string, ManagedRemoteMachine>();
  /** Hosts the person allowed ZLI to connect to in this run of the app. */
  readonly #connectApproved = new Set<string>();
  /** Cloud sandboxes whose first setup the person already allowed when opening or creating them. */
  readonly #setupApproved = new Set<string>();
  /** Machines shown in a frame beside this computer's chats, so their messages keep crossing while it does. */
  readonly #frameWatched = new Set<string>();
  /** What the sidebar last got of each machine it lists, so an unchanged list is not sent again. */
  readonly #chatsSent = new Map<string, string>();
  readonly #chatTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #viewListeners = new Set<(view: MachineView) => void>();
  readonly #projectionListeners = new Set<() => void>();

  constructor(private readonly options: MachineSwitcherOptions) {
    for (const config of options.store.list()) this.#track(config);
  }

  get epoch(): number {
    return this.#epoch;
  }

  activeId(): MachineId {
    return this.#active;
  }

  activeRemote(): ManagedRemoteMachine | undefined {
    return this.#active === LOCAL_MACHINE_ID ? undefined : this.#remotes.get(this.#active);
  }

  remote(machineId: string): ManagedRemoteMachine | undefined {
    return this.#remotes.get(machineId);
  }

  remotes(): readonly ManagedRemoteMachine[] {
    return [...this.#remotes.values()];
  }

  isRemoteActive(): boolean {
    return this.#active !== LOCAL_MACHINE_ID;
  }

  /** Whether a request made by a page loaded under `epoch` may run now. */
  epochIsCurrent(epoch: unknown): boolean {
    return epoch === this.#epoch;
  }

  view(): MachineView {
    const local: MachineSummary = {
      machineId: LOCAL_MACHINE_ID,
      kind: "local",
      label: localMachineLabel(),
      link: "connected",
      runtime: "running",
    };
    return {
      activeMachineId: this.#active,
      epoch: this.#epoch,
      machines: [local, ...[...this.#remotes.values()].map((remote) => remote.summary())],
    };
  }

  onView(listener: (view: MachineView) => void): () => void {
    this.#viewListeners.add(listener);
    return () => this.#viewListeners.delete(listener);
  }

  /** Tells when anything changed on any machine, whether or not the window shows it. */
  onMachineProjection(listener: () => void): () => void {
    this.#projectionListeners.add(listener);
    return () => this.#projectionListeners.delete(listener);
  }

  /** Read by the main window's page when it loads; from then on that page gets this machine's messages. */
  identify(fromMainWindow: boolean): MachineIdentity {
    if (fromMainWindow) {
      // A page that just loaded holds no frames, so nothing stays watched from the page before it.
      this.#frameWatched.clear();
      for (const machineId of [...this.#chatsSent.keys()]) this.#forgetChats(machineId);
      this.#rendererEpoch = this.#epoch;
    }
    return this.#identityOf(this.activeRemote());
  }

  #identityOf(remote: ManagedRemoteMachine | undefined): MachineIdentity {
    if (!remote) {
      return {
        machineId: LOCAL_MACHINE_ID,
        epoch: this.#epoch,
        kind: "local",
        label: localMachineLabel(),
        platform: this.options.localPlatform,
      };
    }
    if (remote.config.peer) {
      return {
        machineId: remote.config.machineId,
        epoch: this.#epoch,
        kind: "peer",
        label: remote.config.label,
        platform: remote.config.peer.hostPlatform === "windows" ? "windows" : "posix",
        peerGrant: remote.config.peer.grant,
      };
    }
    return {
      machineId: remote.config.machineId,
      epoch: this.#epoch,
      kind: "ssh",
      label: remote.config.label,
      platform: "posix",
    };
  }

  /** Whether a message from `source` may go to the main window now. */
  forwards(source: MachineId): boolean {
    return source === this.#active && this.#rendererEpoch === this.#epoch;
  }

  listConfigs(): readonly RemoteMachineConfig[] {
    return this.options.store.list();
  }

  async add(input: RemoteMachineInput): Promise<MachineView> {
    const config = await this.options.store.add(input);
    await this.options.machinesChanged?.(this.options.store.list());
    this.#track(config);
    this.#emit();
    return this.view();
  }

  /** Records that the person allowed ZLI to install itself on this sandbox when they opened or created it. */
  approveSetup(machineId: string): void {
    this.#setupApproved.add(machineId);
  }

  /** Updates a cloud or peer machine's saved config in place without disposing an active connection. */
  async updateCloudConfig(config: RemoteMachineConfig): Promise<MachineView> {
    const saved = await this.options.store.upsert(config);
    await this.options.machinesChanged?.(this.options.store.list());
    const existing = this.#remotes.get(saved.machineId);
    if (existing && typeof existing.updateConfig === "function") {
      existing.updateConfig(saved);
    } else {
      existing?.dispose();
      this.#remotes.delete(saved.machineId);
      this.#track(saved);
    }
    this.#emit();
    return this.view();
  }

  /** Persists updated peer metadata (e.g. refreshed LAN/relay info or live host grant updates) in place. */
  async updatePeerConfig(config: RemoteMachineConfig): Promise<MachineView> {
    const saved = await this.options.store.upsert(config);
    const existing = this.#remotes.get(saved.machineId);
    if (existing && typeof existing.updateConfig === "function") {
      existing.updateConfig(saved);
    }
    this.#emit();
    return this.view();
  }

  /** Adds or updates a cloud-backed remote machine. */
  async upsertCloudMachine(config: RemoteMachineConfig): Promise<MachineView> {
    const saved = await this.options.store.upsert(config);
    await this.options.machinesChanged?.(this.options.store.list());
    const previous = this.#remotes.get(saved.machineId);
    if (previous) {
      previous.dispose();
      this.#remotes.delete(saved.machineId);
    }
    this.#track(saved);
    this.#emit();
    return this.view();
  }

  /** Adds or updates a paired ZLI desktop peer and optionally adopts its just-approved encrypted session. */
  async upsertPeerMachine(config: RemoteMachineConfig, initialSession?: PeerSession): Promise<MachineView> {
    const saved = await this.options.store.upsert(config);
    const previous = this.#remotes.get(saved.machineId);
    if (previous) {
      previous.dispose();
      this.#remotes.delete(saved.machineId);
    }
    const created = this.#track(saved);
    if (initialSession && isPeerMachine(created)) {
      await created.adoptSession(initialSession);
    }
    this.#emit();
    return this.view();
  }

  async remove(machineId: string): Promise<MachineView> {
    if (machineId === this.#active)
      throw new Error("Switch to this computer before removing the machine you are viewing.");
    const remote = this.#remote(machineId);
    const removedConfig = remote.config;
    await this.options.beforeRemove?.(removedConfig.machineId);
    remote.dispose();
    this.#remotes.delete(machineId);
    this.#connectApproved.delete(machineId);
    this.#setupApproved.delete(machineId);
    this.#frameWatched.delete(machineId);
    this.#forgetChats(machineId);
    await this.options.store.remove(machineId);
    await this.options.onRemoved?.(removedConfig);
    await this.options.machinesChanged?.(this.options.store.list());
    this.#emit();
    return this.view();
  }

  /**
   * Connects to a runtime already running on the host. SSH hosts ask once per run; paired peers connect directly.
   * A cloud sandbox is the person's own, opened with their API key, so connecting also wakes it and starts ZLI
   * there: a sandbox that was stopped comes back with nothing running.
   */
  async connect(machineId: string): Promise<MachineView> {
    const remote = this.#remote(machineId);
    if (isPeerMachine(remote)) {
      await remote.connect();
      return this.view();
    }
    if (!remote.config.cloud && !this.#connectApproved.has(machineId)) {
      const approved = await this.options.confirm({
        title: `Connect to ${remote.config.label}?`,
        message: `ZLI signs in to ${remote.config.host} with your SSH config and talks to the ZLI runtime there. Nothing from this computer is copied to the host, and agent forwarding stays off.`,
        detail: [
          ...(remote.managed
            ? [`ssh ${remote.config.host} sh -s   (ZLI's setup check, which only reads, and its install when needed)`]
            : []),
          `ssh ${remote.config.host} ${remote.config.launcher} status`,
          `ssh ${remote.config.host} ${remote.config.launcher} connect`,
        ].join("\n"),
        confirmLabel: "Connect",
      });
      if (!approved) return this.view();
      this.#connectApproved.add(machineId);
    }
    await this.#runBeforeConnect(remote);
    if ((await this.#prepareHost(remote)) === "declined") return this.view();
    await remote.connect();
    if (remote.config.cloud && remote.summary().runtime === "stopped") {
      await remote.start();
      await remote.connect();
    }
    return this.view();
  }

  async #runBeforeConnect(remote: RemoteMachine, renew = false): Promise<void> {
    if (!remote.config.cloud) return;
    remote.waking();
    try {
      const updated = await this.options.beforeConnect?.(remote.config, renew);
      if (updated) await this.updateCloudConfig(updated);
    } catch (error) {
      remote.wakeFailed(error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  /** A sandbox that just woke may refuse SSH for a few seconds, or refuse access issued before it slept. */
  async #planSetup(remote: RemoteMachine): Promise<HostPlan> {
    const delays = remote.config.cloud ? (this.options.sandboxRetryDelaysMs ?? SANDBOX_RETRY_DELAYS_MS) : [];
    let attempt = 0;
    let renewed = !remote.config.cloud;
    // Agent37 gives a machine that already runs a new key within about two minutes.
    const signInDeadline = remote.config.cloud?.provider === "agent37" ? Date.now() + KEY_SPREAD_MS : 0;
    for (;;) {
      try {
        return await remote.planSetup();
      } catch (error) {
        const code = remote.summary().problem?.code;
        const cloud = remote.config.cloud;
        const tunnel = cloud !== undefined && CLOUD_PROVIDER_PLANS[cloud.provider].sshAccess === "tunnel";
        // Through a tunnel the service itself says which machine this is, and one it moved has a new host key.
        if ((code === "auth-failed" || (code === "host-key-changed" && tunnel)) && !renewed) {
          renewed = true;
          await this.#runBeforeConnect(remote, true);
          continue;
        }
        const waitsForKey = code === "auth-failed" && Date.now() < signInDeadline;
        const delay = waitsForKey ? KEY_RETRY_MS : code === "unreachable" ? delays[attempt++] : undefined;
        if (delay === undefined) throw error;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  /**
   * On a host ZLI manages, installs ZLI's files the first time, after asking, and then starts it there. Later
   * connects update the files without asking: they only replace ZLI's own folder, and the runtime already running
   * keeps its version until it is stopped and started again.
   */
  async #prepareHost(remote: RemoteMachine): Promise<"ready" | "declined"> {
    if (!remote.managed) return "ready";
    const plan = await this.#planSetup(remote);
    if (plan.state === "current") return "ready";
    if (plan.state === "outdated") {
      await remote.install(plan);
      return "ready";
    }
    if (this.#setupApproved.delete(remote.config.machineId)) {
      await remote.install(plan);
      await remote.start();
      return "ready";
    }
    const node = plan.node ?? { version: SANDBOX_NODE.version, path: `~/.zli/node/v${SANDBOX_NODE.version}` };
    const download = plan.node
      ? "nothing is downloaded on the host"
      : `the host downloads only Node.js ${node.version}, from nodejs.org, and checks its SHA-256`;
    const osLabel = plan.pkg.platform === "darwin" ? "macOS" : "Linux";
    const approved = await this.options.confirm({
      title: `Install ZLI on ${remote.config.label}?`,
      message: `ZLI copies two files to ${remote.config.host} and runs them with Node.js ${node.version} as your user. Nothing runs as root, and ${download}. The host checks each file's SHA-256 against this computer's copy before using it. ZLI then starts there and keeps running after you disconnect, until you stop it. Agents on the host use the sign-ins saved on the host.`,
      detail: `~/.zli/host/${plan.pkg.version}/zli-host.js\n~/.zli/host/${plan.pkg.version}/build/Release/pty.node (${osLabel} ${plan.pkg.arch} terminal add-on)\n~/.zli/bin/zli-remote (runs ${node.path})`,
      confirmLabel: "Install and start",
    });
    if (!approved) return "declined";
    await remote.install(plan);
    await remote.start();
    return "ready";
  }

  /**
   * For a host added by address: signs in with the password once to add ZLI's key, then connects with the key.
   * The person typed the password into ZLI's own form for this, so that counts as the approval to connect.
   */
  async signIn(machineId: string, password: string): Promise<MachineView> {
    const remote = this.#remote(machineId);
    if (isPeerMachine(remote) || !remote.config.direct || remote.config.cloud || !this.options.authorizeKey) {
      throw new Error("Only machines added by address sign in with a password. Use your SSH config for this one.");
    }
    await this.options.authorizeKey(remote.config, password);
    this.#connectApproved.add(machineId);
    return this.connect(machineId);
  }

  disconnect(machineId: string): MachineView {
    this.#remote(machineId).disconnect();
    return this.view();
  }

  /** Starts the runtime on the host, then connects. Always asks first. */
  async start(machineId: string): Promise<MachineView> {
    const remote = this.#remote(machineId);
    if (isPeerMachine(remote)) {
      throw new Error("Start ZLI directly on the shared host computer, then reconnect.");
    }
    const approved = await this.options.confirm({
      title: `Start ZLI on ${remote.config.label}?`,
      message: `This starts the ZLI runtime on ${remote.config.host} as your user. It keeps running there after you disconnect or close ZLI, until you stop it. Agents on the host use the sign-ins already saved on the host.`,
      detail: `ssh ${remote.config.host} ${remote.config.launcher} start`,
      confirmLabel: "Start on host",
    });
    if (!approved) return this.view();
    this.#connectApproved.add(machineId);
    await this.#runBeforeConnect(remote);
    if ((await this.#prepareHost(remote)) === "declined") return this.view();
    await remote.start();
    await remote.connect();
    return this.view();
  }

  /** Stops the runtime and every agent on the host. Always asks first. */
  async stop(machineId: string): Promise<MachineView> {
    const remote = this.#remote(machineId);
    if (isPeerMachine(remote)) {
      throw new Error("Stop ZLI on the shared host computer, or disconnect from here.");
    }
    const approved = await this.options.confirm({
      title: `Stop ZLI on ${remote.config.label}?`,
      message: "Every agent and terminal running on the host stops. Chats and history stay on the host.",
      detail: `ssh ${remote.config.host} ${remote.config.launcher} stop`,
      confirmLabel: "Stop runtime",
      tone: "caution",
    });
    if (!approved) return this.view();
    await remote.stop();
    return this.view();
  }

  /**
   * Shows another machine in the window. The page that asked must be current. Switching away from a host
   * leaves its link and runtime as they are.
   */
  switchTo(machineId: string, epoch: unknown): MachineView {
    if (!this.epochIsCurrent(epoch)) throw new MachineEpochError();
    if (machineId === this.#active) return this.view();
    if (machineId !== LOCAL_MACHINE_ID) {
      const remote = this.#remote(machineId);
      if (!remote.viewable()) throw new Error(`Connect to ${remote.config.label} before switching to it.`);
    }
    this.#epoch += 1;
    this.#active = machineId as MachineId;
    this.#rendererEpoch = undefined;
    // The page that held the frames is about to be replaced by the reload below.
    this.#frameWatched.clear();
    if (machineId !== LOCAL_MACHINE_ID) this.options.hideLocalViews();
    this.#emit();
    this.options.reloadWindow();
    return this.view();
  }

  /** Runs a renderer command on the remote machine being shown, after the same checks the host makes. */
  async dispatchRemote(request: unknown): Promise<RpcResponse> {
    const remote = this.activeRemote();
    if (!remote) throw new Error("No remote machine is shown.");
    const parsed = RpcRequest.safeParse(request);
    if (!parsed.success) {
      return {
        commandId: commandIdOf(request),
        accepted: false,
        error: { code: "invalid_request", message: "RPC request failed validation.", retryable: false },
      };
    }
    const verdict = remoteCommandVerdict(parsed.data.command as { type: string } & Record<string, unknown>);
    if (!verdict.allowed) {
      return {
        commandId: parsed.data.commandId,
        accepted: false,
        error: { code: "unavailable", message: verdict.reason, retryable: false },
      };
    }
    return remote.command(parsed.data);
  }

  remoteProjection(): RuntimeProjection | undefined {
    return this.activeRemote()?.projection();
  }

  attachRemoteTerminal(terminalId: string, afterSequence: number): void {
    const remote = this.activeRemote();
    if (!remote) throw new Error("No remote machine is shown.");
    remote.attachTerminal(terminalId, afterSequence);
  }

  /**
   * A machine shown in a frame beside this computer's chats. The frame's page gets its messages on channels that
   * name the machine, so more than one machine can be reached at once without reloading the window.
   */
  frameWatch(machineId: string): MachineIdentity {
    if (machineId === LOCAL_MACHINE_ID) throw new Error("This computer is already in this window.");
    const identity = this.#identityOf(this.#remote(machineId));
    this.#frameWatched.add(machineId);
    return identity;
  }

  frameUnwatch(machineId: string): void {
    this.#frameWatched.delete(machineId);
  }

  /** Whether a framed machine's messages cross to the window now. */
  frameForwards(machineId: string): boolean {
    return this.#frameWatched.has(machineId) && !this.isRemoteActive();
  }

  /** Runs a renderer command on a framed machine, after the same checks the shown host makes. */
  async frameDispatch(machineId: string, request: unknown): Promise<RpcResponse> {
    const remote = this.#remote(machineId);
    const parsed = RpcRequest.safeParse(request);
    if (!parsed.success) {
      return {
        commandId: commandIdOf(request),
        accepted: false,
        error: { code: "invalid_request", message: "RPC request failed validation.", retryable: false },
      };
    }
    const verdict = remoteCommandVerdict(parsed.data.command as { type: string } & Record<string, unknown>);
    if (!verdict.allowed) {
      return {
        commandId: parsed.data.commandId,
        accepted: false,
        error: { code: "unavailable", message: verdict.reason, retryable: false },
      };
    }
    return remote.command(parsed.data);
  }

  frameProjection(machineId: string): RuntimeProjection | undefined {
    return this.#remote(machineId).projection();
  }

  frameConnected(machineId: string): boolean {
    return this.#remote(machineId).projection() !== undefined;
  }

  frameAttachTerminal(machineId: string, terminalId: string, afterSequence: number): void {
    this.#remote(machineId).attachTerminal(terminalId, afterSequence);
  }

  /** A machine's chats for this computer's sidebar. Asking once also has later changes sent. */
  chats(machineId: string): MachineChats {
    const remote = this.#remote(machineId);
    const projection = remote.projection();
    const list: MachineChats = {
      machineId: remote.config.machineId,
      chats: projection ? machineChats(projection) : [],
    };
    this.#chatsSent.set(machineId, JSON.stringify(list));
    return list;
  }

  /** Streaming changes a machine many times a second; its list follows at most once per interval. */
  #chatsChanged(machineId: string): void {
    if (!this.#chatsSent.has(machineId) || this.#chatTimers.has(machineId) || this.isRemoteActive()) return;
    const timer = setTimeout(() => {
      this.#chatTimers.delete(machineId);
      if (!this.#remotes.has(machineId)) return;
      const before = this.#chatsSent.get(machineId);
      const list = this.chats(machineId);
      if (this.#chatsSent.get(machineId) !== before) this.options.send("zli:machineframe:chats", list);
    }, CHATS_INTERVAL_MS);
    timer.unref?.();
    this.#chatTimers.set(machineId, timer);
  }

  #forgetChats(machineId: string): void {
    clearTimeout(this.#chatTimers.get(machineId));
    this.#chatTimers.delete(machineId);
    this.#chatsSent.delete(machineId);
  }

  dispose(): void {
    for (const machineId of [...this.#chatTimers.keys()]) this.#forgetChats(machineId);
    for (const remote of this.#remotes.values()) remote.dispose();
    this.#remotes.clear();
  }

  #track(config: RemoteMachineConfig): ManagedRemoteMachine {
    const remote = this.options.makeRemote(config);
    this.#remotes.set(config.machineId, remote);
    remote.onChange(() => this.#emit());
    remote.subscribe((projection: RuntimeProjection, change: ProjectionChange) => {
      if (this.forwards(config.machineId)) {
        if (change.kind === "event") this.options.send("zli:runtime:projection-event", change.envelope);
        else this.options.send("zli:runtime:projection", projection);
      } else if (this.frameForwards(config.machineId)) {
        const frame = frameChannel(config.machineId);
        if (change.kind === "event") this.options.send(`${frame}:projection-event`, change.envelope);
        else this.options.send(`${frame}:projection`, projection);
      }
      this.#chatsChanged(config.machineId);
      this.options.onProjection?.(remote.config, projection);
      for (const listener of this.#projectionListeners) listener();
    });
    remote.subscribeTerminal((message: TerminalClientMessage) => {
      if (this.forwards(config.machineId)) this.options.send("zli:runtime:terminal", message);
      else if (this.frameForwards(config.machineId))
        this.options.send(`${frameChannel(config.machineId)}:terminal`, message);
    });
    return remote;
  }

  #remote(machineId: string): ManagedRemoteMachine {
    const remote = this.#remotes.get(machineId);
    if (!remote) throw new Error("That machine is not added.");
    return remote;
  }

  #emit(): void {
    const view = this.view();
    for (const listener of this.#viewListeners) listener(view);
  }
}

function isPeerMachine(remote: ManagedRemoteMachine): remote is PeerMachine {
  return remote.kind === "peer";
}

/** The channels one framed machine's messages cross on, named after it so several can be open at once. */
export function frameChannel(machineId: string): string {
  return `zli:machineframe:${machineId}`;
}

function commandIdOf(request: unknown): CommandId {
  const id = request && typeof request === "object" ? (request as { commandId?: unknown }).commandId : undefined;
  const parsed = CommandId.safeParse(id);
  return parsed.success ? parsed.data : CommandId.parse(randomUUID());
}
