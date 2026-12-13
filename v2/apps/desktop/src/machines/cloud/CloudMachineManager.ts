import {
  CLOUD_PROVIDER_PLANS,
  type CloudCreateInput,
  type CloudMachineMeta,
  type CloudProviderId,
  type CloudProviderStatus,
  type CloudSandboxActionInput,
  type CloudSandboxInfo,
  DEFAULT_REMOTE_LAUNCHER,
  type MachineView,
  type RemoteMachineConfig,
  SshDirectTarget,
  SshHostAlias,
  remoteMachineId,
} from "@zli-v2/contracts";

import type { ApprovalRequest, MachineSwitcher } from "../MachineSwitcher.js";
import type { ZliSsh } from "../zliSsh.js";
import type { CloudProviderClient } from "./CloudProvider.js";
import type { CloudSecretStore } from "./CloudSecretStore.js";
import { redactCloudSecrets } from "./redact.js";

const DEFAULT_CERT_REFRESH_SKEW_MS = 120_000;

export type CloudMachineManagerOptions = {
  secrets: CloudSecretStore;
  providers: Readonly<Record<CloudProviderId, CloudProviderClient>>;
  switcher: MachineSwitcher;
  zliSsh: ZliSsh;
  zliKnownHostsPath: string;
  confirm(request: ApprovalRequest): Promise<boolean>;
  now?: () => number;
  certRefreshSkewMs?: number;
};

export type CloudOpenResult = {
  sandbox: CloudSandboxInfo;
  view: MachineView;
  connected?: boolean;
  note?: string;
};

/**
 * Coordinates cloud sandbox providers (InstaBox and Boat.dev) with ZLI's MachineSwitcher and ZliSsh.
 * Enforces explicit user consent before provisioning, deleting, or authorizing SSH keys on existing cloud
 * machines; never stores or returns plaintext API keys; writes per-machine SSH certificates only into ZLI's
 * own data folder; and refreshes expiring short-lived certificates automatically before reconnect.
 */
export class CloudMachineManager {
  readonly #now: () => number;
  readonly #certRefreshSkewMs: number;

