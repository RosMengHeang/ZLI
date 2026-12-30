import type { RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { boardLine, chatBoard, chatRequests, chatsWaiting, liveReportItems } from "./chatBoard.js";

const NOW = Date.parse("2026-12-29T12:00:00.000Z");
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const chat = (threadId: string, extra: object = {}) => ({
  threadId,
  worktreeId: "tree",
  provider: "codex",
  status: "idle",
  name: threadId,
  updatedAt: ago(1),
  ...extra,
});
const turn = (threadId: string, minutes = 1, status = "completed") => ({
  threadId,
  turnId: `${threadId}-turn`,
  startedAt: ago(minutes + 5),
  completedAt: ago(minutes),
  status,
});
const said = (threadId: string, text: string) => ({ messageId: `m-${threadId}`, threadId, role: "assistant", text });
const asks = (threadId: string, question = "Keep old results?") => ({
  requestId: `r-${threadId}`,
  threadId,
  kind: "user-input",
  payload: { questions: [{ id: "q", question, options: [] }] },
});
const watching = {
  buddySettings: { paused: false, quality: "balanced", watch: { on: true, since: ago(900), muted: [] } },
};
const state = (parts: object) =>
  ({
    worktrees: [{ worktreeId: "tree", projectId: "app", branch: "main" }],
    projects: [{ projectId: "app", name: "App" }],
    messages: [],
    ...parts,
  }) as unknown as RuntimeProjection;
const board = (parts: object) => chatBoard(state(parts), NOW);
const groups = (parts: object) => board(parts).map(({ threadId, group }) => `${threadId}:${group}`);

describe("chatBoard", () => {
  it("puts each chat in one group, in order, newest first", () => {
    const parts = {
      threads: [
        chat("done", { updatedAt: ago(3) }),
        chat("newer", { updatedAt: ago(2) }),
        chat("working", { status: "working" }),
        chat("failed", { status: "failed", failedAt: ago(1), errorMessage: "Network error" }),
        chat("asks", { status: "waiting" }),
        chat("quiet", { status: "working", updatedAt: ago(20) }),
      ],
      turns: [turn("done", 3), turn("newer", 2)],
      requests: [asks("asks")],
      messages: [said("done", "Tests pass. More below.")],
    };
    expect(groups(parts)).toEqual([
      "asks:needs",
      "failed:failed",
      "working:working",
      "quiet:quiet",
      "newer:done",
      "done:done",
    ]);
    expect(board(parts).map(({ line }) => line)).toEqual([
      "Keep old results?",
      "Network error",
      "Working",
      "Nothing new for 20 minutes",
      "Finished",
      "Tests pass",
    ]);
    expect(board(parts)[0]).toMatchObject({ title: "asks", project: "App", managed: false, requestId: "r-asks" });
  });

  it("says what a chat at work is doing, what it waits for and that it was stopped", () => {
    const parts = {
      threads: [
        chat("a", { status: "working", activeTurnId: "a-turn" }),
        chat("b", { status: "waiting" }),
        chat("c", { status: "stopped", stopRequested: true }),
        chat("d", { status: "failed", errorMessage: "Limit", usageLimit: { resetsAt: ago(-60), autoResume: true } }),
        chat("e"),
      ],
      activities: [{ activityId: "x", threadId: "a", kind: "command", title: "pnpm test", status: "running" }],
      requests: [{ requestId: "r", threadId: "b", kind: "approval", payload: {} }],
      turns: [turn("c", 1, "stopped")],
      queuedMessages: [{ queueId: "q", threadId: "e", text: "Next" }],
    };
    const lines = Object.fromEntries(board(parts).map(({ threadId, group, line }) => [threadId, [group, line]]));
    expect(lines).toEqual({
      a: ["working", "pnpm test"],
      b: ["needs", "Waits for your approval"],
      c: ["done", "Stopped"],
      d: ["quiet", "At its usage limit"],
      e: ["working", "Working"],
    });
  });

  it("leaves out chats that ended long ago, unless the Primary has them", () => {
    const old = {
      threads: [chat("done", { updatedAt: ago(1_441) }), chat("failed", { status: "failed", updatedAt: ago(10_081) })],
      turns: [turn("done", 1_441)],
    };
    expect(groups(old)).toEqual([]);
    const managed = [{ chat: "done", at: ago(1), step: "turn:done-turn", waiting: "Which port?" }];
    expect(board({ ...old, managed })).toMatchObject([{ group: "needs", line: "Which port?", managed: true }]);
    // The person wrote in the chat since, so that is settled.
    const threads = [chat("done", { status: "working" })];
    expect(board({ ...old, threads, managed })).toMatchObject([{ group: "working" }]);
    const next = [{ chat: "done", at: ago(1), step: "turn:before", waiting: "Which port?" }];
    expect(board({ ...old, managed: next })).toMatchObject([{ group: "working", line: "Deciding what is next" }]);
  });

  it("shows a chat stopped before it was given as going on, and one stopped since as stopped", () => {
    const threads = [chat("s", { status: "stopped", stopRequested: true })];
    const line = (given: number) =>
      board({ threads, turns: [turn("s", 5)], managed: [{ chat: "s", at: ago(given) }] })[0]?.line;
    expect(line(1)).toBe("Deciding what is next");
    expect(line(9)).toBe("Stopped");
  });

  it("lists every chat of the person's, watched or not, and none of a buddy's", () => {
    const threads = [chat("a", { status: "working" }), chat("b", { status: "working", startedBy: "a" })];
    expect(board({ threads })).toMatchObject([{ threadId: "a", looked: false }]);
    const { buddySettings } = watching;
    expect(board({ threads, buddySettings })).toMatchObject([{ threadId: "a", looked: true }]);
    const muted = { ...buddySettings, watch: { ...buddySettings.watch, muted: ["a"] } };
    expect(board({ threads, buddySettings: muted })).toMatchObject([{ threadId: "a", looked: false }]);
  });

  it("never shows a secret", () => {
    const key = `sk-ant-api03-${"a1B2".repeat(12)}`;
    const secret = {
      ...asks("b"),
      payload: { questions: [{ id: "q", question: "Password for db1?", isSecret: true }] },
    };
    const rows = board({
      threads: [chat("a", { status: "failed", failedAt: ago(1), errorMessage: `Bad key ${key}` }), chat("b")],
      requests: [secret],
    });
    expect(JSON.stringify(rows)).not.toContain(key);
    expect(rows[0]?.line).toBe("Asks for something only you can give");
  });
});

describe("boardLine", () => {
  it("counts what needs the person, then what works", () => {
    const threads = [chat("a", { status: "working" }), chat("b"), chat("c")];
    expect(boardLine(board({ threads, requests: [asks("b"), asks("c")] }))).toBe("2 need you, 1 working");
    expect(boardLine(board({ threads: threads.slice(0, 2), requests: [asks("b")] }))).toBe("1 needs you, 1 working");
    const failed = chat("d", { status: "failed", failedAt: ago(1) });
    expect(boardLine(board({ threads: [failed] }))).toBe("1 failed");
    expect(boardLine([])).toBeUndefined();
  });
});

describe("the chats that wait for the person", () => {
  const threads = [chat("a"), chat("b", { sessionId: "s" }), chat("mine", { buddyChat: "pip", unattended: true })];
  const requests = [asks("a"), asks("b"), asks("mine")];
  it("brings only requests of chats the Primary looks after", () => {
    expect(chatRequests(state({ threads, requests }))).toEqual([]);
    expect(chatRequests(state({ threads, requests, ...watching })).map(({ threadId }) => threadId)).toEqual(["a", "b"]);
    const managed = [{ chat: "s", at: ago(1) }];
    expect(chatRequests(state({ threads, requests, managed })).map(({ threadId }) => threadId)).toEqual(["b"]);
  });

  it("counts them with the chats the Primary asks about, each once", () => {
    const managed = [{ chat: "s", at: ago(1), step: `given:${ago(1)}:b`, waiting: "Which port?" }];
    expect(chatsWaiting(state({ threads, requests, managed }))).toBe(1);
    expect(chatsWaiting(state({ threads, managed }))).toBe(1);
    expect(chatsWaiting(state({ threads, requests, ...watching, managed }))).toBe(2);
    expect(chatsWaiting(state({ threads }))).toBe(0);
  });

  it("leaves a report line out while its request is shown to be answered", () => {
    const item = (itemId: string, extra: object = {}) =>
      ({ itemId, threadId: "a", title: "a", kind: "question", text: "asks", ...extra }) as never;
    const items = [
      item("1", { requestId: "r-a" }),
      item("2", { requestId: "r-a", settled: "You answered" }),
      item("3"),
    ];
    const shown = (parts: object) => liveReportItems(state(parts), items).map(({ itemId }) => itemId);
    expect(shown({ threads, requests, ...watching })).toEqual(["2", "3"]);
    expect(shown({ threads, requests })).toEqual(["1", "2", "3"]);
  });
});
