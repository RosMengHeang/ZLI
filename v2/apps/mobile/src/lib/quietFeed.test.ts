import { ProjectionStore } from "@zli-v2/client-runtime";
import type { RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { sampleProjection } from "./fixtures.js";
import { liveLine, QuietFeed } from "./quietFeed.js";

function working(): RuntimeProjection {
  const base = sampleProjection();
  const thread = base.threads[0];
  if (!thread) throw new Error("the fixture has no chat");
  return { ...base, threads: [{ ...thread, status: "working" }, ...base.threads.slice(1)] };
}

function store(projection: RuntimeProjection) {
  const kept = new ProjectionStore();
  kept.replaceValidated(projection);
  let sequence = projection.lastSequence;
  return {
    now: () => kept.current() as RuntimeProjection,
    word: (text: string) => {
      sequence += 1;
      kept.applyValidated({
        sequence,
        occurredAt: new Date(Date.UTC(2027, 0, 1, 0, 0, sequence)).toISOString(),
        event: {
          type: "thread.message.appended",
          message: {
            messageId: "streamed",
            threadId: projection.threads[0]?.threadId,
            turnId: "turn-9",
            role: "assistant",
            text,
          },
        },
      } as never);
    },
  };
}

describe("QuietFeed", () => {
  it("hands out the same projection while an agent only writes", () => {
    const live = store(working());
    const feed = new QuietFeed();
    const first = feed.read(live.now());
    const before = live.now();
    for (const word of ["Fixed", " the", " form"]) {
      live.word(word);
      expect(feed.read(live.now())).toBe(first);
    }
    expect(live.now()).not.toBe(before);
    expect(live.now()?.messages?.find((message) => message.messageId === "streamed")?.text).toBe("Fixed the form");
  });

  it("hands out the new one when a chat's status changes", () => {
    const projection = working();
    const feed = new QuietFeed();
    feed.read(projection);
    const waiting = {
      ...projection,
      threads: projection.threads.map((thread, index) =>
        index === 0 ? { ...thread, status: "waiting" as const } : thread,
      ),
    };
    expect(feed.read(waiting)).toBe(waiting);
  });

  it("hands out the new one when a request, a project or a chat comes or goes", () => {
    const projection = working();
    const changes: Partial<RuntimeProjection>[] = [
      { requests: [] },
      { projects: [] },
      { threads: projection.threads.slice(1) },
      { terminals: [] },
    ];
    for (const change of changes) {
      const feed = new QuietFeed();
      feed.read(projection);
      const next = { ...projection, ...change };
      expect(feed.read(next)).toBe(next);
    }
  });

  it("carries the words written so far once something else changes", () => {
    const live = store(working());
    const feed = new QuietFeed();
    feed.read(live.now());
    live.word("Done.");
    const next = { ...live.now(), requests: [] };
    expect(feed.read(next)?.messages?.some((message) => message.text === "Done.")).toBe(true);
  });

  it("forgets the projection when the desktop goes away", () => {
    const feed = new QuietFeed();
    feed.read(working());
    expect(feed.read(undefined)).toBeUndefined();
  });
});

describe("liveLine", () => {
  it("speaks only for a chat that works", () => {
    const projection = working();
    const thread = projection.threads[0];
    if (!thread) throw new Error("the fixture has no chat");
    expect(liveLine(projection, thread.threadId)).toBeTruthy();
    const idle = { ...projection, threads: [{ ...thread, status: "idle" as const }] };
    expect(liveLine(idle, thread.threadId)).toBeUndefined();
    expect(liveLine(projection, "gone")).toBeUndefined();
    expect(liveLine(undefined, thread.threadId)).toBeUndefined();
  });
});
