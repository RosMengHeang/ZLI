import type { BuddyMessage, BuddyProjection, RuntimeProjection, TaskProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { buddyRows } from "./buddies.js";
import {
  buddyStats,
  engineLabel,
  freeColor,
  freeLook,
  groupChatLines,
  groupWaiting,
  groupWork,
  jobRows,
  memberNow,
  waitingJobs,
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

  it("still waits for a member that only passed the question on to a teammate", () => {
    const waiting = (...said: BuddyMessage[]) =>
      groupWaiting(
        {
          buddyMessages: [
            message({ buddyId: "a", role: "you", team: "t1", group: "g" }),
            message({ buddyId: "a", role: "buddy", team: "t1", to: "b" }),
            message({ buddyId: "a", role: "buddy", team: "t1", from: "b" }),
            ...said,
          ],
        },
        { groupId: "g" },
        [buddy("a")],
      ).length;
    expect(waiting()).toBe(1);
    expect(waiting(message({ buddyId: "a", role: "buddy", team: "t1", text: "All green." }))).toBe(0);
  });

  it("shows a waiting job in the chat it was started in, and nowhere else", () => {
    const task = (taskId: string, extra: object) =>
      ({ taskId, buddyId: "a", status: "needs_you", origin: { kind: "chat" }, ...extra }) as unknown as TaskProjection;
    const projection = {
      threads: [],
      buddyGroups: [
        { groupId: "g", name: "Launch" },
        { groupId: "h", name: "Other" },
      ],
      buddies: [buddy("a")],
      tasks: [
        task("group job", { origin: { kind: "buddy", groupId: "g" } }),
        task("handed on", { buddyId: "b", origin: { kind: "handoff" }, parentTaskId: "group job" }),
      ],
    } as unknown as RuntimeProjection;
    const jobs = (state: RuntimeProjection, where: { buddyId: string } | { groupId: string }) =>
      waitingJobs(state, where).map((entry) => entry.taskId);
    expect(jobs(projection, { groupId: "g" })).toEqual(["group job", "handed on"]);
    expect(jobs(projection, { groupId: "h" })).toEqual([]);
    expect(jobs(projection, { buddyId: "a" })).toEqual([]);
    expect(buddyRows(projection)[0]?.status.label).toBe("Needs you in Launch");
    const own = { ...projection, tasks: [...(projection.tasks ?? []), task("own job", {})] };
    expect(jobs(own, { buddyId: "a" })).toEqual(["own job"]);
    expect(buddyRows(own)[0]?.status.label).toBe("Needs you");
  });

  it("lists a chat's jobs that go on by themselves, and what came of the latest", () => {
    const now = new Date("2026-12-29T12:00:00");
    const task = (taskId: string, status: TaskProjection["status"], extra: object = {}) =>
      ({
        taskId,
        buddyId: "a",
        status,
        goal: `${taskId}.\nMore about it.`,
        kind: "job",
        origin: { kind: "buddy" },
        questions: [],
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
        ...extra,
      }) as unknown as TaskProjection;
    const projection = {
      buddyGroups: [{ groupId: "g", name: "Launch" }],
      tasks: [
        task("Login", "working", { threadId: "th", tries: [{ note: "Go on.", at: now.toISOString() }] }),
        task("Cart", "queued"),
        task("Prices", "ready", { result: { proof: "shown", files: 1, screenshots: [] } }),
        task("Old", "ready", { updatedAt: "2026-12-25T12:00:00.000Z" }),
        task("Asks", "needs_you"),
        task("Review", "working", { kind: "review" }),
        task("In the group", "working", { origin: { kind: "buddy", groupId: "g" } }),
        task("Someone else's", "working", { buddyId: "b" }),
      ],
    } as unknown as RuntimeProjection;
    expect(jobRows(projection, { buddyId: "a" }, now)).toEqual([
      { taskId: "Login", threadId: "th", title: "Login", line: "Working · Try 2 of 8", busy: true },
      { taskId: "Cart", title: "Cart", line: "Waiting", busy: false },
      { taskId: "Prices", title: "Prices", line: "Done · Shown: 1 file", busy: false },
    ]);
    expect(jobRows(projection, { groupId: "g" }, now).map((row) => row.taskId)).toEqual(["In the group"]);
  });

  it("says what each group member is on, waiting on the person first", () => {
    const task = (taskId: string, buddyId: string, status: TaskProjection["status"], goal: string) =>
      ({ taskId, buddyId, status, goal, origin: { kind: "chat", groupId: "g" } }) as unknown as TaskProjection;
    const projection = {
      buddyGroups: [{ groupId: "g" }, { groupId: "h" }],
      threads: [{ threadId: "chat-c", status: "working" }],
      tasks: [
        task("1", "a", "working", "Fix the build\nand more"),
        task("2", "a", "needs_you", "Pick a name"),
        task("3", "b", "queued", "Write docs"),
      ],
    } as unknown as RuntimeProjection;
    expect(memberNow(projection, "g", buddy("a"))).toEqual({ line: "Pick a name", tone: "amber" });
    expect(memberNow(projection, "h", buddy("a")).line).toBe("Other work");
    expect(memberNow(projection, "g", buddy("b"))).toEqual({ line: "Next: Write docs", tone: "neutral" });
    expect(memberNow(projection, "g", buddy("c", { chatThreadId: "chat-c" } as Partial<BuddyProjection>))).toEqual({
      line: "Answering in chat",
      tone: "blue",
    });
    expect(memberNow(projection, "g", buddy("d"))).toEqual({ line: "Free", tone: "green" });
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
