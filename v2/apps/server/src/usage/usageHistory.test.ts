import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEFAULT_USAGE_SETTINGS, type UsageSettings } from "@zli-v2/contracts";
import { afterEach, describe, expect, it } from "vitest";

import { LivePrices } from "./LivePrices.js";
import { customPriceTable, parseLiteLlmPrices, priceRequest, resolvePrice } from "./pricing.js";
import { parseClaudeLine, type UsageEntry } from "./transcripts.js";
import { aggregate, priceEntry, UsageLog } from "./UsageLog.js";
import { UsageSettingsStore } from "./UsageSettingsStore.js";

const NOW = Date.parse("2026-11-21T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;

function line(options: { id: string; at?: string; model?: string; costUSD?: number; speed?: string }): string {
  return JSON.stringify({
    type: "assistant",
    timestamp: options.at ?? "2026-11-21T10:00:00.000Z",
    requestId: `req_${options.id}`,
    ...(options.costUSD !== undefined ? { costUSD: options.costUSD } : {}),
    message: {
      id: `msg_${options.id}`,
      model: options.model ?? "claude-opus-5-5",
      usage: {
        input_tokens: 1_000_000,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        ...(options.speed ? { speed: options.speed } : {}),
      },
    },
  });
}

const entry = (overrides: Partial<UsageEntry> = {}): UsageEntry => ({
  provider: "claude-code",
  at: NOW - 60 * 60 * 1000,
  model: "claude-opus-5-5",
  input: 1_000_000,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cacheWrite1h: 0,
  reasoning: 0,
  fast: false,
  ...overrides,
});

describe("prices", () => {
  it("reads LiteLLM's list, preferring the model maker's own entry for a bare name", () => {
    const table = parseLiteLlmPrices({
      sample_spec: { input_cost_per_token: 1, output_cost_per_token: 1 },
      "claude-opus-5-5": {
        input_cost_per_token: 0.000004,
        output_cost_per_token: 0.00002,
        cache_read_input_token_cost: 0.0000002,
        cache_creation_input_token_cost: 0.000005,
        cache_creation_input_token_cost_above_1hr: 0.000008,
        provider_specific_entry: { fast: 2 },
      },
      "openrouter/gpt-x": { input_cost_per_token: 0.000009, output_cost_per_token: 0.00001 },
      "openai/gpt-x": {
        input_cost_per_token: 0.000002,
        output_cost_per_token: 0.00001,
        input_cost_per_token_priority: 0.000004,
        input_cost_per_token_above_272k_tokens: 0.000004,
        output_cost_per_token_above_272k_tokens: 0.000015,
      },
      "no-output": { input_cost_per_token: 0.000001 },
    });
    expect(table.has("sample_spec")).toBe(false);
    expect(table.has("no-output")).toBe(false);
    const opus = table.get("claude-opus-5-5");
    expect(opus?.input).toBeCloseTo(4, 10);
    expect(opus?.cacheRead).toBeCloseTo(0.2, 10);
    expect(opus?.cacheWrite1h).toBeCloseTo(8, 10);
    expect(opus?.fast).toBe(2);
    const gpt = table.get("gpt-x");
    expect(gpt?.input).toBeCloseTo(2, 10);
    expect(gpt?.fast).toBeCloseTo(2, 10);
    expect(gpt?.longContext).toEqual({ above: 272_000, inputX: 2, outputX: 1.5 });
  });

  it("uses the person's price first, then the fetched list, then ZLI's own", () => {
    const live = parseLiteLlmPrices({
      "claude-opus-5-5": { input_cost_per_token: 0.000003, output_cost_per_token: 0 },
    });
    const custom = customPriceTable({ "claude-opus-5-5": { input: 1, output: 1 } });
    expect(resolvePrice("claude-opus-5-5-20261001", { custom, live })).toMatchObject({ source: "custom" });
    expect(resolvePrice("claude-opus-5-5", { live })?.price.input).toBeCloseTo(3, 10);
    expect(resolvePrice("claude-opus-5-5")).toMatchObject({ source: "builtin", price: { input: 4 } });
    // Cache prices the person leaves out are their input price.
    expect(custom.get("claude-opus-5-5")).toMatchObject({ cacheRead: 1, cacheWrite: 1 });
  });

  it("splits out what fast mode added and what cache reads saved", () => {
    const price = resolvePrice("claude-opus-5-5")?.price;
    if (!price) throw new Error("no price");
    const tokens = { input: 0, output: 0, cacheRead: 1_000_000, cacheWrite: 0, cacheWrite1h: 0, fast: true };
    const priced = priceRequest(price, tokens);
    expect(priced.costUsd).toBeCloseTo(0.4, 10);
    expect(priced.premiumUsd).toBeCloseTo(0.2, 10);
    expect(priced.cacheSavingsUsd).toBeCloseTo((4 - 0.2) * 2, 10);
  });

  it("uses the cost an agent wrote itself unless the person set a price", () => {
    const [reported] = parseClaudeLine(line({ id: "1", costUSD: 7 }));
    expect(reported?.reportedUsd).toBe(7);
    expect(priceEntry(reported as UsageEntry)).toMatchObject({ costUsd: 7, reportedUsd: 7 });
    expect(priceEntry({ ...entry(), model: "gpt-9-mystery", reportedUsd: 1 })).toMatchObject({ costUsd: 1 });
    const custom = customPriceTable({ "claude-opus-5-5": { input: 1, output: 1 } });
    expect(priceEntry(reported as UsageEntry, { custom })).toMatchObject({ costUsd: 1, reportedUsd: 0, custom: true });
  });
});

describe("aggregate", () => {
  it("counts mapped model names under their target, at the target's price", () => {
    const report = aggregate([entry({ model: "opus-preview-x" }), entry()], {
      range: "7d",
      timeZone: "UTC",
      now: NOW,
      files: 1,
      aliases: { "opus-preview-x": "claude-opus-5-5" },
    });
    expect(report.models).toHaveLength(1);
    expect(report.models[0]).toMatchObject({ model: "claude-opus-5-5", requests: 2, costUsd: 8 });
    expect(report.models[0]?.mappedFrom).toEqual(["opus-preview-x"]);
  });

  it("shows the last 24 hours by hour and says where saved history starts", () => {
    const entries = [entry({ at: NOW - 2 * 60 * 60 * 1000 }), entry({ at: NOW - 30 * DAY })];
    const day = aggregate(entries, { range: "24h", timeZone: "UTC", now: NOW, files: 1 });
    expect(day.resolution).toBe("hour");
    expect(day.days).toHaveLength(24);
    expect(day.days.at(-1)?.date).toBe("2026-11-21T12");
    expect(day.days.find((row) => row.date === "2026-11-21T10")?.costUsd).toBe(4);
    expect(day.totals.requests).toBe(1);
    expect(day.historyFrom).toBe("2026-10-22");

    const quarter = aggregate(entries, { range: "90d", timeZone: "UTC", now: NOW, files: 1 });
    expect(quarter.days).toHaveLength(90);
    expect(quarter.totals.requests).toBe(2);
  });
});

describe("UsageLog history", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  async function setup(settings: UsageSettings = DEFAULT_USAGE_SETTINGS) {
    const root = await mkdtemp(join(tmpdir(), "zli-usage-history-"));
    dirs.push(root);
    const projects = join(root, "claude", "projects", "proj");
    await mkdir(projects, { recursive: true });
    const historyPath = join(root, "usage-history.json");
    let now = NOW;
    const make = () =>
      new UsageLog({
        now: () => now,
        historyPath,
        settings: () => settings,
        home: root,
        sources: () => [{ provider: "claude-code", dir: join(root, "claude", "projects") }],
      });
    return { root, projects, historyPath, make, setNow: (at: number) => (now = at) };
  }

  it("keeps use from a deleted log, also after a restart", async () => {
    const { projects, historyPath, make } = await setup();
    const file = join(projects, "old.jsonl");
    await writeFile(file, `${line({ id: "1", at: "2026-11-01T10:00:00.000Z" })}\n`);
    const log = make();
    expect((await log.read("all", "UTC")).totals.requests).toBe(1);

    await rm(file);
    const after = await log.read("all", "UTC");
    expect(after.totals.requests).toBe(1);
    expect(after.savedFiles).toBe(1);
    expect(after.historyFrom).toBe("2026-11-01");
    await log.flush();
    expect(JSON.parse(await readFile(historyPath, "utf8")).version).toBe(1);

    const restarted = make();
    const read = await restarted.read("all", "UTC");
    expect(read.totals.requests).toBe(1);
    expect(read.files).toBe(0);
    expect(read.savedFiles).toBe(1);
  });

  it("drops use from deleted logs past the history limit, and leaves out agents turned off", async () => {
    const settings: UsageSettings = { ...DEFAULT_USAGE_SETTINGS, historyDays: 10 };
    const { projects, make } = await setup(settings);
    const file = join(projects, "old.jsonl");
    await writeFile(
      file,
      `${line({ id: "1", at: "2026-11-01T10:00:00.000Z" })}\n${line({ id: "2", at: "2026-11-20T10:00:00.000Z" })}\n`,
    );
    const log = make();
    expect((await log.read("all", "UTC")).totals.requests).toBe(2);
    await rm(file);
    // Only the deleted file's use is trimmed; the request 1 day old stays, the one 20 days old goes.
    expect((await log.read("all", "UTC")).totals.requests).toBe(1);

    settings.excludedProviders = ["claude-code"];
    const off = await log.read("all", "UTC");
    expect(off.totals.requests).toBe(0);
    expect(off.sources).toEqual([]);
  });

  it("reads folders the person added, expanding ~", async () => {
    const settings: UsageSettings = {
      ...DEFAULT_USAGE_SETTINGS,
      extraDirs: [{ provider: "claude-code", dir: "~/work-claude/projects" }],
    };
    const { root, make } = await setup(settings);
    const extra = join(root, "work-claude", "projects", "p");
    await mkdir(extra, { recursive: true });
    await writeFile(join(extra, "s.jsonl"), `${line({ id: "9" })}\n`);
    const report = await make().read("7d", "UTC");
    expect(report.totals.requests).toBe(1);
    expect(report.sources.find((source) => source.origin === "custom")).toMatchObject({ files: 1 });
  });
});

