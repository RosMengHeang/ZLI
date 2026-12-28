import type {
  Account,
  AccountListResult,
  PlanLimitReading,
  PlanLimitsResult,
  PlanLimitWindow,
  UsageRange,
  UsageReport,
} from "@zli-v2/contracts";

import type { RemoteLink } from "./link.js";
import { groupBy } from "./listIndex.js";
import type { Tone } from "./views.js";

export type Read<T> = { kind: "loaded"; value: T } | { kind: "failed"; message: string };

async function read<T>(link: Pick<RemoteLink, "command">, command: Record<string, unknown> & { type: string }) {
  try {
    const response = await link.command(command);
    if (!response.accepted) return { kind: "failed", message: response.error.message } as Read<T>;
    return { kind: "loaded", value: response.result as T } as Read<T>;
  } catch (cause) {
    return {
      kind: "failed",
      message: cause instanceof Error ? cause.message : "The desktop did not answer.",
    } as Read<T>;
  }
}

export function readLimits(link: Pick<RemoteLink, "command">, refresh = false) {
  return read<PlanLimitsResult>(link, { type: "limits.read", ...(refresh ? { refresh: true } : {}) });
}

export function readAccounts(link: Pick<RemoteLink, "command">) {
  return read<AccountListResult>(link, { type: "accounts.list" });
}

export function readUsage(link: Pick<RemoteLink, "command">, range: UsageRange) {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return read<UsageReport>(link, { type: "usage.read", range, ...(timeZone ? { timeZone } : {}) });
}

/** "5-hour", "Weekly", or the model the window covers, as the desktop names limit windows. */
export function windowLabel(window: Pick<PlanLimitWindow, "durationMinutes" | "scope" | "kind">): string {
  const length =
    window.durationMinutes === 300
      ? "5-hour"
      : window.durationMinutes === 10_080
        ? "Weekly"
        : window.durationMinutes === 1_440
          ? "Daily"
          : window.durationMinutes === 43_200 || (window.durationMinutes ?? 0) > 40_000
            ? "Monthly"
            : window.kind === "spend"
              ? "Spend"
              : undefined;
  if (length && window.scope) return `${length} · ${window.scope}`;
  return length ?? window.scope ?? "Plan";
}

/** A plan's own windows, then one group per pool it falls back to, such as Droid Core, shortest window first. */
export function windowGroups(windows: readonly PlanLimitWindow[]): { title?: string; windows: PlanLimitWindow[] }[] {
  const pools = groupBy(windows, (window) => (window.kind === "fallback" ? window.scope : undefined));
  const own = windows.filter((window) => window.kind !== "fallback" || !window.scope);
  return [
    ...(own.length > 0 ? [{ windows: own }] : []),
    ...[...pools].map(([title, pool]) => ({
      title,
      windows: pool.sort((left, right) => (left.durationMinutes ?? 0) - (right.durationMinutes ?? 0)),
    })),
  ];
}

/** Green with room to spare, amber close to the limit, red at it. */
export function limitTone(usedPercent: number): Tone {
  if (usedPercent >= 90) return "red";
  if (usedPercent >= 70) return "amber";
  return "green";
}

/** Readings worth a card: signed in, with at least one window or a reason there is none. */
export function shownReadings(result: PlanLimitsResult | undefined): PlanLimitReading[] {
  return (result?.readings ?? []).filter((reading) => reading.windows.length > 0 || reading.state !== "signed-out");
}

/** Which login a reading is for, as the desktop names it. An agent with only its usual login needs no name. */
export function loginName(
  reading: Pick<PlanLimitReading, "provider" | "accountId">,
  readings: readonly Pick<PlanLimitReading, "provider" | "accountId">[],
  accounts: readonly Pick<Account, "id" | "label">[],
): string | undefined {
  const label = accounts.find((account) => account.id === reading.accountId)?.label;
  if (label) return label;
  const logins = readings.filter((other) => other.provider === reading.provider);
  if (logins.length < 2) return undefined;
  if (reading.accountId === "usual") return "Usual login";
  // A desktop from before phones could read the names still sends every login's limits.
  const saved = logins.filter((other) => other.accountId !== "usual");
  const at = saved.findIndex((other) => other.accountId === reading.accountId);
  return saved.length > 1 ? `Saved login ${at + 1}` : "Saved login";
}

export function formatUsd(value: number): string {
  if (value === 0) return "$0";
  if (value < 0.01) return "<$0.01";
  if (value < 100) return `$${value.toFixed(2)}`;
  return `$${Math.round(value).toLocaleString("en-US")}`;
}

export function formatTokens(value: number): string {
  if (value < 1_000) return value.toLocaleString("en-US");
  if (value < 1_000_000) return `${(value / 1_000).toFixed(value < 10_000 ? 1 : 0)}K`;
  if (value < 1_000_000_000) return `${(value / 1_000_000).toFixed(value < 10_000_000 ? 1 : 0)}M`;
  return `${(value / 1_000_000_000).toFixed(1)}B`;
}

export function totalTokens(tokens: UsageReport["totals"]["tokens"]): number {
  return tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite + tokens.reasoning;
}
