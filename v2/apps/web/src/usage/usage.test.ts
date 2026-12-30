import type { ThreadUsageRecord } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { filterUsage, formatCost, formatTokens, groupUsage, latestContext, sumUsage } from "./usage.js";

const now = Date.parse("2026-09-23T15:00:00.000Z");

function record(
  threadId: string,
  provider: string,
  recordedAt: string,
  usage: ThreadUsageRecord["usage"],
  projectId?: string,
): ThreadUsageRecord {
  return {
    usageId: `${threadId}:${recordedAt}`,
    threadId: threadId as ThreadUsageRecord["threadId"],
    turnId: recordedAt,
    provider,
    recordedAt,
    usage,
    ...(projectId ? { projectId: projectId as ThreadUsageRecord["projectId"] } : {}),
  };
}

const records = [
  record("a", "claude-code", "2026-09-01T10:00:00.000Z", { inputTokens: 500, outputTokens: 50, costUsd: 0.5 }, "p1"),
  record(
    "a",
    "claude-code",
    "2026-09-23T10:00:00.000Z",
    { inputTokens: 1_000, cachedInputTokens: 600, outputTokens: 100, costUsd: 0.25 },
    "p1",
  ),
  record(
    "b",
    "codex",
    "2026-09-22T10:00:00.000Z",
    { inputTokens: 9_000, outputTokens: 300, contextTokens: 9_300, contextWindow: 272_000 },
    "p2",
  ),
];

describe("usage totals", () => {
  it("filters by period and project", () => {
    expect(filterUsage(records, { period: "all", now })).toHaveLength(3);
    expect(filterUsage(records, { period: "week", now }).map((entry) => entry.threadId)).toEqual(["a", "b"]);
    expect(filterUsage(records, { period: "week", projectId: "p2", now }).map((entry) => entry.threadId)).toEqual([
      "b",
    ]);
  });

  it("counts cost only from turns that reported it", () => {
    expect(sumUsage(records)).toEqual({
      turns: 3,
      inputTokens: 10_500,
      cachedInputTokens: 600,
      outputTokens: 450,
      costUsd: 0.75,
      costedTurns: 2,
    });
  });

  it("groups agents by tokens and chats by most recent", () => {
    expect(groupUsage(records, "provider").map((group) => group.key)).toEqual(["codex", "claude-code"]);
    expect(groupUsage(records, "thread").map((group) => group.key)).toEqual(["a", "b"]);
  });

  it("finds the latest context report", () => {
    expect(latestContext(records)).toEqual({
      tokens: 9_300,
      window: 272_000,
      turn: { input: 9_000, output: 300 },
      reportedAt: Date.parse("2026-09-22T10:00:00.000Z"),
    });
    expect(latestContext(records.slice(0, 2))).toBeUndefined();
  });

  it("skips a context of 0, and reports from before a compaction", () => {
    const good = record("a", "claude-code", "2026-09-22T10:00:00.000Z", { contextTokens: 90_000 });
    const zero = record("a", "claude-code", "2026-09-22T11:00:00.000Z", { contextTokens: 0 });
    expect(latestContext([good, zero])?.tokens).toBe(90_000);
    expect(latestContext([zero])).toBeUndefined();
    expect(latestContext([good, zero], Date.parse("2026-09-22T10:30:00.000Z"))).toBeUndefined();
    expect(latestContext([good], Date.parse("2026-09-22T09:00:00.000Z"))?.tokens).toBe(90_000);
  });

  it("flags a large turn that mostly missed the cache, but never the thread's first turn", () => {
    const at = (minute: number) => `2026-09-20T10:0${minute}:00.000Z`;
    const missed = { inputTokens: 50_000, cachedInputTokens: 5_000, outputTokens: 400, contextTokens: 50_400 };
    const first = record("t", "claude-code", at(0), missed);
    expect(latestContext([first])?.turn?.cacheMissed).toBeUndefined();
    expect(latestContext([first, record("t", "claude-code", at(1), missed)])?.turn?.cacheMissed).toBe(true);
    const warm = { ...missed, cachedInputTokens: 45_000 };
    expect(latestContext([first, record("t", "claude-code", at(1), warm)])?.turn?.cacheMissed).toBeUndefined();
    const small = { inputTokens: 5_000, outputTokens: 100, contextTokens: 5_100 };
    expect(latestContext([first, record("t", "claude-code", at(1), small)])?.turn?.cacheMissed).toBeUndefined();
  });

  it("formats counts and costs compactly", () => {
    expect(formatTokens(830)).toBe("830");
    expect(formatTokens(1_250)).toBe("1.3k");
    expect(formatTokens(12_400)).toBe("12k");
    expect(formatTokens(2_000_000)).toBe("2M");
    expect(formatCost(0)).toBe("$0.00");
    expect(formatCost(0.004)).toBe("under $0.01");
    expect(formatCost(1.234)).toBe("$1.23");
  });
});

describe("groupUsage by account", () => {
  it("gives each saved account its own row and keeps the usual login on the provider's", () => {
    const at = "2026-09-20T10:00:00.000Z";
    const rows = groupUsage(
      [
        record("x", "codex", at, { inputTokens: 10 }),
        { ...record("y", "codex", at, { inputTokens: 30 }), accountId: "work" },
        { ...record("z", "codex", at, { inputTokens: 5 }), accountId: "usual" },
      ],
      "provider",
    );
    expect(rows.map((row) => [row.key, row.accountId, row.totals.inputTokens])).toEqual([
      ["codex:work", "work", 30],
      ["codex", undefined, 15],
    ]);
  });
});
