/**
 * List prices per model, in US dollars per million tokens.
 *
 * Source: the published API price pages of Anthropic (https://platform.claude.com/docs/en/about-claude/pricing)
 * and OpenAI (https://openai.com/api/pricing), as collected in LiteLLM's model_prices_and_context_window.json
 * (https://github.com/BerriAI/litellm), checked 2026-12-22. Anthropic models retired before that list
 * (Claude 3 and 4.0/4.1) use the prices Anthropic published while they were served.
 *
 * These are pay-as-you-go API prices. On a subscription plan nothing is billed per token, so the cost
 * reads as what the same work would cost through the API. A model missing here is counted in tokens and
 * its cost shows as unknown; nothing is guessed.
 */
export type ModelPrice = {
  input: number;
  output: number;
  cacheRead: number;
  /** Anthropic's 5-minute cache write; OpenAI's cache write where it bills one, else the input price. */
  cacheWrite: number;
  /** Anthropic's 1-hour cache write. */
  cacheWrite1h?: number;
  /** Fast mode (Claude) or the priority tier (OpenAI) bills every token at this multiple. */
  fast?: number;
  /** A request whose prompt is longer than `above` tokens bills input and cache at `inputX`, output at `outputX`. */
  longContext?: { above: number; inputX: number; outputX: number };
};

/** Anthropic: cache writes are 1.25x input (5 minutes) and 2x (1 hour); reads are a per-model fraction. */
function claude(input: number, output: number, cacheRead: number, extra: Partial<ModelPrice> = {}): ModelPrice {
  return { input, output, cacheRead, cacheWrite: input * 1.25, cacheWrite1h: input * 2, ...extra };
}

/** OpenAI: cached input reads at the given rate; writes, where billed, are 1.25x input. */
function openai(input: number, output: number, cacheRead: number, extra: Partial<ModelPrice> = {}): ModelPrice {
  return { input, output, cacheRead, cacheWrite: input, ...extra };
}

const OPENAI_LONG = { above: 272_000, inputX: 2, outputX: 1.5 };
/** The GPT-6 and 5.6 families bill cache writes and double input past 272K tokens; priority is 2x. */
function gpt6(input: number, output: number, cacheRead: number): ModelPrice {
  return openai(input, output, cacheRead, { cacheWrite: input * 1.25, fast: 2, longContext: OPENAI_LONG });
}

