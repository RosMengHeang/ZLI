import type { CloudSandboxInfo } from "@zli-v2/contracts";

import {
  ApiProvider,
  type ApiProviderOptions,
  answered,
  createdOf,
  keyName,
  machineName,
  pathOf,
  specsOf,
} from "./ApiProvider.js";
import type { CloudSshAccess } from "./CloudProvider.js";

type Instance = {
  id?: string;
  name?: string | null;
  status?: string;
  created?: unknown;
  resources?: { cpu?: number; memory?: number; disk?: number } | null;
};

const IDLE_SECONDS = 1_800;
/** It answers a create only once the instance runs. */
const CREATE_TIMEOUT_MS = 5 * 60_000;

/** Agent37 (https://www.agent37.com/docs). SSH runs over a WebSocket on the instance's own address. */
export class Agent37Provider extends ApiProvider {
  constructor(options: ApiProviderOptions = {}) {
    super("agent37", "https://api.agent37.com/v1", options);
  }

  async listSandboxes(apiKey: string): Promise<CloudSandboxInfo[]> {
    const { data } = await this.call<{ data?: Instance[] }>(apiKey, "GET", "/instances");
    return (data ?? []).filter((item) => item.id).map((item) => this.#read(item));
  }

  async getSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    return this.#read(await this.call(apiKey, "GET", pathOf("instances", remoteId)));
  }

  async createSandbox(apiKey: string, input: { name?: string; templateId?: string }): Promise<CloudSandboxInfo> {
    const body = {
      name: machineName(input.name),
      ...(input.templateId ? { template: input.templateId } : {}),
      resources: { cpu: 2, memory: 4 },
      auto_sleep: true,
      idle_timeout_seconds: IDLE_SECONDS,
    };
    return this.#read(await this.call(apiKey, "POST", "/instances", { body, timeoutMs: CREATE_TIMEOUT_MS }));
  }

  async resumeSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    await this.call(apiKey, "POST", pathOf("instances", remoteId, "start"));
    return this.getSandbox(apiKey, remoteId);
  }

  async pauseSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    await this.call(apiKey, "POST", pathOf("instances", remoteId, "sleep"));
    return { ...(await this.getSandbox(apiKey, remoteId)), state: "paused" };
  }

  async deleteSandbox(apiKey: string, remoteId: string): Promise<void> {
    await this.call(apiKey, "DELETE", pathOf("instances", remoteId));
  }

  /** An instance has the account's keys from its first start, while a key added later takes about two minutes. */
  async prepareAccess(apiKey: string, publicKey: string): Promise<void> {
    const body = { name: keyName(publicKey), public_key: publicKey };
    await this.call(apiKey, "POST", "/ssh-keys", { body }).catch((error: unknown) => {
      if (!answered(error, 409)) throw error;
    });
  }

  async issueSshAccess(apiKey: string, remoteId: string, publicKey: string): Promise<CloudSshAccess> {
    await this.prepareAccess(apiKey, publicKey);
    const url = `wss://${encodeURIComponent(remoteId)}-22022.agent37.app`;
    return {
      host: "127.0.0.1",
      port: 22,
      username: "root",
      tunnel: { url, headers: { "X-Agent37-Key": apiKey }, via: "websocket" },
    };
  }

  #read(item: Instance): CloudSandboxInfo {
    if (!item.id) throw this.unreadable();
    const { cpu, memory, disk } = item.resources ?? {};
    return {
      provider: "agent37",
      remoteId: item.id,
      name: item.name?.trim() || item.id,
      state: stateOf(item.status),
      ...specsOf({ vcpus: cpu, memMiB: (memory ?? 0) * 1024, diskMiB: (disk ?? 0) * 1024 }),
      ...createdOf(item.created),
    };
  }
}

function stateOf(status: string | undefined): CloudSandboxInfo["state"] {
  switch (status) {
    case "running":
      return "running";
    case "sleeping":
    case "asleep":
      return "paused";
    case "stopped":
      return "stopped";
    case "creating":
    case "provisioning":
    case "pending":
    case "starting":
    case "waking":
    case "stopping":
    case "restarting":
    case "updating":
      return "creating";
    case "deleting":
    case "deleted":
      return "deleting";
    case "error":
    case "failed":
      return "error";
    default:
      return "unknown";
  }
}
