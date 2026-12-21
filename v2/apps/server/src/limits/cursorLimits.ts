import { join } from "node:path";

import { MONTHLY_WINDOW, type PlanLimitWindow } from "@zli-v2/contracts";

import { clamp, isoTime, number, parseJson, record, retryAfterMs, secret } from "./answerFields.js";
import type { LimitRead } from "./PlanLimits.js";
import { jsonBody, type LimitReaderDeps, send } from "./readerDeps.js";

/** The Connect endpoint behind Cursor Agent's and Grok Build's usage display. It is not documented. */
const CURSOR_USAGE_PATH = "/aiserver.v1.DashboardService/GetCurrentPeriodUsage";
export const CURSOR_USAGE_URL = `https://api2.cursor.sh${CURSOR_USAGE_PATH}`;
/** Where cursor-agent 2026.06 and later keep the login on macOS. */
const KEYCHAIN_SERVICE = "cursor-access-token";
const KEYCHAIN_ACCOUNT = "cursor-user";

type ResolvedToken = { found: string; url?: string } | { expired: true } | { unavailable: string } | undefined;

/**
 * Reads this billing month's plan use for the Grok Build / Cursor login in `configDir` (a saved
 * account folder, or the usual login when undefined). For the usual login, checks ZLI's bundled
 * SDK credentials (`grokBuildDir/grok-build.json`), the unified Grok CLI (`~/.grok/auth.json`
 * `cursor::session`), and legacy Cursor Agent credentials. The token is sent only to Cursor and
 * never refreshed.
 */
export async function readCursorLimits(
  configDir: string | undefined,
  deps: LimitReaderDeps,
  grokBuildDir?: string,
): Promise<LimitRead> {
  const token = await cursorToken(configDir, deps, grokBuildDir);
  if (token && "unavailable" in token) return { state: "unavailable", message: token.unavailable, windows: [] };
  if (token && "expired" in token) return expired();
  if (!token) return { state: "signed-out", message: "Not signed in to Grok Build.", windows: [] };
  const response = await send(deps, token.url ?? CURSOR_USAGE_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token.found}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      "connect-protocol-version": "1",
      "x-cursor-client-type": "cli",
    },
    body: "{}",
  });
  if (!response) return { state: "error", message: "Could not reach Grok Build. ZLI will try again.", windows: [] };
  if (response.status === 401 || response.status === 403) return expired();
  if (response.status === 429) {
    return {
      state: "error",
      message: "Grok Build is limiting usage checks. ZLI will try again later.",
      windows: [],
      retryAfterMs: retryAfterMs(response.headers.get("retry-after"), deps.now()),
    };
  }
  if (!response.ok)
    return { state: "error", message: "Grok Build did not report usage. ZLI will try again.", windows: [] };
  return cursorLimitRead(await jsonBody(response));
}

/**
 * The plan's monthly share, then its two pools: Auto (Cursor's own models) and API (the providers'
 * models). Cursor's percentages count bonus use, so they match the dashboard where spend over limit
 * would not.
 */
export function cursorLimitRead(body: unknown): LimitRead {
  const answer = record(body);
  const usage = record(answer?.planUsage);
  const resetsAt = isoTime(answer?.billingCycleEnd);
  const windows: PlanLimitWindow[] = [];
  for (const [key, scope] of [
    ["totalPercentUsed", undefined],
    ["autoPercentUsed", "Auto models"],
    ["apiPercentUsed", "API models"],
  ] as const) {
    const used = number(usage?.[key]);
    if (used === undefined) continue;
    windows.push({
      ...(scope ? { scope } : {}),
      durationMinutes: MONTHLY_WINDOW,
      usedPercent: clamp(used),
      ...(resetsAt ? { resetsAt } : {}),
    });
  }
  if (windows.length === 0) {
    return { state: "unavailable", message: "This Grok Build plan reports no usage limits.", windows: [] };
  }
  return { state: "ok", windows };
}

function expired(): LimitRead {
  return {
    state: "expired",
    message: "The Grok Build sign-in needs a refresh. Sign in again or run Grok Build once.",
    windows: [],
  };
}

/**
 * Resolves the active Grok Build / Cursor token. For a saved account (`configDir`), checks
 * `grok-build.json` and `auth.json` inside that folder only. For the usual login, checks
 * `CURSOR_AUTH_TOKEN`, rejects `CURSOR_API_KEY` (API keys have no plan limits), then checks
 * ZLI's bundled SDK login (`grokBuildDir/grok-build.json`), unified Grok CLI (`~/.grok/auth.json`
 * `cursor::session`), macOS Keychain, and legacy Cursor `auth.json`.
 */
