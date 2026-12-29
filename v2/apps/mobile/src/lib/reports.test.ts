import type { BuddyMessage, ReportItem, RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { answerCommand, offersWatch, reportRows, watchRows } from "./reports.js";

const item = (extra: Partial<ReportItem> = {}): ReportItem => ({
  itemId: "i1",
  threadId: "t1",
  title: "Login fix",
  kind: "finished",
  text: "finished. Tests pass.",
  ...extra,
});
const question = item({ kind: "question", text: "asks: Keep?", requestId: "r1", choices: ["Keep", "Drop"] });
const message = (...items: ReportItem[]) => ({ messageId: "m", report: { items } }) as unknown as BuddyMessage;
const state = (extra: object = {}) =>
  ({
    threads: [{ threadId: "t1", worktreeId: "w1", provider: "codex", name: "Login fix" }],
    worktrees: [],
    projects: [],
    requests: [
      {
        requestId: "r1",
        threadId: "t1",
        kind: "user-input",
        payload: { questions: [{ id: "q1", question: "Keep?", options: [{ label: "Keep" }] }] },
      },
    ],
    ...extra,
  }) as unknown as RuntimeProjection;
const primary = { buddyId: "p", role: "primary" } as never;
const watch = (value: object) => ({ buddySettings: { paused: false, quality: "balanced", watch: value } });

describe("reportRows", () => {
  it("names each chat and opens the ones that still exist", () => {
    expect(reportRows(state(), message(item(), item({ itemId: "i2", threadId: "gone", title: "Old spike" })))).toEqual([
      { itemId: "i1", threadId: "t1", title: "Login fix", text: "finished. Tests pass.", choices: [], canOpen: true },
      {
        itemId: "i2",
        threadId: "gone",
        title: "Old spike",
        text: "finished. Tests pass.",
        choices: [],
        canOpen: false,
      },
    ]);
  });

  it("offers a question's answers only while it waits", () => {
    expect(reportRows(state(), message(question))[0]?.choices).toEqual(["Keep", "Drop"]);
    expect(reportRows(state({ requests: [] }), message(question))[0]?.choices).toEqual([]);
    const settled = reportRows(state(), message({ ...question, settled: "You answered" }))[0];
    expect(settled).toMatchObject({ choices: [], settled: "You answered" });
  });

  it("never offers to approve anything", () => {
    const approval = item({ kind: "approval", text: "waits for your approval.", requestId: "r1" });
    expect(reportRows(state(), message(approval))[0]?.choices).toEqual([]);
  });

  it("answers under the question's own id", () => {
    expect(answerCommand(state(), "m", question, "Keep")).toEqual({
      type: "thread.user-input",
      threadId: "t1",
      requestId: "r1",
      answers: { q1: "Keep" },
    });
    expect(answerCommand(state({ requests: [] }), "m", question, "Keep")).toBeUndefined();
  });

  it("asks before a message goes to another project, once", () => {
    const waiting = item({ kind: "follow", pass: { to: "t2", text: "The endpoint is /v2/users." } });
    const [row] = reportRows(state(), message(waiting));
    expect(row).toMatchObject({ choices: ["Send it", "Don't send"], message: "The endpoint is /v2/users." });
    const pass = { type: "buddy.report.pass", messageId: "m", itemId: "i1" };
    expect(answerCommand(state(), "m", waiting, "Send it")).toEqual({ ...pass, send: true });
    expect(answerCommand(state(), "m", waiting, "Don't send")).toEqual({ ...pass, send: false });
    const sent = { ...waiting, settled: "You sent it" };
    expect(reportRows(state(), message(sent))[0]).toMatchObject({ choices: [], settled: "You sent it" });
    expect(reportRows(state(), message(sent))[0]).not.toHaveProperty("message");
    expect(answerCommand(state(), "m", sent, "Send it")).toBeUndefined();
  });
});

describe("watching from the phone", () => {
  it("is offered once, by the Primary", () => {
    expect(offersWatch(state(), primary)).toBe(true);
    expect(offersWatch(state(), { buddyId: "b", role: "buddy" } as never)).toBe(false);
    for (const value of [
      { on: true, muted: [] },
      { on: false, muted: [], offered: true },
    ])
      expect(offersWatch(state(watch(value)), primary)).toBe(false);
  });

  it("lists what is muted and followed by the chats' names", () => {
    const follows = [{ followId: "f", watch: "t1", to: "gone", note: "", at: "2026-12-28T09:00:00Z" }];
    expect(watchRows(state({ ...watch({ on: true, muted: ["t1"] }), follows }))).toEqual([
      {
        key: "t1",
        title: "Not watching Login fix",
        action: "Unmute",
        command: { type: "buddies.watch.mute", threadId: "t1", muted: false },
      },
      {
        key: "f",
        title: "When Login fix is done, tell a deleted chat",
        action: "Remove",
        command: { type: "buddies.follow.remove", followId: "f" },
      },
    ]);
  });
});
