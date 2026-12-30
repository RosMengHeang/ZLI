import type {
  ProjectionChange,
  RuntimeClient,
  RuntimeClientOptions,
  TerminalClientMessage,
} from "@zli-v2/client-runtime";
import {
  CLOUD_PROVIDER_PLANS,
  type CloudProviderId,
  formatSshAddress,
  MANAGED_REMOTE_LAUNCHER,
  type MachineLinkState,
  type MachineProblem,
  type MachineRuntimeState,
  type MachineStep,
  type MachineSummary,
  type RemoteMachineConfig,
  type RpcResponse,
  type RuntimeProjection,
} from "@zli-v2/contracts";
import {
  availableTargets,
  type HostPlan,
  installNodeScript,
  installResult,
  installScript,
  loadHostPackage,
  type NodeCandidate,
  nodeInstallResult,
  PROBE_SCRIPT,
  parseProbe,
  planHost,
  probeProblem,
} from "./hostSetup.js";
import { BridgeStoppedError, openSshTransport, SshLinkError, type TransportEnd } from "./SshTransport.js";
import {
  classifySshFailure,
  forwardSshArgs,
  type LauncherVerb,
  setupSshArgs,
  sshArgs,
  sshEnvironment,
} from "./sshCommand.js";
import { type RunResult, runToEnd, type SshChild, type SshSpawner } from "./sshProcess.js";

/** The bridge on the host puts the runtime's real token into the hello; this placeholder never authenticates. */
const BRIDGE_TOKEN = "ssh-bridge";
/** After a drop ZLI keeps trying at the last pace: a computer that slept all night is back within that time. */
const RECONNECT_DELAYS_MS: readonly number[] = [1_000, 3_000, 8_000, 15_000, 30_000];
/** Refusals in a row before it stops. More of them could get this computer blocked by the host. */
const MAX_REFUSALS = 3;
/** Failures that a later try may get past without anyone changing anything. */
const PASSING: ReadonlySet<MachineProblem["code"]> = new Set(["unreachable", "other"]);

export type RemoteMachineDeps = {
  spawner: SshSpawner;
  env: NodeJS.ProcessEnv;
  /** The UserKnownHostsFile option, with ZLI's own file added. */
  knownHosts: string;
  connectClient(options: RuntimeClientOptions): Promise<RuntimeClient>;
  reconnectDelaysMs?: readonly number[];
  /** The desktop build's host folder: zli-host.js and linux-<arch>/pty.node. */
  hostDir: string;
  /** ZLI's own SSH config, for a machine added by address. */
  sshConfigFile?: string | undefined;
  /** Runs before opening an SSH transport (including automatic reconnects) so expiring cloud certs can refresh. */
  prepareSsh?: () => Promise<void>;
};

const NO_HELLO: MachineProblem = {
  code: "incompatible",
  message: "ZLI there did not answer in a way this version understands. Stop ZLI there, then open it again.",
};

type LauncherReport = { state: "running" | "stopped"; environmentId?: string };

type State = {
  link: MachineLinkState;
  runtime: MachineRuntimeState;
  problem: MachineProblem | undefined;
  /** Kept only while the link is being made. */
  step: MachineStep | undefined;
};

export class RemoteMachineError extends Error {
  constructor(readonly problem: MachineProblem) {
    super(problem.message);
  }
}

/**
 * One SSH host and the runtime on it. Closing the link never stops the runtime; only `stop` does. Every
 * connection attempt has a generation, and callbacks from an older one are ignored.
 */
export class RemoteMachine {
  readonly kind = "ssh" as const;
  #state: State = { link: "idle", runtime: "unknown", problem: undefined, step: undefined };
  #client: RuntimeClient | undefined;
  #generation = 0;
  #refusals = 0;
  #environmentId: string | undefined;
  /** The runtime's state from a setup check made just before connecting, used once. */
  #probed: LauncherReport | undefined;
  #lastProjection: RuntimeProjection | undefined;
  #unsubscribeClient: (() => void) | undefined;
  readonly #listeners = new Set<() => void>();
  readonly #projectionListeners = new Set<(projection: RuntimeProjection, change: ProjectionChange) => void>();
  readonly #terminalListeners = new Set<(message: TerminalClientMessage) => void>();

  #config: RemoteMachineConfig;

  constructor(
    config: RemoteMachineConfig,
    private readonly deps: RemoteMachineDeps,
  ) {
    this.#config = config;
  }

  get config(): RemoteMachineConfig {
    return this.#config;
  }

