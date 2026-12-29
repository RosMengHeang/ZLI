import type { ThreadActivityProjection, ThreadMessageProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import {
  currentPlan,
  keepUnchanged,
  lastTurns,
  pullRequestLinks,
  transcript,
  turnEnds,
  turnStarts,
  workLabel,
} from "./transcript.js";

const threadId = "60000000-0000-4000-8000-000000000001" as ThreadMessageProjection["threadId"];

function message(messageId: string, role: ThreadMessageProjection["role"], turnId?: string): ThreadMessageProjection {
  return { messageId, threadId, role, text: messageId, ...(turnId ? { turnId } : {}) } as ThreadMessageProjection;
}

function step(activityId: string, turnId: string, extra: Partial<ThreadActivityProjection> = {}) {
  return {
    activityId,
    threadId,
    turnId,
    kind: "tool",
    title: activityId,
    status: "completed",
    ...extra,
  } as ThreadActivityProjection;
}

describe("keepUnchanged", () => {
  it("keeps the rows whose message or steps are the same, and takes the rest anew", () => {
    const ask = message("ask", "user");
    const read = step("read", "t1");
    const before = transcript([ask, message("r1", "assistant", "t1")], [read]);
    const next = transcript(
      [ask, message("r1", "assistant", "t1"), message("more", "user")],
      [read, step("edit", "t2")],
    );
    const kept = keepUnchanged(before, next);
    expect(kept.map((item) => item.key)).toEqual(next.map((item) => item.key));
    expect(kept[0]).toBe(before[0]);
    expect(kept[1]).toBe(before[1]);
    expect(kept[2]).toBe(next[2]);
    const grown = transcript([ask], [read, step("edit", "t1")]);
    expect(keepUnchanged(before, grown)[1]).toBe(grown[1]);
  });
});

describe("transcript", () => {
  it("puts each turn's work before its first reply, once", () => {
    const items = transcript(
      [message("ask", "user"), message("r1", "assistant", "t1"), message("r2", "assistant", "t1")],
      [step("read", "t1"), step("edit", "t1")],
    );
    expect(items.map((item) => item.key)).toEqual(["ask", "work:t1", "r1", "r2"]);
  });

  it("keeps the work of a turn with no reply yet at the end", () => {
    const items = transcript([message("ask", "user")], [step("test", "t2", { status: "running" })]);
    expect(items.map((item) => item.key)).toEqual(["ask", "work:t2"]);
    const work = items[1];
    expect(work?.kind === "work" && work.work.running).toBe(true);
  });

  it("leaves a turn stopped before it replied above the message sent after it", () => {
    const at = (time: string) => ({ createdAt: `2026-12-02T${time}Z` });
    const items = transcript(
      [
        { ...message("ask", "user"), ...at("09:00:00") },
        { ...message("again", "user"), ...at("09:05:00") },
        message("r2", "assistant", "t2"),
      ],
      [
        step("read", "t1", { startedAt: "2026-12-02T09:00:05Z", status: "running" }),
        step("edit", "t2", { startedAt: "2026-12-02T09:05:05Z" }),
      ],
    );
    expect(items.map((item) => item.key)).toEqual(["ask", "work:t1", "again", "work:t2", "r2"]);
  });

  it("places a stopped turn by the order of turns when messages have no time", () => {
    const items = transcript(
      [message("ask", "user"), message("again", "user"), message("r2", "assistant", "t2")],
      [step("read", "t1"), step("edit", "t2")],
    );
    expect(items.map((item) => item.key)).toEqual(["ask", "work:t1", "again", "work:t2", "r2"]);
  });

  it("counts steps, failures, and edited lines", () => {
    const items = transcript(
      [message("r", "assistant", "t")],
      [
        step("a", "t", { files: ["src/a.ts"], lines: { added: 10, removed: 2 } }),
        step("b", "t", { files: ["src/a.ts"], lines: { added: 2, removed: 1 } }),
        step("c", "t", { status: "failed" }),
      ],
    );
    const work = items[0];
    if (work?.kind !== "work") throw new Error("expected work");
    expect(workLabel(work.work)).toBe("3 steps · 1 failed · 1 file +12 −3");
  });
});

describe("chat helpers", () => {
  const items = transcript(
    [
      message("u1", "user"),
      message("a1", "assistant", "t1"),
      message("u2", "user"),
      message("a2", "assistant", "t2"),
      message("a3", "assistant", "t2"),
      message("u3", "user"),
      message("a4", "assistant", "t3"),
    ],
    [
      step("s1", "t1", { startedAt: "2026-12-02T09:00:05Z" }),
      step("s2", "t2", { startedAt: "2026-12-02T10:30:00Z" }),
      step("s3", "t2", { startedAt: "2026-12-02T10:29:00Z" }),
    ],
  );

  it("keeps the newest turns whole and counts what it folds", () => {
    const { shown, hidden } = lastTurns(items, 2);
    expect(shown[0]).toMatchObject({ kind: "message", key: "u2" });
    expect(hidden).toBe(items.length - shown.length);
    expect(lastTurns(items, 5).hidden).toBe(0);
  });

  it("marks the reply that ends each turn", () => {
    expect([...turnEnds(items)]).toEqual(["a1", "a3", "a4"]);
  });

  it("times each question by the first step taken for it", () => {
    const starts = turnStarts(items);
    expect(starts.get("u1")).toBe("2026-12-02T09:00:05Z");
    expect(starts.get("u2")).toBe("2026-12-02T10:29:00Z");
    expect(starts.has("u3")).toBe(false);
  });

  it("finds each pull request link once", () => {
    expect(
      pullRequestLinks([
        { role: "assistant", text: "Opened https://github.com/a/b/pull/4 and https://github.com/a/b/pull/5." },
        { role: "user", text: "https://github.com/a/b/pull/9" },
        { role: "assistant", text: "See https://github.com/a/b/pull/4 again" },
      ]),
    ).toEqual(["https://github.com/a/b/pull/4", "https://github.com/a/b/pull/5"]);
  });
});

describe("compaction and plans", () => {
  it("folds a compaction and the summary it led to into one divider", () => {
    const items = transcript(
      [
        { messageId: "1", threadId, role: "user", text: "/compact" },
        { messageId: "2", threadId, role: "assistant", text: "We fixed the form." },
        { messageId: "3", threadId, role: "user", text: "Go on" },
      ],
      [],
    );
    expect(items.map((item) => item.kind)).toEqual(["compacted", "message"]);
    expect(items[0]).toMatchObject({ summary: "We fixed the form." });
  });

  it("shows the running turn's newest plan, not an older turn's", () => {
    const step = (activityId: string, turnId: string, text: string) => ({
      activityId,
      threadId,
      turnId,
      kind: "tool" as const,
      title: "Plan",
      status: "completed" as const,
      todos: [{ text, status: "pending" as const }],
    });
    const steps = [step("1", "t1", "Old"), step("2", "t2", "First"), step("3", "t2", "Second")];
    expect(currentPlan(steps, threadId, "t2")?.[0]?.text).toBe("Second");
    expect(currentPlan(steps, threadId, "t3")).toBeUndefined();
  });
});
