import type { PullRequestInfo } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { currentShipStep, shipSteps } from "./ShipDock.js";

const pullRequest = (overrides: Partial<PullRequestInfo> = {}): PullRequestInfo => ({
  number: 12,
  url: "https://github.com/acme/app/pull/12",
  state: "OPEN",
  isDraft: false,
  ...overrides,
});

const states = (steps: ReturnType<typeof shipSteps>) => steps.map((step) => `${step.id}:${step.state}`);

describe("shipSteps", () => {
  it("asks for a commit while files are uncommitted", () => {
    const steps = shipSteps({ localFiles: 2, commitsAhead: 0, upstream: undefined, pullRequest: undefined });
    expect(states(steps)).toEqual(["commit:now", "push:todo", "pr:todo", "checks:todo"]);
    expect(steps[0]?.detail).toBe("2 files");
  });

  it("asks for a push once committed and ahead of origin", () => {
    const steps = shipSteps({
      localFiles: 0,
      commitsAhead: 3,
      upstream: { name: "origin/feature", ahead: 2, behind: 0 },
      pullRequest: undefined,
    });
    expect(states(steps)).toEqual(["commit:done", "push:now", "pr:todo", "checks:todo"]);
    expect(steps[1]?.detail).toBe("2 to push");
    expect(currentShipStep(steps)).toBe("push");
  });

  it("asks for a pull request once pushed, then follows its checks", () => {
    const upstream = { name: "origin/feature", ahead: 0, behind: 0 };
    expect(states(shipSteps({ localFiles: 0, commitsAhead: 1, upstream, pullRequest: undefined }))).toEqual([
      "commit:done",
      "push:done",
      "pr:now",
      "checks:todo",
    ]);
    const failing = pullRequest({
      checks: [
        { name: "lint", state: "passed" },
        { name: "test", state: "failed" },
      ],
    });
    const steps = shipSteps({ localFiles: 0, commitsAhead: 1, upstream, pullRequest: failing });
    expect(states(steps)).toEqual(["commit:done", "push:done", "pr:done", "checks:failed"]);
    expect(steps[2]?.detail).toBe("#12");
    expect(steps[3]?.detail).toBe("1/2");
    expect(currentShipStep(steps)).toBe("checks");
    const passing = pullRequest({ checks: [{ name: "lint", state: "passed" }] });
    expect(states(shipSteps({ localFiles: 0, commitsAhead: 1, upstream, pullRequest: passing })).at(-1)).toBe(
      "checks:done",
    );
  });

  it("counts a pull request's commits as pushed when origin no longer has the branch", () => {
    const upstream = { name: "origin/feature", ahead: 0, behind: 0, gone: true };
    const merged = shipSteps({
      localFiles: 0,
      commitsAhead: 1,
      upstream,
      pullRequest: pullRequest({ state: "MERGED" }),
    });
    expect(states(merged)).toEqual(["commit:done", "push:done", "pr:done", "checks:done"]);
    expect(currentShipStep(merged)).toBe("checks");
  });

  it("offers a new pull request after one was closed without merging", () => {
    const upstream = { name: "origin/feature", ahead: 0, behind: 0 };
    const closed = pullRequest({ state: "CLOSED" });
    expect(currentShipStep(shipSteps({ localFiles: 0, commitsAhead: 1, upstream, pullRequest: closed }))).toBe("pr");
  });

  it("opens Commit when nothing has begun", () => {
    const steps = shipSteps({ localFiles: 0, commitsAhead: 0, upstream: undefined, pullRequest: undefined });
    expect(currentShipStep(steps)).toBe("commit");
  });
});
