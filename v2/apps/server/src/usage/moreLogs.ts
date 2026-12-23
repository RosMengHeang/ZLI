import { isBilledModel } from "./pricing.js";
import { count, parse, record, text, timestamp, type UsageEntry, type UsageProvider } from "./transcripts.js";

/*
 * Session logs of the agents that write one JSON line per reply or turn: Gemini CLI, Qwen Code, Kimi, Grok Build, and
 * GitHub Copilot CLI. The formats were checked against ccusage's readers (https://github.com/ccusage/ccusage).
 */

type Counts = Partial<
  Pick<UsageEntry, "input" | "output" | "cacheRead" | "cacheWrite" | "reasoning" | "reportedUsd" | "key">
>;

function entryOf(provider: UsageProvider, model: string | undefined, at: number | undefined, counts: Counts) {
  const { input = 0, output = 0, cacheRead = 0, cacheWrite = 0, reasoning = 0, reportedUsd, key } = counts;
  if (!model || !isBilledModel(model) || at === undefined) return [];
  if (input + output + cacheRead + cacheWrite === 0) return [];
  const entry: UsageEntry = {
    provider,
    at,
    model,
    input,
    output,
    cacheRead,
    cacheWrite,
    cacheWrite1h: 0,
    reasoning: Math.min(reasoning, output),
    fast: false,
    ...(reportedUsd !== undefined && reportedUsd > 0 ? { reportedUsd } : {}),
    ...(key ? { key } : {}),
  };
  return [entry];
}

function epoch(value: unknown, unit: 1 | 1_000): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value * unit) : undefined;
}

export const GEMINI_MARKERS = ['"tokens"', '"sessionId"'] as const;
export type GeminiState = { sessionId: string; model: string };

/**
 * One reply of a Gemini CLI chat. `input` includes `cached`; `thoughts` are billed as output but are not in `output`;
 * `tool` tokens are input the tools added. A reply is written again as it grows, under the same id.
 */
function geminiReply(value: unknown, state: GeminiState): UsageEntry[] {
  const row = record(value);
  const tokens = record(row?.tokens);
  if (row?.type !== "gemini" || !tokens) return [];
  const cached = count(tokens.cached);
  const thoughts = count(tokens.thoughts);
  const id = text(row.id);
  return entryOf("gemini", text(row.model) ?? state.model, timestamp(row.timestamp), {
    input: Math.max(0, count(tokens.input) - cached) + count(tokens.tool),
    cacheRead: cached,
    output: count(tokens.output) + thoughts,
    reasoning: thoughts,
    ...(id ? { key: `gemini:${state.sessionId}:${id}` } : {}),
  });
}

export function parseGeminiLine(line: string, state: GeminiState): UsageEntry[] {
  const row = parse(line);
  if (!row) return [];
  state.sessionId = text(row.sessionId) ?? state.sessionId;
  state.model = text(row.model) ?? state.model;
  return geminiReply(row, state);
}

/** Older Gemini CLI keeps a chat as one JSON document with every message in it. */
export function parseGeminiChat(contents: string): UsageEntry[] {
  const chat = parse(contents);
  if (!chat || !Array.isArray(chat.messages)) return [];
  const state: GeminiState = { sessionId: text(chat.sessionId) ?? "", model: "" };
  return chat.messages.flatMap((message) => geminiReply(message, state));
}

export const QWEN_MARKERS = ['"usageMetadata"'] as const;

/**
 * An assistant line of a Qwen Code chat. `promptTokenCount` includes the cached part. Thinking is usually inside
 * `candidatesTokenCount`; total minus prompt is the whole output either way.
 */
export function parseQwenLine(line: string): UsageEntry[] {
  const row = parse(line);
  const usage = record(row?.usageMetadata);
  if (row?.type !== "assistant" || !usage) return [];
  const prompt = count(usage.promptTokenCount);
  const total = count(usage.totalTokenCount);
  const cached = Math.min(count(usage.cachedContentTokenCount), prompt);
  const id = text(row.uuid) ?? text(row.timestamp);
  return entryOf("qwen", text(row.model), timestamp(row.timestamp), {
    input: prompt - cached,
    cacheRead: cached,
    output: Math.max(count(usage.candidatesTokenCount), total > prompt && prompt > 0 ? total - prompt : 0),
    reasoning: count(usage.thoughtsTokenCount),
    ...(id ? { key: `qwen:${text(row.sessionId) ?? ""}:${id}` } : {}),
  });
}

export const KIMI_MARKERS = ['"token_usage"', '"usage.record"'] as const;

/**
 * One Kimi request's key. A forked session starts with its parent's lines, so the session is left out: the message's
 * own id names the request when it is long enough to be unique, else everything the line says of it.
 */
function kimiKey(id: string | undefined, model: string, at: number | undefined, counts: Counts): string {
  if (id && id.length >= 16) return `kimi:${id}`;
  return ["kimi", at, model, counts.input, counts.output, counts.cacheRead, counts.cacheWrite].join(":");
}

/**
 * A line of Kimi's `wire.jsonl`: a `usage.record` in Kimi Code, a `StatusUpdate` in the older Kimi CLI. Only
 * turn-scoped records count; session-scoped ones repeat them as a running total. The older format names no model.
 */