  /** Updates non-structural metadata (such as refreshed cloud cert expiry or cloud state) without closing the link. */
  updateConfig(next: RemoteMachineConfig): void {
    this.#config = next;
    for (const listener of this.#listeners) listener();
  }

  summary(): MachineSummary {
    return {
      machineId: this.config.machineId,
      kind: "ssh",
      label: this.config.label,
      host: this.config.host,
      ...(this.config.direct ? { address: formatSshAddress(this.config.direct) } : {}),
      ...(this.config.cloud ? { cloud: this.config.cloud } : {}),
      link: this.#state.link,
      runtime: this.#state.runtime,
      ...(this.#state.step ? { step: this.#state.step } : {}),
      ...(this.#state.problem ? { problem: this.#state.problem } : {}),
    };
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Shows that ZLI is waiting for the provider to have this cloud sandbox running. */
  waking(): void {
    if (this.#state.link !== "connected") this.#set({ link: "checking", step: "waking", problem: undefined });
  }

  /** Shows why the provider could not get this sandbox ready. */
  wakeFailed(message: string): void {
    if (this.#state.link !== "connected") this.#set({ link: "failed", problem: { code: "other", message } });
  }

  /** The last projection seen from the host, kept while the link is down. */
  projection(): RuntimeProjection | undefined {
    return this.#client?.projection() ?? this.#lastProjection;
  }

  /** Whether the window can show this machine: it is connected, or was this session and still has its view. */
  viewable(): boolean {
    return this.#state.link === "connected" || this.projection() !== undefined;
  }

  subscribe(listener: (projection: RuntimeProjection, change: ProjectionChange) => void): () => void {
    this.#projectionListeners.add(listener);
    return () => this.#projectionListeners.delete(listener);
  }

  subscribeTerminal(listener: (message: TerminalClientMessage) => void): () => void {
    this.#terminalListeners.add(listener);
    return () => this.#terminalListeners.delete(listener);
  }

  command(request: unknown): Promise<RpcResponse> {
    const client = this.#client;
    if (!client || this.#state.link !== "connected") {
      return Promise.reject(new Error(`Not connected to ${this.config.label}. Reconnect to keep working there.`));
    }
    return client.command(request);
  }

  attachTerminal(terminalId: string, afterSequence: number): void {
    const client = this.#client;
    if (!client || this.#state.link !== "connected") throw new Error(`Not connected to ${this.config.label}.`);
    client.attachTerminal(terminalId, afterSequence);
  }

  /** Asks the host whether its runtime runs. Reads only. */
  async check(): Promise<LauncherReport> {
    this.#set({ link: this.#state.link === "connected" ? "connected" : "checking" });
    try {
      const report = await this.#launcher("status");
      this.#set({
        link: this.#state.link === "checking" ? "idle" : this.#state.link,
        runtime: report.state,
        problem: undefined,
      });
      return report;
    } catch (error) {
      this.#set({ link: this.#state.link === "checking" ? "failed" : this.#state.link });
      throw error;
    }
  }

  /** Whether ZLI installed itself on this host and keeps it updated, rather than the person setting it up. */
  get managed(): boolean {
    return this.config.launcher === MANAGED_REMOTE_LAUNCHER;
  }

  /**
   * Looks at the host with ZLI's read-only setup script and says whether its files need installing or updating.
   * Throws with the reason when ZLI cannot install itself there, such as no Node.js 24.
   */
  async planSetup(): Promise<HostPlan> {
    const connected = this.#state.link === "connected";
    if (!connected) this.#set({ link: "checking", step: "signing-in" });
    try {
      const result = await this.#runSetupScript(PROBE_SCRIPT, 30_000);
      const probe = result.code === 0 ? parseProbe(result.stdout) : undefined;
      if (!probe) {
        throw this.#problem(
          classifySshFailure(result.code, result.stderr) ?? {
            code: "other",
            message: "The host did not answer ZLI's setup check. ZLI needs /bin/sh there.",
          },
        );
      }
      const problem = probeProblem(probe, await availableTargets(this.deps.hostDir));
      const installsNode = this.config.cloud !== undefined && probe.platform === "linux";
      if (problem && !(problem.code === "needs-node" && installsNode)) throw this.#problem(problem);
      const pkg =
        probe.arch && probe.platform ? await loadHostPackage(this.deps.hostDir, probe.arch, probe.platform) : undefined;
      if (!pkg) throw this.#problem({ code: "unsupported-host", message: "This copy of ZLI cannot set up this host." });
      const plan = planHost(probe, pkg, installsNode);
      this.#probed = plan.state === "current" ? parseLauncherReport(probe.runtime ?? "") : undefined;
      this.#set({ link: connected ? "connected" : "idle", problem: undefined });
      return plan;
    } catch (error) {
      if (!connected) this.#set({ link: "failed" });
      throw error;
    }
  }

  /** Copies ZLI's files to the host and checks them there. The caller asks the person before a first install. */
  async install(plan: Exclude<HostPlan, { state: "current" }>): Promise<void> {
    const connected = this.#state.link === "connected";
    const node = plan.node ?? (await this.#installNode(plan.pkg.arch, connected));
    if (!connected) this.#set({ link: "checking", step: "installing-zli" });
    const result = await this.#runSetupScript(installScript(plan.pkg, node, plan.nodes), 180_000);
    const outcome = installResult(result.code, result.stdout, plan.pkg.version);
    if (outcome.ok) {
      this.#set({ link: connected ? "connected" : "idle", problem: undefined });
      return;
    }
    if (!connected) this.#set({ link: "failed" });
    throw this.#problem(
      outcome.reason
        ? { code: "install-failed", message: `ZLI could not install itself on the host. ${outcome.reason}` }
        : (classifySshFailure(result.code, result.stderr) ?? {
            code: "install-failed",
            message: "ZLI could not install itself on the host. The files already there were left as they were.",
          }),
    );
  }

  async #installNode(arch: "x64" | "arm64", connected: boolean): Promise<NodeCandidate> {
    if (!connected) this.#set({ link: "checking", step: "installing-node" });
    const result = await this.#runSetupScript(installNodeScript(arch), 300_000);
    const outcome = nodeInstallResult(result.code, result.stdout);
    if (outcome.ok) return outcome.node;
    if (!connected) this.#set({ link: "failed" });
    throw this.#problem(
      outcome.reason
        ? { code: "install-failed", message: outcome.reason }
        : (classifySshFailure(result.code, result.stderr) ?? {
            code: "install-failed",
            message: "ZLI could not install Node.js on the sandbox.",
          }),
    );
  }

  /** Runs one of ZLI's own scripts on the host, read from stdin, after renewing a sandbox's SSH access. */
  async runScript(script: string, timeoutMs: number): Promise<RunResult> {
    await this.deps.prepareSsh?.();
    return this.#runSetupScript(script, timeoutMs);
  }

  /** Brings one port of the host to one port of this computer until the returned process ends. */
  async forward(localPort: number, remotePort: number): Promise<SshChild> {
    await this.deps.prepareSsh?.();
    const args = forwardSshArgs({
      host: this.config.host,
      knownHosts: this.deps.knownHosts,
      configFile: this.deps.sshConfigFile,
      localPort,
      remotePort,
    });
    return this.deps.spawner("ssh", args, sshEnvironment(this.deps.env));
  }

  #runSetupScript(script: string, timeoutMs: number) {
    return runToEnd(
      this.deps.spawner,
      "ssh",
      setupSshArgs({
        host: this.config.host,
        knownHosts: this.deps.knownHosts,
        configFile: this.deps.sshConfigFile,
      }),
      sshEnvironment(this.deps.env),
      timeoutMs,
      script,
    );
  }

  /** Starts the runtime on the host. The caller asks the person first. */
  async start(): Promise<void> {
    this.#probed = undefined;
    this.#set({ link: "checking", step: "starting" });
    try {
      const report = await this.#launcher("start", 60_000);
      this.#set({ link: "idle", runtime: report.state, problem: undefined });
    } catch (error) {
      this.#set({ link: "failed" });
      throw error;
    }
  }

  /** Stops the runtime and its agents on the host. The caller asks the person first. */
  async stop(): Promise<void> {
    // Access may have run out while the link stayed open. Renew it first, so a failure changes nothing.
    await this.deps.prepareSsh?.();
    this.#probed = undefined;
    this.#closeClient();
    try {
      await this.#launcher("stop", 30_000);
    } catch (error) {
      this.#set({ link: "disconnected" });
      throw error;
    }
    this.#lastProjection = undefined;
    this.#set({ link: "idle", runtime: "stopped", problem: undefined });
  }

  /**
   * Connects to the runtime already running on the host. When it is not running, the state says stopped and
   * nothing is started.
   */
  async connect(): Promise<void> {
    const probed = this.#probed;
    this.#probed = undefined;
    if (probed) this.#set({ runtime: probed.state, problem: undefined });
    const report = probed ?? (await this.check());
    if (report.state !== "running" || !report.environmentId) return;
    this.#closeClient();
    const generation = ++this.#generation;
    const environmentId = report.environmentId;
    if (this.#environmentId && this.#environmentId !== environmentId) this.#lastProjection = undefined;
    this.#environmentId = environmentId;
    this.#set({ link: "connecting" });
    let client: RuntimeClient;
    try {
      client = await this.deps.connectClient({
        token: BRIDGE_TOKEN,
        environmentId,
        reconnectDelaysMs: this.deps.reconnectDelaysMs ?? RECONNECT_DELAYS_MS,
        keepReconnecting: true,
        connectTransport: () => this.#openTransport(generation, environmentId),
      });
    } catch (error) {
      // Still connecting means SSH worked and ZLI on the host did not answer the hello.
      if (generation === this.#generation && this.#state.link === "connecting") {
        this.#set({ link: "failed", problem: this.#state.problem ?? NO_HELLO });
      }
      throw error;
    }
    if (generation !== this.#generation) {
      client.close();
      return;
    }
    this.#client = client;
    this.#refusals = 0;
    // The link may have dropped again already; then the client is reconnecting and says so when it is back.
    if (client.connected()) this.#set({ link: "connected", runtime: "running", problem: undefined });
    const offConnection = client.subscribeConnection((connected) => {
      if (generation !== this.#generation || !connected) return;
      this.#refusals = 0;
      this.#set({ link: "connected", runtime: "running", problem: undefined });
    });
    const offProjection = client.subscribe((projection, change) => {
      if (generation !== this.#generation) return;
      this.#lastProjection = projection;
      for (const listener of this.#projectionListeners) listener(projection, change);
    });
    const offTerminal = client.subscribeTerminal((message) => {
      if (generation !== this.#generation) return;
      for (const listener of this.#terminalListeners) listener(message);
    });
    this.#unsubscribeClient = () => {
      offConnection();
      offProjection();
      offTerminal();
    };
    const initial = client.projection();
    if (initial) {
      this.#lastProjection = initial;
      for (const listener of this.#projectionListeners) listener(initial, { kind: "replace" });
    }
  }

  /** Closes the SSH link. The runtime and its agents keep running on the host. */
  disconnect(): void {
    this.#probed = undefined;
    this.#generation += 1;
    this.#closeClient();
    this.#set({ link: "idle" });
  }

  dispose(): void {
    this.disconnect();
    this.#listeners.clear();
    this.#projectionListeners.clear();
    this.#terminalListeners.clear();
  }

  async #openTransport(generation: number, environmentId: string) {
    if (generation !== this.#generation) throw new Error("This connection was replaced.");
    this.#set({ link: "connecting" });
    try {
      await this.#prepareLink(generation);
      if (generation !== this.#generation) throw new Error("This connection was replaced.");
      const { transport, preface } = await openSshTransport({
        spawn: () => this.deps.spawner("ssh", this.#args("connect"), sshEnvironment(this.deps.env)),
        onEnd: (end) => this.#linkEnded(generation, end),
      });
      if (generation !== this.#generation) {
        transport.close();
        throw new Error("This connection was replaced.");
      }
      if (preface.environmentId !== environmentId) {
        transport.close();
        const problem: MachineProblem = {
          code: "runtime-replaced",
          message: "The runtime on the host was reset since ZLI last connected. Reconnect to load it.",
        };
        this.#set({ link: "disconnected", problem });
        this.#closeClient();
        throw new RemoteMachineError(problem);
      }
      return transport;
    } catch (error) {
      if (generation === this.#generation && !(error instanceof RemoteMachineError)) {
        if (error instanceof BridgeStoppedError) {
          this.#set({ link: "disconnected", runtime: "stopped" });
          this.#refused();
        } else if (error instanceof SshLinkError) {
          const problem = this.#linkProblem(error.end);
          this.#set({ link: "disconnected", problem });
          if (problem && !PASSING.has(problem.code)) this.#refused();
        } else this.#set({ link: "disconnected" });
      }
      throw error;
    }
  }

  /** Renews a sandbox's access, and keeps the service's reason when it cannot. */
  async #prepareLink(generation: number): Promise<void> {
    try {
      await this.deps.prepareSsh?.();
    } catch (error) {
      if (generation === this.#generation) {
        const message = error instanceof Error ? error.message : String(error);
        this.#set({ link: "disconnected", problem: { code: "other", message } });
        if ((error as { retryable?: unknown } | undefined)?.retryable !== true) this.#refused();
      }
      throw error;
    }
  }

  /** Counts an answer that trying again rarely changes, and gives up after a few. Opening it starts over. */
  #refused(): void {
    this.#refusals += 1;
    if (this.#refusals >= MAX_REFUSALS) this.#closeClient();
  }

  #linkEnded(generation: number, end: TransportEnd): void {
    if (generation !== this.#generation) return;
    if (end.closedByUs) {
      // ZLI hung up during a reconnect because the hello went unanswered.
      if (this.#client && this.#state.link === "connecting") this.#set({ link: "disconnected", problem: NO_HELLO });
      return;
    }
    if (!end.reachedHost) return;
    if (end.code === 4 || end.code === 3) {
      this.#set({ link: "disconnected", runtime: "stopped", problem: undefined });
      return;
    }
    this.#set({ link: "disconnected", problem: this.#linkProblem(end) });
  }

  #linkProblem(end: TransportEnd): MachineProblem | undefined {
    const found = classifySshFailure(end.code, end.stderr);
    return found && this.config.cloud ? sandboxProblem(found, this.config.cloud.provider) : found;
  }

  #closeClient(): void {
    this.#unsubscribeClient?.();
    this.#unsubscribeClient = undefined;
    const client = this.#client;
    this.#client = undefined;
    if (client) {
      this.#lastProjection = client.projection() ?? this.#lastProjection;
      client.close();
    }
  }

  #args(verb: LauncherVerb): string[] {
    return sshArgs({
      host: this.config.host,
      knownHosts: this.deps.knownHosts,
      launcher: this.config.launcher,
      verb,
      configFile: this.deps.sshConfigFile,
    });
  }

  async #launcher(verb: Exclude<LauncherVerb, "connect">, timeoutMs = 30_000): Promise<LauncherReport> {
    const result = await runToEnd(this.deps.spawner, "ssh", this.#args(verb), sshEnvironment(this.deps.env), timeoutMs);
    const report = parseLauncherReport(result.stdout);
    if (result.code === 0 && report) return report;
    throw this.#problem(
      classifySshFailure(result.code, result.stderr) ?? {
        code: "incompatible",
        message: "The host's launcher answered with something ZLI does not understand. Update it on the host.",
      },
    );
  }

  /** Records the problem for the machine's status and returns the error to throw. */
  #problem(found: MachineProblem): RemoteMachineError {
    // A host added by address has no SSH config entry to check: it needs ZLI's key, added with its password.
    const problem: MachineProblem = this.config.cloud
      ? sandboxProblem(found, this.config.cloud.provider)
      : found.code === "auth-failed" && this.config.direct
        ? {
            code: "auth-failed",
            message: "The server does not know ZLI's key yet. Sign in with its password once to add it.",
          }
        : found;
    this.#set({ problem });
    return new RemoteMachineError(problem);
  }

  #set(next: Partial<State>): void {
    const merged: State = {
      link: next.link ?? this.#state.link,
      runtime: next.runtime ?? this.#state.runtime,
      problem: "problem" in next ? next.problem : this.#state.problem,
      step: undefined,
    };
    if (merged.link === "checking" || merged.link === "connecting") merged.step = next.step ?? this.#state.step;
    if (
      merged.link === this.#state.link &&
      merged.runtime === this.#state.runtime &&
      merged.step === this.#state.step &&
      merged.problem === this.#state.problem
    ) {
      return;
    }
    this.#state = merged;
    for (const listener of this.#listeners) listener();
  }
}

/**
 * The same failure in terms of a sandbox: there is no password or ssh-agent key to try. The sign-in name is left
 * out of SSH's own words, since Daytona's is the access token.
 */
function sandboxProblem(found: MachineProblem, provider: CloudProviderId): MachineProblem {
  if (found.code === "auth-failed" && CLOUD_PROVIDER_PLANS[provider].kind === "server") {
    return {
      code: "auth-failed",
      message:
        "This server does not have ZLI's key, which can only be added when a server is made. Add it under SSH instead, with its password.",
    };
  }
  if (found.code === "auth-failed") {
    return { code: "auth-failed", message: "The sandbox refused ZLI's sign-in. Open it again to renew the access." };
  }
  return { ...found, message: found.message.replace(/[^\s@]+@(?=[A-Za-z0-9])/gu, "") };
}

/** The launcher's JSON line, from the end of its output, so a login banner before it is ignored. */
export function parseLauncherReport(stdout: string): LauncherReport | undefined {
  const lines = stdout.split(/\r?\n/u).filter((line) => line.trim().startsWith("{"));
  for (const line of lines.reverse()) {
    try {
      const value = JSON.parse(line) as { zliRemote?: unknown; state?: unknown; environmentId?: unknown };
      if (value.zliRemote !== 1) continue;
      if (value.state === "stopped") return { state: "stopped" };
      if (value.state === "running" && typeof value.environmentId === "string") {
        return { state: "running", environmentId: value.environmentId };
      }
    } catch {
      // Not the launcher's line.
    }
  }
  return undefined;
}
