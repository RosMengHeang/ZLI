import type { RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { caseId, findCases, type WatchCase, watchLine } from "./watchEvents.js";

const NOW = Date.parse("2026-12-28T12:00:00.000Z");
const ago = (seconds: number) => new Date(NOW - seconds * 1_000).toISOString();
const chat = (extra: object = {}) => ({
  threadId: "t1",
  worktreeId: "w1",
  provider: "codex",
  status: "idle",
  name: "Login fix",
  updatedAt: ago(1),
  ...extra,
});
const turn = (seconds: number, extra: object = {}) => ({
  threadId: "t1",
  turnId: "turn-1",
  startedAt: ago(seconds + 1),
  completedAt: ago(1),
  status: "completed",
  ...extra,
});
const state = (parts: object, watch: object = {}) =>
  ({
    threads: [chat()],
    worktrees: [],
    projects: [],
    buddySettings: { paused: false, quality: "balanced", watch: { on: true, since: ago(86_000), muted: [], ...watch } },
    ...parts,
  }) as unknown as RuntimeProjection;
const found = (value: RuntimeProjection, seen: ReadonlySet<string> = new Set()) => findCases(value, seen, NOW);
const kinds = (value: RuntimeProjection) => found(value).map((entry) => entry.kind);
const line = (value: RuntimeProjection) => watchLine(value, found(value)[0] as WatchCase);

describe("findCases", () => {
  it("reports a turn of two minutes or more, once", () => {
    expect(kinds(state({ turns: [turn(119)] }))).toEqual([]);
    const done = state({
      turns: [turn(120)],
      messages: [
        { messageId: "m1", threadId: "t1", role: "user", text: "Fix it", createdAt: ago(130) },
        {
          messageId: "m2",
          threadId: "t1",
          role: "assistant",
          text: "**Tests pass** with token=abcd1234. More below.",
          createdAt: ago(2),
        },
      ],
    });
    const [entry] = found(done);
    expect(entry).toMatchObject({
      key: "watch:t1:finished:turn-1",
      kind: "finished",
      threadId: "t1",
      turnId: "turn-1",
    });
    expect(line(done)).toMatch(/^finished\. Tests pass with token=(?!abcd)/u);
    expect(found(done, new Set([caseId(entry as WatchCase)]))).toEqual([]);
  });

  it("leaves out a turn that is not the end of the work", () => {
    const turns = [turn(600)];
    expect(kinds(state({ turns, queuedMessages: [{ queueId: "q", threadId: "t1", text: "Next" }] }))).toEqual([]);
    expect(kinds(state({ turns, threads: [chat({ status: "working" })] }))).toEqual([]);
    expect(kinds(state({ turns, threads: [chat({ stopRequested: true })] }))).toEqual([]);
    // The person moved the chat to another model.
    const next = chat({ threadId: "t2", continues: "t1", sessionId: "s" });
    expect(kinds(state({ turns, threads: [chat({ sessionId: "s" }), next] }))).toEqual([]);
  });

  it("reports a failure the person did not cause", () => {
    const failed = (extra: object = {}) =>
      state({ threads: [chat({ status: "failed", failedAt: ago(1), errorMessage: "Network error", ...extra })] });
    expect(kinds(failed())).toEqual(["failed"]);
    expect(line(failed())).toBe("failed: Network error");
    expect(kinds(failed({ stopRequested: true }))).toEqual([]);
  });

  it("reports a usage limit once, whether or not the chat carries on by itself", () => {
    const limited = (usageLimit: object) =>
      state({ threads: [chat({ status: "failed", errorMessage: "Limit", usageLimit })], turns: [turn(600)] });
    const resetsAt = "2026-12-28T14:00:00.000Z";
    expect(kinds(limited({ resetsAt, autoResume: true }))).toEqual(["limit"]);
    expect(line(limited({ resetsAt, autoResume: true }))).toMatch(
      /^is at its usage limit and carries on by itself at /u,
    );
    expect(line(limited({}))).toBe("is at its usage limit.");
  });

  it("reports a question and an approval after two minutes, and nothing else about that chat", () => {
    const asking = (kind: string, seconds: number, payload: object = {}) =>
      state({
        threads: [chat({ status: "waiting", updatedAt: ago(seconds) })],
        requests: [{ requestId: "r1", threadId: "t1", kind, payload }],
        turns: [turn(600)],
      });
    expect(kinds(asking("user-input", 119))).toEqual([]);
    const question = asking("user-input", 120, {
      questions: [{ id: "q", question: "Keep old results?", options: [{ label: "Keep" }, { label: "Drop" }] }],
    });
    expect(found(question)).toMatchObject([{ kind: "question", requestId: "r1", choices: ["Keep", "Drop"] }]);
    expect(line(question)).toBe("asks: Keep old results?");
    expect(kinds(asking("approval", 120))).toEqual(["approval"]);
    expect(line(asking("approval", 120))).toBe("waits for your approval.");
  });

  it("never quotes a question about a secret", () => {
    const secret = state({
      threads: [chat({ status: "waiting", updatedAt: ago(200) })],
      requests: [
        {
          requestId: "r1",
          threadId: "t1",
          kind: "user-input",
          payload: {
            questions: [{ id: "q", question: "Password for db1?", isSecret: true, options: [{ label: "x" }] }],
          },
        },
      ],
    });
    expect(line(secret)).toBe("asks for something only you can give.");
    expect(found(secret)[0]?.choices).toBeUndefined();
  });

  it("reports a working chat that showed nothing new for 20 minutes", () => {
    const working = (seconds: number) => state({ threads: [chat({ status: "working", updatedAt: ago(seconds) })] });
    expect(kinds(working(1_199))).toEqual([]);
    expect(kinds(working(1_200))).toEqual(["quiet"]);
    expect(line(working(1_200))).toBe("has shown nothing new for 20 minutes.");
  });

  it("leaves out what happened before watching was on, or more than a day ago", () => {
    expect(kinds(state({ turns: [turn(600)] }, { since: ago(0) }))).toEqual([]);
    const old = turn(600, { completedAt: ago(90_000) });
    expect(
      kinds(state({ turns: [old], threads: [chat({ updatedAt: ago(90_000) })] }, { since: ago(900_000) })),
    ).toEqual([]);
    expect(kinds(state({ turns: [turn(600)] }, { on: false }))).toEqual([]);
    expect(kinds(state({ turns: [turn(600)] }, { muted: ["t1"] }))).toEqual([]);
  });

  it("looks after a chat the Primary was given, with watching off, and leaves its turns to the Primary", () => {
    const given = (parts: object, watch: object = { on: false }) =>
      state({ managed: [{ chat: "t1", at: ago(100) }], ...parts }, watch);
    const failed = chat({ status: "failed", failedAt: ago(1), errorMessage: "Network error" });
    const other = chat({ ...failed, threadId: "t2" });
    expect(found(given({ threads: [failed, other] })).map(({ threadId }) => threadId)).toEqual(["t1"]);
    // It failed before the Primary had it.
    expect(kinds(given({ threads: [chat({ ...failed, failedAt: ago(200) })] }))).toEqual([]);
    expect(kinds(given({ turns: [turn(600)] }, {}))).toEqual([]);
    const follows = [{ followId: "f", watch: "t1", note: "", at: ago(50) }];
    // The follow-up runs once the Primary says the chat is done and lets go of it.
    expect(kinds(given({ turns: [turn(600)], follows }, {}))).toEqual([]);
    expect(kinds(state({ turns: [turn(600)], follows }))).toEqual(["follow"]);
    // Follow-ups on chats nobody watches now are kept, not given up.
    expect(kinds(given({ follows: [{ ...follows[0], watch: "t2" }], threads: [chat(), other] }))).toEqual([]);
  });

  it("brings a question from a chat the Primary was given at once, also one from before", () => {
    const asked = (seconds: number, parts: object = { managed: [{ chat: "t1", at: ago(100) }] }) =>
      state({
        threads: [chat({ status: "waiting", updatedAt: ago(seconds) })],
        requests: [{ requestId: "r1", threadId: "t1", kind: "user-input", payload: {} }],
        ...parts,
      });
    for (const seconds of [1, 200, 90_000]) {
      const [question] = found(asked(seconds));
      expect(question?.kind).toBe("question");
      expect(NOW - (question?.at ?? NOW)).toBeGreaterThanOrEqual(60_000);
    }
    expect(found(asked(1, {}))).toEqual([]);
  });
});
