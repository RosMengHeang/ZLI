import type { ThreadActivityProjection, ThreadId, ThreadMessageProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import type { TimelineItem } from "../sessions/sessions.js";
import { groupTurns, promptLabel, trailSummary, workedFor } from "./turns.js";

const threadId = "thread-1" as ThreadId;

function message(id: string, role: ThreadMessageProjection["role"], text: string): TimelineItem {
  return { kind: "message", message: { messageId: id, threadId, role, text } };
}

function activity(id: string, kind: ThreadActivityProjection["kind"], extra: Partial<ThreadActivityProjection> = {}) {
  return { activityId: id, threadId, kind, title: id, status: "completed", ...extra } as ThreadActivityProjection;
}

function work(key: string, activities: ThreadActivityProjection[]): TimelineItem {
  return { kind: "work", key, turnId: key, activities, changedFiles: [] };
}

describe("groupTurns", () => {
  const timeline: TimelineItem[] = [
    message("u1", "user", "Add a health route"),
    message("a1", "assistant", "I'll look first."),
    work("w1", [activity("r1", "file-read", { files: ["src/app.ts"] })]),
    message("a2", "assistant", "Done."),
    message("u2", "user", "Now test it"),
    work("w2", [activity("c1", "command")]),
    message("a3", "assistant", "Tests pass."),
  ];

  it("folds the steps of earlier turns and leaves the latest turn open", () => {
    const { rows } = groupTurns(timeline);
    expect(rows).toEqual([
      { kind: "item", index: 0 },
      { kind: "fold", key: "fold-w1", indexes: [1, 2], activities: [expect.objectContaining({ activityId: "r1" })] },
      { kind: "item", index: 3 },
      { kind: "item", index: 4 },
      { kind: "item", index: 5 },
      { kind: "item", index: 6 },
    ]);
  });

  it("makes one line of a turn that only passed the person's message on, unless it was refused", () => {
    const relay: TimelineItem = {
      kind: "message",
      message: {
        messageId: "u1",
        threadId,
        role: "user",
        text: "For Fix poller: hello",
        toSubAgent: { activityId: "a", name: "Fix poller" },
      },
    };
    const turn = (detail: string, reply = "Passed it on."): TimelineItem[] => [
      relay,
      work("w1", [activity("s1", "tool", { title: "SendMessage", detail })]),
      message("a1", "assistant", reply),
    ];
    expect(groupTurns(turn('{"success":true}'), true).rows).toEqual([{ kind: "item", index: 0, quiet: [1, 2] }]);
    expect(groupTurns(turn('{"success":false,"message":"stopped"}'), true).rows.length).toBeGreaterThan(1);
    expect(groupTurns(turn("", "A long answer. ".repeat(30)), true).rows.length).toBeGreaterThan(1);
  });

  it("keeps what the agent says by itself after passing a message on, such as the sub-agent's result", () => {
    const say = (id: string, turnId: string, text: string): TimelineItem => ({
      kind: "message",
      message: { messageId: id, threadId, role: "assistant", turnId, text },
    });
    const items: TimelineItem[] = [
      {
        kind: "message",
        message: {
          messageId: "u1",
          threadId,
          role: "user",
          text: "For Fix poller: hello",
          toSubAgent: { activityId: "a", name: "Fix poller" },
        },
      },
      work("w1", [activity("s1", "tool", { title: "SendMessage" })]),
      say("a1", "w1", "Passed it on."),
      say("a2", "own", "The poller is fixed."),
    ];
    for (const done of [true, false]) {
      const { rows, replies } = groupTurns(items.slice(), done);
      expect(rows).toEqual([
        { kind: "item", index: 0, quiet: [1, 2] },
        { kind: "item", index: 3 },
      ]);
      expect([...replies]).toEqual([[3, "The poller is fixed."]]);
    }
  });

  it("keeps a shown page in view when its turn folds, and leaves it out of the reply to copy", () => {
    const shown: TimelineItem = {
      kind: "message",
      message: {
        messageId: "v1",
        threadId,
        role: "assistant",
        text: "",
        visual: { kind: "html", title: "Card", html: "<p>hi</p>", shownAt: "2026-11-29T10:00:00.000Z" },
      },
    };
    const withPage: TimelineItem[] = [
      message("u1", "user", "Mock up a card"),
      work("w1", [activity("s1", "tool")]),
      shown,
      work("w2", [activity("r1", "file-read")]),
      message("a1", "assistant", "Done."),
    ];
    const { rows, replies } = groupTurns(withPage, true);
    expect(rows).toEqual([
      { kind: "item", index: 0 },
      { kind: "fold", key: "fold-w1", indexes: [1, 3], activities: [expect.anything(), expect.anything()] },
      { kind: "item", index: 2 },
      { kind: "item", index: 4 },
    ]);
    expect(replies.get(4)).toBe("Done.");
  });

  it("folds the latest turn too once the agent is done, leaving its answer in view", () => {
    const { rows } = groupTurns(timeline, true);
    expect(rows.slice(3)).toEqual([
      { kind: "item", index: 4 },
      { kind: "fold", key: "fold-w2", indexes: [5], activities: [expect.objectContaining({ activityId: "c1" })] },
      { kind: "item", index: 6 },
    ]);
  });

  const todos = (id: string) => activity(id, "tool", { todos: [{ text: "Fix it", status: "completed" }] });
  /** The rows by the ids they draw, with a fold's in a list. */
  const drawn = (items: TimelineItem[], done = true) => {
    const id = (index: number) => {
      const item = items[index];
      return item?.kind === "message" ? item.message.messageId : item?.key;
    };
    return groupTurns(items, done).rows.map((row) => (row.kind === "item" ? id(row.index) : row.indexes.map(id)));
  };

  it("keeps the answer in view when the agent only ticks off its plan or thinks after it", () => {
    const items = [
      message("u1", "user", "Open the PRs"),
      message("a1", "assistant", "I'll look first."),
      work("w1", [activity("c1", "command")]),
      work("k1", [activity("k1", "reasoning")]),
      message("a2", "assistant", "Both PRs are open."),
      work("w2", [todos("t1")]),
      work("k2", [activity("k2", "reasoning")]),
    ];
    expect(drawn(items)).toEqual(["u1", ["a1", "w1", "k1", "w2", "k2"], "a2"]);
    expect(groupTurns(items, true).replies).toEqual(new Map([[4, "I'll look first.\n\nBoth PRs are open."]]));
    // Still working: everything stays in order, and there is no whole reply to copy yet.
    expect(drawn(items, false)).toEqual(["u1", "a1", "w1", "k1", "a2", "w2", "k2"]);
    expect(groupTurns(items).replies.size).toBe(0);
  });

  it("keeps the answer and a closing remark in view when a plan update sits between them", () => {
    expect(
      drawn([
        message("u1", "user", "Open the PRs"),
        work("w1", [activity("c1", "command")]),
        message("a1", "assistant", "Both PRs are open."),
        work("w2", [todos("t1")]),
        message("a2", "assistant", "All done."),
      ]),
    ).toEqual(["u1", ["w1", "w2"], "a1", "a2"]);
  });

  it("keeps the agent's last words in view when its turn ended on a step", () => {
    expect(
      drawn([
        message("u1", "user", "Fix it"),
        message("a1", "assistant", "Looking."),
        work("w1", [activity("c1", "command")]),
        message("a2", "assistant", "Fixed."),
        work("w2", [activity("c2", "command")]),
      ]),
    ).toEqual(["u1", ["a1", "w1", "w2"], "a2"]);
  });

  it("folds a turn that said nothing", () => {
    expect(drawn([message("u1", "user", "Go"), work("w1", [activity("c1", "command")])])).toEqual(["u1", ["w1"]]);
  });

  it("gives each turn's last part the whole reply to copy", () => {
    const { replies, latestStart } = groupTurns(timeline);
    expect(replies.get(3)).toBe("I'll look first.\n\nDone.");
    expect(replies.get(6)).toBe("Tests pass.");
    expect(latestStart).toBe(4);
  });

  it("lists the messages the person sent, without the files attached to them, each with its reply", () => {
    expect(groupTurns(timeline).prompts).toEqual([
      { id: "u1", text: "Add a health route", reply: "I'll look first.\n\nDone." },
      { id: "u2", text: "Now test it", reply: "Tests pass." },
    ]);
  });

  it("keeps a turn open when another agent's note sits among its steps", () => {
    const { rows } = groupTurns([
      message("u1", "user", "Go"),
      message("p1", "agent", "A note from a peer"),
      work("w1", [activity("c1", "command")]),
      message("a1", "assistant", "Done."),
      message("u2", "user", "Next"),
    ]);
    expect(rows.every((row) => row.kind === "item")).toBe(true);
  });

  it("starts a turn at a message another agent sent the agent to act on", () => {
    const report = message("p1", "agent", "Docs are done.");
    if (report.kind === "message") report.message.prompted = true;
    const { rows } = groupTurns(
      [
        message("u1", "user", "Go"),
        work("w1", [activity("c1", "command")]),
        message("a1", "assistant", "Started a helper."),
        report,
        work("w2", [activity("c2", "command")]),
        message("a2", "assistant", "Merged its docs."),
      ],
      true,
    );
    expect(rows.filter((row) => row.kind === "fold")).toHaveLength(2);
  });

  it("leaves a turn with no steps as it is", () => {
    const { rows } = groupTurns([
      message("u1", "user", "Hi"),
      message("a1", "assistant", "Hello."),
      message("u2", "user", "Bye"),
    ]);
    expect(rows).toEqual([
      { kind: "item", index: 0 },
      { kind: "item", index: 1 },
      { kind: "item", index: 2 },
    ]);
  });
});

describe("trailSummary", () => {
  it("says what the agent did in a few words", () => {
    expect(
      trailSummary([
        activity("r1", "file-read", { files: ["src/app.ts"] }),
        activity("r2", "file-read", { files: ["src/routes.ts"] }),
        activity("s1", "search"),
        activity("e1", "file-edit", { files: ["src/routes.ts"] }),
        activity("c1", "command"),
        activity("c2", "command", { status: "failed" }),
      ]),
    ).toBe("Explored 2 files, 1 search · Edited routes.ts · Ran 2 commands · 1 failed");
  });

  it("counts edited files when there are several", () => {
    expect(
      trailSummary([
        activity("e1", "file-edit", { files: ["a.ts"] }),
        activity("e2", "file-edit", { files: ["b.ts"] }),
        activity("t1", "tool"),
      ]),
    ).toBe("Edited 2 files · Used 1 tool");
  });

  it("leaves thinking out unless the turn did nothing else", () => {
    expect(trailSummary([activity("k1", "reasoning"), activity("c1", "command")])).toBe("Ran 1 command");
    expect(trailSummary([activity("k1", "reasoning")])).toBe("Thought");
  });
});

describe("workedFor", () => {
  const turn = (startedAt: string, completedAt?: string) => ({
    threadId: "00000000-0000-4000-8000-000000000001" as ThreadId,
    turnId: "t1",
    startedAt,
    ...(completedAt ? { completedAt } : {}),
  });

  it("says how long a finished turn worked", () => {
    expect(workedFor(turn("2026-01-01T12:00:00.000Z", "2026-01-01T12:01:05.000Z"))).toBe("Worked for 1m 05s");
  });

  it("says nothing for a turn still running, one under a second, or one it does not know", () => {
    expect(workedFor(turn("2026-01-01T12:00:00.000Z"))).toBeUndefined();
    expect(workedFor(turn("2026-01-01T12:00:00.000Z", "2026-01-01T12:00:00.400Z"))).toBeUndefined();
    expect(workedFor(undefined)).toBeUndefined();
  });
});

describe("promptLabel", () => {
  it("is the first line with text", () => {
    expect(promptLabel("\n  Fix the login bug  \nand add a test")).toBe("Fix the login bug");
  });
});
