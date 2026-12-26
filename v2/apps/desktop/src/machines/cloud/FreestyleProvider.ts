import type { CloudMachineState, CloudProviderUsage, CloudSandboxInfo } from "@zli-v2/contracts";

import {
  AWAKE_SECONDS,
  type CloudProviderClient,
  CloudProviderError,
  type CloudSshAccess,
  type FetchLike,
} from "./CloudProvider.js";
import { jsonRequest, positiveNumber } from "./jsonRequest.js";

const DEFAULT_FREESTYLE_API_URL = "https://api.freestyle.sh";
const SSH_GATEWAY = "beta-ssh.freestyle.sh";
const PAGE_SIZE = 100;
const IDLE_PAUSE_SECONDS = 30 * 60;
const ACCESS_MS = 60 * 60_000;

type FreestyleVm = {
  id?: string;
  displayName?: string | null;
  slug?: string | null;
  state?: string;
  createdAt?: string;
  idleTimeoutSeconds?: number | null;
  /** Memory and storage are in MiB. */
  resources?: { cpu?: number; memory?: number; storage?: number };
};

/**
 * Freestyle's API (https://api.freestyle.sh/openapi.json). Its SSH gateway takes `<vm>:<token>` as the user name.
 * The token belongs to an identity that is granted this one sandbox, so it never carries the account's API key.
 */
export class FreestyleProvider implements CloudProviderClient {
  readonly provider = "freestyle" as const;
  readonly apiUrl: string;
  readonly #fetch: FetchLike;
  readonly #now: () => number;

  constructor(options: { apiUrl?: string; fetch?: FetchLike; now?: () => number } = {}) {
    this.apiUrl = (options.apiUrl || DEFAULT_FREESTYLE_API_URL).replace(/\/+$/u, "");
    this.#fetch = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.#now = options.now ?? (() => Date.now());
  }

  validateKeyFormat(apiKey: string): void {
    if (/\s/u.test(apiKey.trim())) {
      throw new CloudProviderError("freestyle", "unauthorized", "A Freestyle API key has no spaces in it.");
    }
  }

  async getUsage(apiKey: string): Promise<CloudProviderUsage> {
    const data = await this.#request<{ totalCount?: number }>(apiKey, "GET", "/v5/vms?limit=1");
    return { machines: data.totalCount ?? 0 };
  }

