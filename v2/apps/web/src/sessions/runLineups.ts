import { MAX_RUNS, MIN_RUNS, type RunAgent, resizeRuns } from "./bestOf.js";

export type RunApproach = { id: string; label: string; description: string; prompt: string };

/** Ways to steer a run, so runs of the same agent do not all solve the task the same way. */
export const RUN_APPROACHES: readonly RunApproach[] = [
  {
    id: "smallest",
    label: "Smallest change",
    description: "Touch as little code as it can",
    prompt: "Make the smallest change that fully does this. Leave unrelated code alone.",
  },
  {
    id: "design",
    label: "Best design",
    description: "Restructure where that leaves simpler code",
    prompt: "Put the design first. Restructure the code this touches where that leaves it simpler to read and change.",
  },
  {
    id: "tests",
    label: "Tests first",
    description: "Write failing tests, then make them pass",
    prompt: "Start by writing tests that fail because this is missing, then write the code that makes them pass.",
  },
  {
    id: "edges",
    label: "Edge cases",
    description: "Look for what could go wrong and handle it",
    prompt: "Before you write code, list the edge cases and failures this could hit. Then handle each one.",
  },
];

export function approachLabel(id: string | undefined): string | undefined {
  return RUN_APPROACHES.find((approach) => approach.id === id)?.label;
}

/** The message a run gets: the person's own words, then how this run should go about it. */
export function runPrompt(prompt: string, approachId: string | undefined): string {
  const approach = RUN_APPROACHES.find((entry) => entry.id === approachId);
  return approach ? `${prompt}\n\nHow to approach this: ${approach.prompt}` : prompt;
}

export type LineupId = "same" | "agents" | "approaches" | "last";

/** Fills `count` runs from a preset. "last" repeats the lineup the person started before, cut or grown to fit. */
export function lineupRuns(
  lineup: LineupId,
  count: number,
  current: RunAgent,
  providers: readonly string[],
  last: readonly RunAgent[] = [],
): RunAgent[] {
  const base = resizeRuns([], count, current);
  if (lineup === "agents") {
    const order = [current.provider, ...providers.filter((provider) => provider !== current.provider)];
    return base.map((run, index) => {
      const provider = order[index % order.length] ?? current.provider;
      return provider === current.provider ? run : { provider };
    });
  }
  if (lineup === "approaches") {
    return base.map((run, index) => {
      const approach = RUN_APPROACHES[index % RUN_APPROACHES.length];
      return approach ? { ...run, approach: approach.id } : run;
    });
  }
  return lineup === "last" ? resizeRuns(last, count, current) : base;
}

const LAST_KEY = "zli.bestOf.lastLineup";
const RESULTS_KEY = "zli.bestOf.results";
const MAX_RESULTS = 300;

function read(key: string): unknown {
  try {
    return JSON.parse(globalThis.localStorage?.getItem(key) ?? "null");
  } catch {
    return undefined;
  }
}

function write(key: string, value: unknown): void {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(value));
  } catch {
    // Storage can be blocked; the runs still start.
  }
}

function parseRun(value: unknown): RunAgent | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { provider, model, approach } = value as Record<string, unknown>;
  if (typeof provider !== "string" || !provider) return undefined;
  return {
    provider,
    ...(typeof model === "string" && model ? { model } : {}),
    ...(typeof approach === "string" && approachLabel(approach) ? { approach } : {}),
  };
}

function parseRuns(value: unknown): RunAgent[] {
  return Array.isArray(value) ? value.flatMap((entry) => parseRun(entry) ?? []) : [];
}

/** The lineup started last, when every agent in it can still be used. */
export function lastLineup(providers: readonly string[]): RunAgent[] | undefined {
  const runs = parseRuns(read(LAST_KEY)).slice(0, MAX_RUNS);
  return runs.length >= MIN_RUNS && runs.every((run) => providers.includes(run.provider)) ? runs : undefined;
}

export function saveLastLineup(runs: readonly RunAgent[]): void {
  write(LAST_KEY, runs);
}

/** One finished comparison: what ran, and which of them the person kept. */
export type RunResult = { projectId: string; runs: RunAgent[]; kept: number };

export function runResults(): RunResult[] {
  const value = read(RESULTS_KEY);
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): RunResult[] => {
    if (typeof entry !== "object" || entry === null) return [];
    const { projectId, kept } = entry as Record<string, unknown>;
    const runs = parseRuns((entry as { runs?: unknown }).runs);
    if (typeof projectId !== "string" || typeof kept !== "number" || !runs[kept]) return [];
    return [{ projectId, runs, kept }];
  });
}

export function recordRunResult(result: RunResult): void {
  write(RESULTS_KEY, [...runResults(), result].slice(-MAX_RESULTS));
}

export type RunRecord = { kept: number; of: number };

/**
 * How often a kind of run was kept in this project, out of the comparisons it was in. A comparison where every run
 * was of that kind says nothing about it, so those are left out.
 */
export function runRecord(
  results: readonly RunResult[],
  projectId: string | undefined,
  matches: (run: RunAgent) => boolean,
): RunRecord | undefined {
  const counted = results.filter(
    (result) => result.projectId === projectId && result.runs.some(matches) && !result.runs.every(matches),
  );
  if (counted.length === 0) return undefined;
  const kept = counted.filter((result) => {
    const run = result.runs[result.kept];
    return run !== undefined && matches(run);
  }).length;
  return { kept, of: counted.length };
}

export function recordText(record: RunRecord | undefined): string | undefined {
  return record ? `Kept ${record.kept} of ${record.of} times in this project` : undefined;
}
