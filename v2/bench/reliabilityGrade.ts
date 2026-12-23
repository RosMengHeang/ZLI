/** What one reliability check recorded: `pass` for C2 and C3, `grade` for the survival checks C4 to C6. */
export type Outcome = Record<string, unknown>;

/**
 * Every check that did not pass. A partial grade counts: it means the person had to say "continue" for work
 * ZLI should have picked up by itself. A check that recorded neither a pass nor a grade counts too, so a
 * broken harness never reads as green.
 */
export function failedChecks(results: Record<string, Outcome>): string[] {
  if (Object.keys(results).length === 0) return ["No reliability checks ran."];
  return Object.entries(results).flatMap(([name, outcome]) => {
    if (outcome.harnessError !== undefined) return [`${name}: the run broke (${String(outcome.harnessError)})`];
    if (outcome.pass === false) return [`${name}: did not pass`];
    if (outcome.grade === "fail" || outcome.grade === "partial") return [`${name}: graded ${String(outcome.grade)}`];
    if (outcome.pass !== true && outcome.grade !== "pass") return [`${name}: recorded no result`];
    return [];
  });
}