describe("LivePrices", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  const list = Object.fromEntries(
    Array.from({ length: 60 }, (_, index) => [
      `model-${index}`,
      { input_cost_per_token: 0.000001, output_cost_per_token: 0.000002 },
    ]),
  );

  it("fetches the list once, saves it, and falls back to ZLI's prices when it cannot", async () => {
    const root = await mkdtemp(join(tmpdir(), "zli-prices-"));
    dirs.push(root);
    const path = join(root, "usage-prices.json");
    let calls = 0;
    const prices = new LivePrices({
      path,
      now: () => NOW,
      fetch: async () => {
        calls += 1;
        return new Response(JSON.stringify(list));
      },
    });
    const first = await prices.read();
    expect(first.source).toBe("live");
    expect(first.table?.get("model-1")?.output).toBeCloseTo(2, 10);
    await prices.read();
    expect(calls).toBe(1);
    expect(JSON.parse(await readFile(path, "utf8")).prices["model-1"]).toBeDefined();

    // A day later, offline: the saved list is used and said to be older.
    const later = new LivePrices({
      path,
      now: () => NOW + 2 * DAY,
      fetch: async () => {
        throw new Error("offline");
      },
    });
    expect(await later.read()).toMatchObject({ source: "saved" });

    const none = new LivePrices({
      path: join(root, "missing.json"),
      fetch: async () => new Response("not json"),
    });
    expect(await none.read()).toEqual({ source: "builtin" });
  });
});

describe("UsageSettingsStore", () => {
  it("starts from the defaults and keeps what is saved", async () => {
    const root = await mkdtemp(join(tmpdir(), "zli-usage-settings-"));
    try {
      const path = join(root, "usage-settings.json");
      expect(await new UsageSettingsStore(path).read()).toEqual(DEFAULT_USAGE_SETTINGS);
      const store = new UsageSettingsStore(path);
      await store.save({ ...DEFAULT_USAGE_SETTINGS, aliases: { a: "b" }, historyDays: 90 });
      expect(await new UsageSettingsStore(path).read()).toMatchObject({ aliases: { a: "b" }, historyDays: 90 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