export function parseKimiLine(line: string): UsageEntry[] {
  const row = parse(line);
  if (!row) return [];
  if (row.type === "usage.record") {
    const usage = record(row.usage);
    if (row.usageScope !== "turn" || !usage) return [];
    const at = epoch(row.time, 1);
    const model = (text(row.model) ?? "kimi-for-coding").replace(/^kimi-code\//u, "");
    const counts = {
      input: count(usage.inputOther),
      output: count(usage.output),
      cacheRead: count(usage.inputCacheRead),
      cacheWrite: count(usage.inputCacheCreation),
    };
    return entryOf("kimi", model, at, { ...counts, key: kimiKey(undefined, model, at, counts) });
  }
  const message = record(row.message);
  const payload = record(message?.payload);
  const usage = record(payload?.token_usage);
  if (message?.type !== "StatusUpdate" || !usage) return [];
  const at = epoch(row.timestamp, 1_000);
  const model = "kimi-for-coding";
  const counts = {
    input: count(usage.input_other),
    output: count(usage.output),
    cacheRead: count(usage.input_cache_read),
    cacheWrite: count(usage.input_cache_creation),
  };
  return entryOf("kimi", model, at, { ...counts, key: kimiKey(text(payload?.message_id), model, at, counts) });
}

export const GROK_MARKERS = ['"turn_completed"'] as const;
export type GrokState = { sessionId: string };
/** Grok writes what it billed in ticks of 1e-10 dollars. */
const GROK_TICKS_PER_USD = 1e10;

/**
 * A finished turn in Grok Build's `updates.jsonl`, split by model. `inputTokens` includes cache reads and writes, and
 * reasoning is inside output. One turn can be exported into several sessions under one event id.
 */
export function parseGrokLine(line: string, state: GrokState): UsageEntry[] {
  const row = parse(line);
  const params = record(row?.params);
  const update = record(params?.update);
  const usage = record(update?.usage);
  if (update?.sessionUpdate !== "turn_completed" || !usage) return [];
  const meta = record(params?._meta);
  const at = epoch(meta?.agentTimestampMs, 1) ?? epoch(row?.timestamp, 1_000);
  const turn = text(meta?.eventId) ?? `${text(params?.sessionId) ?? state.sessionId}:${at}`;
  return Object.entries(record(usage.modelUsage) ?? {}).flatMap(([model, value]) => {
    const part = record(value) ?? {};
    const input = count(part.inputTokens);
    const cacheRead = Math.min(count(part.cachedReadTokens), input);
    const cacheWrite = Math.min(count(part.cacheCreationTokens), input - cacheRead);
    return entryOf("grok", model, at, {
      input: input - cacheRead - cacheWrite,
      output: count(part.outputTokens),
      cacheRead,
      cacheWrite,
      reasoning: count(part.reasoningTokens),
      reportedUsd: count(part.costUsdTicks) / GROK_TICKS_PER_USD,
      key: `grok:${turn}:${model}`,
    });
  });
}

export const COPILOT_MARKERS = ['"session.usage_record"', '"session.shutdown"'] as const;
type CopilotTotals = { input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number };
export type CopilotState = {
  sessionId: string;
  /** Set once the session logs each call; its shutdown totals then only repeat them. */
  perCall: boolean;
  totals: Record<string, CopilotTotals & { nanoAiu: number }>;
};
/** Copilot bills AI credits: one is a billion nano-AIU and costs a cent. */
const NANO_AIU_PER_USD = 1e11;

function copilotTotals(usage: Record<string, unknown>): CopilotTotals {
  const prompt = count(usage.inputTokens);
  const cacheRead = count(usage.cacheReadTokens);
  const cacheWrite = count(usage.cacheWriteTokens);
  return {
    input: Math.max(0, prompt - cacheRead - cacheWrite),
    output: count(usage.outputTokens),
    cacheRead,
    cacheWrite,
    reasoning: count(usage.reasoningTokens),
  };
}

/**
 * A line of Copilot CLI's `events.jsonl`. Newer versions write a `session.usage_record` for every call. Older ones
 * write only the session's running totals per model at each shutdown, where what counts is the growth since the last.
 */
export function parseCopilotLine(line: string, state: CopilotState): UsageEntry[] {
  const row = parse(line);
  const data = record(row?.data);
  const at = timestamp(row?.timestamp);
  if (!row || !data) return [];
  if (row.type === "session.usage_record") {
    const usage = record(data.usage);
    if (!usage) return [];
    state.perCall = true;
    const accounting = record(usage.accounting);
    const sequence = count(accounting?.sequence);
    const source = text(accounting?.sourceSessionId);
    const key = source && sequence ? `${source}:${sequence}` : `${state.sessionId}:${text(row.id) ?? at}`;
    return entryOf("copilot", text(usage.model), at, {
      ...copilotTotals(usage),
      reportedUsd: count(record(usage.copilotUsage)?.totalNanoAiu) / NANO_AIU_PER_USD,
      key: `copilot:${key}`,
    });
  }
  if (row.type !== "session.shutdown" || state.perCall) return [];
  return Object.entries(record(data.modelMetrics) ?? {}).flatMap(([model, value]) => {
    const metrics = record(value);
    const now = { ...copilotTotals(record(metrics?.usage) ?? {}), nanoAiu: count(metrics?.totalNanoAiu) };
    const before = state.totals[model];
    state.totals[model] = now;
    const grown = (field: keyof typeof now) => Math.max(0, now[field] - (before?.[field] ?? 0));
    return entryOf("copilot", model, at, {
      input: grown("input"),
      output: grown("output"),
      cacheRead: grown("cacheRead"),
      cacheWrite: grown("cacheWrite"),
      reasoning: grown("reasoning"),
      reportedUsd: grown("nanoAiu") / NANO_AIU_PER_USD,
      key: `copilot:${state.sessionId}:${text(row.id) ?? at}:${model}`,
    });
  });
}
