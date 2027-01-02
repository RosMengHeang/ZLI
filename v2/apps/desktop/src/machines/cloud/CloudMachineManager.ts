import {
  CLOUD_PROVIDER_PLANS,
  type CloudCreateInput,
  type CloudMachineMeta,
  type CloudProviderId,
  type CloudProviderStatus,
  type CloudSandboxActionInput,
  type CloudSandboxInfo,
  DEFAULT_REMOTE_LAUNCHER,
  MAX_REMOTE_MACHINES,
  type MachineView,
  type RemoteMachineConfig,
  remoteMachineId,
  SshDirectTarget,
  SshHostAlias,
} from "@zli-v2/contracts";
import type { HostKeyTrust } from "../hostKeys.js";
import { SANDBOX_NODE } from "../hostSetup.js";
import type { ApprovalRequest, MachineSwitcher } from "../MachineSwitcher.js";
import type { ZliSsh } from "../zliSsh.js";
import { type CloudProviderClient, CloudProviderError, type CloudSshAccess, isSettling } from "./CloudProvider.js";
import type { CloudSecretStore } from "./CloudSecretStore.js";
import { CloudTunnels } from "./CloudTunnels.js";
import type { CloudProviders } from "./providers.js";
import { redactCloudSecrets } from "./redact.js";

const DEFAULT_CERT_REFRESH_SKEW_MS = 120_000;
/** One connect asks for the sandbox's state from several places; within this time one answer serves them all. */
const FRESH_STATE_MS = 20_000;
const WAKE_TIMEOUT_MS = 5 * 60_000;
const WAKE_POLL_MS = 2_000;
/** How long to look for an SSH server that is still starting. */
const SSH_START_TRIES = 30;
const SSH_START_TIMEOUT_MS = 90_000;
/** Failed looks at a sandbox that ZLI waits for. A service that answers 503 once still starts it. */
const READ_FAILURES = 5;

export type CloudMachineManagerOptions = {
  secrets: CloudSecretStore;
  providers: CloudProviders;
  switcher: MachineSwitcher;
  zliSsh: ZliSsh;
  zliKnownHostsPath: string;
  confirm(request: ApprovalRequest): Promise<boolean>;
  /** Checks and pins the SSH gateway's key when the provider's API does not state it. */
  hostKeys?: Pick<HostKeyTrust, "isKnown" | "scan" | "trust" | "pin">;
  tunnels?: CloudTunnels;
  /** Records a failed create or open, whose message is gone once its window closes. */
  log?(subject: string, text: string): void;
  now?: () => number;
  certRefreshSkewMs?: number;
  wakePollMs?: number;
};

export type CloudOpenResult = {
  sandbox: CloudSandboxInfo;
  view: MachineView;
  connected?: boolean;
  note?: string;
  /** Why a machine that was just made is not connected. It is in ZLI's list, so it can be opened or deleted. */
  problem?: string;
};

/**
 * Coordinates cloud sandbox providers with ZLI's MachineSwitcher and ZliSsh. Asks once before it creates a sandbox,
 * sets one up for the first time, stops one, or deletes one; never stores or returns plaintext API keys; keeps SSH
 * certificates and access tokens only in ZLI's own ssh folder; and asks the provider for the sandbox's real state
 * before every connection, since sandboxes go to sleep on their own.
 */
export class CloudMachineManager {
  readonly #now: () => number;
  readonly #certRefreshSkewMs: number;
  readonly #readyAt = new Map<string, number>();
  /** Services a machine is being made on, so a second press or window does not make another. */
  readonly #creating = new Set<CloudProviderId>();
  readonly #tunnels: CloudTunnels;

  constructor(private readonly options: CloudMachineManagerOptions) {
    this.#now = options.now ?? (() => Date.now());
    this.#tunnels = options.tunnels ?? new CloudTunnels();
    this.#certRefreshSkewMs = options.certRefreshSkewMs ?? DEFAULT_CERT_REFRESH_SKEW_MS;
  }

