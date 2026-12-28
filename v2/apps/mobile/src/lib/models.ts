import type { Account, PlanLimitReading, ProviderDiscovery } from "@zli-v2/contracts";

import { loginName } from "./usage.js";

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

/**
 * The account a model in the picker runs on. The agent that is open there gives its own account. A search also lists
 * other agents' models, and one of the chat's own agent keeps the chat's account.
 */
export function accountForModel(
  provider: string,
  open: { provider: string; accountId: string | undefined } | undefined,
  chat: { provider: string; accountId?: string | undefined },
): string | undefined {
  if (open?.provider === provider && open.accountId) return open.accountId;
  return provider === chat.provider ? chat.accountId : undefined;
}

export type ProviderAccountOption = {
  provider: string;
  accountId: string;
  label: string;
  plan?: string | undefined;
};

/** Group plan-limit readings into unique selectable accounts per provider, named as the desktop names them. */
export function providerAccountsFromReadings(
  readings: readonly Pick<PlanLimitReading, "provider" | "accountId" | "plan">[],
  accounts: readonly Pick<Account, "id" | "label">[],
): ProviderAccountOption[] {
  const unique = [
    ...new Map(readings.map((reading) => [`${reading.provider}:${reading.accountId}`, reading])).values(),
  ];
  return unique.map((reading) => ({
    provider: reading.provider,
    accountId: reading.accountId,
    label: loginName(reading, unique, accounts) ?? (reading.accountId === "usual" ? "Usual login" : "Saved login"),
    ...(reading.plan ? { plan: reading.plan } : {}),
  }));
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
