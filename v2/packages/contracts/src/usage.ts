import * as z from "zod";

import { ListedProviderKind } from "./provider.js";

/**
 * How far back the Usage page looks: the last 24 hours, the last 7, 30 or 90 days counting today, or all saved
 * history.
 */
export const USAGE_RANGES = ["24h", "7d", "30d", "90d", "all"] as const;
export const UsageRange = z.enum(USAGE_RANGES);
export type UsageRange = z.infer<typeof UsageRange>;

/** The agents whose session logs ZLI reads for usage. */
export const USAGE_LOG_PROVIDERS = ["claude-code", "codex", "devin", "droid", "vibe"] as const;
export const UsageLogProvider = z.enum(USAGE_LOG_PROVIDERS);
export type UsageLogProvider = z.infer<typeof UsageLogProvider>;

/**
 * Every agent whose local logs hold token counts. `USAGE_LOG_PROVIDERS` stays as it was, since an older window or
 * phone refuses a report or settings that name an agent it does not list; the newer ones appear only in fields it
 * ignores.
 */
export const USAGE_AGENTS = [
  ...USAGE_LOG_PROVIDERS,
  "opencode",
  "gemini",
  "antigravity",
  "copilot",
  "kimi",
  "qwen",
  "grok",
  "goose",
] as const;
export const UsageAgent = z.enum(USAGE_AGENTS);
export type UsageAgent = z.infer<typeof UsageAgent>;

const Count = z.number().int().nonnegative();
const Usd = z.number().nonnegative();
/** Dollars per million tokens. */
const PerMillion = z.number().nonnegative().max(100_000);

/**
 * Tokens split the way they are billed. `input` excludes cached input. `reasoning` is already inside
 * `output`; it is shown on its own but never added again.
 */
export const UsageTokens = z.object({
  input: Count,
  output: Count,
  cacheRead: Count,
  cacheWrite: Count,
  reasoning: Count,
  /** The part of `cacheWrite` kept for an hour, which Anthropic bills higher; the rest is kept for 5 minutes. */
  cacheWrite1h: Count.optional(),
});
export type UsageTokens = z.infer<typeof UsageTokens>;

/** Cost covers only the tokens of models with a known price; `unpricedTokens` counts the rest. */
const Spend = {
  tokens: UsageTokens,
  costUsd: Usd,
  unpricedTokens: Count,
  /** Model requests counted, after copies of the same request were merged. */
  requests: Count,
  /** The part of `costUsd` that fast mode or the priority tier added over the standard price. */
  premiumUsd: Usd,
  /** What cache reads saved against paying the full input price for the same tokens. Not part of `costUsd`. */
  cacheSavingsUsd: Usd,
  /** The part of `costUsd` taken from the cost the agent wrote in its own log rather than worked out from tokens. */
  reportedUsd: Usd,
};

export const UsageProviderSlice = z.object({ provider: ListedProviderKind, tokens: Count, costUsd: Usd });
export type UsageProviderSlice = z.infer<typeof UsageProviderSlice>;

export const UsageDay = z.object({
  /** The local calendar day, YYYY-MM-DD, or the local hour, YYYY-MM-DDTHH, when the report is by hour. */
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}(?:T\d{2})?$/u),
  tokens: Count,
  costUsd: Usd,
  providers: z.array(UsageProviderSlice).max(20),
});
export type UsageDay = z.infer<typeof UsageDay>;

export const UsageProviderRow = z.object({ provider: ListedProviderKind, ...Spend });
export type UsageProviderRow = z.infer<typeof UsageProviderRow>;

export const UsageModelRow = z.object({
  provider: ListedProviderKind,
  model: z.string().min(1).max(200),
  ...Spend,
  /** False when ZLI has no price for this model; its cost is then unknown, not zero. */
  priced: z.boolean(),
  /** True when the price comes from the person's own setting. */
  customPrice: z.boolean(),
  /** The logged model names counted under this row because the person mapped them to it. */
  mappedFrom: z.array(z.string().max(200)).max(50),
});
export type UsageModelRow = z.infer<typeof UsageModelRow>;

/** One folder read for usage, and how many log files it held. */
export const UsageSourceRow = z.object({
  provider: UsageLogProvider,
  dir: z.string().max(4_000),
  /** Where the folder comes from: the agent's usual home, a saved account, or one the person added. */
  origin: z.enum(["default", "account", "custom"]),
  files: Count,
});
export type UsageSourceRow = z.infer<typeof UsageSourceRow>;

/** Where a counted folder comes from. "detected": found by its structure, such as a second Claude Code home. */
export const UsageFolderOrigin = z.enum(["default", "account", "detected", "custom"]);
export type UsageFolderOrigin = z.infer<typeof UsageFolderOrigin>;

/** One agent home or log folder ZLI knows, counted or turned off. */
export const UsageFolder = z.object({
  provider: UsageAgent,
  dir: z.string().max(4_000),
  origin: UsageFolderOrigin,
  /** The saved account whose folder this is. */
  accountId: z.string().max(100).optional(),
  files: Count,
  /** False when the person turned the folder off; it is then not read or counted. */
  on: z.boolean(),
  /** Logs here that say their own token counts are incomplete. */
  partialFiles: Count.optional(),
});
export type UsageFolder = z.infer<typeof UsageFolder>;

