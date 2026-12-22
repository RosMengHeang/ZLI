import type { UsageAgent } from "@zli-v2/contracts";

import { isBilledModel } from "./pricing.js";

export type UsageProvider = UsageAgent;

/** One billed model request read from an agent's session log. */
export type UsageEntry = {
  provider: UsageProvider;
  /** Milliseconds since the epoch. */
  at: number;
  model: string;
  /** Uncached input. */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** The part of `cacheWrite` kept for an hour, which Anthropic bills higher. */
  cacheWrite1h: number;
  /** Already inside `output`. */
  reasoning: number;
  fast: boolean;
  /** The cost the agent wrote in its log, in dollars, when it wrote one. */
  reportedUsd?: number;
  /** Copies of one request share this key across files; requests without one are counted as they come. */
  key?: string;
  /** Model requests this stands for, when it is not one: a share of a session's running total. */
  calls?: number;
};

export type Json = Record<string, unknown>;

export function record(value: unknown): Json | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
}

export function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function timestamp(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : at;
}

export function parse(line: string): Json | undefined {
  try {
    return record(JSON.parse(line));
  } catch {
    return undefined;
  }
}

/** Only lines holding one of these can matter, so the rest are skipped without parsing. */
export const CLAUDE_MARKERS = ['"usage"'] as const;

export type Billing = "plan" | "key" | "endpoint";

/** How a Claude Code session signs in, from its `api-request-route` lines; undefined when a log does not say. */
export function parseClaudeRoute(line: string): Billing | undefined {
  const row = parse(line);
  if (row?.type !== "api-request-route") return undefined;
  if (row.provider === "customEndpoint") return "endpoint";
  if (row.provider !== "anthropic") return undefined;
  return row.credential === "login" ? "plan" : row.credential === "token" ? "key" : undefined;
}

/**
 * An assistant line of a Claude Code transcript. Claude Code writes one line per content block of a
 * reply, each repeating the reply's usage, and copies earlier replies into resumed and forked sessions;
 * the message id and request id together name the request, so copies merge into one.
 */
export function parseClaudeLine(line: string): UsageEntry[] {
  const row = parse(line);
  if (row?.type !== "assistant") return [];
  const message = record(row.message);
  const usage = record(message?.usage);
  const at = timestamp(row.timestamp);
  const model = text(message?.model);
  if (!message || !usage || at === undefined || !model || !isBilledModel(model)) return [];
  const messageId = text(message.id);
  const requestId = text(row.requestId);
  const key = messageId || requestId ? `claude:${messageId ?? ""}:${requestId ?? ""}` : undefined;
  const fast = usage.speed === "fast";
  const executor = claudeEntry(model, at, usage, fast, key);
  // Older Claude Code wrote each reply's cost beside it; it covers the executor's own usage only.
  const reported = row.costUSD;
  if (typeof reported === "number" && Number.isFinite(reported) && reported >= 0) executor.reportedUsd = reported;
  const entries = [executor];
  // Advisor calls run on another model and are reported only here, each billed at its own model's price.
  const iterations = Array.isArray(usage.iterations) ? usage.iterations : [];
  iterations.forEach((value, index) => {
    const advisor = record(value);
    const advisorModel = text(advisor?.model);
    if (advisor?.type !== "advisor_message" || !advisorModel || !isBilledModel(advisorModel)) return;
    entries.push(claudeEntry(advisorModel, at, advisor, fast, key ? `${key}:advisor:${index}` : undefined));
  });
  return entries;
}

function claudeEntry(model: string, at: number, usage: Json, fast: boolean, key: string | undefined): UsageEntry {
  return {
    provider: "claude-code",
    at,
    model,
    input: count(usage.input_tokens),
    output: count(usage.output_tokens),
    cacheRead: count(usage.cache_read_input_tokens),
    cacheWrite: count(usage.cache_creation_input_tokens),
    cacheWrite1h: count(record(usage.cache_creation)?.ephemeral_1h_input_tokens),
    // Thinking is inside output; newer Claude Code also says how much of it there was.
    reasoning: Math.min(count(record(usage.output_tokens_details)?.thinking_tokens), count(usage.output_tokens)),
    fast,
    ...(key ? { key } : {}),
  };
}

