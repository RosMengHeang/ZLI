import type { CloudMachineState, CloudProviderUsage, CloudSandboxInfo } from "@zli-v2/contracts";

import {
  CLOUD_REQUEST_TIMEOUT_MS,
  type CloudProviderClient,
  CloudProviderError,
  type CloudSshAccess,
  type FetchLike,
  withSubdomains,
} from "./CloudProvider.js";
import { redactCloudSecrets } from "./redact.js";

export const DEFAULT_DAYTONA_API_URL = "https://app.daytona.io/api";
const DEFAULT_SSH_HOST = "ssh.app.daytona.io";
const SSH_ACCESS_MINUTES = 60;
/** With the default interval, three minutes: an archived sandbox is restored from object storage first. */
const MAX_READY_POLLS = 90;

export type DaytonaProviderOptions = {
  apiUrl?: string;
  fetch?: FetchLike;
  pollIntervalMs?: number;
  now?: () => number;
};

type DaytonaSandboxRaw = {
  id?: string;
  name?: string;
  state?: string;
  snapshot?: string;
  cpu?: number;
  memory?: number;
  disk?: number;
  autoStopInterval?: number;
  createdAt?: string;
  errorReason?: string;
};

/**
 * HTTP client for Daytona's documented API (https://www.daytona.io/docs). SSH goes through Daytona's gateway,
 * which takes a short-lived access token as the user name instead of a key.
 */
export class DaytonaProvider implements CloudProviderClient {
  readonly provider = "daytona" as const;
  readonly apiUrl: string;
  readonly #fetch: FetchLike;
  readonly #pollIntervalMs: number;
  readonly #now: () => number;

  constructor(options: DaytonaProviderOptions = {}) {
    this.apiUrl = (options.apiUrl || DEFAULT_DAYTONA_API_URL).replace(/\/+$/u, "");
    this.#fetch = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.#pollIntervalMs = options.pollIntervalMs ?? 2_000;
    this.#now = options.now ?? (() => Date.now());
  }

  validateKeyFormat(apiKey: string): void {
    if (!apiKey.trim().startsWith("dtn_")) {
      throw new CloudProviderError(
        "daytona",
        "unauthorized",
        "Daytona API keys start with dtn_. Create one in the Daytona dashboard under Keys.",
      );
    }
  }

  async getUsage(apiKey: string): Promise<CloudProviderUsage> {
    return { machines: (await this.listSandboxes(apiKey)).length };
  }

