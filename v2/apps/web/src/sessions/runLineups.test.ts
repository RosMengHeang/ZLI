// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";

import {
  lastLineup,
  lineupRuns,
  recordRunResult,
  recordText,
  runPrompt,
  runRecord,
  runResults,
  saveLastLineup,
} from "./runLineups.js";

const codex = { provider: "codex", model: "gpt" };

afterEach(() => localStorage.clear());

describe("lineups", () => {
  it("fills the runs from each preset", () => {
    expect(lineupRuns("same", 2, codex, ["codex", "claude"])).toEqual([codex, codex]);
    // Another agent starts on its own default model, and the chat's agent keeps the chosen one.
    expect(lineupRuns("agents", 3, codex, ["claude", "codex"])).toEqual([codex, { provider: "claude" }, codex]);
    const approaches = lineupRuns("approaches", 4, codex, []).map((run) => run.approach);
    expect(new Set(approaches).size).toBe(4);
    expect(lineupRuns("last", 3, codex, [], [{ provider: "claude" }, codex])).toEqual([
      { provider: "claude" },
      codex,
      codex,
    ]);
  });

  it("adds the approach after the person's words, and nothing when there is none", () => {
    expect(runPrompt("Fix it", undefined)).toBe("Fix it");
    expect(runPrompt("Fix it", "gone")).toBe("Fix it");
    expect(runPrompt("Fix it", "tests")).toMatch(/^Fix it\n\nHow to approach this: /u);
  });

  it("offers the last lineup only while its agents are still there", () => {
    expect(lastLineup(["codex"])).toBeUndefined();
    saveLastLineup([codex, { provider: "claude", approach: "tests" }]);
    expect(lastLineup(["codex", "claude"])).toEqual([codex, { provider: "claude", approach: "tests" }]);
    expect(lastLineup(["codex"])).toBeUndefined();
    localStorage.setItem("zli.bestOf.lastLineup", "{");
    expect(lastLineup(["codex"])).toBeUndefined();
  });
});

describe("record", () => {
  it("counts how often an agent was kept against others in one project", () => {
    const claude = { provider: "claude" };
    recordRunResult({ projectId: "p", runs: [codex, claude], kept: 1 });
    recordRunResult({ projectId: "p", runs: [codex, claude], kept: 0 });
    // Claude against itself, and another project, say nothing here.
    recordRunResult({ projectId: "p", runs: [claude, claude], kept: 0 });
    recordRunResult({ projectId: "q", runs: [codex, claude], kept: 1 });
    const record = runRecord(runResults(), "p", (run) => run.provider === "claude");
    expect(record).toEqual({ kept: 1, of: 2 });
    expect(recordText(record)).toBe("Kept 1 of 2 times in this project");
    expect(runRecord(runResults(), "p", (run) => run.provider === "droid")).toBeUndefined();
  });
});