  async listSandboxes(apiKey: string): Promise<CloudSandboxInfo[]> {
    const found: CloudSandboxInfo[] = [];
    for (let offset = 0; ; ) {
      const data = await this.#request<{ vms?: FreestyleVm[]; totalCount?: number }>(
        apiKey,
        "GET",
        `/v5/vms?limit=${PAGE_SIZE}&offset=${offset}`,
      );
      const page = data.vms ?? [];
      found.push(...page.flatMap((vm) => (vm.id ? [mapVm(vm.id, vm)] : [])));
      offset += page.length;
      if (page.length === 0 || offset >= (data.totalCount ?? 0)) return found;
    }
  }

  async getSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    return readVm(await this.#request(apiKey, "GET", vmPath(remoteId)));
  }

  async createSandbox(apiKey: string, input: { name?: string; templateId?: string }): Promise<CloudSandboxInfo> {
    return readVm(
      await this.#request(apiKey, "POST", "/v5/vms", {
        // Freestyle blocks all traffic unless told otherwise, and agents need the internet.
        firewall: { rules: [{ action: "allow", source: {}, destination: { public: true } }] },
        idleTimeoutSeconds: IDLE_PAUSE_SECONDS,
        ...(input.name ? { displayName: input.name } : {}),
        ...(input.templateId ? { snapshotId: input.templateId } : {}),
      }),
    );
  }

  async resumeSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    return readVm(await this.#request(apiKey, "POST", `${vmPath(remoteId)}/start`));
  }

  async pauseSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    const paused = readVm(await this.#request(apiKey, "POST", `${vmPath(remoteId)}/pause`));
    return { ...paused, state: "paused" };
  }

  async deleteSandbox(apiKey: string, remoteId: string, accessId?: string): Promise<void> {
    await this.#request(apiKey, "DELETE", vmPath(remoteId));
    // Only ZLI used this identity, and with the sandbox gone it can reach nothing.
    if (accessId) await this.#request(apiKey, "DELETE", identityPath(accessId)).catch(() => undefined);
  }

  async keepAwake(apiKey: string, remoteId: string): Promise<void> {
    await this.#request(apiKey, "PATCH", vmPath(remoteId), { idleTimeoutSeconds: AWAKE_SECONDS });
  }

  async letSleep(apiKey: string, remoteId: string): Promise<void> {
    await this.#request(apiKey, "PATCH", vmPath(remoteId), { idleTimeoutSeconds: IDLE_PAUSE_SECONDS });
  }

  async issueSshAccess(
    apiKey: string,
    remoteId: string,
    _publicKey: string,
    accessId?: string,
  ): Promise<CloudSshAccess> {
    const expiresAt = new Date(this.#now() + ACCESS_MS).toISOString();
    const mint = (identity: string) =>
      this.#request<{ token?: string }>(apiKey, "POST", `${identityPath(identity)}/tokens`, { expiresAt });
    let identity = accessId;
    let created: { token?: string } | undefined;
    if (identity) {
      created = await mint(identity).catch((error: unknown) => {
        if (error instanceof CloudProviderError && error.status === 404) return undefined;
        throw error;
      });
    }
    if (!identity || !created) {
      identity = (await this.#request<{ id?: string }>(apiKey, "POST", "/v5/identities", {})).id;
      if (!identity) throw unreadable("identity");
      await this.#request(apiKey, "POST", `${identityPath(identity)}/permissions/vm`, { vmId: remoteId });
      created = await mint(identity);
    }
    if (!created.token) throw unreadable("access token");
    return {
      host: SSH_GATEWAY,
      port: 22,
      username: `${remoteId}:${created.token}`,
      usernameIsSecret: true,
      expiresAt,
      accessId: identity,
    };
  }

  #request<T>(apiKey: string, method: string, path: string, body?: unknown): Promise<T> {
    return jsonRequest<T>({
      fetch: this.#fetch,
      provider: "freestyle",
      apiKey,
      method,
      url: `${this.apiUrl}${path}`,
      ...(body !== undefined ? { body } : {}),
    });
  }
}

function vmPath(remoteId: string): string {
  return `/v5/vms/${encodeURIComponent(remoteId)}`;
}

function identityPath(id: string): string {
  return `/v5/identities/${encodeURIComponent(id)}`;
}

function unreadable(what: string): CloudProviderError {
  return new CloudProviderError("freestyle", "invalid_response", `Freestyle returned an unreadable ${what}.`);
}

function readVm(raw: FreestyleVm): CloudSandboxInfo {
  if (!raw.id) throw unreadable("sandbox");
  return mapVm(raw.id, raw);
}

function mapVm(id: string, raw: FreestyleVm): CloudSandboxInfo {
  const { cpu, memory, storage } = raw.resources ?? {};
  return {
    provider: "freestyle",
    remoteId: id,
    name: raw.displayName?.trim() || raw.slug?.trim() || id,
    state: normalizeState(raw.state),
    specs: {
      ...(positiveNumber(cpu) ? { vcpus: cpu } : {}),
      ...(positiveNumber(memory) ? { memGiB: Math.round((memory / 1024) * 100) / 100 } : {}),
      ...(positiveNumber(storage) ? { diskGiB: Math.round(storage / 1024) || 1 } : {}),
    },
    ...(positiveNumber(raw.idleTimeoutSeconds) && raw.idleTimeoutSeconds >= 60
      ? { autoPauseMinutes: Math.round(raw.idleTimeoutSeconds / 60) }
      : {}),
    ...(raw.createdAt ? { createdAt: raw.createdAt } : {}),
  };
}

function normalizeState(value: string | undefined): CloudMachineState {
  switch (value) {
    case "running":
    case "paused":
    case "stopped":
      return value;
    case "starting":
    case "pausing":
      return "creating";
    default:
      return "unknown";
  }
}
