import type { ThreadUsageRecord } from "@zli-v2/contracts";

/** How full the context window is, with what the turn that reported it read and wrote when it says so. */
export type ContextUsage = {
  tokens: number;
  window?: number;
  turn?: {
    input?: number;
    cached?: number;
    output?: number;
    /** Most of a large input was resent without the prompt cache. Never set on a thread's first turn, which starts with an empty cache. */
    cacheMissed?: boolean;
  };
  /** When the prompt cache runs out, in epoch milliseconds. Only Claude reports it. */
  cacheExpiresAt?: number;
  /** When the agent reported this, in epoch milliseconds. */
  reportedAt?: number;
};

/** Below this many input tokens a missed cache costs too little to point out. */
const CACHE_MISS_MIN_INPUT = 20_000;
const CACHE_MISS_SHARE = 0.5;

/** The share of input tokens served from the prompt cache, from 0 to 1. */
export function cachedShare(turn: { input?: number; cached?: number }): number | undefined {
  if (!turn.input) return undefined;
  return Math.min(1, (turn.cached ?? 0) / turn.input);
}

/**
 * The newest context an agent reported. A zero is skipped: older ZLI versions stored one when the agent gave no
 * count. `compactedAt` leaves out reports from before a compaction, whose context is gone.
 */
export function latestContext(
  records: readonly ThreadUsageRecord[],
  compactedAt?: number | undefined,
): ContextUsage | undefined {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const usage = records[index]?.usage;
    if (!usage?.contextTokens) continue;
    const reportedAt = Date.parse(records[index]?.recordedAt ?? "");
    if (compactedAt !== undefined && reportedAt < compactedAt) return undefined;
    const share = cachedShare({
      ...(usage.inputTokens !== undefined ? { input: usage.inputTokens } : {}),
      ...(usage.cachedInputTokens !== undefined ? { cached: usage.cachedInputTokens } : {}),
    });
    const cacheMissed =
      index > 0 && (usage.inputTokens ?? 0) >= CACHE_MISS_MIN_INPUT && share !== undefined && share < CACHE_MISS_SHARE;
    const turn = {
      ...(usage.inputTokens !== undefined ? { input: usage.inputTokens } : {}),
      ...(usage.cachedInputTokens ? { cached: usage.cachedInputTokens } : {}),
      ...(usage.outputTokens !== undefined ? { output: usage.outputTokens } : {}),
      ...(cacheMissed ? { cacheMissed: true } : {}),
    };
    return {
      tokens: usage.contextTokens,
      ...(usage.contextWindow ? { window: usage.contextWindow } : {}),
      ...(Object.keys(turn).length > 0 ? { turn } : {}),
      ...(usage.promptCacheExpiresAt !== undefined ? { cacheExpiresAt: usage.promptCacheExpiresAt } : {}),
      ...(Number.isNaN(reportedAt) ? {} : { reportedAt }),
    };
  }
  return undefined;
}

export function formatTokens(count: number): string {
  if (count < 1_000) return String(count);
  if (count < 1_000_000) return `${trimZero((count / 1_000).toFixed(count < 10_000 ? 1 : 0))}k`;
  if (count < 1_000_000_000) return `${trimZero((count / 1_000_000).toFixed(count < 10_000_000 ? 2 : 1))}M`;
  return `${trimZero((count / 1_000_000_000).toFixed(count < 10_000_000_000 ? 2 : 1))}B`;
}

function trimZero(value: string): string {
  return value.includes(".") ? value.replace(/\.?0+$/u, "") : value;
}
