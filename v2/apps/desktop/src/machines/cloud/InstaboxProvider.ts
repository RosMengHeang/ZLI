import { randomUUID } from "node:crypto";

import type { CloudMachineState, CloudProviderUsage, CloudSandboxInfo } from "@zli-v2/contracts";

import { formatCertAuthorityLine } from "../zliSsh.js";
import {
  AWAKE_SECONDS,
  CLOUD_REQUEST_TIMEOUT_MS,
  type CloudProviderClient,
  CloudProviderError,
  type CloudSshAccess,
  type CreateSandboxInput,
  type FetchLike,
  withSubdomains,
} from "./CloudProvider.js";
import { redactCloudSecrets } from "./redact.js";

export const DEFAULT_INSTABOX_API_URL = "https://api.instabox.sh";
const DEFAULT_TEMPLATE = "agent-browser";
const MAX_OPERATION_POLLS = 20;
const COPY_TIMEOUT_MS = 5 * 60_000;
const COPY_POLL_MS = 1_500;

export type InstaboxProviderOptions = {
  apiUrl?: string;
  fetch?: FetchLike;
  idempotencyKey?: () => string;
  pollIntervalMs?: number;
  now?: () => number;
};

type InstaboxErrorBody = {
  error?: {
    code?: string;
    message?: string;
    retryable?: boolean;
    hint?: string;
  };
};

type InstaboxMachineRaw = {
  id?: string;
  machineId?: string;
  name?: string;
  state?: string;
  status?: string;
  templateId?: string;
  template?: string;
  vcpus?: number;
  memMiB?: number;
  spec?: { vcpus?: number; memMiB?: number; persistentDiskGiB?: number } | null;
  autoSuspendAfterSeconds?: number | null;
  persistentDiskGiB?: number;
  idleSuspendSeconds?: number;
  createdAt?: string;
};

type InstaboxOperationRaw = {
  id?: string;
  operationId?: string;
  state?: string;
  machineId?: string;
  machine?: InstaboxMachineRaw;
  error?: { code?: string; message?: string };
};

/**
 * Documented HTTP client for InstaBox (https://instabox.sh/docs).
 * Uses X-API-Key header auth (never query params), Idempotency-Key on lifecycle mutations, and long-polling on
 * /v1/operations/{id}?wait=25s until operations reach succeeded or failed.
 */
export class InstaboxProvider implements CloudProviderClient {
  readonly provider = "instabox" as const;
  readonly apiUrl: string;
  readonly #fetch: FetchLike;
  readonly #idempotencyKey: () => string;
  readonly #pollIntervalMs: number;
  readonly #now: () => number;

  constructor(options: InstaboxProviderOptions = {}) {
    this.apiUrl = (options.apiUrl || DEFAULT_INSTABOX_API_URL).replace(/\/+$/u, "");
    this.#fetch = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.#idempotencyKey = options.idempotencyKey ?? (() => randomUUID());
    this.#pollIntervalMs = options.pollIntervalMs ?? 500;
    this.#now = options.now ?? (() => Date.now());
  }

  validateKeyFormat(apiKey: string): void {
    const trimmed = apiKey.trim();
    if (!trimmed.startsWith("ibk_") && !trimmed.startsWith("iboa_")) {
      throw new CloudProviderError(
        "instabox",
        "malformed_key",
        "InstaBox API keys start with ibk_ (create one in dashboard.instabox.sh or with instabox keys create).",
      );
    }
  }