  constructor(private readonly options: CloudMachineManagerOptions) {
    this.#now = options.now ?? (() => Date.now());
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

  async createAndOpen(input: CloudCreateInput): Promise<CloudOpenResult> {
    if (!input.consentConfirmed) {
      throw new Error("Confirm provisioning consent before creating a cloud machine.");
    }
    const plan = CLOUD_PROVIDER_PLANS[input.provider];
    const sshSummary =
      input.provider === "boat"
        ? "ZLI will authorize its own ed25519 SSH public key on the new sandbox and connect as user."
        : "ZLI will request a short-lived SSH certificate for its own key and connect.";
    const approved = await this.options.confirm({
      title: `Create a ${plan.displayName} cloud machine?`,
      message: `${plan.priceSummary}. ${plan.specsSummary}. ${plan.autoPauseSummary} ${plan.billingNote} ${sshSummary}`,
      detail: [
        `Provider: ${plan.displayName} (${this.options.providers[input.provider].apiUrl})`,
        ...(input.name ? [`Name: ${input.name}`] : []),
        ...(input.templateId ? [`Template: ${input.templateId}`] : []),
        `Limits: ${plan.limitsSummary}`,
      ].join("\n"),
      confirmLabel: "Create and connect",
    });
    if (!approved) {
      throw new Error("Cloud machine creation was cancelled.");
    }
    const apiKey = await this.#requireKey(input.provider);
    const sandbox = await this.options.providers[input.provider].createSandbox(apiKey, {
      ...(input.name ? { name: input.name } : {}),
      ...(input.templateId ? { templateId: input.templateId } : {}),
    });
    return this.#attachAndConnect(apiKey, sandbox, input.name, { keyAuthorized: true });
  }

  async resumeAndOpen(input: CloudSandboxActionInput): Promise<CloudOpenResult> {
    const apiKey = await this.#requireKey(input.provider);
    const client = this.options.providers[input.provider];
    const list = await client.listSandboxes(apiKey);
    const existing = list.find((item) => item.remoteId === input.remoteId);
    let sandbox = existing;
    if (!sandbox || sandbox.state === "paused" || sandbox.state === "stopped") {
      sandbox = await client.resumeSandbox(apiKey, input.remoteId, sandbox?.state);
    }
    return this.#attachAndConnect(apiKey, sandbox, input.label, { keyAuthorized: false });
  }

  /**
   * Ensures a cloud machine's SSH credentials are valid before connecting or reconnecting.
   * For InstaBox, automatically refreshes the per-machine short-lived SSH certificate when missing, expired,
   * near expiry, or when the sandbox is paused/stopped. Returns an updated config only when refreshed.
   */
  async ensureSshReady(config: RemoteMachineConfig): Promise<RemoteMachineConfig | undefined> {
    if (config.cloud?.provider !== "instabox") return undefined;
    const client = this.options.providers.instabox;
    if (!client.issueSshAccess) return undefined;

    const missingCert = !this.options.zliSsh.hasCertificate(config.host);
    const expiresMs = config.cloud.sshCertExpiresAt ? Date.parse(config.cloud.sshCertExpiresAt) : Number.NaN;
    const expiring = !Number.isFinite(expiresMs) || expiresMs - this.#now() <= this.#certRefreshSkewMs;
    const needsResume = config.cloud.state === "paused" || config.cloud.state === "stopped";
    if (!missingCert && !expiring && !needsResume) return undefined;

    const apiKey = await this.#requireKey("instabox");
    if (needsResume) {
      await client.resumeSandbox(apiKey, config.cloud.remoteId, config.cloud.state);
    }
    const publicKey = await this.options.zliSsh.publicKey();
    const access = await client.issueSshAccess(apiKey, config.cloud.remoteId, publicKey);
    if (access.certificate) {
      await this.options.zliSsh.writeCertificate(config.host, access.certificate);
    }
    if (access.knownHostsLine) {
      await this.options.zliSsh.addKnownHostsLine(this.options.zliKnownHostsPath, access.knownHostsLine);
    }
    const direct = SshDirectTarget.parse({
      user: access.username,
      hostName: access.host,
      port: access.port,
    });
    return {
      ...config,
      direct,
      cloud: {
        ...config.cloud,
        state: "running",
        ...(access.expiresAt ? { sshCertExpiresAt: access.expiresAt } : {}),
      },
    };
  }

  /** Runs inside RemoteMachine.#openTransport so automatic background reconnects also refresh expired certs. */
  async refreshSshBeforeReconnect(machineId: string): Promise<void> {
    const config = this.options.switcher.listConfigs().find((item) => item.machineId === machineId);
    if (!config) return;
    const updated = await this.ensureSshReady(config);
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
    const approved = await this.options.confirm({
      title: `Stop ${input.label || input.remoteId} on ${plan.displayName}?`,
      message: "Running processes stop. Your persistent disk is kept so you can resume later.",
      detail: `${plan.displayName} sandbox: ${input.remoteId}`,
      confirmLabel: "Stop cloud machine",
    });
    if (!approved) throw new Error("Stop was cancelled.");
    const apiKey = await this.#requireKey(input.provider);
    const sandbox = await this.options.providers[input.provider].stopSandbox(apiKey, input.remoteId);
    const view = await this.#updateCloudState(input.provider, input.remoteId, sandbox.state);
    return { sandbox, view };
  }

  async deleteSandbox(input: CloudSandboxActionInput): Promise<MachineView> {
    const plan = CLOUD_PROVIDER_PLANS[input.provider];
    const approved = await this.options.confirm({
      title: `Delete ${input.label || input.remoteId} on ${plan.displayName}?`,
      message: "This permanently deletes the cloud machine and its disk. This cannot be undone.",
      detail: `${plan.displayName} sandbox: ${input.remoteId}`,
      confirmLabel: "Delete cloud machine",
    });
    if (!approved) throw new Error("Delete was cancelled.");
    const apiKey = await this.#requireKey(input.provider);
    await this.options.providers[input.provider].deleteSandbox(apiKey, input.remoteId);
    const existing = this.options.switcher
      .listConfigs()
      .find((item) => item.cloud?.provider === input.provider && item.cloud.remoteId === input.remoteId);
    if (existing && existing.machineId !== this.options.switcher.activeId()) {
      return this.options.switcher.remove(existing.machineId);
    }
    return this.options.switcher.view();
  }

  async #attachAndConnect(
    apiKey: string,
    sandbox: CloudSandboxInfo,
    customLabel: string | undefined,
    options: { keyAuthorized: boolean },
  ): Promise<CloudOpenResult> {
    const client = this.options.providers[sandbox.provider];
    const alias = cloudHostAlias(sandbox.provider, sandbox.remoteId);
    const label = (customLabel?.trim() || sandbox.name).slice(0, 60);

    if (!client.issueSshAccess) {
      return {
        sandbox,
        view: this.options.switcher.view(),
        connected: false,
        note: `Sandbox ${sandbox.remoteId} is ${sandbox.state}, but ${CLOUD_PROVIDER_PLANS[sandbox.provider].displayName} SSH setup is unavailable.`,
      };
    }

    const publicKey = await this.options.zliSsh.publicKey();
    // Authorizing ZLI's public key on an existing Boat sandbox modifies its authorized_keys, so ask explicitly.
    if (sandbox.provider === "boat" && !options.keyAuthorized) {
      const approved = await this.options.confirm({
        title: `Authorize ZLI's SSH key on ${label}?`,
        message:
          "ZLI will add its own ed25519 public key to this existing Boat.dev sandbox so it can sign in as user over SSH. Your ~/.ssh folder is not touched.",
        detail: `POST ${client.apiUrl}/sandboxes/${sandbox.remoteId}/sshkey\nPublic key: ${publicKey}`,
        confirmLabel: "Authorize key and connect",
      });
      if (!approved) {
        throw new Error("SSH key authorization was cancelled.");
      }
    }

    const access = await client.issueSshAccess(apiKey, sandbox.remoteId, publicKey);
    if (access.certificate) {
      await this.options.zliSsh.writeCertificate(alias, access.certificate);
    }
    if (access.knownHostsLine) {
      await this.options.zliSsh.addKnownHostsLine(this.options.zliKnownHostsPath, access.knownHostsLine);
    }
    const direct = SshDirectTarget.parse({
      user: access.username,
      hostName: access.host,
      port: access.port,
    });
    const cloud: CloudMachineMeta = {
      provider: sandbox.provider,
      remoteId: sandbox.remoteId,
      state: sandbox.state,
      ...(sandbox.templateId ? { templateId: sandbox.templateId } : {}),
      ...(sandbox.specs ? { specs: sandbox.specs } : {}),
      ...(sandbox.autoPauseMinutes ? { autoPauseMinutes: sandbox.autoPauseMinutes } : {}),
      ...(access.expiresAt ? { sshCertExpiresAt: access.expiresAt } : {}),
    };
    const config: RemoteMachineConfig = {
      machineId: remoteMachineId(alias),
      host: alias,
      label,
      launcher: DEFAULT_REMOTE_LAUNCHER,
      direct,
      cloud,
    };

    await this.options.switcher.upsertCloudMachine(config);
    this.options.switcher.approveConnect(config.machineId);

    try {
      const view = await this.options.switcher.connect(config.machineId);
      const summary = view.machines.find((entry) => entry.machineId === config.machineId);
      return {
        sandbox,
        view,
        connected: summary?.link === "connected",
        ...(access.callerWarning ? { note: access.callerWarning } : {}),
      };
    } catch (error) {
      const view = this.options.switcher.view();
      const summary = view.machines.find((entry) => entry.machineId === config.machineId);
      // Let guided dialogs handle missing host-key trust (if a provider omitted hostKey) or auth prompts.
      if (summary?.problem?.code === "host-unknown" || summary?.problem?.code === "auth-failed") {
        return {
          sandbox,
          view,
          connected: false,
          ...(access.callerWarning ? { note: access.callerWarning } : {}),
        };
      }
      throw new Error(redactCloudSecrets(error instanceof Error ? error.message : String(error)));
    }
  }

  async #updateCloudState(
    provider: CloudProviderId,
    remoteId: string,
    state: CloudSandboxInfo["state"],
  ): Promise<MachineView> {
    const existing = this.options.switcher
      .listConfigs()
      .find((item) => item.cloud?.provider === provider && item.cloud.remoteId === remoteId);
    if (!existing?.cloud) return this.options.switcher.view();
    if (state === "paused" || state === "stopped") {
      this.options.switcher.disconnect(existing.machineId);
    }
    return this.options.switcher.updateCloudConfig({
      ...existing,
      cloud: { ...existing.cloud, state },
    });
  }

  async #requireKey(provider: CloudProviderId): Promise<string> {
    const key = await this.options.secrets.getKey(provider);
    if (!key) {
      throw new Error(`Add your ${CLOUD_PROVIDER_PLANS[provider].displayName} API key first.`);
    }
    return key;
  }
}

export function cloudHostAlias(provider: CloudProviderId, remoteId: string): SshHostAlias {
  const safe = remoteId.replace(/[^A-Za-z0-9._-]/gu, "-").replace(/^-+/u, "") || "box";
  return SshHostAlias.parse(`${provider}-${safe}`.slice(0, 128));
}