export const CODEX_MARKERS = [
  '"token_count"',
  '"token_usage_record"',
  '"turn_context"',
  '"thread_settings_applied"',
  '"session_meta"',
] as const;

type CodexUsage = {
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_input_tokens: number;
  output_tokens: number;
  reasoning_output_tokens: number;
  total_tokens: number;
};
const CODEX_FIELDS = [
  "input_tokens",
  "cached_input_tokens",
  "cache_write_input_tokens",
  "output_tokens",
  "reasoning_output_tokens",
  "total_tokens",
] as const;

/**
 * What a Codex rollout has said so far that later lines depend on. Codex `token_count` events carry no
 * model, so the model comes from the latest `turn_context` and the service tier from the latest
 * `thread_settings_applied`. Plain data, so it can be kept between reads of a growing file.
 */
export type CodexState = {
  sessionId: string;
  model: string;
  fast: boolean;
  sawMeta: boolean;
  /** The running totals of the last snapshot, to spot a snapshot repeated without a new request. */
  lastTotal: CodexUsage | null;
  lastSignature: string | null;
  /** Set once a turn reports each request by id; its snapshots then only move the baseline. */
  ledger: boolean;
  /** A forked rollout first replays its parent's history, already counted in the parent. */
  forkCopyUntil: number;
};

export function initialCodexState(): CodexState {
  return {
    sessionId: "",
    model: "",
    fast: false,
    sawMeta: false,
    lastTotal: null,
    lastSignature: null,
    ledger: false,
    forkCopyUntil: 0,
  };
}

/** Copied parent history arrives in a burst with gaps of a few milliseconds; real requests are seconds apart. */
const FORK_COPY_GAP_MS = 1_000;

function codexUsage(value: unknown): CodexUsage | undefined {
  const raw = record(value);
  if (!raw || typeof raw.input_tokens !== "number" || typeof raw.output_tokens !== "number") return undefined;
  const usage: CodexUsage = {
    input_tokens: count(raw.input_tokens),
    cached_input_tokens: count(raw.cached_input_tokens),
    cache_write_input_tokens: count(raw.cache_write_input_tokens),
    output_tokens: count(raw.output_tokens),
    reasoning_output_tokens: count(raw.reasoning_output_tokens),
    total_tokens:
      raw.total_tokens === undefined ? count(raw.input_tokens) + count(raw.output_tokens) : count(raw.total_tokens),
  };
  // Cached and written input are parts of input; anything else is a broken line.
  if (usage.cached_input_tokens + usage.cache_write_input_tokens > usage.input_tokens) return undefined;
  return usage;
}

function sameUsage(left: CodexUsage, right: CodexUsage): boolean {
  return CODEX_FIELDS.every((field) => left[field] === right[field]);
}

function isForkCopy(state: CodexState, at: number): boolean {
  if (state.forkCopyUntil === 0) return false;
  if (at < state.forkCopyUntil) {
    state.forkCopyUntil = at + FORK_COPY_GAP_MS;
    return true;
  }
  state.forkCopyUntil = 0;
  state.lastSignature = null;
  return false;
}

/**
 * One Codex request's key. Response ids are unique across sessions, so a fork that copies its parent's lines merges
 * with it. A short id, as some proxies make up, only counts within its session.
 */
export function codexRequestKey(sessionId: string, responseId: string): string {
  return responseId.length >= 16 ? `codex:${responseId}` : `codex:${sessionId}:${responseId}`;
}

/** The key of a request older Codex logged without an id, so a rollout moved to the archive is not counted twice. */
export function codexSnapshotKey(
  sessionId: string,
  entry: Pick<UsageEntry, "at" | "input" | "cacheRead" | "cacheWrite" | "output">,
): string | undefined {
  if (!sessionId) return undefined;
  return `codex:${sessionId}:@${entry.at}:${entry.input}:${entry.cacheRead}:${entry.cacheWrite}:${entry.output}`;
}