  async getUsage(apiKey: string): Promise<CloudProviderUsage> {
    const data = await this.#request<{
      machines?: number;
      machineCount?: number;
      plan?: string;
      limits?: { maxMachines?: number; machines?: number };
    }>(apiKey, "GET", "/v1/usage");
    const machines = numberOr(data.machines ?? data.machineCount, 0);
    const limit = positiveInt(data.limits?.maxMachines ?? data.limits?.machines);
    return {
      machines,
      ...(limit ? { limit } : {}),
      ...(typeof data.plan === "string" && data.plan ? { planName: data.plan } : {}),
    };
  }

  async listSandboxes(apiKey: string): Promise<CloudSandboxInfo[]> {
    const found: CloudSandboxInfo[] = [];
    const seen = new Set<string>();
    for (let cursor = ""; ; ) {
      const data = await this.#request<{
        machines?: InstaboxMachineRaw[];
        items?: InstaboxMachineRaw[];
        nextCursor?: string | null;
      }>(apiKey, "GET", `/v1/machines${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
      const items = Array.isArray(data.machines) ? data.machines : Array.isArray(data.items) ? data.items : [];
      found.push(...items.map(mapMachine).filter((item): item is CloudSandboxInfo => item !== undefined));
      if (!data.nextCursor || seen.has(data.nextCursor)) return found;
      cursor = data.nextCursor;
      seen.add(cursor);
    }
  }

  async createSandbox(apiKey: string, input: CreateSandboxInput): Promise<CloudSandboxInfo> {
    const body: Record<string, unknown> = {
      ...(input.copyId ? { snapshotId: input.copyId } : { templateId: input.templateId || DEFAULT_TEMPLATE }),
      ...(input.name ? { name: input.name } : {}),
    };
    const response = await this.#request<InstaboxOperationRaw & InstaboxMachineRaw>(apiKey, "POST", "/v1/machines", {
      body,
      idempotent: true,
    });
    let op: InstaboxOperationRaw;
    try {
      op = await this.#awaitOperationIfNeeded(apiKey, response);
    } catch (error) {
      // The machine is on its way, so it is returned to be waited for instead of being lost.
      const passing = error instanceof CloudProviderError && error.retryable;
      if (!passing || !response.machineId) throw error;
      return {
        provider: "instabox",
        remoteId: response.machineId,
        name: input.name ?? response.machineId,
        state: "creating",
      };
    }
    const machineId = op.machine?.id ?? op.machineId ?? response.machineId ?? response.id;
    if (op.machine) {
      const mapped = mapMachine(op.machine);
      if (mapped) return mapped;
    }
    if (!machineId) {
      throw new CloudProviderError("instabox", "invalid_response", "InstaBox did not return a machine ID.");
    }
    return this.getSandbox(apiKey, machineId);
  }

  async resumeSandbox(apiKey: string, remoteId: string, currentState?: string): Promise<CloudSandboxInfo> {
    const id = encodeURIComponent(remoteId);
    const verb = currentState === "stopped" ? "start" : "resume";
    const response = await this.#request<InstaboxOperationRaw>(apiKey, "POST", `/v1/machines/${id}/${verb}`, {
      idempotent: true,
    });
    await this.#awaitOperationIfNeeded(apiKey, response);
    return this.getSandbox(apiKey, remoteId);
  }

  async pauseSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    const id = encodeURIComponent(remoteId);
    const response = await this.#request<InstaboxOperationRaw>(apiKey, "POST", `/v1/machines/${id}/suspend`, {
      idempotent: true,
    });
    await this.#awaitOperationIfNeeded(apiKey, response);
    return this.getSandbox(apiKey, remoteId);
  }

  async stopSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    const id = encodeURIComponent(remoteId);
    const response = await this.#request<InstaboxOperationRaw>(apiKey, "POST", `/v1/machines/${id}/stop`, {
      idempotent: true,
    });
    await this.#awaitOperationIfNeeded(apiKey, response);
    return this.getSandbox(apiKey, remoteId);
  }

  async deleteSandbox(apiKey: string, remoteId: string): Promise<void> {
    const id = encodeURIComponent(remoteId);
    const response = await this.#request<InstaboxOperationRaw>(apiKey, "DELETE", `/v1/machines/${id}`, {
      idempotent: true,
      headers: { "X-Confirm-Delete": remoteId },
    });
    await this.#awaitOperationIfNeeded(apiKey, response);
  }

  async saveCopy(apiKey: string, remoteId: string, name: string): Promise<string> {
    type Snapshot = { id?: string; status?: string; error?: string };
    const path = `/v1/machines/${encodeURIComponent(remoteId)}/snapshots`;
    let saved = await this.#request<Snapshot>(apiKey, "POST", path, { body: { name }, idempotent: true });
    const id = saved.id;
    if (!id) {
      throw new CloudProviderError("instabox", "invalid_response", "InstaBox did not say which snapshot it saved.");
    }
    // A running machine is saved while it works, and the copy can be used only once that is done.
    const deadline = this.#now() + COPY_TIMEOUT_MS;
    while (saved.status === "pending") {
      if (this.#now() > deadline) throw new CloudProviderError("instabox", "timeout", "InstaBox is still saving.");
      await delay(COPY_POLL_MS);
      saved = await this.#request<Snapshot>(apiKey, "GET", `/v1/snapshots/${encodeURIComponent(id)}`);
    }
    if (saved.status === "failed") {
      const reason = redactCloudSecrets(saved.error || "InstaBox could not save the machine.");
      throw new CloudProviderError("instabox", "snapshot_failed", reason);
    }
    return id;
  }

  async deleteCopy(apiKey: string, copyId: string): Promise<void> {
    await this.#request(apiKey, "DELETE", `/v1/snapshots/${encodeURIComponent(copyId)}`, {
      idempotent: true,
      headers: { "X-Confirm-Delete": copyId },
    });
  }

  async keepAwake(apiKey: string, remoteId: string): Promise<void> {
    const body = { ttlSeconds: AWAKE_SECONDS };
    await this.#request(apiKey, "PUT", leasePath(remoteId), { body, idempotent: true });
  }

  async letSleep(apiKey: string, remoteId: string): Promise<void> {
    await this.#request(apiKey, "DELETE", leasePath(remoteId), { idempotent: true });
  }

  async setWebsites(apiKey: string, remoteId: string, domains: readonly string[] | undefined): Promise<void> {
    const networkPolicy = domains
      ? { outbound: "restricted", allowDomains: withSubdomains(domains) }
      : { outbound: "open" };
    const response = await this.#request<InstaboxOperationRaw>(
      apiKey,
      "PATCH",
      `/v1/machines/${encodeURIComponent(remoteId)}`,
      { body: { networkPolicy }, idempotent: true },
    );
    await this.#awaitOperationIfNeeded(apiKey, response);
  }

  async issueSshAccess(apiKey: string, remoteId: string, publicKey: string): Promise<CloudSshAccess> {
    const id = encodeURIComponent(remoteId);
    const requestedTtlSeconds = 3600;
    const data = await this.#request<{
      id?: string;
      machineId?: string;
      transport?: string;
      host?: string;
      port?: number;
      username?: string;
      certificate?: string;
      expiresAt?: string;
      ttlSeconds?: number;
      hostTrust?: {
        type?: string;
        publicKey?: string;
        principals?: unknown;
      };
    }>(apiKey, "POST", `/v1/machines/${id}/connections`, {
      body: { publicKey: publicKey.trim(), ttlSeconds: requestedTtlSeconds },
      idempotent: true,
    });
    if (!data.host || !data.username) {
      throw new CloudProviderError(
        "instabox",
        "ssh_unavailable",
        "InstaBox did not return SSH connection host and username.",
      );
    }
    if (!data.certificate) {
      throw new CloudProviderError("instabox", "ssh_unavailable", "InstaBox did not return an SSH user certificate.");
    }
    const hostTrust = data.hostTrust;
    if (hostTrust?.type !== "ca" || typeof hostTrust.publicKey !== "string" || !hostTrust.publicKey.trim()) {
      throw new CloudProviderError(
        "instabox",
        "invalid_response",
        "InstaBox did not return a valid SSH host CA trust entry.",
      );
    }
    if (Array.isArray(hostTrust.principals) && hostTrust.principals.length > 0) {
      const matched = hostTrust.principals.some(
        (principal) => typeof principal === "string" && principalMatchesHost(principal, data.host ?? ""),
      );
      if (!matched) {
        throw new CloudProviderError(
          "instabox",
          "invalid_response",
          "InstaBox SSH host CA principals do not match the connection host.",
        );
      }
    }
    const port = positiveInt(data.port) ?? 22;
    let knownHostsLine: string;
    try {
      knownHostsLine = formatCertAuthorityLine(data.host, port, hostTrust.publicKey);
    } catch (error) {
      throw new CloudProviderError(
        "instabox",
        "invalid_response",
        error instanceof Error ? error.message : "InstaBox returned a malformed SSH CA public key.",
      );
    }
    const parsedExpiry =
      typeof data.expiresAt === "string" && Number.isFinite(Date.parse(data.expiresAt))
        ? new Date(Date.parse(data.expiresAt)).toISOString()
        : new Date(this.#now() + (positiveInt(data.ttlSeconds) ?? requestedTtlSeconds) * 1000).toISOString();
    return {
      host: data.host,
      port,
      username: data.username,
      certificate: data.certificate,
      expiresAt: parsedExpiry,
      knownHostsLine,
    };
  }

  async getSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo> {
    const id = encodeURIComponent(remoteId);
    const data = await this.#request<InstaboxMachineRaw & { machine?: InstaboxMachineRaw }>(
      apiKey,
      "GET",
      `/v1/machines/${id}`,
    );
    const mapped = mapMachine(data.machine ?? data);
    if (!mapped) {
      throw new CloudProviderError("instabox", "invalid_response", "InstaBox returned an unreadable machine record.");
    }
    return mapped;
  }

  async #awaitOperationIfNeeded(apiKey: string, initial: InstaboxOperationRaw): Promise<InstaboxOperationRaw> {
    const opId = initial.operationId ?? (initial.id?.startsWith("op_") ? initial.id : undefined);
    if (!opId) return initial;
    let current = initial;
    for (let attempt = 0; attempt < MAX_OPERATION_POLLS; attempt++) {
      if (current.state === "succeeded") return current;
      if (current.state === "failed") {
        throw new CloudProviderError(
          "instabox",
          current.error?.code ?? "operation_failed",
          redactCloudSecrets(current.error?.message || "InstaBox operation failed."),
        );
      }
      if (this.#pollIntervalMs > 0) await delay(this.#pollIntervalMs);
      current = await this.#request<InstaboxOperationRaw>(
        apiKey,
        "GET",
        `/v1/operations/${encodeURIComponent(opId)}?wait=25s`,
      );
    }
    if (current.state === "succeeded") return current;
    throw new CloudProviderError(
      "instabox",
      "operation_timeout",
      "InstaBox is still preparing the machine. Refresh in a moment to check its status.",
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
      ...(apiKey.startsWith("iboa_") ? { Authorization: `Bearer ${apiKey}` } : { "X-API-Key": apiKey }),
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
        "instabox",
        "network_error",
        redactCloudSecrets(
          `Could not reach InstaBox (${error instanceof Error ? error.message : String(error)}). Check your internet connection.`,
        ),
        undefined,
        true,
      );
    }
    const raw = await response.text();
    const parsed = safeJson(raw);
    if (!response.ok) {
      const envelope = (parsed && typeof parsed === "object" ? parsed : {}) as InstaboxErrorBody;
      const code = envelope.error?.code ?? `http_${response.status}`;
      const message = friendlyInstaboxError(code, response.status, envelope.error?.message, envelope.error?.hint);
      throw new CloudProviderError(
        "instabox",
        code,
        redactCloudSecrets(message),
        response.status,
        Boolean(envelope.error?.retryable),
      );
    }
    return (parsed ?? {}) as T;
  }
}

function leasePath(remoteId: string): string {
  return `/v1/machines/${encodeURIComponent(remoteId)}/activity-leases/zli-agents`;
}

function mapMachine(raw: InstaboxMachineRaw): CloudSandboxInfo | undefined {
  const remoteId = raw.id ?? raw.machineId;
  if (!remoteId) return undefined;
  const memMiB = raw.spec?.memMiB ?? raw.memMiB;
  const vcpus = positiveInt(raw.spec?.vcpus ?? raw.vcpus);
  const diskGiB = positiveInt(raw.spec?.persistentDiskGiB ?? raw.persistentDiskGiB);
  const templateId = raw.template ?? raw.templateId;
  const memGiB = typeof memMiB === "number" && memMiB > 0 ? Math.round((memMiB / 1024) * 10) / 10 : undefined;
  const idleSeconds = raw.autoSuspendAfterSeconds ?? raw.idleSuspendSeconds;
  const autoPauseMinutes =
    typeof idleSeconds === "number" && idleSeconds > 0 ? Math.max(1, Math.round(idleSeconds / 60)) : undefined;
  return {
    provider: "instabox",
    remoteId,
    name: raw.name?.trim() || remoteId,
    state: normalizeState(raw.state ?? raw.status),
    ...(templateId ? { templateId } : {}),
    specs: {
      ...(vcpus ? { vcpus } : {}),
      ...(memGiB ? { memGiB } : {}),
      ...(diskGiB ? { diskGiB } : {}),
    },
    ...(autoPauseMinutes ? { autoPauseMinutes } : {}),
    ...(raw.createdAt ? { createdAt: raw.createdAt } : {}),
  };
}

function normalizeState(value: string | undefined): CloudMachineState {
  switch (value?.toLowerCase()) {
    case "running":
    case "ready":
      return "running";
    case "paused":
    case "suspended":
    case "suspending":
      return "paused";
    case "stopped":
    case "stopping":
      return "stopped";
    case "creating":
    case "starting":
    case "resuming":
    case "queued":
      return "creating";
    case "deleting":
      return "deleting";
    case "failed":
    case "error":
      return "error";
    default:
      return "unknown";
  }
}

function friendlyInstaboxError(code: string, status: number, message?: string, hint?: string): string {
  switch (code) {
    case "missing_key":
    case "malformed_key":
    case "invalid_key":
    case "expired_key":
    case "revoked_key":
      return "InstaBox rejected the API key. Create a fresh ibk_ key in dashboard.instabox.sh with machines:write scope.";
    case "missing_scope":
      return "This InstaBox API key lacks the required machines:write or machines:delete scope.";
    case "invite_required":
      return "Your InstaBox account requires redeeming an invite code before creating sandboxes.";
    case "limit_exceeded":
    case "quota_exceeded":
    case "sandbox_limit_reached":
      return [message, hint].filter(Boolean).join(" ").trim() || "Your InstaBox plan limit is reached.";
    case "operation_conflict":
      return "Another lifecycle change is already running on this InstaBox sandbox. Wait a moment and try again.";
    case "no_capacity":
      return "InstaBox currently has no free capacity for this sandbox size. Try again shortly.";
    default: {
      const detail = [message, hint].filter(Boolean).join(" ").trim();
      return detail || `InstaBox returned HTTP ${status}.`;
    }
  }
}

function safeJson(text: string): unknown {
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

function principalMatchesHost(principal: string, host: string): boolean {
  const pattern = principal.trim().toLowerCase();
  const target = host.trim().toLowerCase();
  if (!pattern || !target) return false;
  if (pattern === target) return true;
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1);
    return target.endsWith(suffix) && target.length > suffix.length;
  }
  return false;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
