import type { RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it, vi } from "vitest";

import { KeepAwake } from "./keepAwake.js";

function setup() {
  let next = 0;
  const blocker = { start: vi.fn(() => next++), stop: vi.fn(() => true) };
  const awake = new KeepAwake(blocker);
  const jobs = (statuses: string[], keepAwake?: boolean) =>
    awake.update({
      tasks: statuses.map((status, index) => ({ taskId: `${index}`, status })),
      ...(keepAwake === undefined ? {} : { buddySettings: { paused: false, quality: "best", jobs: { keepAwake } } }),
    } as unknown as RuntimeProjection);
  return { awake, blocker, jobs };
}

describe("KeepAwake", () => {
  it("holds sleep off once while jobs run, and lets go after the last", () => {
    const { blocker, jobs } = setup();
    jobs(["working", "preparing"]);
    jobs(["working", "ready"]);
    expect(blocker.start.mock.calls).toEqual([["prevent-app-suspension"]]);
    expect(blocker.stop).not.toHaveBeenCalled();
    jobs(["ready", "ready"]);
    jobs(["ready"]);
    // The first id is 0, which is one like any other.
    expect(blocker.stop.mock.calls).toEqual([[0]]);
  });

  it("does not hold it off for a job that has not started, waits for the person or is over", () => {
    const { blocker, jobs } = setup();
    jobs(["queued", "needs_you", "ready", "failed", "stopped"]);
    expect(blocker.start).not.toHaveBeenCalled();
  });

  it("follows the setting, and lets go when ZLI closes", () => {
    const { awake, blocker, jobs } = setup();
    jobs(["working"], false);
    expect(blocker.start).not.toHaveBeenCalled();
    jobs(["working"], true);
    jobs(["working"], false);
    expect(blocker.stop).toHaveBeenCalledTimes(1);
    jobs(["working"]);
    awake.dispose();
    expect(blocker.stop).toHaveBeenCalledTimes(2);
  });
});
