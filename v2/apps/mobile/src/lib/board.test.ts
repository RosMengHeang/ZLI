import type { RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { boardSections, chatAsks, handCommand, manageAction, rowFacts } from "./board.js";
import { buddyChat, buddyRows } from "./buddies.js";
import { reportRows } from "./reports.js";

const NOW = Date.parse("2026-12-29T10:00:00Z");
const at = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const chat = (threadId: string, name: string, extra: object = {}) => ({
  threadId,
  worktreeId: "w1",
  provider: "codex",
  status: "idle",
  name,
  updatedAt: at(5),
  ...extra,
});
const ended = (threadId: string) => ({
  threadId,
  turnId: `${threadId}-1`,
  startedAt: at(9),
  completedAt: at(5),
  status: "completed",
});
const line = { itemId: "i", threadId: "a", title: "Search", kind: "question", text: "asks: Keep?", requestId: "r1" };
const report = (items: object[]) => ({
  messageId: "m",
  buddyId: "p",
  role: "buddy",
  text: "x",
  at: at(1),
  report: { items },
});
const pip = { buddyId: "p", name: "Pip", role: "primary", order: 0 };
const state = (extra: object = {}) =>
  ({
    projects: [{ projectId: "p1", path: "/work/web", name: "web" }],
    worktrees: [{ worktreeId: "w1", projectId: "p1", path: "/work/web", branch: "main" }],
    threads: [chat("a", "Search"), chat("b", "Login fix", { status: "working" }), chat("c", "Docs")],
    requests: [
      {
        requestId: "r1",
        threadId: "a",
        kind: "user-input",
        payload: { questions: [{ id: "q", question: "Keep?", options: [{ label: "Keep" }] }] },
      },
    ],
    turns: [{ threadId: "b", turnId: "b-1", startedAt: at(12), status: "running" }, ended("c")],
    terminals: [],
    buddies: [pip],
    buddyMessages: [report([{ ...line, advice: "Keep them." }])],
    buddySettings: {
      paused: false,
      quality: "balanced",
      watch: { on: true, since: at(600), muted: [], offered: true },
    },
    ...extra,
  }) as unknown as RuntimeProjection;
const thread = (projection: RuntimeProjection, id: string) => {
  const found = projection.threads.find((entry) => entry.threadId === id);
  if (!found) throw new Error(id);
  return found;
};
const given = { managed: [{ chat: "b", at: at(30) }] };

describe("the chat board", () => {
  it("groups the chats, what needs the person first", () => {
    const sections = boardSections(state(), NOW, false);
    expect(sections.map(({ title, data }) => [title, data.map((row) => row.title)])).toEqual([
      ["Needs you 1", ["Search"]],
      ["Working 1", ["Login fix"]],
      ["Done 1", ["Docs"]],
    ]);
  });

  it("folds the done chats after five", () => {
    const ids = ["1", "2", "3", "4", "5", "6", "7"];
    const many = state({ threads: ids.map((id) => chat(id, id)), requests: [], turns: ids.map(ended) });
    expect(boardSections(many, NOW, false)[0]).toMatchObject({ title: "Done 7", hidden: 2 });
    expect(boardSections(many, NOW, false)[0]?.data).toHaveLength(5);
    expect(boardSections(many, NOW, true)[0]).toMatchObject({ hidden: 0 });
  });

  it("says the project, how long it works and who has it", () => {
    const row = boardSections(state(given), NOW, false)[1]?.data[0];
    expect(row && rowFacts(row, NOW, "Pip")).toBe("web, 12 min, With Pip");
  });
});

describe("giving a chat to the Primary", () => {
  it("offers to give a chat, and to take a given one back", () => {
    const free = state();
    expect(manageAction(free, thread(free, "b"))).toMatchObject({
      label: "Give to Pip",
      command: { type: "buddies.manage.set", threadId: "b" },
    });
    const taken = state(given);
    expect(manageAction(taken, thread(taken, "b"))).toMatchObject({
      label: "Take back from Pip",
      command: { type: "buddies.manage.remove", threadId: "b" },
    });
  });

  it("offers nothing without a Primary, or for a buddy's own chat", () => {
    const none = state({ buddies: [] });
    expect(manageAction(none, thread(none, "b"))).toBeUndefined();
    const own = state({ threads: [chat("b", "Job", { unattended: true })] });
    expect(manageAction(own, thread(own, "b"))).toBeUndefined();
  });

  it("hands a chat to the Primary to run, and tells any other buddy about it", () => {
    const projection = state({ buddies: [pip, { buddyId: "r", name: "Rex", role: "buddy", order: 1 }] });
    const about = { id: "b", title: "Login fix", project: "web" };
    expect(handCommand(projection, about, " Ready for review ", { buddyId: "p" }, "m1")).toEqual({
      type: "buddies.manage.set",
      threadId: "b",
      goal: "Ready for review",
    });
    expect(handCommand(projection, about, "", { buddyId: "p" }, "m1")).toEqual({
      type: "buddies.manage.set",
      threadId: "b",
    });
    expect(handCommand(projection, about, "", { buddyId: "r" }, "m1")).toMatchObject({
      type: "buddy.chat.send",
      buddyId: "r",
      messageId: "m1",
    });
    expect(handCommand(projection, about, "", { groupId: "g" }, "m1")).toMatchObject({
      type: "buddies.team.send",
      groupId: "g",
    });
  });
});

describe("what the chats ask, in the Primary's chat", () => {
  it("names the chat and the Primary's advice", () => {
    expect(chatAsks(state())).toMatchObject([
      { title: "Search", provider: "codex", advice: "Pip: Keep them.", request: { requestId: "r1", threadId: "a" } },
    ]);
  });

  it("leaves out the report line about it until it is answered", () => {
    expect(buddyChat(state(), "p")).toEqual([]);
    const at = "2026-12-29T09:00:00.000Z";
    const helped = { messageId: "h", buddyId: "p", role: "buddy", text: "It is green.", at, helps: "g1" } as const;
    expect(buddyChat({ ...state(), buddyMessages: [helped] }, "p")).toEqual([]);
    const other = { ...line, itemId: "o", requestId: undefined, title: "Docs" };
    const both = state({ buddyMessages: [report([line, other])] });
    const [message] = buddyChat(both, "p");
    expect(message && reportRows(both, message).map((row) => row.title)).toEqual(["Docs"]);
    expect(buddyChat(state({ requests: [] }), "p")).toHaveLength(1);
  });

  it("marks the Primary as needing the person", () => {
    expect(buddyRows(state())[0]?.status.label).toBe("Needs you");
    expect(buddyRows(state({ requests: [] }))[0]?.status.label).toBe("Free");
  });

  it("offers to take back a chat it just got, while it still has it", () => {
    const got = {
      itemId: "g",
      threadId: "b",
      title: "Login fix",
      kind: "follow",
      text: "I have this one.",
      given: true,
    };
    const has = state({ ...given, buddyMessages: [report([got])] });
    const row = (projection: RuntimeProjection) => {
      const [message] = buddyChat(projection, "p");
      return message && reportRows(projection, message)[0];
    };
    expect(row(has)?.takeBack).toBe(true);
    expect(row(state({ buddyMessages: [report([got])] }))?.takeBack).toBeUndefined();
  });
});
