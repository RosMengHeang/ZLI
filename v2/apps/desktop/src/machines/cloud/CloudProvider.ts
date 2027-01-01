import type { CloudProviderId, CloudProviderUsage, CloudSandboxInfo } from "@zli-v2/contracts";
import type { TunnelTarget } from "./CloudTunnels.js";

export type FetchLike = (
  input: string | URL,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Uint8Array;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
  headers?: { get(name: string): string | null };
  arrayBuffer?(): Promise<ArrayBuffer>;
}>;

export type CloudSshAccess = {
  host: string;
  port: number;
  username: string;
  /** Set when `username` is an access token: it is kept out of machines.json and off the screen. */
  usernameIsSecret?: boolean;
  /** OpenSSH certificate contents to write to a per-machine CertificateFile when the provider issues certificates. */
  certificate?: string;
  /** Where to connect instead of `host` and `port`, for a sandbox reached through the provider's own connection. */
  tunnel?: TunnelTarget;
  /** ISO-8601 expiry time for short-lived certificates so ZLI refreshes them before reconnecting. */
  expiresAt?: string;
  /** Host CA or pinned host key line to add to ZLI's own known_hosts file. */
  knownHostsLine?: string;
  /**
   * Set when the provider moves sandboxes between machines, so `knownHostsLine` takes the place of any other key
   * for that address. Only for a key the provider's own API states.
   */
  hostKeyReplaces?: boolean;
  /** The provider's id for the login this access belongs to, handed back when it is renewed. */
  accessId?: string;
  /** Optional non-blocking notice from the provider (such as an inbound IP allowlist warning). */
  callerWarning?: string;
};

export class CloudProviderError extends Error {
  constructor(
    readonly provider: CloudProviderId,
    readonly code: string,
    message: string,
    readonly status?: number,
    readonly retryable = false,
  ) {
    super(message);
  }
}

export type CreateSandboxInput = {
  name?: string;
  templateId?: string;
  publicKey?: string;
  /** A copy `saveCopy` made, to start from in place of a template. */
  copyId?: string;
};

export interface CloudProviderClient {
  readonly provider: CloudProviderId;
  readonly apiUrl: string;
  validateKeyFormat(apiKey: string): void;
  getUsage(apiKey: string): Promise<CloudProviderUsage>;
  listSandboxes(apiKey: string): Promise<CloudSandboxInfo[]>;
  getSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo>;
  /** Runs before a sandbox is made, on services where a key added later takes minutes to reach it. */
  prepareAccess?(apiKey: string, publicKey: string): Promise<void>;
  /** May return while the sandbox still boots; the manager waits for it. A server takes ZLI's key only here. */
  createSandbox(apiKey: string, input: CreateSandboxInput): Promise<CloudSandboxInfo>;
  resumeSandbox(apiKey: string, remoteId: string, currentState?: string): Promise<CloudSandboxInfo>;
  pauseSandbox?(apiKey: string, remoteId: string): Promise<CloudSandboxInfo>;
  stopSandbox?(apiKey: string, remoteId: string): Promise<CloudSandboxInfo>;
  deleteSandbox(apiKey: string, remoteId: string, accessId?: string): Promise<void>;
  issueSshAccess?(apiKey: string, remoteId: string, publicKey: string, accessId?: string): Promise<CloudSshAccess>;
  /** Asks for up to an hour more, counted from now. Repeated while an agent works. */
  keepAwake?(apiKey: string, remoteId: string): Promise<void>;
  /** Gives back what `keepAwake` asked for, on services where it would otherwise stay. */
  letSleep?(apiKey: string, remoteId: string): Promise<void>;
  /** Saves a running sandbox's disk so new ones can start from it, and returns the copy's id once it can be used. */
  saveCopy?(apiKey: string, remoteId: string, name: string): Promise<string>;
  deleteCopy?(apiKey: string, copyId: string): Promise<void>;
  /** Limits outgoing traffic to these domains and their subdomains, or lifts the limit. */
  setWebsites?(apiKey: string, remoteId: string, domains: readonly string[] | undefined): Promise<void>;
}

/** How long one `keepAwake` lasts. It covers a while without this computer, and no more than an hour of cost. */
export const AWAKE_SECONDS = 3_600;

/** Most services read `*.name` as the subdomains only, so each name is sent both ways. */
export function withSubdomains(domains: readonly string[]): string[] {
  return domains.flatMap((domain) => [domain, `*.${domain}`]);
}

/** Longer than any documented wait: InstaBox holds a request up to 45 seconds while a sandbox wakes. */
export const CLOUD_REQUEST_TIMEOUT_MS = 75_000;

/** Codes that mean the sandbox is between two states, so the same request works a little later. */
const SETTLING_CODES = new Set([
  "operation_conflict",
  "operation_timeout",
  "machine_not_running",
  "host_unavailable",
  "sandbox_starting",
  "sandbox_resuming",
  "sandbox_stopping",
  "sandbox_securing",
  "sandbox_restoring",
  "ssh_host_key_unavailable",
  "sandbox_not_ready",
  "no_ready_machine",
  "state_change_in_progress",
  "host_busy",
  "try_again",
  "sandbox_pausing",
]);

export function isSettling(error: unknown): boolean {
  return error instanceof CloudProviderError && SETTLING_CODES.has(error.code);
}
