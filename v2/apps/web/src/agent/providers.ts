import {
  type BuiltInProviderKind,
  isBuiltInProvider,
  isDynamicAcpProvider,
  type ListedProviderKind,
  type ProviderDiscovery,
  type ThreadProjection,
  threadOccupiesWorktree,
} from "@zli-v2/contracts";

/** Picker order. */
export const SELECTABLE_PROVIDERS = [
  "codex",
  "claude-code",
  "cursor-agent",
  "droid",
  "opencode",
  "gemini",
  "copilot",
  "kimi",
  "qwen",
  "goose",
  "grok",
  "devin",
  "antigravity",
  "vibe",
] as const satisfies readonly ListedProviderKind[];

const FALLBACK_NAMES: Record<(typeof SELECTABLE_PROVIDERS)[number], string> = {
  codex: "Codex",
  "claude-code": "Claude Code",
  "cursor-agent": "Grok Build",
  droid: "Droid",
  opencode: "OpenCode",
  gemini: "Gemini",
  copilot: "GitHub Copilot",
  kimi: "Kimi Code",
  qwen: "Qwen Code",
  goose: "Goose",
  grok: "Grok CLI (legacy)",
  devin: "Devin",
  antigravity: "Antigravity",
  vibe: "Mistral Vibe",
};

/** What to run to sign in, for the agents whose login ZLI can read. Claude Code and Gemini ask on first start. */
const SIGN_IN: Partial<Record<ListedProviderKind, string>> = {
  "claude-code": "claude",
  codex: "codex login",
  gemini: "gemini",
  grok: "grok login",
  devin: "devin auth login",
  vibe: "vibe --setup",
};

export function signInCommand(provider: ListedProviderKind): string | undefined {
  return SIGN_IN[provider];
}

/** Installed, and not known to be signed out. An agent whose login ZLI cannot read counts as ready. */
export function agentReady(entry: ProviderDiscovery): boolean {
  return entry.status === "found" && entry.login?.status !== "signed-out";
}

/** "pro" reads as "Pro". Plans come from the CLI's own files, so unknown names pass through. */
export function planLabel(plan: string): string {
  return plan
    .split(/[\s_-]+/u)
    .filter(Boolean)
    .map((word) => word[0]?.toUpperCase() + word.slice(1))
    .join(" ");
}

export function isSelectableProvider(provider: string): provider is ListedProviderKind {
  return (SELECTABLE_PROVIDERS as readonly string[]).includes(provider) || isDynamicAcpProvider(provider);
}

export function listedDiscoveries(providers: readonly ProviderDiscovery[] | undefined): ProviderDiscovery[] {
  return (providers ?? []).filter((entry) => isSelectableProvider(entry.provider));
}

export function providerDisplayName(provider: string, providers: readonly ProviderDiscovery[] | undefined): string {
  const match = providers?.find((entry) => entry.provider === provider);
  if (match) return match.displayName;
  if (isBuiltInProvider(provider)) return FALLBACK_NAMES[provider as BuiltInProviderKind];
  if (provider.startsWith("acp:")) return provider.slice(4);
  return provider;
}

/** Prefer a CLI that discovery already found. Otherwise show the first listed row so its error is visible. */
export function preferredProvider(providers: readonly ProviderDiscovery[]): ListedProviderKind | undefined {
  return providers.find((entry) => entry.status === "found")?.provider ?? providers[0]?.provider;
}

export function worktreeProviderLabel(
  threads: readonly { worktreeId: string; provider: string; status?: ThreadProjection["status"] }[],
  worktreeId: string,
  providers: readonly ProviderDiscovery[] | undefined,
): string | undefined {
  const names: string[] = [];
  for (const thread of threads) {
    if (thread.worktreeId !== worktreeId || !isSelectableProvider(thread.provider)) continue;
    if (thread.status && !threadOccupiesWorktree(thread.status)) continue;
    const name = providerDisplayName(thread.provider, providers);
    if (!names.includes(name)) names.push(name);
  }
  return names.length > 0 ? names.join(", ") : undefined;
}
