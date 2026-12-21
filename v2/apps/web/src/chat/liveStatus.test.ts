import type { ThreadActivityProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { liveness, liveStatus, liveStepLabel, QUIET_AFTER_MS, runningStep } from "./liveStatus.js";

const step = (extra: Partial<ThreadActivityProjection>) =>
  ({
    activityId: "a",
    threadId: "t",
    kind: "command",
    title: "npm test",
    status: "completed",
    ...extra,
  }) as ThreadActivityProjection;

describe("live status", () => {
  it("reads the latest line of thought while the agent thinks", () => {
    const thinking = step({
      kind: "reasoning",
      title: "Thinking",
      status: "running",
      text: "**Plan**\n\n- Read the `cache`",
    });
    expect(liveStatus([step({}), thinking])).toBe("Read the cache");
    expect(liveStepLabel(step({ kind: "reasoning", title: "Thinking", status: "running" }))).toBe("Thinking");
  });

  it("names the running step, and says Working when nothing runs", () => {
    expect(liveStatus([step({ status: "running", title: "npm run build" }), step({ title: "Read a.ts" })])).toBe(
      "npm run build",
    );
    expect(liveStatus([step({})])).toBe("Working");
    expect(liveStatus([])).toBe("Working");
  });

  it("finds the latest step still running", () => {
    const first = step({ activityId: "1", status: "running" });
    const second = step({ activityId: "2", status: "running" });
    expect(runningStep([first, second, step({ activityId: "3" })])).toBe(second);
    expect(runningStep([step({})])).toBeUndefined();
  });
});

describe("liveness", () => {
  const now = Date.parse("2026-12-13T10:00:00.000Z");
  const ago = (ms: number) => new Date(now - ms).toISOString();

  it("says nothing while the agent keeps writing", () => {
    expect(liveness({ connected: true, lastOutputAt: ago(QUIET_AFTER_MS - 1), now })).toBeUndefined();
    expect(liveness({ connected: true, lastOutputAt: undefined, now })).toBeUndefined();
  });

  it("names a long silence by its length", () => {
    expect(liveness({ connected: true, lastOutputAt: ago(12 * 60_000 + 5_000), now })).toEqual({
      kind: "quiet",
      minutes: 12,
    });
  });

  it("puts a lost background service first, since then nothing about the agent is known", () => {
    expect(liveness({ connected: false, lastOutputAt: ago(1_000), now })).toEqual({ kind: "offline" });
  });
});
