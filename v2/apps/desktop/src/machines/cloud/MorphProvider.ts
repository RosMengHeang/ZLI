import type { CloudProviderUsage, CloudSandboxInfo } from "@zli-v2/contracts";

import {
  type CloudProviderClient,
  CloudProviderError,
  type CloudSshAccess,
  type CreateSandboxInput,
  type FetchLike,
} from "./CloudProvider.js";
import { jsonRequest, positiveNumber } from "./jsonRequest.js";

const DEFAULT_MORPH_API_URL = "https://cloud.morph.so/api";
const SSH_GATEWAY = "ssh.cloud.morph.so";
/** Morph's own default image and enough room for ZLI, an agent, and a project. */
const NEW_INSTANCE = { image: "morphvm-minimal", vcpus: 2, memory: 4_096, disk_size: 16_384 };

type MorphInstance = {
  id?: string;
  created?: number;
  status?: string;
  paused?: boolean;
  metadata?: Record<string, string> | null;
  spec?: { vcpus?: number; memory?: number; disk_size?: number };
};

/** Morph Cloud's API (https://cloud.morph.so/docs). Its SSH gateway takes the instance ID as the user name. */
export class MorphProvider implements CloudProviderClient {
  readonly provider = "morph" as const;
  readonly apiUrl: string;
  readonly #fetch: FetchLike;

  constructor(options: { apiUrl?: string; fetch?: FetchLike } = {}) {
    this.apiUrl = (options.apiUrl || DEFAULT_MORPH_API_URL).replace(/\/+$/u, "");
    this.#fetch = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
  }

  validateKeyFormat(apiKey: string): void {
    if (/\s/u.test(apiKey.trim())) {
      throw new CloudProviderError("morph", "unauthorized", "A Morph Cloud API key has no spaces in it.");
    }
  }

  async getUsage(apiKey: string): Promise<CloudProviderUsage> {
    return { machines: (await this.listSandboxes(apiKey)).length };
  }

  async listSandboxes(apiKey: string): Promise<CloudSandboxInfo[]> {
    const data = await this.#request<{ data?: MorphInstance[] }>(apiKey, "GET", "/instance");
    return (data.data ?? []).flatMap((item) => (item.id ? [mapInstance(item.id, item)] : []));
  }

  async getSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    return readInstance(await this.#request(apiKey, "GET", instancePath(remoteId)));
  }

  async createSandbox(apiKey: string, input: CreateSandboxInput): Promise<CloudSandboxInfo> {
    const { image, ...size } = NEW_INSTANCE;
    const from = input.copyId
      ? `/snapshot/${encodeURIComponent(input.copyId)}`
      : `/image/${encodeURIComponent(input.templateId ?? image)}`;
    return readInstance(
      await this.#request(apiKey, "POST", `${from}/boot`, {
        ...size,
        ...(input.name ? { metadata: { name: input.name } } : {}),
      }),
    );
  }

  async resumeSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    return readInstance(await this.#request(apiKey, "POST", `${instancePath(remoteId)}/resume`));
  }

  async pauseSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    const paused = readInstance(await this.#request(apiKey, "POST", `${instancePath(remoteId)}/pause`));
    return { ...paused, state: "paused" };
  }

  async deleteSandbox(apiKey: string, remoteId: string): Promise<void> {
    await this.#request(apiKey, "DELETE", instancePath(remoteId));
  }

  async saveCopy(apiKey: string, remoteId: string, name: string): Promise<string> {
    const body = { metadata: { name }, sync: true };
    const saved = await this.#request<{ id?: string }>(apiKey, "POST", `${instancePath(remoteId)}/snapshot`, body);
    if (!saved.id) {
      throw new CloudProviderError("morph", "invalid_response", "Morph Cloud did not say which snapshot it saved.");
    }
    return saved.id;
  }

  async deleteCopy(apiKey: string, copyId: string): Promise<void> {
    await this.#request(apiKey, "DELETE", `/snapshot/${encodeURIComponent(copyId)}`);
  }

  async issueSshAccess(apiKey: string, remoteId: string, publicKey: string): Promise<CloudSshAccess> {
    try {
      await this.#request(apiKey, "POST", "/user/ssh-keys", { name: keyName(publicKey), public_key: publicKey });
    } catch (error) {
      if (!(error instanceof CloudProviderError && error.code === "duplicate_ssh_key")) throw error;
    }
    return { host: SSH_GATEWAY, port: 22, username: remoteId };
  }

  #request<T>(apiKey: string, method: string, path: string, body?: unknown): Promise<T> {
    return jsonRequest<T>({
      fetch: this.#fetch,
      provider: "morph",
      apiKey,
      method,
      url: `${this.apiUrl}${path}`,
      ...(body !== undefined ? { body } : {}),
    });
  }
}

function instancePath(remoteId: string): string {
  return `/instance/${encodeURIComponent(remoteId)}`;
}

/** Morph wants each key named differently, so the name carries the end of the key, which is public. */
function keyName(publicKey: string): string {
  const [, body = "", comment = "zli"] = publicKey.split(" ");
  return `ZLI ${comment} ${body.replace(/[^A-Za-z0-9]/gu, "").slice(-8)}`.slice(0, 80);
}

function readInstance(raw: MorphInstance): CloudSandboxInfo {
  if (!raw.id) throw new CloudProviderError("morph", "invalid_response", "Morph Cloud returned an unreadable sandbox.");
  return mapInstance(raw.id, raw);
}

function mapInstance(id: string, raw: MorphInstance): CloudSandboxInfo {
  const { vcpus, memory, disk_size: disk } = raw.spec ?? {};
  return {
    provider: "morph",
    remoteId: id,
    name: raw.metadata?.name?.trim() || id,
    state: stateOf(raw),
    specs: {
      ...(positiveNumber(vcpus) ? { vcpus } : {}),
      ...(positiveNumber(memory) ? { memGiB: roundGiB(memory) } : {}),
      ...(positiveNumber(disk) ? { diskGiB: roundGiB(disk) } : {}),
    },
    ...(positiveNumber(raw.created) ? { createdAt: new Date(raw.created * 1000).toISOString() } : {}),
  };
}

function stateOf(raw: MorphInstance): CloudSandboxInfo["state"] {
  switch (raw.status) {
    case "ready":
      return raw.paused ? "paused" : "running";
    case "paused":
      return "paused";
    case "pending":
    case "saving":
      return "creating";
    case "error":
      return "error";
    default:
      return "unknown";
  }
}

function roundGiB(mebibytes: number): number {
  return Math.round((mebibytes / 1024) * 10) / 10 || 0.1;
}
