import type { BuddyMessage, BuddyProjection, RuntimeProjection, TaskProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import {
  buddyStats,
  engineLabel,
  freeColor,
  freeLook,
  groupChatLines,
  groupWaiting,
  groupWork,
  memberNow,
} from "./buddyTeam.js";

const buddy = (buddyId: string, extra: Partial<BuddyProjection> = {}) =>
  ({ buddyId, name: buddyId, color: "sky", look: "bot", role: "buddy", ...extra }) as BuddyProjection;

const message = (extra: Partial<BuddyMessage>) =>
  ({ messageId: `${Math.random()}`, text: "hi", at: "2026-12-02T09:00:00Z", ...extra }) as BuddyMessage;

describe("buddy team helpers", () => {
  it("counts a buddy's track record as the desktop does", () => {
    const task = (status: TaskProjection["status"], extra: Partial<TaskProjection> = {}) =>
      ({ buddyId: "a", status, revisions: [], ...extra }) as unknown as TaskProjection;
    const stats = buddyStats("a", [
      task("shipped", { pick: { provider: "codex", model: "gpt" } as TaskProjection["pick"] }),
      task("failed", { pick: { provider: "codex", model: "gpt" } as TaskProjection["pick"] }),
      task("working"),
      task("ready", { revisions: [{}, {}] as TaskProjection["revisions"] }),
      { ...task("shipped"), buddyId: "b" },
    ]);
    expect(stats).toMatchObject({ done: 2, failed: 1, open: 1, revisions: 2 });
    expect(stats.successRate).toBeCloseTo(2 / 3);
    expect(stats.models).toEqual([{ model: "gpt", jobs: 2, ok: 1 }]);
  });

  it("gives a new buddy a color and body nobody else has", () => {
    const team = [buddy("a", { color: "sky", look: "bot" }), buddy("b", { color: "indigo", look: "blob" })];
    expect(freeColor(team)).not.toMatch(/^(sky|indigo)$/u);
    expect(freeLook(team)).not.toMatch(/^(bot|blob)$/u);
  });

  it("names the model a buddy runs", () => {
    const projection = { providers: [{ provider: "codex", displayName: "Codex" }] } as unknown as RuntimeProjection;
    expect(engineLabel({ mode: "auto" }, projection)).toBe("Auto, Balanced");
    expect(engineLabel({ mode: "auto", quality: "best" }, projection)).toBe("Auto, Best");
    expect(engineLabel({ mode: "prefer", provider: "codex" }, projection)).toBe("Codex");
    expect(engineLabel({ mode: "locked", provider: "codex", model: "gpt-5.5" }, projection)).toBe("gpt-5.5");
  });

  it("joins the person's copies into one line and lists each answer", () => {
    const projection = {
      buddies: [buddy("a"), buddy("b")],
      buddyMessages: [
        message({ buddyId: "a", role: "you", team: "t1", group: "g", text: "Ship it" }),
        message({ buddyId: "b", role: "you", team: "t1", group: "g", text: "Ship it" }),
        message({ buddyId: "a", role: "buddy", team: "t1", text: "On it" }),
        message({ buddyId: "b", role: "buddy", team: "t1", text: "Thinking", progress: true }),
        message({ buddyId: "a", role: "you", team: "t2", group: "other", text: "Elsewhere" }),
      ],
    } as unknown as RuntimeProjection;
    const lines = groupChatLines(projection, "g");
    expect(lines.map((line) => line.kind)).toEqual(["you", "buddy"]);
    expect(lines[0]?.kind === "you" ? lines[0].to.map((entry) => entry.buddyId) : []).toEqual(["a", "b"]);
    const waiting = groupWaiting(projection, { groupId: "g" }, [buddy("a"), buddy("b")]);
    expect(waiting.map((entry) => entry.buddyId)).toEqual(["b"]);
  });

  it("says what each group member is on, waiting on the person first", () => {
    const task = (taskId: string, buddyId: string, status: TaskProjection["status"], goal: string) =>
      ({ taskId, buddyId, status, goal, origin: { kind: "chat" } }) as unknown as TaskProjection;
    const projection = {
      threads: [{ threadId: "chat-c", status: "working" }],
      tasks: [
        task("1", "a", "working", "Fix the build\nand more"),
        task("2", "a", "needs_you", "Pick a name"),
        task("3", "b", "queued", "Write docs"),
      ],
    } as unknown as RuntimeProjection;
    expect(memberNow(projection, buddy("a"))).toEqual({ line: "Pick a name", tone: "amber" });
    expect(memberNow(projection, buddy("b"))).toEqual({ line: "Next: Write docs", tone: "neutral" });
    expect(memberNow(projection, buddy("c", { chatThreadId: "chat-c" } as Partial<BuddyProjection>))).toEqual({
      line: "Answering in chat",
      tone: "blue",
    });
    expect(memberNow(projection, buddy("d"))).toEqual({ line: "Free", tone: "green" });
  });

  it("finds the group's running work for Stop all", () => {
    const projection = {
      buddyGroups: [{ groupId: "g", name: "G", memberIds: ["a"], leadId: "a" }],
      goals: [
        { goalId: "live", groupId: "g", status: "working" },
        { goalId: "done", groupId: "g", status: "shipped" },
        { goalId: "other", groupId: "h", status: "working" },
      ],
      tasks: [
        { taskId: "own", buddyId: "a", status: "working", origin: { kind: "handoff", groupId: "g" } },
        { taskId: "goal", buddyId: "a", status: "working", origin: { kind: "handoff", groupId: "g", goalId: "live" } },
        { taskId: "closed", buddyId: "a", status: "shipped", origin: { kind: "handoff", groupId: "g" } },
      ],
    } as unknown as RuntimeProjection;
    const work = groupWork(projection, "g");
    expect(work.goals.map((goal) => goal.goalId)).toEqual(["live"]);
    expect(work.tasks.map((task) => task.taskId)).toEqual(["own"]);
  });
});