  async status(provider: CloudProviderId): Promise<CloudProviderStatus> {
    const client = this.options.providers[provider];
    const configured = this.options.secrets.hasKey(provider);
    const keyHint = this.options.secrets.keyHint(provider);
    if (!configured) {
      return { provider, configured: false, apiUrl: client.apiUrl };
    }
    try {
      const apiKey = await this.options.secrets.getKey(provider);
      if (!apiKey) return { provider, configured: false, apiUrl: client.apiUrl };
      const usage = await client.getUsage(apiKey);
      return {
        provider,
        configured: true,
        apiUrl: client.apiUrl,
        ...(keyHint ? { keyHint } : {}),
        usage,
      };
    } catch (error) {
      return {
        provider,
        configured: true,
        apiUrl: client.apiUrl,
        ...(keyHint ? { keyHint } : {}),
        error: redactCloudSecrets(error instanceof Error ? error.message : String(error)),
      };
    }
  }

  async saveKey(provider: CloudProviderId, apiKey: string): Promise<CloudProviderStatus> {
    const client = this.options.providers[provider];
    const trimmed = apiKey.trim();
    client.validateKeyFormat(trimmed);
    // Verify the key works before sealing it so invalid keys fail immediately with a clear message.
    const usage = await client.getUsage(trimmed);
    const keyHint = await this.options.secrets.setKey(provider, trimmed);
    return { provider, configured: true, apiUrl: client.apiUrl, keyHint, usage };
  }

  async clearKey(provider: CloudProviderId): Promise<CloudProviderStatus> {
    await this.options.secrets.clearKey(provider);
    return { provider, configured: false, apiUrl: this.options.providers[provider].apiUrl };
  }

  async listSandboxes(provider: CloudProviderId): Promise<CloudSandboxInfo[]> {
    const apiKey = await this.#requireKey(provider);
    return this.options.providers[provider].listSandboxes(apiKey);
  }

  /** `approved` is for a caller that asked the person itself, so they are not asked twice. */
  async createAndOpen(
    input: CloudCreateInput,
    options: { approved?: boolean; copyId?: string } = {},
  ): Promise<CloudOpenResult> {
    if (!input.consentConfirmed) {
      throw new Error("Confirm provisioning consent before creating a cloud machine.");
    }
    const plan = CLOUD_PROVIDER_PLANS[input.provider];
    if (this.#creating.has(input.provider)) {
      throw new Error(`ZLI is still creating a machine on ${plan.displayName}. Wait for it before you make another.`);
    }
    if (this.options.switcher.listConfigs().length >= MAX_REMOTE_MACHINES) {
      throw new Error(`ZLI remembers up to ${MAX_REMOTE_MACHINES} machines. Remove one first.`);
    }
    this.#creating.add(input.provider);
    try {
      const result = await this.#create(input, options);
      if (result.problem) this.options.log?.(`create ${input.provider}`, result.problem);
      return result;
    } catch (error) {
      this.options.log?.(`create ${input.provider}`, error instanceof Error ? error.message : String(error));
      throw error;
    } finally {
      this.#creating.delete(input.provider);
    }
  }

  /** Asks the person to agree to machines being made on their account with this service. */
  confirmCreate(input: Omit<CloudCreateInput, "consentConfirmed">, more?: string): Promise<boolean> {
    const plan = CLOUD_PROVIDER_PLANS[input.provider];
    return this.options.confirm({
      title: `Create a ${plan.kind} on ${plan.displayName}?`,
      message: `${plan.specsSummary}. ${plan.idleSummary} It runs on your ${plan.displayName} account and may be billed there. ${setupSummary(input.provider)}${more ? ` ${more}` : ""}`,
      detail: [
        `Service: ${plan.displayName} (${this.options.providers[input.provider].apiUrl})`,
        ...(input.name ? [`Name: ${input.name}`] : []),
        ...(input.templateId ? [`Template: ${input.templateId}`] : []),
      ].join("\n"),
      confirmLabel: "Create and connect",
    });
  }

  /** Whether a saved copy is what stopped a create, so making the machine without it can still work. */
  static copyIsGone(error: unknown): boolean {
    return error instanceof CloudProviderError && [400, 404, 410, 422].includes(error.status ?? 0);
  }

