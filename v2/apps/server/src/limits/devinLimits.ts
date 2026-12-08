import { join } from "node:path";

import { DAILY_WINDOW, type PlanLimitWindow, WEEKLY_WINDOW } from "@zli-v2/contracts";

import { clamp, isoTime, numeric, record, retryAfterMs, secret, text } from "./answerFields.js";
import type { LimitRead } from "./PlanLimits.js";
import { jsonBody, type LimitReaderDeps, send } from "./readerDeps.js";

/** The Connect endpoint behind Devin CLI's `/usage` quota display. It is not documented. */
export const DEFAULT_DEVIN_API_SERVER = "https://server.codeium.com";
const USER_STATUS_PATH = "/exa.seat_management_pb.SeatManagementService/GetUserStatus";

type Credentials = { apiKey: string; apiServerUrl: string };

/**
 * Reads quota windows for the Devin CLI login in `credentials.toml` (or `WINDSURF_API_KEY`). The key
 * is sent only to the configured HTTPS API server (default `server.codeium.com`).
 */
export async function readDevinLimits(deps: LimitReaderDeps): Promise<LimitRead> {
  const credentials = await devinCredentials(deps);
  if (!credentials) return { state: "signed-out", message: "Not signed in to Devin.", windows: [] };
  const response = await send(deps, `${credentials.apiServerUrl}${USER_STATUS_PATH}`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${credentials.apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      "connect-protocol-version": "1",
    },
    // Without these client fields the server answers 400 invalid_argument. The version is only a
    // placeholder in the Devin CLI's 3000.x range.
    body: JSON.stringify({
      metadata: {
        apiKey: credentials.apiKey,
        ideName: "devin-cli",
        ideVersion: "3000.0.0",
        extensionName: "devin-cli",
        extensionVersion: "3000.0.0",
      },
    }),
  });
  if (!response) return { state: "error", message: "Could not reach Devin. ZLI will try again.", windows: [] };
  if (response.status === 401 || response.status === 403) {
    return {
      state: "expired",
      message: "The Devin sign-in needs a refresh. Run `devin auth login`.",
      windows: [],
    };
  }
  if (response.status === 429) {
    return {
      state: "error",
      message: "Devin is limiting usage checks. ZLI will try again later.",
      windows: [],
      retryAfterMs: retryAfterMs(response.headers.get("retry-after"), deps.now()),
    };
  }
  if (!response.ok) return { state: "error", message: "Devin did not report usage. ZLI will try again.", windows: [] };
  return devinLimitRead(await jsonBody(response));
}

/**
 * Devin reports remaining quota percentages (`dailyQuotaRemainingPercent`, `weeklyQuotaRemainingPercent`)
 * with Unix-second reset times. Plans with `hideDailyQuota: true` only track the weekly pool.
 */
export function devinLimitRead(body: unknown): LimitRead {
  const answer = record(body);
  const userStatus = record(answer?.userStatus);
  const planStatus = record(userStatus?.planStatus);
  const planInfo = record(planStatus?.planInfo) ?? record(answer?.planInfo);
  const plan = text(planInfo?.planName);
  const hideDaily = planInfo?.hideDailyQuota === true;
  const windows: PlanLimitWindow[] = [];

  const dailyRemaining = numeric(planStatus?.dailyQuotaRemainingPercent);
  if (!hideDaily && dailyRemaining !== undefined) {
    const resetsAt = isoTime(planStatus?.dailyQuotaResetAtUnix);
    windows.push({
      durationMinutes: DAILY_WINDOW,
      usedPercent: clamp(100 - dailyRemaining),
      ...(resetsAt ? { resetsAt } : {}),
    });
  }

  const weeklyRemaining = numeric(planStatus?.weeklyQuotaRemainingPercent);
  if (weeklyRemaining !== undefined) {
    const resetsAt = isoTime(planStatus?.weeklyQuotaResetAtUnix);
    windows.push({
      durationMinutes: WEEKLY_WINDOW,
      usedPercent: clamp(100 - weeklyRemaining),
      ...(resetsAt ? { resetsAt } : {}),
    });
  }

  if (windows.length === 0) {
    return {
      state: "unavailable",
      message: "This Devin plan reports no usage limits.",
      ...(plan ? { plan } : {}),
      windows: [],
    };
  }
  return { state: "ok", ...(plan ? { plan } : {}), windows };
}

/** Devin CLI's data folder: %APPDATA%\devin on Windows, else $XDG_DATA_HOME/devin or ~/.local/share/devin. */
export function devinDataDir(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string {
  const base =
    platform === "win32"
      ? (secret(env.APPDATA) ?? join(home, "AppData", "Roaming"))
      : (secret(env.XDG_DATA_HOME) ?? join(home, ".local", "share"));
  return join(base, "devin");
}

async function devinCredentials(deps: LimitReaderDeps): Promise<Credentials | undefined> {
  const dataDir = devinDataDir(deps.platform, deps.env, deps.home);
  const file = await deps.readFile(join(dataDir, "credentials.toml")).catch(() => undefined);
  const parsed = file ? parseTomlStrings(file) : {};
  const apiKey = secret(parsed.windsurf_api_key) ?? secret(deps.env.WINDSURF_API_KEY);
  if (!apiKey) return undefined;
  return {
    apiKey,
    apiServerUrl: httpsOrigin(parsed.api_server_url) ?? DEFAULT_DEVIN_API_SERVER,
  };
}

/** Top-level `key = "string"` pairs only; reading stops at the first `[table]`. */
function parseTomlStrings(contents: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of contents.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) break;
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^([a-z0-9_]+)\s*=\s*"([^"]*)"/iu.exec(trimmed);
    if (match?.[1] && match[2] !== undefined) values[match[1]] = match[2];
  }
  return values;
}

function httpsOrigin(raw: string | undefined): string | undefined {
  const value = secret(raw);
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.origin : undefined;
  } catch {
    return undefined;
  }
}