async function cursorToken(
  configDir: string | undefined,
  deps: LimitReaderDeps,
  grokBuildDir?: string,
): Promise<ResolvedToken> {
  if (configDir) {
    const token = await firstActive([
      () => grokBuildToken(join(configDir, "grok-build.json"), deps),
      () => grokSessionToken(join(configDir, "auth.json"), deps),
      () => legacyFileToken(join(configDir, "auth.json"), deps),
    ]);
    if (token) return token;
    return deps.platform === "darwin"
      ? { unavailable: "Grok Build keeps this account's sign-in in the Keychain, which ZLI cannot tell apart." }
      : undefined;
  }
  const fromEnv = secret(deps.env.CURSOR_AUTH_TOKEN);
  if (fromEnv) return checkJwt(fromEnv, deps.now());
  if (secret(deps.env.CURSOR_API_KEY)) return { unavailable: "Grok Build API keys have no plan limits." };
  return firstActive([
    ...(grokBuildDir ? [() => grokBuildToken(join(grokBuildDir, "grok-build.json"), deps)] : []),
    () => grokSessionToken(join(grokHome(deps), "auth.json"), deps),
    ...(deps.platform === "darwin"
      ? [
          async (): Promise<ResolvedToken> => {
            const fromKeychain = secret(await deps.keychain(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT));
            return fromKeychain ? checkJwt(fromKeychain, deps.now()) : undefined;
          },
        ]
      : []),
    () => legacyFileToken(join(cursorConfigDir(deps), "auth.json"), deps),
  ]);
}

async function firstActive(candidates: Array<() => Promise<ResolvedToken>>): Promise<ResolvedToken> {
  let sawExpired = false;
  for (const candidate of candidates) {
    const token = await candidate();
    if (!token) continue;
    if ("expired" in token) {
      sawExpired = true;
      continue;
    }
    return token;
  }
  return sawExpired ? { expired: true } : undefined;
}

function checkJwt(token: string, now: number): ResolvedToken {
  const expiresAt = jwtExpiry(token);
  return expiresAt !== undefined && expiresAt <= now ? { expired: true } : { found: token };
}

function grokHome(deps: LimitReaderDeps): string {
  return secret(deps.env.GROK_HOME) ?? join(deps.home, ".grok");
}

function cursorConfigDir(deps: LimitReaderDeps): string {
  const fromEnv = secret(deps.env.CURSOR_CONFIG_DIR);
  if (fromEnv) return fromEnv;
  if (deps.platform === "darwin") return join(deps.home, ".cursor");
  if (deps.platform === "win32")
    return join(secret(deps.env.APPDATA) ?? join(deps.home, "AppData", "Roaming"), "Cursor");
  return join(secret(deps.env.XDG_CONFIG_HOME) ?? join(deps.home, ".config"), "cursor");
}

async function grokBuildToken(path: string, deps: LimitReaderDeps): Promise<ResolvedToken> {
  const file = await deps.readFile(path).catch(() => undefined);
  const data = file ? record(parseJson(file.replace(/^\uFEFF/u, ""))) : undefined;
  const apiKey = secret(data?.apiKey);
  if (!apiKey) return undefined;
  const expiresAt = number(data?.apiKeyExpiresAtMs) ?? jwtExpiry(apiKey);
  if (expiresAt !== undefined && expiresAt <= deps.now()) return { expired: true };
  return { found: apiKey, url: usageUrl(data?.backendUrl) };
}

async function grokSessionToken(path: string, deps: LimitReaderDeps): Promise<ResolvedToken> {
  const file = await deps.readFile(path).catch(() => undefined);
  const data = file ? record(parseJson(file.replace(/^\uFEFF/u, ""))) : undefined;
  const session = record(data?.["cursor::session"]);
  const token = secret(session?.key);
  if (!token) return undefined;
  const expiresAt = parseExpiry(session?.expires_at) ?? jwtExpiry(token);
  if (expiresAt !== undefined && expiresAt <= deps.now()) return { expired: true };
  return { found: token, url: usageUrl(session?.api_origin) };
}

async function legacyFileToken(path: string, deps: LimitReaderDeps): Promise<ResolvedToken> {
  const file = await deps.readFile(path).catch(() => undefined);
  const data = file ? record(parseJson(file.replace(/^\uFEFF/u, ""))) : undefined;
  const accessToken = secret(data?.accessToken);
  return accessToken ? checkJwt(accessToken, deps.now()) : undefined;
}

function parseExpiry(value: unknown): number | undefined {
  const iso = isoTime(value);
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

function usageUrl(origin: unknown): string {
  const raw = secret(origin);
  if (!raw) return CURSOR_USAGE_URL;
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    if (
      parsed.protocol === "https:" &&
      (host === "cursor.sh" || host.endsWith(".cursor.sh") || host === "cursor.com" || host.endsWith(".cursor.com"))
    ) {
      return `${parsed.origin}${CURSOR_USAGE_PATH}`;
    }
  } catch {
    // Fall back to the default endpoint when the stored origin is malformed.
  }
  return CURSOR_USAGE_URL;
}

/** When a JWT expires, in milliseconds, or undefined when it does not say. */
export function jwtExpiry(token: string): number | undefined {
  const payload = token.split(".")[1];
  if (!payload) return undefined;
  const claims = record(parseJson(Buffer.from(payload, "base64url").toString("utf8")));
  const exp = number(claims?.exp);
  return exp === undefined ? undefined : exp * 1000;
}
