import type { PhoneRun, PhoneRunGroup } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { checksCell, firstShown, runLeads } from "./runs.js";

const run = (number: number, extra: Partial<PhoneRun> = {}): PhoneRun => ({
  number,
  sessionId: `s${number}`,
  state: "done",
  agent: "Codex",
  modelLabel: "Auto",
  deletesBranch: true,
  files: 1,
  additions: number,
  deletions: 0,
  durationMs: number * 1_000,
  costUsd: 1 / number,
  ...extra,
});

describe("comparing runs", () => {
  it("names the run that leads on each number", () => {
    expect(runLeads([run(1), run(2)])).toEqual({ fastest: 1, cheapest: 2, smallest: 1 });
  });

  it("names none on a tie, an unknown number, or a single finished run", () => {
    expect(runLeads([run(1), run(2, { durationMs: 1_000, costUsd: undefined, additions: 1 })])).toEqual({});
    expect(runLeads([run(1), run(2, { state: "failed" })])).toEqual({});
  });

  it("does not call a run that changed nothing the smallest change", () => {
    expect(runLeads([run(1, { files: 0, additions: 0 }), run(2), run(3)]).smallest).toBe(2);
  });

  it("opens on the reviewer's pick, else the first finished run", () => {
    const group = { runs: [run(1, { state: "failed" }), run(2), run(3)] } as unknown as PhoneRunGroup;
    expect(firstShown(group)?.number).toBe(2);
    expect(firstShown({ ...group, verdict: { text: "Keep run 3", sessionId: "s3" } })?.number).toBe(3);
  });

  it("counts checks in a cell only when some ran", () => {
    expect(checksCell({ passed: 2, failed: 1 })).toBe("2/3");
    expect(checksCell({ passed: 0, failed: 0 })).toBeUndefined();
    expect(checksCell(undefined)).toBeUndefined();
  });
});