  /** Saves a machine as a copy for new ones. The caller stops ZLI on it first. */
  async saveCopy(machineId: string, name: string): Promise<string | undefined> {
    const at = await this.#client(machineId);
    return at?.client.saveCopy?.(at.apiKey, at.remoteId, name);
  }

  async deleteCopy(provider: CloudProviderId, copyId: string): Promise<void> {
    const client = this.options.providers[provider];
    if (!client.deleteCopy) return;
    try {
      await client.deleteCopy(await this.#requireKey(provider), copyId);
    } catch (error) {
      if (!(error instanceof CloudProviderError && error.status === 404)) throw error;
    }
  }

  async #create(input: CloudCreateInput, options: { approved?: boolean; copyId?: string }): Promise<CloudOpenResult> {
    const plan = CLOUD_PROVIDER_PLANS[input.provider];
    const client = this.options.providers[input.provider];
    if (!options.approved && !(await this.confirmCreate(input))) {
      throw new Error("Cloud machine creation was cancelled.");
    }
    const apiKey = await this.#requireKey(input.provider);
    if (client.prepareAccess) await client.prepareAccess(apiKey, await this.options.zliSsh.publicKey());
    let sandbox: CloudSandboxInfo;
    try {
      sandbox = await client.createSandbox(apiKey, {
        ...(input.name ? { name: input.name } : {}),
        ...(input.templateId ? { templateId: input.templateId } : {}),
        ...(options.copyId ? { copyId: options.copyId } : {}),
        ...(plan.kind === "server" ? { publicKey: await this.options.zliSsh.publicKey() } : {}),
      });
    } catch (error) {
      if (!mayHaveMade(error)) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `ZLI does not know if ${plan.displayName} made the machine. Check the list before you create another. ${reason}`,
      );
    }
    // It exists and may cost money from here on, so ZLI lists it whatever happens next.
    const saved = machineConfig(sandbox, input.name);
    await this.options.switcher.upsertCloudMachine(saved);
    this.options.switcher.approveSetup(saved.machineId);
    const remote = () => {
      const found = this.options.switcher.remote(saved.machineId);
      return found?.kind === "ssh" ? found : undefined;
    };
    try {
      remote()?.waking();
      const ready = await this.#wake(client, apiKey, sandbox.remoteId, sandbox);
      return await this.#attachAndConnect(apiKey, ready, input.name);
    } catch (error) {
      const reason = redactCloudSecrets(error instanceof Error ? error.message : String(error));
      if (remote() && !remote()?.summary().problem) remote()?.wakeFailed(reason);
      return {
        sandbox,
        view: this.options.switcher.view(),
        connected: false,
        problem: `${saved.label} was created, but ZLI could not connect to it. It may cost money. Open it to try again, or delete it. ${reason}`,
      };
    }
  }

  /** Wakes a sandbox when needed, sets ZLI up on it the first time, and connects. */
  async resumeAndOpen(input: CloudSandboxActionInput): Promise<CloudOpenResult> {
    const apiKey = await this.#requireKey(input.provider);
    const client = this.options.providers[input.provider];
    const machineId = remoteMachineId(cloudHostAlias(input.provider, input.remoteId));
    const saved = this.options.switcher.listConfigs().find((item) => item.machineId === machineId);
    const label = input.label || saved?.label || input.remoteId;
    if (!saved) {
      const plan = CLOUD_PROVIDER_PLANS[input.provider];
      const approved = await this.options.confirm({
        title: `Open ${label} in ZLI?`,
        message: `${plan.kind === "server" ? `ZLI turns this ${plan.displayName} server on if it is off.` : `ZLI wakes this ${plan.displayName} sandbox if it is asleep.`} ${setupSummary(input.provider)}`,
        detail: setupDetail(),
        confirmLabel: `Open ${plan.kind}`,
      });
      if (!approved) throw new Error("Opening was cancelled.");
    }
    const sandbox = await this.#wake(client, apiKey, input.remoteId);
    return this.#attachAndConnect(apiKey, sandbox, input.label ?? saved?.label, !saved);
  }

  /**
   * Gets a sandbox running and ZLI's SSH access to it valid. Asks the provider for the state each time: the saved
   * one is only what it was when ZLI last looked. Returns an updated config only when something changed.
   */
  async ensureSshReady(
    config: RemoteMachineConfig,
    options: { renew?: boolean; wake?: boolean } = {},
  ): Promise<RemoteMachineConfig | undefined> {
    const cloud = config.cloud;
    if (!cloud) return undefined;
    const client = this.options.providers[cloud.provider];
    const fresh = this.#now() - (this.#readyAt.get(config.machineId) ?? Number.NEGATIVE_INFINITY) < FRESH_STATE_MS;
    if (fresh && !options.renew) return undefined;

    const apiKey = await this.#requireKey(cloud.provider);
    let sandbox = await this.#read(client, apiKey, cloud.remoteId);
    const asleep = sandbox.state !== "running" && sandbox.state !== "unknown";
    if (asleep && options.wake === false) {
      await this.#updateCloudState(cloud.provider, cloud.remoteId, sandbox.state);
      const name = CLOUD_PROVIDER_PLANS[cloud.provider].displayName;
      if (sandbox.state === "error")
        throw new Error(`${name} reports an error for ${config.label}. Open it to try again.`);
      if (sandbox.state === "creating") throw new Error(`${config.label} is still starting. Open it in a moment.`);
      if (sandbox.state === "deleting") throw new Error(`${name} is deleting ${config.label}.`);
      throw new Error(`${config.label} is asleep. Open it to continue.`);
    }
    if (asleep) sandbox = await this.#wake(client, apiKey, cloud.remoteId, sandbox);

    let next: RemoteMachineConfig = { ...config, cloud: { ...cloud, state: sandbox.state } };
    const needsAccess = asleep || options.renew === true || !this.#accessIsValid(config) || hasMoved(config, sandbox);
    if (needsAccess) {
      const access = await this.#issueAccess(client, apiKey, cloud.remoteId, config.host, cloud.accessId);
      next = {
        ...next,
        direct: directTarget(cloud.provider, access),
        cloud: {
          ...cloud,
          state: sandbox.state,
          ...(access.expiresAt ? { sshCertExpiresAt: access.expiresAt } : {}),
          ...(access.accessId ? { accessId: access.accessId } : {}),
        },
      };
    }
    if (options.wake !== false) await this.#trustGateway(config.host, cloud.provider);
    this.#readyAt.set(config.machineId, this.#now());
    return needsAccess || sandbox.state !== cloud.state ? next : undefined;
  }

  /**
   * Runs before every SSH link, including automatic reconnects. A dropped link never wakes a sandbox by itself:
   * one that went to sleep stays asleep, and unbilled, until the person opens it.
   */
  async refreshSshBeforeReconnect(machineId: string): Promise<void> {
    const config = this.options.switcher.listConfigs().find((item) => item.machineId === machineId);
    if (!config) return;
    const updated = await this.ensureSshReady(config, { wake: false });
    if (updated) {
      await this.options.switcher.updateCloudConfig(updated);
    }
  }

  async pauseSandbox(input: CloudSandboxActionInput): Promise<{ sandbox: CloudSandboxInfo; view: MachineView }> {
    const apiKey = await this.#requireKey(input.provider);
    const client = this.options.providers[input.provider];
    if (!client.pauseSandbox) {
      throw new Error(`${CLOUD_PROVIDER_PLANS[input.provider].displayName} uses Stop instead of Pause.`);
    }
    const sandbox = await client.pauseSandbox(apiKey, input.remoteId);
    const view = await this.#updateCloudState(input.provider, input.remoteId, sandbox.state);
    return { sandbox, view };
  }

  async stopSandbox(input: CloudSandboxActionInput): Promise<{ sandbox: CloudSandboxInfo; view: MachineView }> {
    const plan = CLOUD_PROVIDER_PLANS[input.provider];
    const client = this.options.providers[input.provider];
    if (!client.stopSandbox) throw new Error(`${plan.displayName} uses Pause instead of Stop.`);
    const approved = await this.options.confirm({
      title: `Stop ${input.label || input.remoteId} on ${plan.displayName}?`,
      message: "Running processes stop. Your persistent disk is kept so you can resume later.",
      detail: `${plan.displayName} ${plan.kind}: ${input.remoteId}`,
      confirmLabel: `Stop ${plan.kind}`,
      tone: "caution",
    });
    if (!approved) throw new Error("Stop was cancelled.");
    const apiKey = await this.#requireKey(input.provider);
    const sandbox = await client.stopSandbox(apiKey, input.remoteId);
    const view = await this.#updateCloudState(input.provider, input.remoteId, sandbox.state);
    return { sandbox, view };
  }

  async deleteSandbox(input: CloudSandboxActionInput): Promise<MachineView> {
    const plan = CLOUD_PROVIDER_PLANS[input.provider];
    const apiKey = await this.#requireKey(input.provider);
    const client = this.options.providers[input.provider];
    if (plan.kind === "server") {
      const found = await client.getSandbox(apiKey, input.remoteId).catch((error: unknown) => {
        if (error instanceof CloudProviderError && error.status === 404) return undefined;
        throw error;
      });
      if (found?.keep) {
        throw new Error(
          `ZLI did not make this server, so it does not delete it. Use the ${plan.displayName} dashboard.`,
        );
      }
    }
    const approved = await this.options.confirm({
      title: `Delete ${input.label || input.remoteId} on ${plan.displayName}?`,
      message: "This permanently deletes the machine and its disk. This cannot be undone.",
      detail: `${plan.displayName} ${plan.kind}: ${input.remoteId}`,
      confirmLabel: `Delete ${plan.kind}`,
      tone: "danger",
    });
    if (!approved) throw new Error("Delete was cancelled.");
    const existing = this.#configOf(input.provider, input.remoteId);
    await client.deleteSandbox(apiKey, input.remoteId, existing?.cloud?.accessId).catch((error: unknown) => {
      // Already deleted at the provider: only ZLI's own entry is left to remove.
      if (!(error instanceof CloudProviderError && error.status === 404)) throw error;
    });
    this.#tunnels.close(cloudHostAlias(input.provider, input.remoteId));
    if (existing && existing.machineId !== this.options.switcher.activeId()) {
      return this.options.switcher.remove(existing.machineId);
    }
    return this.options.switcher.view();
  }

  /** The sandbox now, with a plain reason when the provider no longer has it. */
  async #read(client: CloudProviderClient, apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    try {
      return await client.getSandbox(apiKey, remoteId);
    } catch (error) {
      if (error instanceof CloudProviderError && error.status === 404) {
        throw new Error(
          `${CLOUD_PROVIDER_PLANS[client.provider].displayName} no longer has this ${CLOUD_PROVIDER_PLANS[client.provider].kind}. Remove it from ZLI.`,
        );
      }
      throw error;
    }
  }

  /** Waits out whatever the sandbox is in the middle of, resuming it once it is asleep. */
  async #wake(
    client: CloudProviderClient,
    apiKey: string,
    remoteId: string,
    known?: CloudSandboxInfo,
  ): Promise<CloudSandboxInfo> {
    let sandbox = known ?? (await this.#read(client, apiKey, remoteId));
    const deadline = Date.now() + WAKE_TIMEOUT_MS;
    let failures = 0;
    if (sandbox.state === "error" && client.provider === "boat") {
      const approved = await this.options.confirm({
        title: `Restart ${sandbox.name}?`,
        message:
          "Boat.dev lost this sandbox's machine. ZLI can start it again from its last snapshot. Work written after that snapshot is lost.",
        detail: `Boat.dev sandbox: ${remoteId}`,
        confirmLabel: "Restart sandbox",
      });
      if (!approved) throw new Error("Opening was cancelled.");
      sandbox = await client.resumeSandbox(apiKey, remoteId, sandbox.state);
    }
    for (;;) {
      if (sandbox.state === "running" || sandbox.state === "unknown") return sandbox;
      if (sandbox.state === "error" || sandbox.state === "deleting") {
        const name = CLOUD_PROVIDER_PLANS[client.provider].displayName;
        throw new Error(
          sandbox.state === "error"
            ? `${name} reports an error for ${sandbox.name}. Check it in the ${name} dashboard.`
            : `${name} is deleting ${sandbox.name}.`,
        );
      }
      if (Date.now() > deadline) throw new Error(`${sandbox.name} is still starting. Try again in a moment.`);
      if (sandbox.state !== "creating") {
        try {
          const resumed = await client.resumeSandbox(apiKey, remoteId, sandbox.state);
          if (resumed.state === "running") return resumed;
        } catch (error) {
          if (!isSettling(error)) throw error;
        }
      }
      await this.#pause();
      try {
        sandbox = await this.#read(client, apiKey, remoteId);
        failures = 0;
      } catch (error) {
        failures += 1;
        if (!(error instanceof CloudProviderError && error.retryable) || failures >= READ_FAILURES) throw error;
      }
    }
  }

  /** Asks for SSH access and stores its certificate, token, and host key in ZLI's ssh folder. */
  async #issueAccess(
    client: CloudProviderClient,
    apiKey: string,
    remoteId: string,
    host: SshHostAlias,
    accessId: string | undefined,
  ): Promise<CloudSshAccess> {
    if (!client.issueSshAccess) {
      throw new Error(`${CLOUD_PROVIDER_PLANS[client.provider].displayName} does not offer SSH access.`);
    }
    const publicKey = await this.options.zliSsh.publicKey();
    let access: CloudSshAccess | undefined;
    for (let attempt = 0; !access; attempt++) {
      try {
        access = await client.issueSshAccess(apiKey, remoteId, publicKey, accessId);
      } catch (error) {
        if (attempt >= 10 || !isSettling(error)) throw error;
        await this.#pause();
      }
    }
    if (access.certificate) await this.options.zliSsh.writeCertificate(host, access.certificate);
    if (access.usernameIsSecret) await this.options.zliSsh.writeLoginName(host, access.username);
    if (access.knownHostsLine) {
      await this.options.zliSsh.addKnownHostsLine(this.options.zliKnownHostsPath, access.knownHostsLine, {
        replace: access.hostKeyReplaces,
      });
    }
    if (!access.tunnel) return access;
    const at = { hostName: "127.0.0.1", port: await this.#tunnels.open(host, access.tunnel) };
    await this.#untilSshAnswers(host, async () => this.options.hostKeys?.pin(host, at));
    return { ...access, host: at.hostName, port: at.port };
  }

  /** Repeats a look at the machine's SSH server while it starts. */
  async #untilSshAnswers<T>(host: SshHostAlias, look: () => Promise<T>): Promise<T> {
    const deadline = Date.now() + SSH_START_TIMEOUT_MS;
    for (let attempt = 1; ; attempt++) {
      try {
        return await look();
      } catch (error) {
        const refused = this.#tunnels.problem(host);
        // A rejected key or an unpaid account does not pass by waiting.
        const final = refused !== undefined && /\(HTTP 40[123]\)/u.test(refused);
        if (final || attempt >= SSH_START_TRIES || Date.now() > deadline)
          throw refused ? new Error(redactCloudSecrets(refused)) : error;
        await this.#pause();
      }
    }
  }

  /** Asks the service for up to an hour more. False when this service offers no way to ask. */
  async keepAwake(machineId: string): Promise<boolean> {
    const at = await this.#client(machineId);
    if (!at?.client.keepAwake) return false;
    await at.client.keepAwake(at.apiKey, at.remoteId);
    return true;
  }

  async letSleep(machineId: string): Promise<void> {
    const at = await this.#client(machineId);
    await at?.client.letSleep?.(at.apiKey, at.remoteId);
  }

  async setWebsites(machineId: string, domains: readonly string[] | undefined): Promise<void> {
    const at = await this.#client(machineId);
    if (!at?.client.setWebsites) throw new Error("This service cannot limit websites.");
    await at.client.setWebsites(at.apiKey, at.remoteId, domains);
  }

  async #client(machineId: string) {
    const cloud = this.options.switcher.listConfigs().find((item) => item.machineId === machineId)?.cloud;
    if (!cloud) return undefined;
    return {
      client: this.options.providers[cloud.provider],
      apiKey: await this.#requireKey(cloud.provider),
      remoteId: cloud.remoteId,
    };
  }

  /** Closes the local port of a machine the person removed. */
  forget(host: string): void {
    this.#tunnels.close(host);
  }

  #accessIsValid(config: RemoteMachineConfig): boolean {
    const cloud = config.cloud;
    if (!cloud || !config.direct) return false;
    const kind = CLOUD_PROVIDER_PLANS[cloud.provider].sshAccess;
    if (kind === "certificate" && !this.options.zliSsh.hasCertificate(config.host)) return false;
    if (kind === "token" && !this.options.zliSsh.loginName(config.host)) return false;
    // The provider keeps ZLI's own key, so that access does not run out.
    if (kind === "tunnel" && !this.#tunnels.isOpen(config.host)) return false;
    if (!cloud.sshCertExpiresAt) return kind === "key" || kind === "tunnel";
    return Date.parse(cloud.sshCertExpiresAt) - this.#now() > this.#certRefreshSkewMs;
  }

  /** For a provider that does not state its SSH host key, shows the key's fingerprint once and pins it. */
  async #trustGateway(host: SshHostAlias, provider: CloudProviderId): Promise<void> {
    const hostKeys = this.options.hostKeys;
    const { sshAccess, kind } = CLOUD_PROVIDER_PLANS[provider];
    if (!hostKeys || sshAccess === "certificate" || sshAccess === "tunnel" || (await hostKeys.isKnown(host))) return;
    const scan =
      kind === "server" ? await this.#untilSshAnswers(host, () => hostKeys.scan(host)) : await hostKeys.scan(host);
    const key = scan.keys[0];
    if (!key) return;
    const name = CLOUD_PROVIDER_PLANS[provider].displayName;
    const approved = await this.options.confirm({
      title: `Trust ${name}'s SSH server?`,
      message: `ZLI has not connected to ${scan.hostName} before, and ${name}'s API does not state its key. ZLI remembers this key and refuses to connect if it ever changes.`,
      detail: `${scan.hostName}:${scan.port}\n${key.type} ${key.fingerprint}`,
      confirmLabel: "Trust and connect",
    });
    if (!approved) throw new Error("Connecting was cancelled.");
    await hostKeys.trust({ host, fingerprint: key.fingerprint });
  }

  #pause(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, this.options.wakePollMs ?? WAKE_POLL_MS));
  }

  async #attachAndConnect(
    apiKey: string,
    sandbox: CloudSandboxInfo,
    customLabel: string | undefined,
    setupApproved = true,
  ): Promise<CloudOpenResult> {
    const client = this.options.providers[sandbox.provider];
    const alias = cloudHostAlias(sandbox.provider, sandbox.remoteId);
    const access = await this.#issueAccess(
      client,
      apiKey,
      sandbox.remoteId,
      alias,
      this.#configOf(sandbox.provider, sandbox.remoteId)?.cloud?.accessId,
    );
    const base = machineConfig(sandbox, customLabel);
    const config: RemoteMachineConfig = {
      ...base,
      direct: directTarget(sandbox.provider, access),
      cloud: {
        ...base.cloud,
        ...(access.expiresAt ? { sshCertExpiresAt: access.expiresAt } : {}),
        ...(access.accessId ? { accessId: access.accessId } : {}),
      },
    };
    const { switcher } = this.options;
    // The machine being shown keeps its object, so the window does not lose the view it has.
    if (switcher.activeId() === config.machineId) await switcher.updateCloudConfig(config);
    else await switcher.upsertCloudMachine(config);
    if (setupApproved) switcher.approveSetup(config.machineId);

    try {
      await this.#trustGateway(alias, sandbox.provider);
      this.#readyAt.set(config.machineId, this.#now());
      const view = await switcher.connect(config.machineId);
      const summary = view.machines.find((entry) => entry.machineId === config.machineId);
      return {
        sandbox,
        view,
        connected: summary?.link === "connected",
        ...(access.callerWarning ? { note: access.callerWarning } : {}),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(redactCloudSecrets([message, access.callerWarning].filter(Boolean).join(" ")));
    }
  }

  async #updateCloudState(
    provider: CloudProviderId,
    remoteId: string,
    state: CloudSandboxInfo["state"],
  ): Promise<MachineView> {
    const existing = this.#configOf(provider, remoteId);
    if (!existing?.cloud) return this.options.switcher.view();
    this.#readyAt.delete(existing.machineId);
    if (state === "paused" || state === "stopped") {
      this.options.switcher.disconnect(existing.machineId);
    }
    return this.options.switcher.updateCloudConfig({
      ...existing,
      cloud: { ...existing.cloud, state },
    });
  }

  #configOf(provider: CloudProviderId, remoteId: string): RemoteMachineConfig | undefined {
    return this.options.switcher
      .listConfigs()
      .find((item) => item.cloud?.provider === provider && item.cloud.remoteId === remoteId);
  }

  async #requireKey(provider: CloudProviderId): Promise<string> {
    const key = await this.options.secrets.getKey(provider);
    if (!key) {
      throw new Error(`Add your ${CLOUD_PROVIDER_PLANS[provider].displayName} API key first.`);
    }
    return key;
  }
}