function codexEntry(state: CodexState, usage: CodexUsage, at: number, key?: string): UsageEntry {
  return {
    provider: "codex",
    at,
    model: state.model,
    // Codex counts cached and written input inside input_tokens.
    input: usage.input_tokens - usage.cached_input_tokens - usage.cache_write_input_tokens,
    output: usage.output_tokens,
    cacheRead: usage.cached_input_tokens,
    cacheWrite: usage.cache_write_input_tokens,
    cacheWrite1h: 0,
    reasoning: Math.min(usage.reasoning_output_tokens, usage.output_tokens),
    fast: state.fast,
    ...(key ? { key } : {}),
  };
}

/**
 * One line of a Codex rollout. Newer Codex reports each model request in a `token_usage_record` with its
 * response id; that is the count used. Older rollouts have only `token_count` snapshots, whose
 * `last_token_usage` is the latest request; a snapshot whose running total did not move, or that repeats
 * the previous one, is the same request said again and is skipped.
 */
export function parseCodexLine(line: string, state: CodexState): UsageEntry[] {
  const row = parse(line);
  const payload = record(row?.payload);
  if (!row || !payload) return [];
  const at = timestamp(row.timestamp);

  if (row.type === "session_meta") {
    if (state.sawMeta) return [];
    state.sawMeta = true;
    state.sessionId = text(payload.id) ?? text(payload.session_id) ?? "";
    const spawn = record(record(record(payload.source)?.subagent)?.thread_spawn);
    if (at !== undefined && (text(payload.forked_from_id) || text(spawn?.parent_thread_id))) {
      state.forkCopyUntil = at + FORK_COPY_GAP_MS;
    }
    return [];
  }
  if (row.type === "turn_context") {
    const model = text(payload.model);
    if (model) state.model = model;
    state.ledger = false;
    return [];
  }
  if (payload.type === "thread_settings_applied") {
    const tier = record(payload.thread_settings)?.service_tier;
    state.fast = tier === "priority" || tier === "fast";
    return [];
  }
  // Newer Codex names the model on each record, which holds even when a turn switched models.
  if (row.type === "token_usage_record") state.model = text(payload.model) ?? state.model;
  if (at === undefined || !state.model) return [];

  if (row.type === "token_usage_record") {
    const usage = codexUsage(payload.usage);
    const responseId = text(payload.response_id);
    if (!usage || !responseId || isForkCopy(state, at)) return [];
    state.ledger = true;
    if (usage.input_tokens + usage.output_tokens === 0) return [];
    return [codexEntry(state, usage, at, codexRequestKey(state.sessionId, responseId))];
  }

  if (payload.type !== "token_count") return [];
  const info = record(payload.info);
  if (!info) return [];
  const last = codexUsage(info.last_token_usage);
  const total = codexUsage(info.total_token_usage) ?? null;
  const previous = state.lastTotal;
  if (total) state.lastTotal = total;
  const signature = last ? JSON.stringify(last) : null;

  if (isForkCopy(state, at) || state.ledger) {
    state.lastSignature = signature;
    return [];
  }
  // Zero requests report the context size after compaction, not a request.
  if (!last || last.input_tokens + last.output_tokens === 0) {
    state.lastSignature = null;
    return [];
  }
  if (total && previous && sameUsage(total, previous)) return [];
  if (!total && signature === state.lastSignature) return [];
  state.lastSignature = signature;
  const entry = codexEntry(state, last, at);
  const key = codexSnapshotKey(state.sessionId, entry);
  return [key ? { ...entry, key } : entry];
}

/**
 * A Devin CLI session transcript (ATIF JSON). Each agent step holds the model and token metrics for that
 * request; `prompt_tokens` includes `cached_tokens` and `extra.cache_creation_input_tokens`.
 */
