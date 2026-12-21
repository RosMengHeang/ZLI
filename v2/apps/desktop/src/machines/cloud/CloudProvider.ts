import type { CloudProviderId, CloudProviderUsage, CloudSandboxInfo } from "@zli-v2/contracts";

export type FetchLike = (
  input: string | URL,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export type CloudSshAccess = {
  host: string;
  port: number;
  username: string;
  /** OpenSSH certificate contents to write to a per-machine CertificateFile when the provider issues certificates. */
  certificate?: string;
  /** ISO-8601 expiry time for short-lived certificates so ZLI refreshes them before reconnecting. */
  expiresAt?: string;
  /** Host CA or pinned host key line to add to ZLI's own known_hosts file. */
  knownHostsLine?: string;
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

export interface CloudProviderClient {
  readonly provider: CloudProviderId;
  readonly apiUrl: string;
  validateKeyFormat(apiKey: string): void;
  getUsage(apiKey: string): Promise<CloudProviderUsage>;
  listSandboxes(apiKey: string): Promise<CloudSandboxInfo[]>;
  createSandbox(apiKey: string, input: { name?: string; templateId?: string }): Promise<CloudSandboxInfo>;
  resumeSandbox(apiKey: string, remoteId: string, currentState?: string): Promise<CloudSandboxInfo>;
  pauseSandbox?(apiKey: string, remoteId: string): Promise<CloudSandboxInfo>;
  stopSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo>;
  deleteSandbox(apiKey: string, remoteId: string): Promise<void>;
  issueSshAccess?(apiKey: string, remoteId: string, publicKey: string): Promise<CloudSshAccess>;
}
