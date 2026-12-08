import type { ProviderDiscovery, ProviderModelOption, ThreadProjection } from "@zli-v2/contracts";

const LABELS: Readonly<Record<string, string>> = {
  off: "Off",
  on: "On",
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};

export function reasoningLabel(level: string): string {
  return LABELS[level.toLowerCase()] ?? level;
}

/**
 * The levels the chat's current model takes. A model's own list wins, then what the session
 * reported when it started, then the agent's list for models that name none.
 */
export function reasoningLevels(
  models: readonly ProviderModelOption[] | undefined,
  model: string | undefined,
  capabilities: ThreadProjection["capabilities"],
  discovery: ProviderDiscovery | undefined,
): { levels: readonly string[]; defaultLevel?: string | undefined } {
  const entry = model ? models?.find((option) => option.id === model) : undefined;
  if (entry?.reasoningEfforts) return { levels: entry.reasoningEfforts, defaultLevel: entry.defaultReasoningEffort };
  if (capabilities.reasoningEfforts?.length) return { levels: capabilities.reasoningEfforts };
  return { levels: discovery?.status === "found" ? (discovery.reasoningEfforts ?? []) : [] };
}

/**
 * The level a chat starts on: Medium for every agent whose model offers it. Without Medium the agent runs at its
 * own default.
 */
export function startingReasoningLevel(levels: readonly string[]): string | undefined {
  return levels.find((level) => level.toLowerCase() === "medium");
}

/**
 * What each agent calls it: Claude Code sets an effort level, Codex a reasoning level. Other agents read
 * as reasoning.
 */
export function reasoningNoun(provider: string | undefined): string {
  return provider === "claude-code" ? "Effort" : "Reasoning";
}

/** One line on what a level trades, so a pick says more than a word. Unknown levels show none. */
const LEVEL_HINTS: Readonly<Record<string, string>> = {
  off: "Answers straight away",
  none: "Answers straight away",
  minimal: "Barely thinks. Fastest",
  low: "Quick answers for small tasks",
  medium: "Balanced for everyday work",
  high: "Thinks longer on hard problems",
  xhigh: "Thinks the longest. Slower",
  max: "No limit on thinking. Slowest",
};

export function reasoningHint(level: string | undefined): string | undefined {
  return level ? LEVEL_HINTS[level.toLowerCase()] : undefined;
}