export function parseDevinTranscript(contents: string): UsageEntry[] {
  const doc = parse(contents);
  if (!doc || !Array.isArray(doc.steps)) return [];
  const sessionId = text(doc.session_id);
  const entries: UsageEntry[] = [];
  for (const raw of doc.steps) {
    const step = record(raw);
    if (step?.source !== "agent") continue;
    const at = timestamp(step.timestamp);
    const model = text(step.model_name) ?? text(record(step.extra)?.generation_model);
    const metrics = record(step.metrics);
    if (at === undefined || !model || !isBilledModel(model) || !metrics) continue;
    const promptTokens = count(metrics.prompt_tokens);
    const output = count(metrics.completion_tokens);
    if (promptTokens + output === 0) continue;
    const cacheRead = count(metrics.cached_tokens);
    const extra = record(metrics.extra);
    const cacheWrite = count(extra?.cache_creation_input_tokens);
    const cacheWrite1h = count(extra?.ephemeral_1h_input_tokens);
    const stepId = typeof step.step_id === "number" ? String(step.step_id) : text(step.step_id);
    const key = sessionId && stepId ? `devin:${sessionId}:${stepId}` : undefined;
    entries.push({
      provider: "devin",
      at,
      model,
      input: Math.max(0, promptTokens - cacheRead - cacheWrite),
      output,
      cacheRead,
      cacheWrite,
      cacheWrite1h,
      reasoning: 0,
      fast: /-fast$/iu.test(model),
      ...(key ? { key } : {}),
    });
  }
  return entries;
}

/** The files of one Mistral Vibe session folder that hold its token use. */
export type VibeSessionFiles = {
  sessionId: string;
  meta?: string;
  /** The checkpoint and public state of the generation CURRENT names. */
  checkpoint?: string;
  projection?: string;
  /** Journal files, oldest first. Vibe folds older ones into checkpoints, so they hold only recent turns. */
  journals: readonly string[];
};

type VibeTotals = { input: number; cached: number; output: number };

/**
 * A Mistral Vibe session (`logs/session/unified/<id>` in Vibe's home). Vibe folds its per-request records into
 * checkpoints, so the session's running total is the only complete count: the checkpoint's committed total,
 * or a later total from the journal when a turn finished after it, under the model it last used. `inputTokens`
 * includes the cached part.
 */
export function parseVibeSession(files: VibeSessionFiles): { total: RunningTotal; at: number } | undefined {
  let totals: VibeTotals | undefined;
  let at: number | undefined;
  const offer = (next: VibeTotals | undefined) => {
    if (next && (!totals || next.input + next.output > totals.input + totals.output)) totals = next;
  };
  const seen = (value: unknown) => {
    const time = typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
    if (time !== undefined && (at === undefined || time > at)) at = time;
  };
  const camel = (value: unknown): VibeTotals | undefined => {
    const usage = record(value);
    return usage
      ? { input: count(usage.inputTokens), cached: count(usage.cachedInputTokens), output: count(usage.outputTokens) }
      : undefined;
  };

  const checkpoint = parse(files.checkpoint ?? "");
  const committed = record(checkpoint?.committed_token_usage);
  if (committed)
    offer({
      input: count(committed.input_tokens),
      cached: count(committed.cached_input_tokens),
      output: count(committed.output_tokens),
    });
  const projection = parse(files.projection ?? "");
  const snapshot = record(record(projection?.snapshot)?.session);
  offer(camel(snapshot?.tokenUsage));
  seen(snapshot?.updatedAt);
  for (const journal of files.journals) {
    for (const line of journal.split("\n")) {
      if (!line.includes('"tokenUsage"')) continue;
      const row = parse(line);
      const delta = record(row?.payload)?.delta;
      if (row?.type !== "projection_delta" || !Array.isArray(delta)) continue;
      for (const change of delta) {
        const session = record(record(record(change)?.state)?.session);
        offer(camel(session?.tokenUsage));
        seen(session?.updatedAt);
      }
    }
  }

  const meta = parse(files.meta ?? "");
  const agentConfig = record(record(projection?.session_api)?.agent_config);
  const model =
    text(record(agentConfig?.completion)?.model) ??
    text(record(meta?.config)?.active_model) ??
    text(record(meta?.config)?.model_name);
  at ??= timestamp(meta?.end_time) ?? timestamp(meta?.start_time);
  if (!totals || at === undefined || !model || !isBilledModel(model)) return undefined;
  const cacheRead = Math.min(totals.cached, totals.input);
  if (totals.input + totals.output === 0) return undefined;
  return {
    at,
    total: {
      provider: "vibe",
      model,
      input: totals.input - cacheRead,
      output: totals.output,
      cacheRead,
      cacheWrite: 0,
      cacheWrite1h: 0,
      reasoning: 0,
      fast: false,
    },
  };
}