export const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  // Anthropic
  "claude-fable-5-2": claude(8, 40, 0.2, { fast: 2 }),
  "claude-mythos-5-2": claude(8, 40, 0.2, { fast: 2 }),
  "claude-fable-5-1": claude(10, 50, 0.25),
  "claude-mythos-5-1": claude(10, 50, 0.25),
  "claude-fable-5": claude(10, 50, 1),
  "claude-mythos-5": claude(10, 50, 1),
  "claude-opus-5-6": claude(4, 20, 0.2),
  "claude-opus-5-5": claude(4, 20, 0.2, { fast: 2 }),
  "claude-opus-5": claude(5, 25, 0.5, { fast: 2 }),
  "claude-opus-4-8": claude(5, 25, 0.5, { fast: 2 }),
  "claude-opus-4-7": claude(5, 25, 0.5),
  "claude-opus-4-6": claude(5, 25, 0.5),
  "claude-opus-4-5": claude(5, 25, 0.5),
  "claude-opus-4-1": claude(15, 75, 1.5),
  "claude-opus-4": claude(15, 75, 1.5),
  "claude-sonnet-5-6": claude(2, 10, 0.1),
  "claude-sonnet-5-5": claude(2, 10, 0.1),
  "claude-sonnet-5": claude(2, 10, 0.2),
  "claude-sonnet-4-6": claude(3, 15, 0.3),
  "claude-sonnet-4-5": claude(3, 15, 0.3, { longContext: { above: 200_000, inputX: 2, outputX: 1.5 } }),
  "claude-sonnet-4": claude(3, 15, 0.3, { longContext: { above: 200_000, inputX: 2, outputX: 1.5 } }),
  "claude-3-7-sonnet": claude(3, 15, 0.3),
  "claude-3-5-sonnet": claude(3, 15, 0.3),
  "claude-haiku-5-5": claude(0.1, 0.5, 0.01, { longContext: { above: 100_000, inputX: 5, outputX: 5 } }),
  "claude-haiku-4-5": claude(1, 5, 0.1),
  "claude-3-5-haiku": claude(0.8, 4, 0.08),
  "claude-3-haiku": { input: 0.25, output: 1.25, cacheRead: 0.03, cacheWrite: 0.3 },
  "claude-3-opus": claude(15, 75, 1.5),
  // OpenAI
  "gpt-6.3-astra": gpt6(8, 40, 0.4),
  "gpt-6.2-astra": gpt6(8, 40, 0.4),
  "gpt-6.2-sol": gpt6(2, 10, 0.1),
  "gpt-6.1-sol": gpt6(2, 10, 0.1),
  "gpt-6.1-terra": gpt6(1, 5, 0.05),
  "gpt-6-astra": gpt6(10, 50, 1),
  "gpt-6-sol": gpt6(2, 10, 0.2),
  "gpt-6-luna": gpt6(0.1, 0.5, 0.01),
  "gpt-5.6": gpt6(4, 20, 0.4),
  "gpt-5.6-sol": gpt6(4, 20, 0.4),
  "gpt-5.6-terra": gpt6(2, 12, 0.2),
  "gpt-5.6-luna": gpt6(0.2, 1.2, 0.02),
  "gpt-5.5": openai(5, 30, 0.5, { fast: 2.5, longContext: OPENAI_LONG }),
  "gpt-5.4": openai(2.5, 15, 0.25, { fast: 2, longContext: { above: 272_000, inputX: 2, outputX: 1.5 } }),
  "gpt-5.4-mini": openai(0.75, 4.5, 0.075, { fast: 2 }),
  "gpt-5.4-nano": openai(0.2, 1.25, 0.02),
  "gpt-5.3-codex": openai(1.75, 14, 0.175, { fast: 2 }),
  "gpt-5.2": openai(1.75, 14, 0.175, { fast: 2 }),
  "gpt-5.2-codex": openai(1.75, 14, 0.175),
  "gpt-5.1": openai(1.25, 10, 0.125, { fast: 2 }),
  "gpt-5.1-codex": openai(1.25, 10, 0.125),
  "gpt-5.1-codex-max": openai(1.25, 10, 0.125),
  "gpt-5.1-codex-mini": openai(0.25, 2, 0.025),
  "gpt-5": openai(1.25, 10, 0.125, { fast: 2 }),
  "gpt-5-codex": openai(1.25, 10, 0.125),
  "gpt-5-mini": openai(0.25, 2, 0.025, { fast: 1.8 }),
  "gpt-5-nano": openai(0.05, 0.4, 0.005),
  o3: openai(2, 8, 0.5, { fast: 1.75 }),
  "o4-mini": openai(1.1, 4.4, 0.275),
};

/** Names an agent logs that never reached a billed model, such as Claude Code's local placeholders. */
const UNBILLED = new Set(["<synthetic>", "synthetic"]);

/** Effort and speed suffixes Devin CLI appends to model ids, e.g. "claude-opus-5-5-high-fast". */
const VARIANT_SUFFIX = /(?:-(?:none|low|medium|high|xhigh|max))?(?:-fast)?$/u;

/** Price rows by lower-case model name. */
export type PriceTable = ReadonlyMap<string, ModelPrice>;

const BUILTIN: PriceTable = new Map(Object.entries(MODEL_PRICES));

/**
 * The row for a logged model name in one table. Claude Code logs dated ids ("claude-haiku-4-5-20251001") and
 * context variants ("claude-opus-4-6[1m]"); Devin CLI appends effort and speed ("claude-opus-5-5-high-fast");
 * a provider prefix ("anthropic/", "openai/") may come first.
 */
function lookup(table: PriceTable, model: string): ModelPrice | undefined {
  const name = normalizeModel(model);
  if (!name || UNBILLED.has(name)) return undefined;
  const base = name.replace(VARIANT_SUFFIX, "");
  const found =
    table.get(name) ??
    table.get(name.replace(/-\d{8}$/u, "")) ??
    table.get(name.replace(/-\d{4}-\d{2}-\d{2}$/u, "")) ??
    (base !== name ? table.get(base) : undefined);
  if (found || !name.startsWith(CUSTOM_PREFIX)) return found;
  // Droid names a model the person set up themselves "custom:<their name>", often a proxy's prefix before the real
  // id ("custom:hub-gpt-6.3-astra"). It is priced only when what is left is exactly a listed model.
  const parts = name.slice(CUSTOM_PREFIX.length).split("-");
  for (let from = 0; from < parts.length - 1; from++) {
    const row = table.get(parts.slice(from).join("-"));
    if (row) return row;
  }
  return undefined;
}

