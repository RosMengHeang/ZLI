import { latestThread, threadMessages } from "@zli-v2/client-runtime";
import type { ThreadProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { sampleProjection } from "./fixtures.js";
import { activitiesOf, messagesByThread, oncePer, sameThreads, wasTakenOver } from "./listIndex.js";

const projection = sampleProjection();
const base = projection.threads[0] as ThreadProjection;
const thread = (threadId: string, rest: Partial<ThreadProjection> = {}) =>
  ({ ...base, threadId, ...rest }) as ThreadProjection;

describe("listIndex", () => {
  it("computes once per array", () => {
    let runs = 0;
    const count = oncePer((items: readonly number[]) => {
      runs += 1;
      return items.length;
    });
    const items = [1, 2];
    expect([count(items), count(items), count([1])]).toEqual([2, 2, 1]);
    expect(runs).toBe(2);
  });

  it("groups the same messages client-runtime finds for each chat", () => {
    const index = messagesByThread(projection.messages ?? []);
    for (const entry of projection.threads) {
      expect(index.get(entry.threadId) ?? []).toEqual(threadMessages(projection, entry.threadId));
    }
  });

  it("answers with one empty list for a chat without steps", () => {
    expect(activitiesOf(undefined, "a")).toBe(activitiesOf([], "b"));
  });

  it("knows which chats were taken over, as client-runtime does", () => {
    const threads = [
      thread("one"),
      thread("two", { continues: "one" } as never),
      thread("three"),
      thread("four", { continues: "three", status: "failed" } as never),
    ];
    for (const entry of threads) {
      expect(wasTakenOver(threads, entry.threadId)).toBe(
        latestThread(threads, entry.threadId)?.threadId !== entry.threadId,
      );
    }
  });

  it("treats threads that differ only in their last activity as the same", () => {
    const before = [thread("one"), thread("two")];
    const later = [thread("one", { updatedAt: "2030-01-01T00:00:00.000Z" }), before[1] as ThreadProjection];
    expect(sameThreads(before, later)).toBe(true);
    expect(sameThreads(before, [thread("one", { name: "Renamed" }), before[1] as ThreadProjection])).toBe(false);
    expect(sameThreads(before, before.slice(1))).toBe(false);
  });
});