/** A session's running total under one model. Agents that log only totals are read as these. */
export type RunningTotal = Omit<UsageEntry, "at" | "key" | "calls">;

/**
 * A Droid session's `<id>.settings.json`, beside its `<id>.jsonl` in `sessions/<project>/` of Droid's home.
 * Droid logs no per-request counts, only the session's running total in `tokenUsage`; newer Droid also splits it
 * `byModel`, and whatever that leaves out belongs to the session's current model. `tokenUsage` leaves out
 * sub-agents, which keep their own session files; `inclusiveTokenUsage` would count them twice. `inputTokens` is
 * uncached input, and `thinkingTokens` is already inside `outputTokens`. `partial` is set when Droid says the
 * counts cover only the person's own keys.
 */
export function parseDroidSettings(contents: string): { totals: RunningTotal[]; partial: boolean } {
  const settings = parse(contents);
  const usage = record(settings?.tokenUsage);
  if (!usage) return { totals: [], partial: false };
  const partial = usage.tokenCountsScope === "byok_only";
  const whole = droidCounts(usage);
  const rows = new Map<string, DroidCounts>();
  const left = { ...whole };
  for (const [model, value] of Object.entries(record(usage.byModel) ?? {})) {
    const part = droidCounts(record(value) ?? {});
    // A split that adds up to more than the session's total is not one ZLI can trust.
    if (DROID_FIELDS.some((field) => part[field] > left[field]))
      return { totals: droidTotals(settings, whole), partial };
    for (const field of DROID_FIELDS) left[field] -= part[field];
    rows.set(model, part);
  }
  const totals = [...rows].flatMap(([model, part]) => droidTotals({ model }, part));
  return { totals: mergeTotals([...totals, ...droidTotals(settings, left)]), partial };
}

const DROID_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "reasoning"] as const;
type DroidCounts = Record<(typeof DROID_FIELDS)[number], number>;

function droidCounts(usage: Json): DroidCounts {
  return {
    input: count(usage.inputTokens),
    output: count(usage.outputTokens),
    cacheRead: count(usage.cacheReadTokens),
    cacheWrite: count(usage.cacheCreationTokens),
    reasoning: count(usage.thinkingTokens),
  };
}

function droidTotals(settings: Json | undefined, counts: DroidCounts): RunningTotal[] {
  const model = text(settings?.model);
  if (!model || !isBilledModel(model)) return [];
  if (counts.input + counts.output + counts.cacheRead + counts.cacheWrite === 0) return [];
  return [
    {
      provider: "droid",
      model,
      ...counts,
      cacheWrite1h: 0,
      reasoning: Math.min(counts.reasoning, counts.output),
      fast: /-fast$/iu.test(model),
    },
  ];
}

function mergeTotals(totals: readonly RunningTotal[]): RunningTotal[] {
  const byModel = new Map<string, RunningTotal>();
  for (const total of totals) {
    const held = byModel.get(total.model);
    byModel.set(total.model, held ? addTotals(held, total) : total);
  }
  return [...byModel.values()];
}

const TOTAL_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h", "reasoning"] as const;

function addTotals(left: RunningTotal, right: RunningTotal): RunningTotal {
  const sum = { ...left };
  for (const field of TOTAL_FIELDS) sum[field] += right[field];
  return sum;
}