/** Names one agent's folder. Two agents can keep their logs in the same home, and each is turned off on its own. */
export function usageFolderKey(folder: Pick<UsageFolder, "provider" | "dir">): string {
  return `${folder.provider}:${folder.dir}`;
}

/** Use in the report's range from one login or home. */
export const UsageAccountRow = z.object({
  provider: UsageAgent,
  dir: z.string().max(4_000).optional(),
  origin: UsageFolderOrigin.optional(),
  accountId: z.string().max(100).optional(),
  /**
   * How the latest logged request was signed in, when the log says: a plan login, an API key, or a custom endpoint
   * such as a proxy.
   */
  billing: z.enum(["plan", "key", "endpoint"]).optional(),
  ...Spend,
});
export type UsageAccountRow = z.infer<typeof UsageAccountRow>;

const UsagePeriodTotal = z.object({ from: z.string(), ...Spend });

/** Calendar periods up to now, whatever range the report covers. Weeks start on Monday. */
export const UsageGlance = z.object({ today: UsagePeriodTotal, week: UsagePeriodTotal, month: UsagePeriodTotal });
export type UsageGlance = z.infer<typeof UsageGlance>;

/** Where model prices came from for this report. */
export const UsagePrices = z.object({
  /** "live": LiteLLM's price list fetched recently; "saved": the last list fetched; "builtin": ZLI's own list. */
  source: z.enum(["live", "saved", "builtin"]),
  /** When the list in use was fetched. */
  fetchedAt: z.string().optional(),
});
export type UsagePrices = z.infer<typeof UsagePrices>;

export const UsageReport = z.object({
  range: UsageRange,
  timeZone: z.string().max(100),
  /** Bars are days, or hours for the 24-hour range. */
  resolution: z.enum(["day", "hour"]),
  /** First and last day covered. `from` is missing only for "all" when nothing was found. */
  from: z.string().optional(),
  to: z.string(),
  /** The first day of any saved use, in or out of this range. Missing when there is none. */
  historyFrom: z.string().optional(),
  days: z.array(UsageDay).max(4_000),
  providers: z.array(UsageProviderRow).max(20),
  models: z.array(UsageModelRow).max(300),
  totals: z.object(Spend),
  /** Session log files read for this report. */
  files: Count,
  /** Log files no longer on disk whose saved use still counts. */
  savedFiles: Count,
  sources: z.array(UsageSourceRow).max(200),
  prices: UsagePrices,
  /** When the logs were last checked. */
  generatedAt: z.string(),
  glance: UsageGlance.optional(),
  accounts: z.array(UsageAccountRow).max(300).optional(),
  /** Every folder ZLI knows, with the ones turned off. `sources` lists only what an older window can read. */
  folders: z.array(UsageFolder).max(300).optional(),
  /** The time of the newest counted request. */
  lastRequestAt: z.string().optional(),
});
export type UsageReport = z.infer<typeof UsageReport>;

/** A price the person set for a model, in dollars per million tokens. Cache prices default to the input price. */
export const UsageModelPrice = z.object({
  input: PerMillion,
  output: PerMillion,
  cacheRead: PerMillion.optional(),
  cacheWrite: PerMillion.optional(),
});
export type UsageModelPrice = z.infer<typeof UsageModelPrice>;

const ModelName = z.string().trim().min(1).max(200);

/** How the Usage page reads and prices the agents' logs. Kept by the runtime in its own data folder. */
export const UsageSettings = z.object({
  /** Agents whose logs are left out. Their folders are not read. */
  excludedProviders: z.array(UsageLogProvider).max(USAGE_LOG_PROVIDERS.length),
  /** More folders to read, for agents run with a custom home such as CLAUDE_CONFIG_DIR or CODEX_HOME. */
  extraDirs: z.array(z.object({ provider: UsageLogProvider, dir: z.string().trim().min(1).max(4_000) })).max(50),
  /** Prices that replace the listed ones, by logged model name. */
  prices: z.record(ModelName, UsageModelPrice),
  /** Logged model names counted as another model, such as a preview id mapped to its release. */
  aliases: z.record(ModelName, ModelName),
  /** How long use from deleted log files is kept, in days, or "unlimited". */
  historyDays: z.union([z.number().int().min(1).max(36_500), z.literal("unlimited")]),
  /** Folders turned off, each by its `usageFolderKey`. */
  offFolders: z.array(z.string().min(1).max(4_100)).max(300).optional(),
  /** Agents left out that are not in `USAGE_LOG_PROVIDERS`. */
  excludedAgents: z.array(UsageAgent).max(USAGE_AGENTS.length).optional(),
});
export type UsageSettings = z.infer<typeof UsageSettings>;

export const DEFAULT_USAGE_SETTINGS: UsageSettings = {
  excludedProviders: [],
  extraDirs: [],
  prices: {},
  aliases: {},
  historyDays: "unlimited",
};

/** Handled directly by the runtime server, which reads the agents' own session logs; never stored as events. */
export const UsageCommand = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("usage.read"),
    range: UsageRange,
    /** The IANA zone days are counted in. Defaults to the runtime's own. */
    timeZone: z.string().min(1).max(100).optional(),
  }),
  z.object({ type: z.literal("usage.settings.read") }),
  z.object({ type: z.literal("usage.settings.save"), settings: UsageSettings }),
]);
export type UsageCommand = z.infer<typeof UsageCommand>;
export const USAGE_COMMAND_TYPES = ["usage.read", "usage.settings.read", "usage.settings.save"] as const;
