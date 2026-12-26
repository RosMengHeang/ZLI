import { randomUUID } from "node:crypto";

import type { CloudMachineState, CloudProviderUsage, CloudSandboxInfo } from "@zli-v2/contracts";

import { formatKnownHostsKeyLine } from "../zliSsh.js";
import {
  AWAKE_SECONDS,
  CLOUD_REQUEST_TIMEOUT_MS,
  type CloudProviderClient,
  CloudProviderError,
  type CloudSshAccess,
  type FetchLike,
  withSubdomains,
} from "./CloudProvider.js";
import { redactCloudSecrets } from "./redact.js";

export const DEFAULT_BOAT_API_URL = "https://boat.dev/api/v1";
/** With the default interval, three minutes: a restored snapshot can take a while to boot. */
const MAX_READY_POLLS = 90;

export type BoatProviderOptions = {
  apiUrl?: string;
  fetch?: FetchLike;
  idempotencyKey?: () => string;
  pollIntervalMs?: number;
};

type BoatErrorBody = {
  code?: string;
  message?: string;
  error?: {
    code?: string;
    message?: string;
    details?: Record<string, unknown>;
  };
};

type BoatSandboxRaw = {
  id?: string;
  name?: string;
  state?: string;
  status?: string;
  type?: string;
  vcpus?: number;
  memoryGb?: number;
  diskGb?: number;
  sshEndpoint?: string;
  sshHost?: string;
  sshPort?: number;
  sshUser?: string;
  createdAt?: string;
};

/**
 * Documented HTTP client for Boat.dev (https://docs.boat.dev/api/v1).
 * Uses Bearer token auth (boat_... or legacy box_...), Idempotency-Key on create, and explicit lifecycle routes.
 */
export class BoatProvider implements CloudProviderClient {
  readonly provider = "boat" as const;
  readonly apiUrl: string;
  readonly #fetch: FetchLike;
  readonly #idempotencyKey: () => string;
  readonly #pollIntervalMs: number;

  constructor(options: BoatProviderOptions = {}) {
    this.apiUrl = (options.apiUrl || DEFAULT_BOAT_API_URL).replace(/\/+$/u, "");
    this.#fetch = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.#idempotencyKey = options.idempotencyKey ?? (() => randomUUID());
    this.#pollIntervalMs = options.pollIntervalMs ?? 2_000;
  }

  validateKeyFormat(apiKey: string): void {
    const trimmed = apiKey.trim();
    if (!trimmed.startsWith("boat_") && !trimmed.startsWith("box_")) {
      throw new CloudProviderError(
        "boat",
        "unauthorized",
        "Boat.dev API keys start with boat_ (or legacy box_). Create one in the Boat dashboard or with boat api-key create.",
      );
    }
  }

  async getUsage(apiKey: string): Promise<CloudProviderUsage> {
    const [limits, sandboxes] = await Promise.all([
      this.#request<{ plan?: string; concurrentSandboxes?: number; maxConcurrent?: number }>(apiKey, "GET", "/limits"),
      this.listSandboxes(apiKey),
    ]);
    const limit = positiveInt(limits.concurrentSandboxes ?? limits.maxConcurrent);
    return {
      machines: sandboxes.length,
      ...(limit ? { limit } : {}),
      ...(typeof limits.plan === "string" && limits.plan ? { planName: limits.plan } : {}),
    };
  }

