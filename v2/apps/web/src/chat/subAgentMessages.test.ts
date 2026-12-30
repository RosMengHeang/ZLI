import type { ThreadMessageProjection, ThreadQueuedMessage } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { relayText, type SentToSubAgent, sentToSubAgent, undelivered, withSentMessages } from "./subAgentMessages.js";

const threadId = "thread-1" as ThreadMessageProjection["threadId"];
const at = (second: number) => Date.UTC(2026, 11, 26, 10, 0, second);
const sent = (id: string, text: string, second: number, queued = false): SentToSubAgent => ({
  id,
  text,
  at: at(second),
  queued,
});
const got = (text: string, second: number): ThreadMessageProjection => ({
  messageId: `m${second}`,
  threadId,
  role: "user",
  text,
  createdAt: new Date(at(second)).toISOString(),
});
const task = got("Fix the poller", 9);
const idle = { hostIdle: true, cut: false };
const busy = { hostIdle: false, cut: false };
const ids = ({ waiting, passed }: ReturnType<typeof undelivered>) => {
  expect(passed).toEqual([]);
  return waiting.map((message) => message.id);
};
const nothing = { waiting: [], passed: [] };

describe("sentToSubAgent", () => {
  it("keeps the person's words for this sub-agent, read and queued", () => {
    const toSubAgent = { activityId: "a", name: "Fix poller" };
    const text = relayText("Fix poller", "Check mobile");
    const messages = [
      { ...got(text, 1), toSubAgent },
      { ...got("For Other: hi", 2), toSubAgent: { activityId: "b", name: "Other" } },
      got("Plain", 3),
    ];
    const queued = [{ queueId: "q", threadId, text, toSubAgent, queuedAt: "2026-12-26T10:00:05Z" }];
    expect(sentToSubAgent("a", messages, queued as unknown as ThreadQueuedMessage[])).toEqual([
      { id: "m1", text: "Check mobile", at: at(1), queued: false },
      { id: "q", text: "Check mobile", at: at(5), queued: true },
    ]);
  });
});

describe("withSentMessages", () => {
  it("puts messages in by time, and one without a time last", () => {
    const mine = [sent("1", "Check mobile", 10), { ...sent("2", "And web", 0), at: Number.NaN }];
    const merged = withSentMessages([task, got("Later", 12)], mine);
    expect(merged.map((message) => message.text)).toEqual(["Fix the poller", "Check mobile", "Later", "And web"]);
    expect(merged.at(-1)?.createdAt).toBeUndefined();
  });
});

describe("undelivered", () => {
  it("does not take the main agent's own message for the person's while it works", () => {
    const mine = [sent("1", "Check the mobile layout", 10)];
    const own = [task, got("Also run the unit tests", 12)];
    expect(ids(undelivered(mine, own, busy))).toEqual(["1"]);
    expect(undelivered(mine, [...own, got("Check the mobile layout", 14)], busy)).toEqual(nothing);
  });

  it("keeps the person's words when the main agent may have reworded them, but never takes the task for them", () => {
    const mine = [sent("1", "Check the mobile layout", 10)];
    expect(undelivered(mine, [task, got("Please look at mobile", 12)], idle)).toEqual({
      waiting: [],
      passed: [{ message: mine[0], note: expect.stringContaining("may have passed this on") }],
    });
    expect(ids(undelivered(mine, [task], idle))).toEqual(["1"]);
  });

  it("does not lose a message the main agent skipped when a later one got through", () => {
    const mine = [sent("1", "Check the mobile layout", 10), sent("2", "Run the unit tests", 12)];
    const later = [task, got("Run the unit tests", 13)];
    expect(ids(undelivered(mine, later, busy))).toEqual(["1"]);
    expect(undelivered(mine, later, idle)).toEqual({
      waiting: [],
      passed: [{ message: mine[0], note: expect.stringContaining("has not passed this on") }],
    });
  });

  it("needs one delivery for each of two equal messages, and keeps queued ones", () => {
    const mine = [sent("1", "ok", 10), sent("2", "ok", 20), sent("3", "ok", 30, true)];
    expect(ids(undelivered(mine, [task, got("ok", 11)], busy))).toEqual(["2", "3"]);
    expect(ids(undelivered(mine, [task, got("looks ok to me", 11)], busy))).toEqual(["1", "2", "3"]);
  });

  it("does not warn about messages older than a cut conversation", () => {
    expect(undelivered([sent("1", "Check mobile", 1)], [got("Later", 50)], { hostIdle: true, cut: true })).toEqual(
      nothing,
    );
  });
});