const CUSTOM_PREFIX = "custom:";

/** Where prices come from, most trusted first: the person's own prices, then a fetched list, then ZLI's list. */
export type PriceBook = { custom?: PriceTable; live?: PriceTable };

export type PriceSource = "custom" | "live" | "builtin";

export function resolvePrice(
  model: string,
  book: PriceBook = {},
): { price: ModelPrice; source: PriceSource } | undefined {
  const custom = book.custom ? lookup(book.custom, model) : undefined;
  if (custom) return { price: custom, source: "custom" };
  const live = book.live ? lookup(book.live, model) : undefined;
  if (live) return { price: live, source: "live" };
  const builtin = lookup(BUILTIN, model);
  return builtin ? { price: builtin, source: "builtin" } : undefined;
}

/** ZLI's own price row for a logged model name. */
export function priceFor(model: string): ModelPrice | undefined {
  return lookup(BUILTIN, model);
}

export function normalizeModel(model: string): string {
  let name = model.trim().toLowerCase();
  const bracket = name.indexOf("[");
  if (bracket !== -1) name = name.slice(0, bracket);
  const slash = name.lastIndexOf("/");
  if (slash !== -1) name = name.slice(slash + 1);
  return name;
}

export function isBilledModel(model: string): boolean {
  const name = normalizeModel(model);
  return name.length > 0 && !UNBILLED.has(name);
}

export type PricedTokens = {
  /** Uncached input. */
  input: number;
  output: number;
  cacheRead: number;
  /** All cache writes, of which `cacheWrite1h` were written for an hour. */
  cacheWrite: number;
  cacheWrite1h: number;
  fast: boolean;
};

/** One request priced: the cost, the part fast mode added, and what cache reads saved against full input. */
export type RequestPrice = { costUsd: number; premiumUsd: number; cacheSavingsUsd: number; source: PriceSource };

/**
 * Prices one request with a known row. `total` marks the sum of several requests: how long each prompt was is then
 * unknown, so the long-prompt price is left out instead of being charged for the sum.
 */
export function priceRequest(price: ModelPrice, tokens: PricedTokens, total = false): Omit<RequestPrice, "source"> {
  const prompt = tokens.input + tokens.cacheRead + tokens.cacheWrite;
  const long = !total && price.longContext && prompt > price.longContext.above ? price.longContext : undefined;
  const inputX = long?.inputX ?? 1;
  const outputX = long?.outputX ?? 1;
  const speedX = tokens.fast ? (price.fast ?? 1) : 1;
  const oneHour = Math.min(tokens.cacheWrite1h, tokens.cacheWrite);
  const standard =
    ((tokens.input * price.input +
      tokens.cacheRead * price.cacheRead +
      (tokens.cacheWrite - oneHour) * price.cacheWrite +
      oneHour * (price.cacheWrite1h ?? price.cacheWrite)) *
      inputX +
      tokens.output * price.output * outputX) /
    1_000_000;
  const savings = (tokens.cacheRead * Math.max(0, price.input - price.cacheRead) * inputX * speedX) / 1_000_000;
  return { costUsd: standard * speedX, premiumUsd: standard * (speedX - 1), cacheSavingsUsd: savings };
}

/** The list cost of one request in dollars, or undefined when the model has no price. */
export function requestCost(model: string, tokens: PricedTokens, book?: PriceBook): number | undefined {
  const found = resolvePrice(model, book);
  return found ? priceRequest(found.price, tokens).costUsd : undefined;
}

/** A price the person set, in dollars per million tokens; cache prices default to the input price. */
export function customPriceTable(
  prices: Readonly<
    Record<string, { input: number; output: number; cacheRead?: number | undefined; cacheWrite?: number | undefined }>
  >,
): PriceTable {
  const table = new Map<string, ModelPrice>();
  for (const [model, price] of Object.entries(prices)) {
    const name = normalizeModel(model);
    if (!name) continue;
    const cacheWrite = price.cacheWrite ?? price.input;
    table.set(name, {
      input: price.input,
      output: price.output,
      cacheRead: price.cacheRead ?? price.input,
      cacheWrite,
      cacheWrite1h: cacheWrite,
    });
  }
  return table;
}

