import { describe, expect, it } from "vitest";

import { judgeContext, parseVerdict } from "./runJudge.js";

describe("parseVerdict", () => {
  it("reads the pick from its line, whatever marks surround it", () => {
    expect(parseVerdict("**Keep run 2**\nGood.", ["a", "b"]).pickedSessionId).toBe("b");
    expect(parseVerdict("Keep none\nBoth are broken.", ["a", "b"]).pickedSessionId).toBeUndefined();
    expect(parseVerdict("Keep run 7", ["a", "b"]).pickedSessionId).toBeUndefined();
    expect(parseVerdict("I would not keep run 1.", ["a", "b"]).pickedSessionId).toBeUndefined();
  });
});

describe("judgeContext", () => {
  it("gives the reviewer a written answer in full when a run changed no files", () => {
    const answer = "y".repeat(20_000);
    const run = { index: 1, reply: answer, check: undefined, patches: [], omitted: [] };
    const context = judgeContext("Explain it", [run, { ...run, index: 2, patches: [{ path: "a", patch: "+a" }] }]);
    expect(context).toContain(`Its answer:\n${answer}`);
    expect(context).toContain("It changed no files.");
    expect(context).toContain("[cut here]");
  });

  it("gives every run the same room and names what did not fit", () => {
    const run = (index: number, size: number) => ({
      index,
      reply: "Done",
      check: "failed" as const,
      patches: [{ path: `big${index}.ts`, patch: "x".repeat(size) }],
      omitted: ["logo.png"],
    });
    const context = judgeContext("Do it", [run(1, 80_000), run(2, 1_000)]);
    expect(context).toContain("not included here: logo.png, big1.ts");
    expect(context).toContain("x".repeat(1_000));
    expect(context).toContain("The project's check failed in this run.");
    expect(judgeContext("p".repeat(90_000), [run(1, 74_000), run(2, 74_000)]).length).toBeLessThan(200_000);
  });
});