  async listSandboxes(apiKey: string): Promise<CloudSandboxInfo[]> {
    const found: CloudSandboxInfo[] = [];
    let cursor: string | undefined;
    do {
      const data = await this.#request<{ items?: DaytonaSandboxRaw[]; nextCursor?: string | null }>(
        apiKey,
        "GET",
        `/sandbox${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
      );
      for (const item of data.items ?? []) {
        const mapped = item.state === "destroyed" ? undefined : mapSandbox(item);
        if (mapped) found.push(mapped);
      }
      const next = data.nextCursor || undefined;
      cursor = next === cursor ? undefined : next;
    } while (cursor);
    return found;
  }

  async getSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    return readSandbox(await this.#request(apiKey, "GET", sandboxPath(remoteId)));
  }

  async createSandbox(apiKey: string, input: { name?: string; templateId?: string }): Promise<CloudSandboxInfo> {
    const created = await this.#request<DaytonaSandboxRaw>(apiKey, "POST", "/sandbox", {
      ...(input.name ? { name: input.name } : {}),
      ...(input.templateId ? { snapshot: input.templateId } : {}),
    });
    return this.#waitUntilStarted(apiKey, readSandbox(created));
  }

  async resumeSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    const started = await this.#request<DaytonaSandboxRaw>(apiKey, "POST", `${sandboxPath(remoteId)}/start`);
    return this.#waitUntilStarted(apiKey, readSandbox(started));
  }

  async stopSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    await this.#request(apiKey, "POST", `${sandboxPath(remoteId)}/stop`);
    return { ...(await this.getSandbox(apiKey, remoteId)), state: "stopped" };
  }

  async deleteSandbox(apiKey: string, remoteId: string): Promise<void> {
    await this.#request(apiKey, "DELETE", sandboxPath(remoteId));
  }

  /** Daytona has no longer lease: this starts its idle timer again. */
  async keepAwake(apiKey: string, remoteId: string): Promise<void> {
    await this.#request(apiKey, "POST", `${sandboxPath(remoteId)}/last-activity`);
  }

  async setWebsites(apiKey: string, remoteId: string, domains: readonly string[] | undefined): Promise<void> {
    await this.#request(apiKey, "POST", `${sandboxPath(remoteId)}/network-settings`, {
      domainAllowList: withSubdomains(domains ?? []).join(","),
    });
  }

  async issueSshAccess(apiKey: string, remoteId: string): Promise<CloudSshAccess> {
    const data = await this.#request<{ token?: string; expiresAt?: string; sshCommand?: string }>(
      apiKey,
      "POST",
      `${sandboxPath(remoteId)}/ssh-access?expiresInMinutes=${SSH_ACCESS_MINUTES}`,
    );
    if (!data.token) {
      throw new CloudProviderError("daytona", "ssh_unavailable", "Daytona did not return an SSH access token.");
    }
    const expiry = Date.parse(data.expiresAt ?? "");
    return {
      ...gatewayOf(data.sshCommand),
      username: data.token,
      usernameIsSecret: true,
      expiresAt: new Date(Number.isFinite(expiry) ? expiry : this.#now() + SSH_ACCESS_MINUTES * 60_000).toISOString(),
    };
  }

  async #waitUntilStarted(apiKey: string, initial: CloudSandboxInfo): Promise<CloudSandboxInfo> {
    let current = initial;
    for (let attempt = 0; attempt < MAX_READY_POLLS; attempt++) {
      if (current.state === "running") return current;
      if (current.state === "error") {
        throw new CloudProviderError("daytona", "sandbox_error", "Daytona could not start this sandbox.");
      }
      await new Promise((resolve) => setTimeout(resolve, this.#pollIntervalMs));
      current = await this.getSandbox(apiKey, current.remoteId);
    }
    throw new CloudProviderError(
      "daytona",
      "sandbox_starting",
      "Daytona is still starting this sandbox. Try again in a moment.",
      undefined,
      true,
    );
  }

  async #request<T>(apiKey: string, method: string, path: string, body?: unknown): Promise<T> {
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await this.#fetch(`${this.apiUrl}${path}`, {
        method,
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${apiKey}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        signal: AbortSignal.timeout(CLOUD_REQUEST_TIMEOUT_MS),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      throw new CloudProviderError(
        "daytona",
        "network_error",
        redactCloudSecrets(
          `Could not reach Daytona (${error instanceof Error ? error.message : String(error)}). Check your internet connection.`,
        ),
        undefined,
        true,
      );
    }
    const parsed = safeJson(await response.text());
    if (response.ok) return (parsed ?? {}) as T;
    const raw = (parsed as { message?: unknown } | undefined)?.message;
    const message = (Array.isArray(raw) ? raw : [raw]).filter((part) => typeof part === "string").join(" ");
    throw errorFor(response.status, redactCloudSecrets(message));
  }
}

function sandboxPath(remoteId: string): string {
  return `/sandbox/${encodeURIComponent(remoteId)}`;
}

function errorFor(status: number, message: string): CloudProviderError {
  if (status === 401) {
    return new CloudProviderError(
      "daytona",
      "unauthorized",
      "Daytona rejected the API key. Create a new one in the Daytona dashboard under Keys.",
      status,
    );
  }
  const settling = status === 409 || /state change in progress/iu.test(message);
  return new CloudProviderError(
    "daytona",
    settling ? "state_change_in_progress" : `http_${status}`,
    message || `Daytona returned HTTP ${status}.`,
    status,
    settling || status === 429 || status >= 500,
  );
}

function readSandbox(raw: DaytonaSandboxRaw): CloudSandboxInfo {
  const mapped = mapSandbox(raw);
  if (!mapped) {
    throw new CloudProviderError("daytona", "invalid_response", "Daytona returned an unreadable sandbox.");
  }
  return mapped;
}

function mapSandbox(raw: DaytonaSandboxRaw): CloudSandboxInfo | undefined {
  if (!raw.id) return undefined;
  return {
    provider: "daytona",
    remoteId: raw.id,
    name: raw.name?.trim() || raw.id,
    state: normalizeState(raw.state),
    ...(raw.snapshot ? { templateId: raw.snapshot.slice(0, 128) } : {}),
    specs: {
      ...(positiveInt(raw.cpu) ? { vcpus: raw.cpu } : {}),
      ...(positiveInt(raw.memory) ? { memGiB: raw.memory } : {}),
      ...(positiveInt(raw.disk) ? { diskGiB: raw.disk } : {}),
    },
    ...(positiveInt(raw.autoStopInterval) ? { autoPauseMinutes: raw.autoStopInterval } : {}),
    ...(raw.createdAt ? { createdAt: raw.createdAt } : {}),
  };
}

function normalizeState(value: string | undefined): CloudMachineState {
  switch (value) {
    case "started":
      return "running";
    case "paused":
    case "pausing":
      return "paused";
    case "stopped":
    case "stopping":
    case "archived":
    case "archiving":
      return "stopped";
    case "creating":
    case "restoring":
    case "starting":
    case "resuming":
    case "pending_build":
    case "building_snapshot":
    case "pulling_snapshot":
    case "resizing":
    case "snapshotting":
    case "forking":
      return "creating";
    case "destroying":
    case "destroyed":
      return "deleting";
    case "error":
    case "build_failed":
      return "error";
    default:
      return "unknown";
  }
}

/** Reads the gateway from Daytona's own command, such as `ssh -p 2222 <token>@ssh.app.daytona.io`. */
function gatewayOf(command: string | undefined): { host: string; port: number } {
  const host = /@([A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)(?:\s|$)/u.exec(command ?? "")?.[1];
  const port = Number(/\s-p\s*([0-9]{1,5})\b/u.exec(command ?? "")?.[1] ?? 22);
  return { host: host ?? DEFAULT_SSH_HOST, port: port >= 1 && port <= 65_535 ? port : 22 };
}

function safeJson(text: string): unknown {
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

function positiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}
