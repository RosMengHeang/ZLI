import { promises } from "node:fs";
import {
  appendFile,
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";

import { DEFAULT_USAGE_SETTINGS, type UsageSettings } from "@zli-v2/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseOpenCodeMessage, readAntigravity, readGoose, readOpenCode } from "./agentDatabases.js";
import {
  type CopilotState,
  parseCopilotLine,
  parseGeminiLine,
  parseGrokLine,
  parseKimiLine,
  parseQwenLine,
} from "./moreLogs.js";
import { parseLiteLlmPrices, resolvePrice } from "./pricing.js";
import { detectHomes, type UsageSource, usageSources } from "./sources.js";
import { parseClaudeLine, recordGrowth } from "./transcripts.js";
import { priceEntry, UsageLog } from "./UsageLog.js";

const NOW = Date.parse("2026-11-21T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zli-usage-live-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const reply = (id: string, input = 10, at = "2026-11-21T10:00:00.000Z") =>
  `${JSON.stringify({
    type: "assistant",
    parentUuid: "p",
    sessionId: "s",
    version: "2.1.0",
    timestamp: at,
    message: { id, model: "claude-opus-5-5", usage: { input_tokens: input, output_tokens: 1 } },
  })}\n`;

async function home(name: string, contents = ""): Promise<string> {
  const project = join(root, name, "projects", "p");
  await mkdir(project, { recursive: true });
  await writeFile(join(project, "s.jsonl"), contents);
  return join(root, name);
}

const claude = (dir: string, extra: Partial<UsageSource> = {}): UsageSource => ({
  provider: "claude-code",
  dir: join(dir, "projects"),
  home: dir,
  ...extra,
});

describe("finding agent homes", () => {
  it("finds Claude Code and Codex homes by their session files, and nothing else", async () => {
    await home(".claude", reply("a"));
    await home(".work-claude", reply("b"));
    // The same folder names with other agents' files in them.
    await home(".other", `${JSON.stringify({ type: "message", sessionId: "s", timestamp: "x" })}\n`);
    await home("visible", reply("c"));
    const day = join(root, ".codex-two", "sessions", "2026", "11", "21");
    await mkdir(day, { recursive: true });
    await writeFile(join(day, "rollout-1.jsonl.zst"), "");
    await mkdir(join(root, ".notes", "sessions", "2026"), { recursive: true });
    const found = await detectHomes(root);
    expect(found.map((source) => [source.provider, source.dir.slice(root.length + 1).replaceAll("\\", "/")])).toEqual(
      expect.arrayContaining([
        ["claude-code", ".claude/projects"],
        ["claude-code", ".work-claude/projects"],
        ["codex", ".codex-two/sessions"],
        ["codex", ".codex-two/archived_sessions"],
      ]),
    );
    expect(found).toHaveLength(4);
  });

  it("reads the usual home as well as the one CLAUDE_CONFIG_DIR names", async () => {
    const list = await usageSources({
      home: root,
      env: { CLAUDE_CONFIG_DIR: join(root, "elsewhere") },
      platform: "linux",
      saved: () => [{ provider: "codex", accountId: "acc", configDir: join(root, "acc") }],
    })();
    const homes = list.filter((source) => source.provider === "claude-code").map((source) => source.home);
    expect(homes).toContain(join(root, "elsewhere"));
    expect(homes).toContain(join(root, ".claude"));
    expect(list.filter((source) => source.accountId === "acc")).toHaveLength(2);
  });
});

describe("counting several homes", () => {
  it("counts a request once across copies, links, and backups, for the first home that has it", async () => {
    const first = await home(".claude", reply("a") + reply("b"));
    const second = await home(".claude-backup", reply("b") + reply("c"));
    // Windows lets anyone make a junction; other systems ignore the type.
    await symlink(first, join(root, ".linked"), "junction");
    const log = new UsageLog({
      now: () => NOW,
      sources: () => [claude(first), claude(second, { origin: "detected" }), claude(join(root, ".linked"))],
    });
    const report = await log.read("7d", "UTC");
    expect(report.totals.requests).toBe(3);
    expect(report.accounts?.map((row) => [row.dir, row.requests])).toEqual([
      [first, 2],
      [second, 1],
    ]);
    // An older window rejects an origin it does not know, so it is only told of the folders it can read.
    expect(report.sources.map((source) => source.origin)).toEqual(["default"]);
    expect(report.folders?.map((folder) => folder.origin)).toEqual(["default", "detected"]);
  });

  it("leaves a folder out while it is off, without losing its saved use", async () => {
    const main = await home(".claude", reply("a"));
    const other = await home(".claude-two", reply("b"));
    let settings: UsageSettings = DEFAULT_USAGE_SETTINGS;
    const log = new UsageLog({
      now: () => NOW,
      settings: () => settings,
      sources: () => [claude(main), claude(other, { origin: "detected" })],
    });
    expect((await log.read("7d", "UTC")).totals.requests).toBe(2);
    settings = { ...settings, offFolders: [`claude-code:${other}`], historyDays: 1 };
    const off = await log.read("7d", "UTC");
    expect(off.totals.requests).toBe(1);
    expect(off.savedFiles).toBe(0);
    expect(off.folders).toContainEqual(expect.objectContaining({ dir: other, on: false }));
    settings = DEFAULT_USAGE_SETTINGS;
    expect((await log.read("7d", "UTC")).totals.requests).toBe(2);
  });

  it("counts an older Codex rollout once after it moves to the archive, packed or not", async () => {
    const codex = join(root, ".codex");
    const dirs = [join(codex, "sessions"), join(codex, "archived_sessions")];
    for (const dir of dirs) await mkdir(dir, { recursive: true });
    const usage = { input_tokens: 100, cached_input_tokens: 40, output_tokens: 5, total_tokens: 105 };
    const lines = [
      { type: "session_meta", payload: { id: "sess" } },
      { type: "turn_context", payload: { model: "gpt-5.4" } },
      {
        type: "event_msg",
        payload: { type: "token_count", info: { last_token_usage: usage, total_token_usage: usage } },
      },
    ].map((line) => JSON.stringify({ timestamp: "2026-11-21T09:00:00.000Z", ...line }));
    const [live = "", archive = ""] = dirs.map((dir) => join(dir, "rollout-1.jsonl"));
    await writeFile(live, `${lines.join("\n")}\n`);
    const log = new UsageLog({
      now: () => NOW,
      sources: () => dirs.map((dir) => ({ provider: "codex" as const, dir, home: codex })),
    });
    expect((await log.read("7d", "UTC")).totals.requests).toBe(1);
    await rename(live, archive);
    expect((await log.read("7d", "UTC")).totals.requests).toBe(1);
    await writeFile(`${archive}.zst`, zstdCompressSync(await readFile(archive)));
    await rm(archive);
    const packed = await log.read("7d", "UTC");
    expect(packed.totals.requests).toBe(1);
    expect(packed.totals.tokens).toMatchObject({ input: 60, cacheRead: 40, output: 5 });
  });
});

describe("live reads", () => {
  it("sees lines and files added between reads, and says when the newest request was", async () => {
    const dir = await home(".claude", reply("a"));
    const log = new UsageLog({ now: () => NOW, sources: () => [claude(dir)] });
    expect((await log.read("24h", "UTC")).totals.requests).toBe(1);
    await appendFile(join(dir, "projects", "p", "s.jsonl"), reply("b", 10, "2026-11-21T11:59:58.000Z"));
    const grown = await log.read("24h", "UTC");
    expect(grown.totals.requests).toBe(2);
    expect(grown.lastRequestAt).toBe("2026-11-21T11:59:58.000Z");
    await mkdir(join(dir, "projects", "new"));
    await writeFile(join(dir, "projects", "new", "t.jsonl"), reply("c"));
    expect((await log.read("24h", "UTC")).totals.requests).toBe(3);
  });

  it("lets go of memory when nothing asks, and picks up from the saved history", async () => {
    const dir = await home(".claude", reply("a") + reply("b"));
    const historyPath = join(root, "usage-history.json");
    const onIdle = vi.fn();
    const log = new UsageLog({ now: () => NOW, historyPath, idleMs: 20, onIdle, sources: () => [claude(dir)] });
    await log.read("7d", "UTC");
    await vi.waitFor(() => expect(onIdle).toHaveBeenCalled(), { timeout: 5_000 });
    // The log is gone while nothing is held in memory: only the saved history still has its use.
    await rm(join(dir, "projects"), { recursive: true });
    expect((await log.read("7d", "UTC")).totals.requests).toBe(2);
    await log.flush();
  });

  it("totals today, this week from Monday, and this month in the asked time zone", async () => {
    const dir = await home(
      ".claude",
      // 17:30Z is already the next day in Kathmandu, 5:45 ahead. Nov 21, 2026 is a Saturday.
      reply("today", 1, "2026-11-20T18:30:00.000Z") +
        reply("friday", 2, "2026-11-20T18:00:00.000Z") +
        reply("sunday", 4, "2026-11-15T12:00:00.000Z") +
        reply("october", 8, "2026-10-31T12:00:00.000Z"),
    );
    const log = new UsageLog({ now: () => NOW, sources: () => [claude(dir)] });
    const { glance } = await log.read("24h", "Asia/Kathmandu");
    expect([glance?.today, glance?.week, glance?.month].map((period) => [period?.from, period?.tokens.input])).toEqual([
      ["2026-11-21", 1],
      ["2026-11-16", 3],
      ["2026-11-01", 7],
    ]);
  });
});

describe("saved history", () => {
  const entry = (key: string | null, input = 10) => [NOW - HOUR, "gpt-5.4", input, 1, 0, 0, 0, 0, 0, key, null];

  it("keeps deleted use saved by an older version, and keeps that file as it was", async () => {
    const historyPath = join(root, "usage-history.json");
    const old = JSON.stringify({
      version: 1,
      files: {
        "/gone/rollout-1.jsonl": { provider: "codex", gone: true, codex: { sessionId: "s" }, entries: [entry(null)] },
        // A copy of the same rollout, which the older version counted twice.
        "/gone/copy/rollout-1.jsonl": {
          provider: "codex",
          gone: true,
          codex: { sessionId: "s" },
          entries: [entry(null)],
        },
        "/gone/rollout-2.jsonl": {
          provider: "codex",
          gone: true,
          entries: [entry("codex:s:resp_0123456789abcdef", 20), entry("codex:fork:resp_0123456789abcdef", 20)],
        },
      },
    });
    await writeFile(historyPath, old);
    for (let time = 0; time < 2; time++) {
      const log = new UsageLog({ now: () => NOW, historyPath, sources: () => [] });
      const report = await log.read("7d", "UTC");
      expect(report.totals.tokens.input).toBe(30);
      expect(report.totals.requests).toBe(2);
      await log.flush();
    }
    expect(await readFile(`${historyPath}.bak`, "utf8")).toBe(old);
  });

  it("reads a log again that an older version read, instead of trusting its saved counts", async () => {
    const dir = await home(".claude", reply("a"));
    const file = join(dir, "projects", "p", "s.jsonl");
    const historyPath = join(root, "usage-history.json");
    const make = () => new UsageLog({ now: () => NOW, historyPath, sources: () => [claude(dir)] });
    const first = make();
    await first.read("7d", "UTC");
    await first.flush();
    const saved = JSON.parse(await readFile(historyPath, "utf8"));
    delete saved.files[file].parser;
    saved.files[file].entries[0][2] = 999;
    await writeFile(historyPath, JSON.stringify(saved));
    expect((await make().read("7d", "UTC")).totals.tokens.input).toBe(10);
  });

  it("does not save over a damaged history without keeping it", async () => {
    const dir = await home(".claude", reply("a"));
    const historyPath = join(root, "usage-history.json");
    await writeFile(historyPath, '{"version":1,"files":{"cut');
    const log = new UsageLog({ now: () => NOW, historyPath, sources: () => [claude(dir)] });
    expect((await log.read("7d", "UTC")).totals.requests).toBe(1);
    await log.flush();
    expect(await readFile(`${historyPath}.unreadable`, "utf8")).toContain('"cut');
  });
});

describe("reads that look wrong", () => {
  const goose = (
    path: string,
    rows: Array<[id: string, model: string, input: number, updated: string]>,
    created = "2026-11-19 09:00:00",
  ) => {
    const database = new DatabaseSync(path);
    database.exec(
      "CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, model_config_json TEXT, created_at TEXT, updated_at TEXT, input_tokens INTEGER, output_tokens INTEGER)",
    );
    const insert = database.prepare("INSERT OR REPLACE INTO sessions VALUES (?, ?, ?, ?, ?, 0)");
    for (const [id, model, input, updated] of rows)
      insert.run(id, JSON.stringify({ model_name: model }), created, updated, input);
    database.close();
  };
  const perDay = async (log: UsageLog) =>
    Object.fromEntries(
      (await log.read("7d", "UTC")).days.flatMap((day) => (day.tokens ? [[day.date, day.tokens]] : [])),
    );

  it("keeps saved use when a database goes away and comes back with fewer rows", async () => {
    const path = join(root, "sessions.db");
    const log = new UsageLog({ now: () => NOW, sources: () => [{ provider: "goose", dir: root }] });
    goose(path, [
      ["1", "gpt-5.4", 100, "2026-11-19 10:00:00"],
      ["2", "gpt-5.4", 40, "2026-11-19 10:00:00"],
    ]);
    await log.read("7d", "UTC");
    goose(path, [["1", "gpt-5.4", 150, "2026-11-20 10:00:00"]]);
    const before = { "2026-11-19": 140, "2026-11-20": 50 };
    expect(await perDay(log)).toEqual(before);
    await rm(path);
    expect(await perDay(log)).toEqual(before);
    // A session whose total fell keeps what was known of it.
    goose(path, [["1", "gpt-5.4", 5, "2026-11-21 10:00:00"]]);
    expect(await perDay(log)).toEqual(before);
    goose(path, [["3", "gpt-5.4", 7, "2026-11-21 10:00:00"]]);
    expect(await perDay(log)).toEqual({ ...before, "2026-11-21": 7 });
  });

  it("counts a Goose session once when its database is copied or moved, but not two that share an id", async () => {
    const dirs = ["one", "two"].map((name) => join(root, name));
    for (const dir of dirs) await mkdir(dir);
    const [one = "", two = ""] = dirs.map((dir) => join(dir, "sessions.db"));
    const log = new UsageLog({
      now: () => NOW,
      sources: () => dirs.map((dir) => ({ provider: "goose" as const, dir })),
    });
    const input = async () => (await log.read("7d", "UTC")).totals.tokens.input;
    goose(one, [["20261119_1", "gpt-5.4", 1_000, "2026-11-19 10:00:00"]]);
    expect(await input()).toBe(1_000);
    await copyFile(one, two);
    goose(two, [["20261119_1", "gpt-5.4", 1_500, "2026-11-20 10:00:00"]]);
    expect(await input()).toBe(1_500);
    await rm(one);
    expect(await input()).toBe(1_500);
    // Goose numbers each day's sessions from 1 in every database, so the same id can be another session.
    goose(one, [["20261119_1", "gpt-5.4", 30, "2026-11-19 12:00:00"]], "2026-11-19 11:00:00");
    expect(await input()).toBe(1_530);
  });

  it("keeps a session's days when its file is read half-written or without its total", async () => {
    const droid = join(root, "droid", "p");
    const settings = join(droid, "s.settings.json");
    const vibe = join(root, "vibe", "s");
    const generation = join(vibe, "generations", "1");
    await mkdir(droid, { recursive: true });
    await mkdir(generation, { recursive: true });
    const write = async (input: number, at: string) => {
      await writeFile(settings, JSON.stringify({ model: "gpt-5.4", tokenUsage: { inputTokens: input } }));
      await utimes(settings, new Date(at), new Date(at));
      await writeFile(
        join(generation, "checkpoint.json"),
        JSON.stringify({ committed_token_usage: { input_tokens: input } }),
      );
      await writeFile(join(vibe, "meta.json"), JSON.stringify({ config: { active_model: "m" }, end_time: at }));
      await writeFile(join(vibe, "CURRENT"), JSON.stringify({ generation: "1" }));
    };
    const log = new UsageLog({
      now: () => NOW,
      sources: () => [
        { provider: "droid", dir: join(root, "droid") },
        { provider: "vibe", dir: join(root, "vibe") },
      ],
    });
    await write(100, "2026-11-19T10:00:00.000Z");
    expect(await perDay(log)).toEqual({ "2026-11-19": 200 });
    await writeFile(settings, '{"model":"gpt-5.4","tokenUs');
    await writeFile(join(vibe, "CURRENT"), JSON.stringify({ generation: "22" }));
    expect(await perDay(log)).toEqual({ "2026-11-19": 200 });
    await write(130, "2026-11-21T10:00:00.000Z");
    expect(await perDay(log)).toEqual({ "2026-11-19": 200, "2026-11-21": 60 });
  });

  it("reads a packed rollout that is deleted while it is being read", async () => {
    const lines = [
      { type: "session_meta", payload: { id: "sess" } },
      { type: "turn_context", payload: { model: "gpt-5.4" } },
      { type: "token_usage_record", payload: { response_id: "r", usage: { input_tokens: 9, output_tokens: 1 } } },
    ].map((line) => JSON.stringify({ timestamp: "2026-11-21T09:00:00.000Z", ...line }));
    const path = join(root, "rollout-1.jsonl.zst");
    await writeFile(path, zstdCompressSync(`${lines.join("\n")}\n`));
    const open = promises.open;
    const spy = vi.spyOn(promises, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      await rm(path, { force: true });
      return handle;
    });
    try {
      const log = new UsageLog({ now: () => NOW, sources: () => [{ provider: "codex", dir: root }] });
      expect((await log.read("7d", "UTC")).totals.requests).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("leaves no files beside another program's closed database", async () => {
    const path = join(root, "opencode.db");
    const database = new DatabaseSync(path);
    database.exec(
      "PRAGMA journal_mode = WAL; CREATE TABLE message (id TEXT PRIMARY KEY, time_created INTEGER, data TEXT)",
    );
    const insert = database.prepare("INSERT INTO message VALUES (?, ?, ?)");
    const add = (id: string, at: number) =>
      insert.run(
        id,
        at,
        JSON.stringify({ role: "assistant", modelID: "m", time: { created: at }, tokens: { input: 1 } }),
      );
    add("a", NOW);
    // While the program runs, what it has not yet moved into the database counts too.
    expect(await readOpenCode(path, 0)).toHaveLength(1);
    add("b", NOW + 1);
    expect(await readOpenCode(path, 0)).toHaveLength(2);
    database.close();
    expect(await readOpenCode(path, 0)).toHaveLength(2);
    expect((await readdir(root)).sort()).toEqual(["opencode.db"]);
  });
});

describe("running totals", () => {
  const total = (input: number, model = "gpt-6.3-astra") => ({
    provider: "droid" as const,
    model,
    input,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite1h: 0,
    reasoning: 0,
    fast: false,
  });

  it("spreads a session over the replies that caused it and always adds up to the total", () => {
    const yesterday = NOW - 24 * HOUR;
    const all = [yesterday, yesterday + 1, NOW];
    const first = recordGrowth([], [total(100)], "droid:s", NOW, { all, since: 0 });
    expect(first.map((entry) => [entry.at, entry.input, entry.calls])).toEqual([
      [yesterday, 67, 2],
      [NOW, 33, 1],
    ]);
    // More use later lands on the new reply only.
    const later = NOW + HOUR;
    const second = recordGrowth(first, [total(150)], "droid:s", later, { all: [...all, later], since: NOW });
    expect(second.map((entry) => entry.input)).toEqual([67, 33, 50]);
    // A smaller total is a bad read, or a new session under an old id. What is known may be the only record.
    expect(recordGrowth(second, [total(7)], "droid:s", later, { all: [], since: later })).toEqual(second);
    // Droid starting to split its total by model is the same use, known better.
    const split = recordGrowth(second, [total(90), total(60, "kimi-k3")], "droid:s", later, { all, since: later });
    expect(split.map((entry) => [entry.model, entry.input])).toEqual([
      ["gpt-6.3-astra", 60],
      ["gpt-6.3-astra", 30],
      ["kimi-k3", 40],
      ["kimi-k3", 20],
    ]);
  });

  it("does not charge the long-prompt price for the sum of many prompts", () => {
    const price = resolvePrice("gpt-6.3-astra")?.price.input ?? 0;
    const entry = { ...total(1_000_000), at: NOW };
    expect(priceEntry(entry)?.costUsd).toBeCloseTo(price, 10);
    expect(priceEntry({ ...entry, provider: "codex" })?.costUsd).toBeCloseTo(price * 2, 10);
  });
});

describe("sessions with a single total", () => {
  it("keeps earlier use under the model that made it when the session switches models", () => {
    const total = (model: string, input: number) => ({
      provider: "goose" as const,
      model,
      input,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cacheWrite1h: 0,
      reasoning: 0,
      fast: false,
    });
    const none = { all: [], since: 0 };
    const yesterday = NOW - 24 * HOUR;
    const first = recordGrowth([], [total("gpt-5.4", 100)], "goose:1", yesterday, none);
    const second = recordGrowth(first, [total("claude-opus-5-5", 130)], "goose:1", NOW, none);
    expect(second.map((entry) => [entry.model, entry.at, entry.input])).toEqual([
      ["gpt-5.4", yesterday, 100],
      ["claude-opus-5-5", NOW, 30],
    ]);
  });
});

describe("prices for ids set up by hand", () => {
  it("finds the listed model behind a proxy's prefix, and leaves other names unpriced", () => {
    const live = parseLiteLlmPrices({
      "reseller/kimi-k3": { input_cost_per_token: 0.000009, output_cost_per_token: 0.00001 },
      "moonshot/kimi-k3": { input_cost_per_token: 0.000003, output_cost_per_token: 0.00001 },
    });
    expect(resolvePrice("custom:hub-kimi-k3", { live })?.price.input).toBeCloseTo(3, 10);
    expect(resolvePrice("custom:hub-claude-opus-5-5")?.price.input).toBe(4);
    expect(resolvePrice("custom:my-kimi", { live })).toBeUndefined();
    expect(resolvePrice("hub-claude-opus-5-5")).toBeUndefined();
  });
});

describe("other agents' logs", () => {
  const at = "2026-11-21T10:00:00.000Z";

  it("reads Claude Code's thinking tokens, which are part of output", () => {
    const [entry] = parseClaudeLine(
      JSON.stringify({
        type: "assistant",
        timestamp: at,
        message: {
          id: "m",
          model: "claude-opus-5-5",
          usage: { input_tokens: 1, output_tokens: 50, output_tokens_details: { thinking_tokens: 30 } },
        },
      }),
    );
    expect(entry).toMatchObject({ output: 50, reasoning: 30 });
  });

  it("reads Gemini CLI replies, adding thoughts to output and taking cached input out", () => {
    const state = { sessionId: "file", model: "" };
    parseGeminiLine(JSON.stringify({ sessionId: "s", startTime: at }), state);
    const line = {
      type: "gemini",
      id: "1",
      timestamp: at,
      model: "gemini-3.8-flash",
      tokens: { input: 100, output: 10, cached: 60, thoughts: 5, tool: 2, total: 117 },
    };
    expect(parseGeminiLine(JSON.stringify(line), state)).toEqual([
      expect.objectContaining({ input: 42, cacheRead: 60, output: 15, reasoning: 5, key: "gemini:s:1" }),
    ]);
  });

  it("reads Qwen Code, Kimi, and Grok Build turns", () => {
    expect(
      parseQwenLine(
        JSON.stringify({
          type: "assistant",
          uuid: "u",
          sessionId: "s",
          timestamp: at,
          model: "qwen4-coder",
          usageMetadata: {
            promptTokenCount: 100,
            cachedContentTokenCount: 30,
            candidatesTokenCount: 20,
            thoughtsTokenCount: 5,
            totalTokenCount: 125,
          },
        }),
      ),
    ).toEqual([expect.objectContaining({ input: 70, cacheRead: 30, output: 25, reasoning: 5 })]);

    const usage = { inputOther: 5, output: 6, inputCacheRead: 7, inputCacheCreation: 8 };
    const kimi = (usageScope: string) =>
      parseKimiLine(JSON.stringify({ type: "usage.record", usageScope, time: NOW, model: "kimi-code/kimi-k3", usage }));
    expect(kimi("turn")).toEqual([
      expect.objectContaining({ model: "kimi-k3", input: 5, output: 6, cacheRead: 7, cacheWrite: 8 }),
    ]);
    expect(kimi("session")).toEqual([]);

    const part = { inputTokens: 100, cachedReadTokens: 40, outputTokens: 9, reasoningTokens: 4, costUsdTicks: 5e9 };
    expect(
      parseGrokLine(
        JSON.stringify({
          timestamp: NOW / 1000,
          params: { update: { sessionUpdate: "turn_completed", usage: { modelUsage: { "grok-5": part } } } },
        }),
        { sessionId: "s" },
      ),
    ).toEqual([
      expect.objectContaining({ at: NOW, input: 60, cacheRead: 40, output: 9, reasoning: 4, reportedUsd: 0.5 }),
    ]);
  });

  it("counts the lines a forked Kimi session copied once, and separate requests at the same time each", async () => {
    const sessions = join(root, "sessions", "w");
    const at = NOW - HOUR;
    const turn = (inputOther: number, output = 1) =>
      JSON.stringify({
        type: "usage.record",
        usageScope: "turn",
        time: at,
        model: "kimi-k3",
        usage: { inputOther, output },
      });
    const status = (message_id: string, input_other: number) =>
      JSON.stringify({
        timestamp: at / 1_000,
        message: { type: "StatusUpdate", payload: { message_id, token_usage: { input_other, output: 1 } } },
      });
    const write = async (session: string, lines: string[]) => {
      await mkdir(join(sessions, session), { recursive: true });
      await writeFile(join(sessions, session, "wire.jsonl"), `${lines.join("\n")}\n`);
    };
    const copied = [turn(100), status("chatcmpl-0123456789", 20), status("1", 40)];
    await write("parent", copied);
    // The fork's own requests, in the same millisecond as the parent's.
    await write("fork", [...copied, turn(100, 2), status("1", 80)]);
    const log = new UsageLog({ now: () => NOW, sources: () => [{ provider: "kimi", dir: join(root, "sessions") }] });
    const { totals } = await log.read("7d", "UTC");
    expect([totals.requests, totals.tokens.input]).toEqual([5, 340]);
  });

  it("counts Copilot's shutdown totals by growth, until it logs each call", () => {
    const state: CopilotState = { sessionId: "s", perCall: false, totals: {} };
    const shutdown = (inputTokens: number) =>
      parseCopilotLine(
        JSON.stringify({
          type: "session.shutdown",
          timestamp: at,
          data: { modelMetrics: { "claude-opus-5-5": { usage: { inputTokens, cacheReadTokens: 10 } } } },
        }),
        state,
      );
    expect(shutdown(100)[0]).toMatchObject({ input: 90, cacheRead: 10 });
    expect(shutdown(150)[0]).toMatchObject({ input: 50, cacheRead: 0 });
    const call = {
      model: "claude-opus-5-5",
      inputTokens: 5,
      accounting: { sourceSessionId: "s", sequence: 1 },
      copilotUsage: { totalNanoAiu: 2e11 },
    };
    const line = JSON.stringify({ type: "session.usage_record", timestamp: at, data: { usage: call } });
    expect(parseCopilotLine(line, state)).toEqual([
      expect.objectContaining({ input: 5, reportedUsd: 2, key: "copilot:s:1" }),
    ]);
    expect(shutdown(900)).toEqual([]);
  });

  it("reads OpenCode's database, counting a fork's copied reply under one key", async () => {
    const path = join(root, "opencode.db");
    const database = new DatabaseSync(path);
    database.exec("CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)");
    const data = (tokens: object, providerID = "anthropic") =>
      JSON.stringify({
        role: "assistant",
        modelID: "claude-opus-5-5",
        providerID,
        time: { created: NOW },
        tokens,
        cost: 0.25,
      });
    const insert = database.prepare("INSERT INTO message VALUES (?, ?, ?, ?)");
    const tokens = { input: 10, output: 20, reasoning: 5, cache: { read: 30, write: 40 } };
    insert.run("m1", "s1", NOW, data(tokens));
    insert.run("m2", "fork", NOW, data(tokens));
    insert.run("m3", "s1", NOW, data(tokens, "claude-agent"));
    insert.run("m0", "s1", NOW - 48 * HOUR, data(tokens));
    database.close();
    const entries = await readOpenCode(path, NOW - HOUR, new Map(), { message: 4 });
    expect(entries).toHaveLength(2);
    expect(new Set(entries.map((entry) => entry.key)).size).toBe(1);
    expect(entries[0]).toMatchObject({ input: 10, output: 25, cacheRead: 30, cacheWrite: 40, reportedUsd: 0.25 });
    expect(parseOpenCodeMessage(JSON.stringify({ role: "user" }))).toEqual([]);
  });

  it("reads Goose's session totals, whose times are UTC", async () => {
    const path = join(root, "sessions.db");
    const database = new DatabaseSync(path);
    database.exec(
      `CREATE TABLE sessions (id TEXT, model_config_json TEXT, created_at TIMESTAMP, updated_at TIMESTAMP,
       input_tokens INTEGER, output_tokens INTEGER, accumulated_input_tokens INTEGER, accumulated_output_tokens INTEGER)`,
    );
    const config = JSON.stringify({ model_name: "claude-opus-5-5" });
    database
      .prepare("INSERT INTO sessions VALUES ('1', ?, '2026-11-20 10:00:00', '2026-11-21 10:00:00', 5, 1, 50, 10)")
      .run(config);
    database.close();
    const [session] = await readGoose(path);
    expect(session).toMatchObject({
      id: "1@2026-11-20 10:00:00",
      at: Date.parse(at),
      total: { input: 50, output: 10 },
    });
  });

  it("takes the cached part out of Goose's input, which includes it", async () => {
    const path = join(root, "sessions.db");
    const database = new DatabaseSync(path);
    database.exec(
      `CREATE TABLE sessions (id TEXT, model_config_json TEXT, created_at TIMESTAMP, input_tokens INTEGER,
       output_tokens INTEGER, accumulated_input_tokens INTEGER, accumulated_output_tokens INTEGER,
       accumulated_cache_read_tokens INTEGER, accumulated_cache_write_tokens INTEGER)`,
    );
    const insert = database.prepare("INSERT INTO sessions VALUES (?, ?, '2026-11-21 10:00:00', 9, 9, ?, 10, ?, ?)");
    const config = JSON.stringify({ model_name: "claude-opus-5-5" });
    insert.run("1", config, 1_000, 900, 50);
    // A gateway can report more cached tokens than input.
    insert.run("2", config, 100, 150, null);
    database.close();
    expect((await readGoose(path)).map(({ total }) => [total.input, total.cacheRead, total.cacheWrite])).toEqual([
      [50, 900, 50],
      [0, 150, 0],
    ]);
  });

  it("reads Antigravity's protobuf rows, taking the time from the step a request made", async () => {
    const varint = (value: number): number[] =>
      value < 128 ? [value] : [(value % 128) + 128, ...varint(Math.floor(value / 128))];
    const number = (field: number, value: number) => [...varint(field * 8), ...varint(value)];
    const bytes = (field: number, value: number[]) => [...varint(field * 8 + 2), ...varint(value.length), ...value];
    const string = (field: number, value: string) => bytes(field, [...Buffer.from(value)]);
    const usage = [...number(2, 1_000), ...number(3, 70), ...number(5, 500), ...number(9, 20), ...string(11, "r1")];
    const chat = [...bytes(4, usage), ...bytes(17, bytes(2, usage)), ...string(19, "gemini-4-neon")];
    const path = join(root, "c.db");
    const database = new DatabaseSync(path);
    database.exec("CREATE TABLE gen_metadata (idx INTEGER, data BLOB, size INTEGER)");
    database.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
    database
      .prepare("INSERT INTO gen_metadata VALUES (0, ?, 0)")
      .run(Uint8Array.from([...bytes(1, chat), ...bytes(2, [3])]));
    database.prepare("INSERT INTO steps VALUES (3, ?)").run(Uint8Array.from(bytes(1, number(1, NOW / 1000))));
    database.close();
    expect(await readAntigravity(path)).toEqual([
      expect.objectContaining({
        at: NOW,
        model: "gemini-4-neon",
        input: 1_000,
        output: 70,
        cacheRead: 500,
        reasoning: 20,
        key: "antigravity:r1",
      }),
    ]);
    await copyFile(path, join(root, "copy.db"));
    const log = new UsageLog({ now: () => NOW, sources: () => [{ provider: "antigravity", dir: root }] });
    expect((await log.read("7d", "UTC")).totals.requests).toBe(1);
  });
});
