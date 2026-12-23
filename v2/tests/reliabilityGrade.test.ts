import { describe, expect, it } from "vitest";

import { failedChecks } from "../bench/reliabilityGrade.js";

describe("failedChecks", () => {
  it("fails when a filter selects no checks", () => {
    expect(failedChecks({})).toEqual(["No reliability checks ran."]);
  });

  it("passes only when every check passed", () => {
    expect(
      failedChecks({
        "C2 message delivery": { pass: true, deliveredPerMessage: [1, 1, 1] },
        "C4 agent killed": { grade: "pass", autoResumed: true },
      }),
    ).toEqual([]);
  });

  it("names every recorded failure, a partial survival, a broken run and an empty result", () => {
    expect(
      failedChecks({
        "C2 message delivery": { pass: false, deliveredPerMessage: [1, 0, 1] },
        "C3 chat lock": { pass: true },
        "C4 agent killed": { grade: "partial", autoResumed: false },
        "C5 model API blocked": { grade: "fail" },
        "C6 quit and reopen": { pass: false, harnessError: "Timed out" },
        "C7 unknown": {},
      }),
    ).toEqual([
      "C2 message delivery: did not pass",
      "C4 agent killed: graded partial",
      "C5 model API blocked: graded fail",
      "C6 quit and reopen: the run broke (Timed out)",
      "C7 unknown: recorded no result",
    ]);
  });
});
