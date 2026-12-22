import type { RuntimeProjection, ThreadProjection } from "@zli-v2/contracts";

import { agentTitle, buddySide } from "./views.js";

export type UsageLimit = NonNullable<ThreadProjection["usageLimit"]>;

/** The message the desktop sends when a person continues a chat after its limit reset. */
export const CONTINUE_MESSAGE = "Continue where you left off.";

/** "2h 10m", as the desktop's limit countdown reads. */
export function formatResetIn(resetsAt: string | undefined, now: number): string | undefined {
  if (!resetsAt) return undefined;
  const at = Date.parse(resetsAt);
  if (Number.isNaN(at)) return undefined;
  const minutes = Math.max(0, Math.ceil((at - now) / 60_000));
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days}d ${hours % 24}h` : `${days}d`;
}

export type UsageLimitCopy = {
  /** One short line for a list row. */
  short: string;
  detail: string;
  action?: "resume" | "cancel" | "continue";
};

/** What the phone says about an agent stopped at its plan's limit, matching the desktop's note. */
export function usageLimitCopy(limit: UsageLimit, now: number): UsageLimitCopy {
  const resetAt = limit.resetsAt ? Date.parse(limit.resetsAt) : Number.NaN;
  if (Number.isNaN(resetAt)) {
    return {
      short: "Usage limit reached",
      detail: "The agent didn't say when it resets. Send a message to try again.",
    };
  }
  if (resetAt <= now) {
    return limit.autoResume
      ? { short: "Limit reset, continuing", detail: "Your limit has reset. Continuing now…" }
      : { short: "Limit reset", detail: "Your limit has reset.", action: "continue" };
  }
  const resetIn = formatResetIn(limit.resetsAt, now) ?? "";
  return limit.autoResume
    ? { short: `Continues in ${resetIn}`, detail: `Continues by itself in ${resetIn}.`, action: "cancel" }
    : { short: `Resets in ${resetIn}`, detail: `Resets in ${resetIn}.`, action: "resume" };
}

export type LimitedAgent = { thread: ThreadProjection; limit: UsageLimit; name: string };

/** Agents stopped at a usage limit, for the home screen's "Needs you" list. */
export function limitedAgents(projection: RuntimeProjection | undefined): LimitedAgent[] {
  if (!projection) return [];
  const isBuddys = buddySide(projection);
  return projection.threads.flatMap((thread) =>
    thread.usageLimit && thread.status !== "working" && !isBuddys(thread)
      ? [{ thread, limit: thread.usageLimit, name: agentTitle(thread, projection.providers) }]
      : [],
  );
}