  async listSandboxes(apiKey: string): Promise<CloudSandboxInfo[]> {
    const found: CloudSandboxInfo[] = [];
    let cursor: string | undefined;
    do {
      const data = await this.#request<{
        sandboxes?: BoatSandboxRaw[];
        pageInfo?: { nextCursor?: string | null; hasMore?: boolean };
      }>(apiKey, "GET", `/sandboxes${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
      for (const item of Array.isArray(data.sandboxes) ? data.sandboxes : []) {
        const mapped = mapBoatSandbox(item);
        if (mapped) found.push(mapped);
      }
      const next = data.pageInfo?.hasMore === false ? undefined : data.pageInfo?.nextCursor || undefined;
      cursor = next === cursor ? undefined : next;
    } while (cursor);
    return found;
  }

  async getSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    const data = await this.#request<{ sandbox?: BoatSandboxRaw }>(
      apiKey,
      "GET",
      `/sandboxes/${encodeURIComponent(remoteId)}`,
    );
    const mapped = data.sandbox ? mapBoatSandbox(data.sandbox) : undefined;
    if (!mapped) throw new CloudProviderError("boat", "invalid_response", "Boat.dev returned an unreadable sandbox.");
    return mapped;
  }

  async createSandbox(apiKey: string, input: { name?: string }): Promise<CloudSandboxInfo> {
    const body: Record<string, unknown> = {
      ttlSeconds: 3600,
      ...(input.name ? { name: input.name } : {}),
    };
    const created = await this.#request<{ sandbox?: BoatSandboxRaw }>(apiKey, "POST", "/sandboxes", {
      body,
      idempotent: true,
    });
    const id = created.sandbox?.id;
    if (!id) throw new CloudProviderError("boat", "invalid_response", "Boat.dev did not return a sandbox ID.");
    return this.#waitUntilReady(apiKey, id, created.sandbox);
  }

  async resumeSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    const id = encodeURIComponent(remoteId);
    const resumed = await this.#request<{ sandbox?: BoatSandboxRaw }>(apiKey, "POST", `/sandboxes/${id}/resume`, {
      idempotent: true,
    });
    return this.#waitUntilReady(apiKey, remoteId, resumed.sandbox);
  }

  async stopSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    const id = encodeURIComponent(remoteId);
    const stopped = await this.#request<{ sandbox?: BoatSandboxRaw }>(apiKey, "POST", `/sandboxes/${id}/stop`);
    const mapped = stopped.sandbox ? mapBoatSandbox(stopped.sandbox) : undefined;
    return mapped ?? { provider: "boat", remoteId, name: remoteId, state: "stopped" };
  }

  async deleteSandbox(apiKey: string, remoteId: string): Promise<void> {
    const id = encodeURIComponent(remoteId);
    await this.#request(apiKey, "DELETE", `/sandboxes/${id}`, { headers: { "X-Ascii-Confirm-Delete": remoteId } });
  }

  async keepAwake(apiKey: string, remoteId: string): Promise<void> {
    const body = { ttlSeconds: AWAKE_SECONDS, extendOnly: true };
    await this.#request(apiKey, "PATCH", `/sandboxes/${encodeURIComponent(remoteId)}`, { body });
  }

  async setWebsites(apiKey: string, remoteId: string, domains: readonly string[] | undefined): Promise<void> {
    const body = domains ? { mode: "allow", allow: withSubdomains(domains) } : { mode: "open" };
    await this.#request(apiKey, "PUT", `/sandboxes/${encodeURIComponent(remoteId)}/network`, { body });
  }

  /**
   * Authorizes an OpenSSH public key on a running Boat sandbox via POST /sandboxes/{sandboxId}/sshkey.
   * Returns the direct SSH host/port (preferring sshEndpoint when set, otherwise machineIp:22) and a
   * validated known_hosts line when Boat returns the sandbox's public hostKey.
   */
  async issueSshAccess(apiKey: string, remoteId: string, publicKey: string): Promise<CloudSshAccess> {
    const id = encodeURIComponent(remoteId);
    const data = await this.#request<{
      success?: boolean;
      machineIp?: string | null;
      sshUser?: string;
      sshEndpoint?: string | null;
      hostKey?: string;
      caller?: { address?: string | null; listed?: boolean };
    }>(apiKey, "POST", `/sandboxes/${id}/sshkey?include=caller`, {
      body: { key: publicKey.trim() },
    });
    const parsedEndpoint = parseEndpoint(data.sshEndpoint ?? undefined);
    const host = parsedEndpoint?.host ?? (typeof data.machineIp === "string" ? data.machineIp.trim() : "");
    const port = parsedEndpoint?.port ?? 22;
    const username = (data.sshUser?.trim() || parsedEndpoint?.user || "user").trim();
    if (!host) {
      throw new CloudProviderError(
        "boat",
        "ssh_unavailable",
        "Boat.dev did not return a machineIp or sshEndpoint for this sandbox.",
      );
    }
    let knownHostsLine: string | undefined;
    if (typeof data.hostKey === "string" && data.hostKey.trim()) {
      try {
        knownHostsLine = formatKnownHostsKeyLine(host, port, data.hostKey);
      } catch {
        throw new CloudProviderError(
          "boat",
          "invalid_host_key",
          "Boat.dev returned a malformed SSH host key; refusing to trust it.",
        );
      }
    }
    const callerWarning =
      data.caller && data.caller.listed === false && data.caller.address
        ? `Boat.dev noted that your API IP (${data.caller.address}) is not in this sandbox's inbound allowlist. If SSH times out, add your IP in Boat.dev network settings.`
        : undefined;
    return {
      host,
      port,
      username,
      ...(knownHostsLine ? { knownHostsLine } : {}),
      ...(callerWarning ? { callerWarning } : {}),
    };
  }

  async #waitUntilReady(apiKey: string, remoteId: string, initial?: BoatSandboxRaw): Promise<CloudSandboxInfo> {
    let current = initial ? mapBoatSandbox(initial) : undefined;
    for (let attempt = 0; attempt < MAX_READY_POLLS; attempt++) {
      if (current && current.state === "running") return current;
      if (current && current.state === "error") {
        throw new CloudProviderError("boat", "sandbox_error", "Boat.dev sandbox entered an error state.");
      }
      if (this.#pollIntervalMs > 0) await delay(this.#pollIntervalMs);
      current = await this.getSandbox(apiKey, remoteId);
    }
    if (current?.state === "running") return current;
    throw new CloudProviderError(
      "boat",
      "sandbox_starting",
      "Boat.dev sandbox is still starting. Refresh in a moment.",
      undefined,
      true,
    );
  }

  async #request<T>(
    apiKey: string,
    method: string,
    path: string,
    options: { body?: unknown; idempotent?: boolean; headers?: Record<string, string> } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: `Bearer ${apiKey}`,
      ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(options.idempotent ? { "Idempotency-Key": this.#idempotencyKey() } : {}),
      ...options.headers,
    };
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await this.#fetch(`${this.apiUrl}${path}`, {
        method,
        headers,
        signal: AbortSignal.timeout(CLOUD_REQUEST_TIMEOUT_MS),
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      });
    } catch (error) {
      throw new CloudProviderError(
        "boat",
        "network_error",
        redactCloudSecrets(
          `Could not reach Boat.dev (${error instanceof Error ? error.message : String(error)}). Check your internet connection.`,
        ),
        undefined,
        true,
      );
    }
    const raw = await response.text();
    const parsed = safeJson(raw);
    if (!response.ok) {
      const envelope = (parsed && typeof parsed === "object" ? parsed : {}) as BoatErrorBody;
      const code = envelope.error?.code ?? envelope.code ?? `http_${response.status}`;
      const message = friendlyBoatError(
        code,
        response.status,
        envelope.error?.message ?? envelope.message,
        envelope.error?.details,
      );
      throw new CloudProviderError(
        "boat",
        code,
        redactCloudSecrets(message),
        response.status,
        response.status === 503 || response.status === 429,
      );
    }
    return (parsed ?? {}) as T;
  }
}

