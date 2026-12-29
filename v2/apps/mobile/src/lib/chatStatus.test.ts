import type { PhoneRunGroup, ThreadActivityTodo } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { chatStatusLine } from "./chatStatus.js";

const plan: ThreadActivityTodo[] = [
  { text: "Find the handler", status: "completed" },
  { text: "Test that Enter sends one request", status: "in_progress" },
  { text: "Open a pull request", status: "pending" },
];
const server = { name: "localhost:5173" };
const group = {
  groupId: "group",
  runs: [
    { number: 1, sessionId: "a", agent: "Codex", state: "done" },
    { number: 2, sessionId: "b", agent: "Claude Code", state: "done" },
  ],
} as unknown as PhoneRunGroup;

describe("the line above a chat's message box", () => {
  it("is left out when there is nothing to say", () => {
    expect(chatStatusLine(undefined, [], [])).toBeUndefined();
  });

  it("says the plan's step and counts the rest", () => {
    expect(chatStatusLine(plan, [server, server], [{ group, asking: [] }])).toEqual({
      lead: "plan",
      count: "1/3",
      text: "Test that Enter sends one request",
      running: 2,
      runs: 2,
      spoken: "Plan, 1 of 3 done, now Test that Enter sends one request, 2 running, localhost:5173, Compare 2 runs",
    });
  });

  it("puts a run that needs the person before the plan", () => {
    const line = chatStatusLine(plan, [server], [{ group, asking: [2] }]);
    expect(line).toMatchObject({ lead: "asking", text: "Run 2 needs you", running: 1, runs: 0 });
    expect(line?.spoken).toBe(
      "Run 2 needs you, Plan, 1 of 3 done, now Test that Enter sends one request, 1 running, localhost:5173",
    );
  });

  it("names what runs when there is no plan, without counting it twice", () => {
    expect(chatStatusLine(undefined, [server], [])).toMatchObject({
      lead: "running",
      count: "1 running",
      text: "localhost:5173",
      running: 0,
    });
  });

  it("says when every step is done", () => {
    const finished = plan.map((todo) => ({ ...todo, status: "completed" as const }));
    expect(chatStatusLine(finished, [], [])).toMatchObject({ count: "3/3", text: "Plan finished" });
  });

  it("offers the comparison when only runs are left", () => {
    expect(chatStatusLine(undefined, [], [{ group, asking: [] }])).toMatchObject({
      lead: "runs",
      text: "Compare 2 runs",
      runs: 0,
    });
  });
});
