import type { PluginPrompt, SharedPrompt } from "@zli-v2/contracts";

/** Saved on this computer only. Shared prompts come from the project's zli.json. */
export type PersonalPrompt = { id: string; name: string; prompt: string };

export type SavedPrompt = {
  key: string;
  name: string;
  prompt: string;
  source: "shared" | "personal" | "plugin";
};

/**
 * Shared prompts first, in zli.json order, then personal ones in the order they were saved, then plugin
 * prompts named plugin:prompt as Claude Code shows them.
 */
export function combinePrompts(
  shared: readonly SharedPrompt[],
  personal: readonly PersonalPrompt[],
  plugin: readonly PluginPrompt[] = [],
): SavedPrompt[] {
  return [
    ...shared.map((entry, index) => ({
      key: `shared:${index}`,
      name: entry.name,
      prompt: entry.prompt,
      source: "shared" as const,
    })),
    ...personal.map((entry) => ({
      key: `personal:${entry.id}`,
      name: entry.name,
      prompt: entry.prompt,
      source: "personal" as const,
    })),
    ...plugin.map((entry) => ({
      key: `plugin:${entry.plugin}:${entry.name}`,
      name: `${entry.plugin}:${entry.name}`,
      prompt: entry.prompt,
      source: "plugin" as const,
    })),
  ];
}

/** Prompts whose name starts with the query come first, then names that contain it, then prompt text. */
export function matchPrompts(prompts: readonly SavedPrompt[], query: string): SavedPrompt[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...prompts];
  const rank = (entry: SavedPrompt) => {
    const name = entry.name.toLowerCase();
    if (name.startsWith(needle)) return 0;
    if (name.includes(needle)) return 1;
    if (entry.prompt.toLowerCase().includes(needle)) return 2;
    return -1;
  };
  return prompts
    .map((entry, index) => ({ entry, index, rank: rank(entry) }))
    .filter((item) => item.rank >= 0)
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map((item) => item.entry);
}