type LiteLlmEntry = Readonly<Record<string, unknown>>;

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** LiteLLM keys of the model makers' own APIs; their price beats a cloud's or reseller's for a bare name. */
const FIRST_PARTY = new Set(["anthropic", "openai", "mistral", "gemini", "xai", "deepseek", "meta", "moonshot", "zai"]);

const TIER_KEY = /^input_cost_per_token_above_(\d{1,7})k_tokens$/u;

/** One LiteLLM entry as a price row in dollars per million tokens, or undefined without input and output prices. */
function liteLlmRow(entry: LiteLlmEntry): ModelPrice | undefined {
  const input = finite(entry.input_cost_per_token);
  const output = finite(entry.output_cost_per_token);
  if (input === undefined || output === undefined) return undefined;
  const perMillion = (value: number) => value * 1_000_000;
  const cacheRead = finite(entry.cache_read_input_token_cost) ?? input;
  const cacheWrite = finite(entry.cache_creation_input_token_cost) ?? input;
  const cacheWrite1h = finite(entry.cache_creation_input_token_cost_above_1hr) ?? cacheWrite;
  const row: ModelPrice = {
    input: perMillion(input),
    output: perMillion(output),
    cacheRead: perMillion(cacheRead),
    cacheWrite: perMillion(cacheWrite),
    cacheWrite1h: perMillion(cacheWrite1h),
  };
  const specific = entry.provider_specific_entry;
  const fastX = typeof specific === "object" && specific !== null ? finite((specific as LiteLlmEntry).fast) : undefined;
  const priority = finite(entry.input_cost_per_token_priority);
  const fast = fastX && fastX > 0 ? fastX : priority && input > 0 ? priority / input : undefined;
  if (fast && fast > 1) row.fast = fast;
  // The lowest long-prompt threshold, as multiples of the base price.
  const thresholds = Object.keys(entry)
    .map((key) => TIER_KEY.exec(key)?.[1])
    .filter((value): value is string => value !== undefined)
    .map(Number)
    .sort((left, right) => left - right);
  const threshold = thresholds[0];
  if (threshold !== undefined && input > 0) {
    const tierInput = finite(entry[`input_cost_per_token_above_${threshold}k_tokens`]);
    const tierOutput = finite(entry[`output_cost_per_token_above_${threshold}k_tokens`]) ?? output;
    if (tierInput !== undefined) {
      row.longContext = {
        above: threshold * 1_000,
        inputX: tierInput / input,
        outputX: output > 0 ? tierOutput / output : 1,
      };
    }
  }
  return row;
}

/**
 * LiteLLM's model_prices_and_context_window.json as a price table. Prefixed keys ("anthropic/claude-…") also give
 * a bare name when nothing else holds it, preferring the model maker's own API over clouds and resellers.
 */
export function parseLiteLlmPrices(document: unknown): Map<string, ModelPrice> {
  const table = new Map<string, ModelPrice>();
  if (typeof document !== "object" || document === null) return table;
  const aliases = new Map<string, { row: ModelPrice; firstParty: boolean }>();
  for (const [key, raw] of Object.entries(document as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const row = liteLlmRow(raw as LiteLlmEntry);
    if (!row) continue;
    const name = key.trim().toLowerCase();
    if (!name || name === "sample_spec") continue;
    const slash = name.indexOf("/");
    // Bedrock's base id ("anthropic.claude-…") also names the bare model; its regional ids carry markups.
    const bedrock = slash === -1 && name.startsWith("anthropic.");
    if (slash === -1 && !bedrock) {
      table.set(name, row);
      continue;
    }
    const bare = bedrock ? name.slice("anthropic.".length) : name.slice(name.lastIndexOf("/") + 1);
    const firstParty = !bedrock && FIRST_PARTY.has(name.slice(0, slash));
    const held = aliases.get(bare);
    if (!held || (firstParty && !held.firstParty)) aliases.set(bare, { row, firstParty });
  }
  for (const [bare, { row }] of aliases) if (!table.has(bare)) table.set(bare, row);
  return table;
}
