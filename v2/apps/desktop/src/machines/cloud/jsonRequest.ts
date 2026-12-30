import type { CloudProviderId } from "@zli-v2/contracts";
import { CLOUD_PROVIDER_PLANS } from "@zli-v2/contracts";

import { CLOUD_REQUEST_TIMEOUT_MS, CloudProviderError, type FetchLike } from "./CloudProvider.js";
import { redactCloudSecrets } from "./redact.js";

export type JsonRequest = {
  fetch: FetchLike;
  provider: CloudProviderId;
  apiKey: string;
  method: string;
  url: string;
  /** Sent as JSON, or as it is when it is text. */
  body?: unknown;
  /** The sign-in headers, when they are not `Authorization: Bearer`. */
  auth?: Record<string, string>;
  /** Returns the answer as the text it is, for a stream of events. */
  raw?: boolean;
  timeoutMs?: number;
  onHeaders?(headers: { get(name: string): string | null } | undefined): void;
};

/** One call to a provider's API: its JSON answer, or a CloudProviderError with secrets taken out of the message. */
export async function jsonRequest<T>(request: JsonRequest): Promise<T> {
  const { provider, body } = request;
  const name = CLOUD_PROVIDER_PLANS[provider].displayName;
  const text = typeof body === "string";
  let status: number;
  let ok: boolean;
  let answer: string;
  try {
    const response = await request.fetch(request.url, {
      method: request.method,
      headers: {
        Accept: "application/json",
        ...(request.auth ?? { Authorization: `Bearer ${request.apiKey}` }),
        ...(body !== undefined ? { "Content-Type": text ? "text/plain" : "application/json" } : {}),
      },
      signal: AbortSignal.timeout(request.timeoutMs ?? CLOUD_REQUEST_TIMEOUT_MS),
      ...(body !== undefined ? { body: text ? body : JSON.stringify(body) } : {}),
    });
    ({ status, ok } = response);
    request.onHeaders?.(response.headers);
    answer = await response.text();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new CloudProviderError(
      provider,
      "network_error",
      redactCloudSecrets(`Could not reach ${name} (${reason}). Check your internet connection.`),
      undefined,
      true,
    );
  }
  if (ok && request.raw) return answer as T;
  const parsed = safeJson(answer) as Record<string, unknown> | undefined;
  const failure = failureOf(parsed);
  if (ok && !failure) return (parsed ?? {}) as T;
  if (status === 401) {
    throw new CloudProviderError(
      provider,
      "unauthorized",
      `${name} rejected the API key. Create a new one and replace it here.`,
      status,
    );
  }
  const code = [parsed?.code, parsed?.error_code, failure?.code].find((value) => typeof value === "string") as
    | string
    | undefined;
  const detail = [parsed?.message, parsed?.detail, failure?.message]
    .find((value): value is string => typeof value === "string")
    ?.replaceAll(request.apiKey, "[redacted]");
  throw new CloudProviderError(
    provider,
    code ?? `http_${status}`,
    redactCloudSecrets(`${detail?.slice(0, 400) || `${name} returned HTTP ${status}.`}${nextStep(name, status)}`),
    ok ? undefined : status,
    status === 429 || status >= 500,
  );
}

function nextStep(name: string, status: number): string {
  if (status === 429 || status >= 500) return " Wait a minute, then try again.";
  if (status === 402) return ` Check billing in your ${name} account.`;
  return "";
}

/** The reason in an answer's `error`, or in its `errors` list. Providers send it as text or as an object. */
function failureOf(answer: Record<string, unknown> | undefined): { code?: unknown; message?: unknown } | undefined {
  const error = answer?.error ?? (Array.isArray(answer?.errors) ? answer.errors[0] : undefined);
  if (typeof error === "string") return { message: error };
  if (!error || typeof error !== "object") return undefined;
  const { code, message, reason } = error as Record<string, unknown>;
  return { code, message: message ?? reason };
}

function safeJson(text: string): unknown {
  try {
    const value: unknown = text ? JSON.parse(text) : undefined;
    return value && typeof value === "object" ? value : undefined;
  } catch {
    return undefined;
  }
}

export function positiveNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}
