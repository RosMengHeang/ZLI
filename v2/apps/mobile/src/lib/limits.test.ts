import type { RuntimeProjection, ThreadProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { ids, sampleProjection } from "./fixtures.js";
import { byNeed } from "./homeList.js";
import { limitedAgents } from "./usageLimit.js";
import { activityGroups, limitState, projectSections } from "./views.js";

const sample = { ...sampleProjection(), requests: [] } as RuntimeProjection;
const working = sample.threads.find((thread) => thread.threadId === ids.working) as ThreadProjection;
const limited = { ...working, status: "failed", usageLimit: {} } as ThreadProjection;
const resetsAt = "2026-12-01T10:00:00.000Z";
const withThreads = (...threads: unknown[]) => ({ ...sample, threads }) as unknown as RuntimeProjection;
const bucketOf = (projection: RuntimeProjection, threadId: string) =>
  activityGroups(projection).find((group) => group.items.some((item) => item.agent.thread.threadId === threadId))
    ?.bucket;

describe("a chat stopped at a usage limit", () => {
  it("needs the person until its agent runs again", () => {
    expect(bucketOf(withThreads(limited), ids.working)).toBe("waiting");
    expect(limitedAgents(withThreads(limited))).toHaveLength(1);
    for (const status of ["starting", "working"] as const) {
      const resumed = withThreads({ ...limited, status });
      expect(bucketOf(resumed, ids.working)).toBe("working");
      expect(limitedAgents(resumed)).toEqual([]);
    }
  });

  it("leaves Needs you once another agent has the chat, also after that one stopped", () => {
    for (const [status, bucket] of [
      ["working", "working"],
      ["idle", "done"],
      ["stopped", "done"],
    ] as const) {
      const next = { ...working, threadId: "next", provider: "droid", continues: ids.working, status };
      const projection = withThreads(limited, next);
      expect(bucketOf(projection, ids.working)).toBeUndefined();
      expect(bucketOf(projection, "next")).toBe(bucket);
      expect(limitedAgents(projection)).toEqual([]);
      const listed = projectSections(projection).flatMap(({ worktrees }) => worktrees.flatMap(({ agents }) => agents));
      expect(listed.map((agent) => agent.thread.threadId)).not.toContain(ids.working);
    }
  });

  it("stays when the other agent could not take the chat over", () => {
    const next = { ...working, threadId: "next", provider: "droid", continues: ids.working, status: "failed" };
    expect(bucketOf(withThreads(limited, next), ids.working)).toBe("waiting");
  });

  it("keeps the old agent's sub-agents inside the chat that carried on", () => {
    const next = { ...working, threadId: "next", provider: "droid", continues: ids.working };
    const helper = { ...working, threadId: "helper", startedBy: ids.working };
    const [group, ...others] = activityGroups(withThreads(limited, next, helper));
    expect(others).toEqual([]);
    expect(group?.items.map((item) => [item.agent.thread.threadId, item.agent.helpers])).toEqual([["next", 1]]);
  });

  it("asks nothing of the person once it resumes by itself", () => {
    const scheduled = withThreads({ ...limited, usageLimit: { resetsAt, autoResume: true } });
    expect(limitedAgents(scheduled)).toEqual([]);
    expect(byNeed(scheduled, undefined)[0]).toMatchObject({
      key: "scheduled",
      title: "Resumes later",
      tone: "neutral",
    });
    // Without a reset time nothing can resume it, so it is still up to the person.
    expect(limitState({ ...limited, usageLimit: { autoResume: true } })).toBe("waiting");
  });
});
