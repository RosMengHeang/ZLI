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

export type CloudMachineManagerOptions = {
  secrets: CloudSecretStore;
  providers: Readonly<Record<CloudProviderId, CloudProviderClient>>;
  switcher: MachineSwitcher;
  zliSsh: ZliSsh;
  zliKnownHostsPath: string;
  confirm(request: ApprovalRequest): Promise<boolean>;
};

/**
 * Coordinates cloud sandbox providers (InstaBox and Boat.dev) with ZLI's MachineSwitcher and ZliSsh.
 * Enforces explicit user consent before provisioning or deleting cloud machines, never stores or returns
 * plaintext API keys, and writes temporary SSH certificates only into ZLI's own data folder.
 */
export class CloudMachineManager {
  constructor(private readonly options: CloudMachineManagerOptions) {}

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

  async createAndOpen(
    input: CloudCreateInput,
  ): Promise<{ sandbox: CloudSandboxInfo; view: MachineView; note?: string }> {
    if (!input.consentConfirmed) {
      throw new Error("Confirm provisioning consent before creating a cloud machine.");
    }
    const plan = CLOUD_PROVIDER_PLANS[input.provider];
    const approved = await this.options.confirm({
      title: `Create a ${plan.displayName} cloud machine?`,
      message: `${plan.priceSummary}. ${plan.specsSummary}. ${plan.autoPauseSummary} ${plan.billingNote}`,
      detail: [
        `Provider: ${plan.displayName} (${this.options.providers[input.provider].apiUrl})`,
        ...(input.name ? [`Name: ${input.name}`] : []),
        ...(input.templateId ? [`Template: ${input.templateId}`] : []),
        `Limits: ${plan.limitsSummary}`,
      ].join("\n"),
      confirmLabel: "Create cloud machine",
    });
    if (!approved) {
      throw new Error("Cloud machine creation was cancelled.");
    }
    const apiKey = await this.#requireKey(input.provider);
    const sandbox = await this.options.providers[input.provider].createSandbox(apiKey, {
      ...(input.name ? { name: input.name } : {}),
      ...(input.templateId ? { templateId: input.templateId } : {}),
    });
    return this.#attachAndConnect(apiKey, sandbox, input.name);
  }

  async resumeAndOpen(
    input: CloudSandboxActionInput,
  ): Promise<{ sandbox: CloudSandboxInfo; view: MachineView; note?: string }> {
    const apiKey = await this.#requireKey(input.provider);
    const client = this.options.providers[input.provider];
    const list = await client.listSandboxes(apiKey);
    const existing = list.find((item) => item.remoteId === input.remoteId);
    let sandbox = existing;
    if (!sandbox || sandbox.state === "paused" || sandbox.state === "stopped") {
      sandbox = await client.resumeSandbox(apiKey, input.remoteId, sandbox?.state);
    }
    return this.#attachAndConnect(apiKey, sandbox, input.label);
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
    customLabel?: string,
  ): Promise<{ sandbox: CloudSandboxInfo; view: MachineView; note?: string }> {
    const client = this.options.providers[sandbox.provider];
    const alias = cloudHostAlias(sandbox.provider, sandbox.remoteId);
    const cloud: CloudMachineMeta = {
      provider: sandbox.provider,
      remoteId: sandbox.remoteId,
      state: sandbox.state,
      ...(sandbox.templateId ? { templateId: sandbox.templateId } : {}),
      ...(sandbox.specs ? { specs: sandbox.specs } : {}),
      ...(sandbox.autoPauseMinutes ? { autoPauseMinutes: sandbox.autoPauseMinutes } : {}),
    };

    if (client.issueSshAccess) {
      const publicKey = await this.options.zliSsh.publicKey();
      const access = await client.issueSshAccess(apiKey, sandbox.remoteId, publicKey);
      if (access.certificate) {
        await this.options.zliSsh.writeCertificate(access.certificate);
      }
      if (access.knownHostsLine) {
        await this.options.zliSsh.addKnownHostsLine(this.options.zliKnownHostsPath, access.knownHostsLine);
      }
      const direct = SshDirectTarget.parse({
        user: access.username,
        hostName: access.host,
        port: access.port,
      });
      const config: RemoteMachineConfig = {
        machineId: remoteMachineId(alias),
        host: alias,
        label: (customLabel?.trim() || sandbox.name).slice(0, 60),
        launcher: DEFAULT_REMOTE_LAUNCHER,
        direct,
        cloud,
      };
      const view = await this.options.switcher.upsertCloudMachine(config);
      return { sandbox, view };
    }

    // Providers without programmatic SSH certificate issuance (such as Boat.dev) still register when an SSH endpoint
    // is available, or return an honest note explaining how to finish SSH authorization with their CLI/dashboard.
    if (sandbox.sshHost && sandbox.sshUser) {
      const parsedTarget = SshDirectTarget.safeParse({
        user: sandbox.sshUser,
        hostName: sandbox.sshHost,
        port: sandbox.sshPort ?? 22,
      });
      if (parsedTarget.success) {
        const config: RemoteMachineConfig = {
          machineId: remoteMachineId(alias),
          host: alias,
          label: (customLabel?.trim() || sandbox.name).slice(0, 60),
          launcher: DEFAULT_REMOTE_LAUNCHER,
          direct: parsedTarget.data,
          cloud,
        };
        const view = await this.options.switcher.upsertCloudMachine(config);
        return {
          sandbox,
          view,
          note: "Authorize your SSH key in Boat.dev (or run boat ssh once) before connecting from ZLI.",
        };
      }
    }

    return {
      sandbox,
      view: this.options.switcher.view(),
      note: `Sandbox ${sandbox.remoteId} is ${sandbox.state}. Run boat ssh ${sandbox.remoteId} or configure SSH access in the Boat dashboard to add it as an SSH machine.`,
    };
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
    return this.options.switcher.upsertCloudMachine({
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