/** A sandbox as ZLI saves it, before it has SSH access. */
function machineConfig(
  sandbox: CloudSandboxInfo,
  label: string | undefined,
): RemoteMachineConfig & { cloud: CloudMachineMeta } {
  const alias = cloudHostAlias(sandbox.provider, sandbox.remoteId);
  return {
    machineId: remoteMachineId(alias),
    host: alias,
    label: (label?.trim() || sandbox.name).slice(0, 60),
    launcher: DEFAULT_REMOTE_LAUNCHER,
    cloud: {
      provider: sandbox.provider,
      remoteId: sandbox.remoteId,
      state: sandbox.state,
      ...(sandbox.templateId ? { templateId: sandbox.templateId } : {}),
      ...(sandbox.specs ? { specs: sandbox.specs } : {}),
      ...(sandbox.autoPauseMinutes ? { autoPauseMinutes: sandbox.autoPauseMinutes } : {}),
    },
  };
}

/** Whether a failed create may still have made a machine: the answer was lost, or the machine is only slow. */
function mayHaveMade(error: unknown): boolean {
  if (!(error instanceof CloudProviderError)) return false;
  return (
    error.code === "network_error" ||
    error.code === "invalid_response" ||
    error.code === "sandbox_error" ||
    isSettling(error) ||
    (error.status ?? 0) >= 500
  );
}