function mapBoatSandbox(raw: BoatSandboxRaw): CloudSandboxInfo | undefined {
  if (!raw.id) return undefined;
  const parsedEndpoint = parseEndpoint(raw.sshEndpoint);
  return {
    provider: "boat",
    remoteId: raw.id,
    name: raw.name?.trim() || raw.id,
    state: normalizeBoatState(raw.state ?? raw.status),
    ...(raw.type ? { templateId: raw.type } : {}),
    specs: {
      ...(positiveInt(raw.vcpus) ? { vcpus: positiveInt(raw.vcpus) } : {}),
      ...(typeof raw.memoryGb === "number" && raw.memoryGb > 0 ? { memGiB: raw.memoryGb } : {}),
      ...(positiveInt(raw.diskGb) ? { diskGiB: positiveInt(raw.diskGb) } : {}),
    },
    autoPauseMinutes: 60,
    ...((raw.sshHost ?? parsedEndpoint?.host) ? { sshHost: raw.sshHost ?? parsedEndpoint?.host } : {}),
    ...((positiveInt(raw.sshPort) ?? parsedEndpoint?.port)
      ? { sshPort: positiveInt(raw.sshPort) ?? parsedEndpoint?.port }
      : {}),
    ...((raw.sshUser ?? parsedEndpoint?.user) ? { sshUser: raw.sshUser ?? parsedEndpoint?.user } : {}),
    ...(raw.createdAt ? { createdAt: raw.createdAt } : {}),
  };
}

