import {
  FIVE_HOUR_WINDOW,
  type FreeResets,
  MONTHLY_WINDOW,
  type PlanLimitWindow,
  WEEKLY_WINDOW,
} from "@zli-v2/contracts";

import { clamp, number, record, text } from "./answerFields.js";
import type { LimitRead, ResetOutcome } from "./PlanLimits.js";

export type CodexLimitClient = {
  readRateLimits(): Promise<unknown>;
  consumeRateLimitReset(idempotencyKey: string): Promise<unknown>;
  close(): Promise<void>;
};

const READ_TIMEOUT_MS = 20_000;

/**
 * Asks a short-lived Codex app server for the signed-in plan's windows, so limits show for every
 * account even when no chat runs. Codex reads its own login; ZLI never opens auth.json.
 */
export async function readCodexLimits(
  connect: () => Promise<Pick<CodexLimitClient, "readRateLimits" | "close">>,
): Promise<LimitRead> {
  try {
    return codexLimitRead(await askCodex(connect, (client) => client.readRateLimits()));
  } catch (error) {
    return codexFailure(error);
  }
}

/** Spends one free reset through Codex itself. Throws when Codex did not confirm what happened. */
export async function spendCodexReset(
  connect: () => Promise<Pick<CodexLimitClient, "consumeRateLimitReset" | "close">>,
  idempotencyKey: string,
): Promise<ResetOutcome> {
  const answer = record(await askCodex(connect, (client) => client.consumeRateLimitReset(idempotencyKey)));
  switch (answer?.outcome) {
    case "reset":
    // An earlier try with this key went through, though its answer never arrived.
    case "alreadyRedeemed":
      return "reset";
    case "nothingToReset":
      return "nothing-to-reset";
    case "noCredit":
      return "none-left";
    default:
      throw new Error("Codex sent an unexpected answer.");
  }
}

async function askCodex<Client extends { close(): Promise<void> }>(
  connect: () => Promise<Client>,
  ask: (client: Client) => Promise<unknown>,
): Promise<unknown> {
  let client: Client | undefined;
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  try {
    return await Promise.race([
      (async () => {
        const connected = await connect();
        if (timedOut) {
          await connected.close().catch(() => undefined);
          return undefined;
        }
        client = connected;
        return ask(client);
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error("Codex took too long to answer."));
        }, READ_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    await client?.close().catch(() => undefined);
  }
}

/** Accepts the current camelCase answer and the snake_case one Codex 0.48 to 0.55 sent. */
export function codexLimitRead(raw: unknown): LimitRead {
  const answer = record(raw);
  const byId = record(answer?.rateLimitsByLimitId);
  const snapshot = record(byId?.codex) ?? record(answer?.rateLimits) ?? record(answer?.rate_limits);
  const plan = text(snapshot?.planType) ?? text(snapshot?.plan_type);
  // Slots say nothing about length: a weekly-only plan sends its week as `primary`. Only a window
  // without a length falls back to its slot, and free and Go plans count by the month.
  const primaryLength = plan === "free" || plan === "go" ? MONTHLY_WINDOW : FIVE_HOUR_WINDOW;
  const windows = [codexWindow(snapshot?.primary, primaryLength), codexWindow(snapshot?.secondary, WEEKLY_WINDOW)]
    .filter((window): window is PlanLimitWindow => window !== undefined)
    .sort((left, right) => (left.durationMinutes ?? 0) - (right.durationMinutes ?? 0));
  if (windows.length === 0) {
    return {
      state: "unavailable",
      message: "This Codex login has no plan limits. API keys are billed by use instead.",
      windows: [],
      ...(plan ? { plan } : {}),
    };
  }
  const freeResets = codexFreeResets(answer?.rateLimitResetCredits);
  return { state: "ok", windows, ...(plan ? { plan } : {}), ...(freeResets ? { freeResets } : {}) };
}

/** Codex may list fewer resets than it counts, so the count is what to trust. Older versions send neither. */
function codexFreeResets(value: unknown): FreeResets | undefined {
  const summary = record(value);
  const available = number(summary?.availableCount);
  if (available === undefined || available < 0) return undefined;
  const expiries = (Array.isArray(summary?.credits) ? summary.credits : [])
    .map(record)
    .filter((credit) => credit?.status === "available")
    .map((credit) => number(credit?.expiresAt))
    .filter((at): at is number => at !== undefined && at > 0);
  return {
    available: Math.floor(available),
    ...(available > 0 && expiries.length > 0
      ? { expiresAt: new Date(Math.min(...expiries) * 1000).toISOString() }
      : {}),
  };
}

function codexWindow(value: unknown, fallbackMinutes: number): PlanLimitWindow | undefined {
  const window = record(value);
  if (!window) return undefined;
  const used = number(window.usedPercent) ?? number(window.used_percent);
  if (used === undefined) return undefined;
  const minutes = number(window.windowDurationMins) ?? number(window.window_minutes);
  const resetsAt = number(window.resetsAt) ?? number(window.resets_at);
  return {
    usedPercent: clamp(used),
    durationMinutes: minutes && minutes > 0 ? Math.round(minutes) : fallbackMinutes,
    // Codex sends Unix seconds.
    ...(resetsAt && resetsAt > 0 ? { resetsAt: new Date(resetsAt * 1000).toISOString() } : {}),
  };
}

function codexFailure(error: unknown): LimitRead {
  const message = error instanceof Error ? error.message : String(error);
  if (/not (logged|signed) in|login|unauthori[sz]ed|auth/iu.test(message)) {
    return { state: "signed-out", message: "Not signed in to Codex.", windows: [] };
  }
  if (/not found|ENOENT|was not found/iu.test(message)) {
    return { state: "unavailable", message: "Codex is not installed.", windows: [] };
  }
  return { state: "error", message: "Codex did not report its limits. ZLI will try again.", windows: [] };
}
