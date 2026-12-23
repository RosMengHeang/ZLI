import { FIVE_HOUR_WINDOW, type PlanLimitWindow, WEEKLY_WINDOW } from "@zli-v2/contracts";

import { clamp, number, parseJson, record, text } from "./answerFields.js";
import type { LimitRead } from "./PlanLimits.js";

/** What one run of agy printed, or undefined when it could not start. */
export type AgyRun = { code: number | null; stdout: string; stderr: string; timedOut?: boolean };
export type AgyRunner = (args: readonly string[]) => Promise<AgyRun | undefined>;

/** `agy usage` arrived in Antigravity CLI 1.5.22. */
export const AGY_USAGE_ARGS = ["usage", "--json"] as const;
/** The same quota through print mode, for Antigravity CLI before 1.5.22. It starts no turn. */
export const AGY_PRINT_USAGE_ARGS = ["-p", "/usage", "--output-format", "json", "--print-timeout", "30s"] as const;

const UNREACHABLE: LimitRead = {
  state: "error",
  message: "Antigravity did not report the quota. ZLI will try again.",
  windows: [],
};
/** A hung agy holds a process until it is killed, so ZLI waits a bit before starting another. */
const HUNG_BACKOFF_MS = 2 * 60_000;
const HUNG: LimitRead = { ...UNREACHABLE, retryAfterMs: HUNG_BACKOFF_MS, retryAfterKind: "timeout" };
const SIGNED_OUT: LimitRead = { state: "signed-out", message: "Not signed in to Antigravity CLI.", windows: [] };
const API_KEY: LimitRead = {
  state: "unavailable",
  message: "This Antigravity login uses a Gemini API key, which has no plan limits.",
  windows: [],
};

/**
 * Reads the 5-hour and weekly quotas of the Google login in Antigravity CLI, which replaced Gemini
 * CLI. ZLI only runs agy and reads what it prints: the login stays in agy's own keyring entry.
 */
export async function readAntigravityLimits(run: AgyRunner): Promise<LimitRead> {
  const first = await run(AGY_USAGE_ARGS);
  if (first?.timedOut) return HUNG;
  // An agy older than 1.5.22 has no `usage` command, but print mode has reported quota since 1.1.
  const fallback =
    first && first.code !== 0 && jsonAnswer(first.stdout) === undefined ? await run(AGY_PRINT_USAGE_ARGS) : undefined;
  if (fallback?.timedOut) return HUNG;
  const result = fallback ?? first;
  if (!result) return UNREACHABLE;
  const answer = jsonAnswer(result.stdout);
  const read = answer === undefined ? undefined : antigravityLimitRead(answer);
  if (read && read.state === "ok") return read;
  const said = [first, fallback].map((each) => (each ? `${each.stdout}\n${each.stderr}` : "")).join("\n");
  if (/api[\s_-]?key/iu.test(said)) return API_KEY;
  if (/sign(ed)?[\s_-]?in|log(ged)?[\s_-]?in|unauthenticated|not authenticated|credentials/iu.test(said)) {
    return SIGNED_OUT;
  }
  return read ?? UNREACHABLE;
}

/**
 * agy's reading, unless agy cannot report one and Gemini CLI still holds a working login: someone
 * may have installed agy without signing in to it yet.
 */
export async function readGoogleLogin(
  fromAgy: () => Promise<LimitRead>,
  fromGeminiCli: () => Promise<LimitRead>,
): Promise<LimitRead> {
  const agy = await fromAgy();
  if (agy.state === "ok") return agy;
  const geminiCli = await fromGeminiCli();
  if (geminiCli.state === "ok") return geminiCli;
  // Both failed: a backoff Google asked for over HTTP is authoritative for the shared login, so it
  // wins over agy's local timeout backoff (and over a shorter 429), which would retry against the
  // same limit far too soon.
  const serverAsked = (read: LimitRead) =>
    read.state === "error" && read.retryAfterKind !== "timeout" && read.retryAfterMs !== undefined;
  if (serverAsked(geminiCli) && (!serverAsked(agy) || (geminiCli.retryAfterMs ?? 0) > (agy.retryAfterMs ?? 0))) {
    return geminiCli;
  }
  if (
    (agy.state === "signed-out" || agy.state === "unavailable") &&
    (geminiCli.state === "error" || geminiCli.state === "expired")
  ) {
    return geminiCli;
  }
  return agy;
}

/**
 * One window per model group and length, from `command.data.groups[].buckets[]`. Models in a group
 * share a 5-hour and a weekly limit, so the group's name is the window's scope.
 */
export function antigravityLimitRead(body: unknown): LimitRead {
  const groups = record(record(record(body)?.command)?.data)?.groups;
  const byWindow = new Map<string, PlanLimitWindow>();
  for (const value of Array.isArray(groups) ? groups : []) {
    const group = record(value);
    const scope = groupName(group?.name);
    for (const raw of Array.isArray(group?.buckets) ? group.buckets : []) {
      const bucket = record(raw);
      if (!bucket || bucket.disabled === true) continue;
      const remaining = number(bucket.remaining_fraction);
      if (remaining === undefined || remaining < 0 || remaining > 1) continue;
      const durationMinutes = windowLength(bucket.window) ?? windowLength(bucket.id);
      const resetsAt = resetTime(bucket.reset_time);
      const window: PlanLimitWindow = {
        ...(scope ? { scope } : {}),
        ...(durationMinutes ? { durationMinutes } : {}),
        // 1 - 0.42 is 58.00000000000001 in floating point.
        usedPercent: clamp(Math.round((1 - remaining) * 1000) / 10),
        ...(resetsAt ? { resetsAt } : {}),
      };
      // Older ids such as gemini-argon-wtu-weekly can repeat a group's window; the fullest counts.
      const key = `${scope ?? ""}:${durationMinutes ?? bucket.id}`;
      const known = byWindow.get(key);
      if (!known || window.usedPercent > known.usedPercent) byWindow.set(key, window);
    }
  }
  const windows = [...byWindow.values()]
    .sort(
      (left, right) =>
        right.usedPercent - left.usedPercent || (left.durationMinutes ?? 0) - (right.durationMinutes ?? 0),
    )
    .slice(0, 8);
  if (windows.length === 0) {
    return { state: "unavailable", message: "This Antigravity login has no quota limits.", windows: [] };
  }
  return { state: "ok", windows };
}

/** The JSON agy printed. Print mode may write a line before it, so the outermost object is taken. */
function jsonAnswer(stdout: string): unknown {
  const whole = parseJson(stdout.trim());
  if (whole !== undefined) return whole;
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  return start >= 0 && end > start ? parseJson(stdout.slice(start, end + 1)) : undefined;
}

/** "Gemini Models" becomes "Gemini". */
function groupName(value: unknown): string | undefined {
  return text(typeof value === "string" ? value.replace(/\s+models?$/iu, "") : undefined);
}

function windowLength(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  if (/week/iu.test(value)) return WEEKLY_WINDOW;
  if (/(^|[^0-9])5[\s_-]?h|five[\s_-]?hour/iu.test(value)) return FIVE_HOUR_WINDOW;
  return undefined;
}

/** agy sends the zero time, 1970 or year 1, for a bucket nobody has used yet. */
function resetTime(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) && at > Date.UTC(2000, 0, 1) ? new Date(at).toISOString() : undefined;
}