function parseEndpoint(endpoint: string | undefined): { user?: string; host: string; port?: number } | undefined {
  if (!endpoint) return undefined;
  const trimmed = endpoint.trim();
  const match = /^(?:([^@\s]+)@)?([^:\s]+)(?::([0-9]{1,5}))?$/u.exec(trimmed);
  if (!match?.[2]) return undefined;
  const port = match[3] ? Number(match[3]) : undefined;
  return {
    ...(match[1] ? { user: match[1] } : {}),
    host: match[2],
    ...(port && port >= 1 && port <= 65_535 ? { port } : {}),
  };
}

function normalizeBoatState(value: string | undefined): CloudMachineState {
  switch (value?.toLowerCase()) {
    case "ready":
    case "idle":
    case "running":
      return "running";
    case "archived":
    case "archiving":
    case "stopped":
    case "stopping":
      return "stopped";
    case "init":
    case "provisioning":
    case "provisioned":
    case "cloning":
    case "creating":
    case "starting":
    case "resuming":
    case "restoring":
    case "securing":
      return "creating";
    case "deleting":
      return "deleting";
    case "error":
    case "failed":
      return "error";
    default:
      return "unknown";
  }
}

function friendlyBoatError(code: string, status: number, message?: string, details?: Record<string, unknown>): string {
  switch (code) {
    case "unauthorized":
      return "Boat.dev rejected the API key. Check your boat_ key in the Boat dashboard.";
    case "inbound_closed":
      return "This Boat.dev sandbox blocks inbound SSH (network.inbound is boat-only with no allowed IPs). Update its inbound network settings in Boat.dev before connecting.";
    case "inbound_not_allowed": {
      const address = typeof details?.address === "string" && details.address ? ` (${details.address})` : "";
      return `This Boat.dev sandbox's inbound allowlist does not include your IP${address}. Add your IP in Boat.dev network settings before connecting.`;
    }
    case "billing_required":
    case "team_member_cap_reached":
      return "Boat.dev requires billing setup or a higher usage cap before starting this sandbox.";
    case "trial_machine_class_not_allowed":
      return "That sandbox size requires a paid Boat.dev plan (trial excludes large and xlarge).";
    case "trial_compute_limit_reached":
      return "Your Boat.dev 7-day trial compute limit (25 hours) is reached.";
    case "limit_reached":
    case "rate_limited":
      return "Boat.dev sandbox or rate limit reached. Stop an unused sandbox or wait before retrying.";
    case "snapshot_data_expired":
      return "This Boat.dev sandbox's disk snapshot expired. Create a new sandbox instead.";
    case "no_ready_machine":
      return "Boat.dev has no ready host capacity right now. Retry in a few seconds.";
    default:
      return message || `Boat.dev returned HTTP ${status}.`;
  }
}

function safeJson(text: string): unknown {
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
