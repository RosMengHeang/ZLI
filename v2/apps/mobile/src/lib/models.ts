import type { ProviderDiscovery } from "@zli-v2/contracts";

export type FoundProvider = Extract<ProviderDiscovery, { status: "found" }>;

export type ModelOption = {
  provider: string;
  providerName: string;
  id: string | undefined;
  label: string;
  isDefault: boolean;
};

/** Models of one provider, adding a synthetic "Default model" row only when none is flagged as default. */
export function modelOptionsFor(provider: FoundProvider): ModelOption[] {
  const models = provider.models ?? [];
  const listsDefault = models.some((model) => model.isDefault);
  return [
    ...(listsDefault
      ? []
      : [
          {
            provider: provider.provider,
            providerName: provider.displayName,
            id: undefined,
            label: "Default model",
            isDefault: true,
          },
        ]),
    ...models.map((model) => ({
      provider: provider.provider,
      providerName: provider.displayName,
      id: model.id,
      label: model.label,
      isDefault: model.isDefault === true,
    })),
  ];
}

/**
 * Filters models for the picker. Without a query, lists the active provider's models. With a query, searches across
 * every available provider so typing "sonnet" or "gpt-5" finds the model without switching tabs first.
 */
export function filterModelOptions(
  providers: readonly FoundProvider[],
  activeProvider: string | undefined,
  query: string,
): ModelOption[] {
  const terms = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);

  if (terms.length === 0) {
    const selected = providers.find((candidate) => candidate.provider === activeProvider) ?? providers[0];
    return selected ? modelOptionsFor(selected) : [];
  }

  const all = providers.flatMap(modelOptionsFor);
  return all.filter((option) => {
    const haystack = `${option.label} ${option.id ?? ""} ${option.providerName} ${option.provider}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });
}

export type ProviderAccountOption = {
  provider: string;
  accountId: string;
  label: string;
  plan?: string | undefined;
};

/** Group plan-limit readings into unique selectable accounts per provider. */
export function providerAccountsFromReadings(
  readings: readonly { provider: string; accountId: string; plan?: string | undefined }[] | undefined,
): ProviderAccountOption[] {
  if (!readings || readings.length === 0) return [];
  const seen = new Set<string>();
  const result: ProviderAccountOption[] = [];
  for (const reading of readings) {
    const key = `${reading.provider}:${reading.accountId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      provider: reading.provider,
      accountId: reading.accountId,
      label: reading.accountId === "usual" ? "Usual login" : reading.accountId,
      ...(reading.plan ? { plan: reading.plan } : {}),
    });
  }
  return result;
}

/** Two-letter short tag matching desktop's AgentModelPicker rail: "Work" -> "WO", "Client A" -> "CA", "kim@..." -> "KI". */
export function accountTag(label: string): string {
  const trimmed = label.trim();
  if (!trimmed || trimmed.toLowerCase() === "default" || trimmed.toLowerCase() === "your login") return "ME";
  const name = trimmed.includes("@") ? (trimmed.split("@")[0] ?? trimmed) : trimmed;
  const words = name.split(/[\s\p{P}_]+/u).filter(Boolean);
  const letters =
    words.length > 1 ? words.slice(0, 2).map((word) => [...word][0] ?? "") : [...(words[0] ?? "")].slice(0, 2);
  return letters.join("").toUpperCase() || "ME";
}

/** Short 2-letter fallback code for a provider with a single usual account. */
export function providerShortCode(provider: string, displayName: string): string {
  switch (provider) {
    case "claude-code":
      return "CL";
    case "codex":
      return "CX";
    case "droid":
      return "DR";
    case "gemini":
      return "GM";
    case "opencode":
      return "OC";
    case "grok":
      return "GK";
    default:
      return accountTag(displayName);
  }
}