/** What opening a sandbox does on it, said once before the first time. */
function setupSummary(provider: CloudProviderId): string {
  return `${CLOUD_PROVIDER_PLANS[provider].accessNote}, installs ZLI in ~/.zli, and starts it. If the ${CLOUD_PROVIDER_PLANS[provider].kind} has no Node.js 24, it also downloads Node.js from nodejs.org into ~/.zli/node.`;
}

function setupDetail(): string {
  return [
    "~/.zli/host (ZLI's host file and terminal add-on)",
    "~/.zli/bin/zli-remote",
    `~/.zli/node/node-v${SANDBOX_NODE.version}-linux-* (only when needed, checked against its SHA-256)`,
  ].join("\n");
}

/** Where SSH connects. A sign-in name that is a token is replaced by the provider's name in the saved config. */
function directTarget(provider: CloudProviderId, access: CloudSshAccess): SshDirectTarget {
  return SshDirectTarget.parse({
    user: access.usernameIsSecret ? provider : access.username,
    hostName: access.host,
    port: access.port,
  });
}

/** True when the provider now runs the sandbox at another address than the saved one, as after a resume elsewhere. */
function hasMoved({ direct }: RemoteMachineConfig, { sshHost, sshPort }: CloudSandboxInfo): boolean {
  return Boolean(
    direct && sshHost && (direct.hostName !== sshHost || (sshPort !== undefined && direct.port !== sshPort)),
  );
}

export function cloudHostAlias(provider: CloudProviderId, remoteId: string): SshHostAlias {
  const safe = remoteId.replace(/[^A-Za-z0-9._-]/gu, "-").replace(/^-+/u, "") || "box";
  return SshHostAlias.parse(`${provider}-${safe}`.slice(0, 128));
}
