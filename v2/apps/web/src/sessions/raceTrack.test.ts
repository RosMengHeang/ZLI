import type { ThreadActivityProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import type { RunState, RunSummary } from "./bestOf.js";
import { latestStep, runLeads, runTrack, sharedAxis } from "./raceTrack.js";

const at = (second: number) => new Date(second * 1_000).toISOString();
const step = (second: number, change: Partial<ThreadActivityProjection> = {}) =>
  ({
    activityId: String(second),
    threadId: "t",
    kind: "command",
    title: `step ${second}`,
    status: "completed",
    startedAt: at(second),
    ...change,
  }) as ThreadActivityProjection;

describe("runTrack", () => {
  it("marks steps where they started, on the axis the runs share", () => {
    const run = { startMs: 0, endMs: 5_000 };
    const axis = sharedAxis([run, { startMs: 0, endMs: 10_000 }, undefined]);
    const track = runTrack(
      [
        step(0),
        step(1, { kind: "file-edit" }),
        step(1, { activityId: "x" }),
        step(2, { title: "pnpm test" }),
        step(3, { status: "failed" }),
        step(4, { kind: "reasoning" }),
        step(4, { threadId: "other" as ThreadActivityProjection["threadId"] }),
      ],
      "t",
      run,
      axis,
      10,
    );
    expect(track.slots).toEqual([
      "step",
      "edit",
      "passed",
      "failed",
      "quiet",
      "quiet",
      "after",
      "after",
      "after",
      "after",
    ]);
    expect(track).toMatchObject({ steps: 5, edits: 1, failed: 1 });
  });

  it("names the newest step that is not thinking", () => {
    expect(latestStep([step(1), step(2), step(3, { kind: "reasoning" })], "t")).toBe("step 2");
    expect(latestStep([step(1)], undefined)).toBeUndefined();
  });
});

describe("runLeads", () => {
  const run = (index: number, summary: Partial<RunSummary>, state: RunState = "done") => ({
    index,
    state,
    summary: { files: 1, additions: 0, deletions: 0, ...summary },
  });

  it("names a leader only among finished runs, and none on a tie", () => {
    expect(
      runLeads([
        run(1, { durationMs: 10, additions: 5, costUsd: 1 }),
        run(2, { durationMs: 20, additions: 3 }),
        run(3, { durationMs: 1, additions: 1 }, "running"),
      ]),
    ).toEqual({ fastest: 1, smallest: 2 });
    expect(runLeads([run(1, { durationMs: 10, additions: 1 }), run(2, { durationMs: 10, additions: 1 })])).toEqual({});
  });

  it("does not call a run cheapest while another's cost is unknown", () => {
    const known = [run(1, { costUsd: 1 }), run(2, { costUsd: 2 })];
    expect(runLeads(known).cheapest).toBe(1);
    expect(runLeads([...known, run(3, {})]).cheapest).toBeUndefined();
  });

  it("does not call a run that changed nothing the smallest change", () => {
    expect(runLeads([run(1, { files: 0 }), run(2, { additions: 4 }), run(3, { additions: 9 })])).toEqual({
      smallest: 2,
    });
  });
});
