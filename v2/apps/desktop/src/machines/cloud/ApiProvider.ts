import { randomBytes } from "node:crypto";

import {
  CLOUD_PROVIDER_PLANS,
  type CloudProviderId,
  type CloudProviderUsage,
  type CloudSandboxInfo,
} from "@zli-v2/contracts";

import { type CloudProviderClient, CloudProviderError, type CloudSshAccess, type FetchLike } from "./CloudProvider.js";
import { type JsonRequest, jsonRequest, positiveNumber } from "./jsonRequest.js";

export type ApiProviderOptions = { apiUrl?: string; fetch?: FetchLike };
type CallOptions = Pick<JsonRequest, "body" | "auth" | "raw" | "onHeaders" | "timeoutMs">;

/** What the clients of plain JSON APIs share: one key in a header, and one error format for every answer. */
export abstract class ApiProvider implements CloudProviderClient {
  readonly apiUrl: string;
  protected readonly fetch: FetchLike;

  constructor(
    readonly provider: CloudProviderId,
    defaultApiUrl: string,
    options: ApiProviderOptions,
  ) {
    this.apiUrl = (options.apiUrl || defaultApiUrl).replace(/\/+$/u, "");
    this.fetch = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
  }

  abstract listSandboxes(apiKey: string): Promise<CloudSandboxInfo[]>;
  abstract getSandbox(apiKey: string, remoteId: string): Promise<CloudSandboxInfo>;
  abstract createSandbox(
    apiKey: string,
    input: { name?: string; templateId?: string; publicKey?: string },
  ): Promise<CloudSandboxInfo>;
  abstract resumeSandbox(apiKey: string, remoteId: string, currentState?: string): Promise<CloudSandboxInfo>;
  abstract deleteSandbox(apiKey: string, remoteId: string): Promise<void>;
  abstract issueSshAccess(apiKey: string, remoteId: string, publicKey: string): Promise<CloudSshAccess>;

  validateKeyFormat(apiKey: string): void {
    if (/\s/u.test(apiKey.trim())) {
      throw new CloudProviderError(this.provider, "unauthorized", `A ${this.name} API key has no spaces in it.`);
    }
  }

  async getUsage(apiKey: string): Promise<CloudProviderUsage> {
    return { machines: (await this.listSandboxes(apiKey)).length };
  }

  protected get name(): string {
    return CLOUD_PROVIDER_PLANS[this.provider].displayName;
  }

  /** The sign-in headers. `Authorization: Bearer` unless a provider wants its own. */
  protected auth(apiKey: string): Record<string, string> {
    return { Authorization: `Bearer ${apiKey}` };
  }

  /** `path` is a path of the API, or a full URL on a host the provider named. */
  protected call<T>(apiKey: string, method: string, path: string, options: CallOptions = {}): Promise<T> {
    return jsonRequest<T>({
      fetch: this.fetch,
      provider: this.provider,
      apiKey,
      method,
      url: path.startsWith("/") ? `${this.apiUrl}${path}` : path,
      auth: this.auth(apiKey),
      ...options,
    });
  }

  protected unreadable(): CloudProviderError {
    return new CloudProviderError(
      this.provider,
      "invalid_response",
      `${this.name} returned an answer ZLI cannot read.`,
    );
  }
}

/** Whether the provider answered with one of these HTTP statuses. */
export function answered(error: unknown, ...statuses: number[]): boolean {
  return error instanceof CloudProviderError && error.status !== undefined && statuses.includes(error.status);
}

/** A name most providers accept: lower-case letters, numbers, and dashes. A new one gets a random end. */
export function machineName(wanted: string | undefined): string {
  const slug = (wanted ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^[^a-z]+|-+$/gu, "")
    .slice(0, 50)
    .replace(/-+$/u, "");
  return slug || `zli-${randomBytes(3).toString("hex")}`;
}

/** Keys need different names, so the name carries the end of the key, which is public. */
export function keyName(publicKey: string): string {
  const [, body = "", comment = "zli"] = publicKey.split(" ");
  return `ZLI ${comment.slice(0, 48)} ${body.replace(/[^A-Za-z0-9]/gu, "").slice(-8)}`;
}

export function specsOf(size: { vcpus?: unknown; memMiB?: unknown; diskMiB?: unknown }): {
  specs: NonNullable<CloudSandboxInfo["specs"]>;
} {
  const { vcpus, memMiB, diskMiB } = size;
  return {
    specs: {
      ...(positiveNumber(vcpus) ? { vcpus } : {}),
      ...(positiveNumber(memMiB) ? { memGiB: gib(memMiB) } : {}),
      ...(positiveNumber(diskMiB) ? { diskGiB: gib(diskMiB) } : {}),
    },
  };
}

function gib(mebibytes: number): number {
  return Math.round((mebibytes / 1024) * 10) / 10 || 0.1;
}

/** An ISO time or epoch seconds, or nothing when it is neither. */
export function createdOf(value: unknown): { createdAt?: string } {
  const date = positiveNumber(value) ? new Date(value * 1000) : typeof value === "string" ? new Date(value) : undefined;
  return date && !Number.isNaN(date.getTime()) ? { createdAt: date.toISOString() } : {};
}

export function pathOf(...parts: string[]): string {
  return `/${parts.map(encodeURIComponent).join("/")}`;
}

/** A web address on a host the provider named, as the WebSocket address of the same place. */
export function webSocketUrl(url: string): string {
  return url.replace(/^http/u, "ws");
}