/** Where a sum starts; only its counts are used. */
const NOTHING: RunningTotal = {
  provider: "droid",
  model: "",
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cacheWrite1h: 0,
  reasoning: 0,
  fast: false,
};

const SLOT_MS = 15 * 60 * 1000;

/**
 * Turns a session's running totals into dated use. What was already recorded stays where it is, and only the growth
 * since then is new, so a session carried on today does not move yesterday's use. The growth is spread over the
 * replies that caused it (`replies`, their times) or, without any, put at `at`.
 *
 * A single total is the whole session's, whichever model it names, so it is compared with everything recorded and only
 * the growth goes to that model. A total below what was recorded is a bad read or a new session under an old id;
 * what is known stays, since it may be the only record of that use.
 */
export function recordGrowth(
  known: readonly UsageEntry[],
  totals: readonly RunningTotal[],
  sessionKey: string,
  at: number,
  replies: { all: readonly number[]; since: number },
): UsageEntry[] {
  const held = new Map(mergeTotals(known).map((total) => [total.model, total]));
  const single = totals.length === 1;
  const fell = (now: RunningTotal | undefined, before: RunningTotal) =>
    !now || TOTAL_FIELDS.some((field) => now[field] < before[field]);
  if (
    !single &&
    [...held].some(([model, before]) =>
      fell(
        totals.find((total) => total.model === model),
        before,
      ),
    )
  ) {
    // Droid began to split a total ZLI had recorded under one model: the same use, now known better. Without the
    // replies' times recording it again would move it all to today, so it stays as it is until there is more.
    if (totals.length === 0 || fell(totals.reduce(addTotals), known.reduce<RunningTotal>(addTotals, NOTHING)))
      return [...known];
    if (replies.all.length > 0) return recordGrowth([], totals, sessionKey, at, { all: replies.all, since: 0 });
    const current = totals.at(-1) as RunningTotal;
    return recordGrowth(known, [{ ...totals.reduce(addTotals), model: current.model }], sessionKey, at, replies);
  }

  const slots = new Map<number, { at: number; calls: number }>();
  for (const time of replies.all) {
    if (time <= replies.since) continue;
    const slot = Math.floor(time / SLOT_MS);
    const found = slots.get(slot);
    if (found) found.calls += 1;
    else slots.set(slot, { at: time, calls: 1 });
  }
  const spread = [...slots.values()].sort((left, right) => left.at - right.at);
  // With no reply times the whole growth is one entry; a session counts as one request, not one per read.
  if (spread.length === 0) spread.push({ at, calls: known.length > 0 ? 0 : 1 });
  const allCalls = spread.reduce((sum, slot) => sum + slot.calls, 0);

  const entries = [...known];
  // Replies are counted for the session, not per model, so only one model's rows carry them.
  let counted = false;
  for (const total of totals) {
    const before = single ? known.reduce<RunningTotal>(addTotals, NOTHING) : (held.get(total.model) ?? NOTHING);
    const growth = TOTAL_FIELDS.map((field) => Math.max(0, total[field] - before[field]));
    if (growth.every((value) => value === 0)) continue;
    let done = 0;
    for (const slot of spread) {
      const from = allCalls > 0 ? done / allCalls : 0;
      done += slot.calls;
      const to = allCalls > 0 ? done / allCalls : 1;
      const part = { ...total };
      TOTAL_FIELDS.forEach((field, index) => {
        const value = growth[index] ?? 0;
        part[field] = Math.round(value * to) - Math.round(value * from);
      });
      const calls = counted ? 0 : slot.calls;
      // A live session grows every few seconds; growth within one quarter of an hour stays one entry.
      const same = entries.findLastIndex(
        (entry) => entry.model === total.model && Math.floor(entry.at / SLOT_MS) === Math.floor(slot.at / SLOT_MS),
      );
      const held = entries[same];
      if (held) entries[same] = { ...held, ...addTotals(held, part), calls: (held.calls ?? 1) + calls };
      else entries.push({ ...part, at: slot.at, calls, key: `${sessionKey}:${total.model}:${slot.at}` });
    }
    counted = true;
  }
  return entries;
}
