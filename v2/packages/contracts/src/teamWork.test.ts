import { describe, expect, it } from "vitest";

import type { GoalProjection, TaskProjection, TeamState } from "./buddies.js";
import type { ThreadActivityProjection } from "./provider.js";
import {
  checkEvidence,
  checkRuns,
  dependentsOf,
  taskSpend,
  taskThreadIds,
  teamBlocks,
  teamOverlaps,
  teamSpend,
  teamStalled,
} from "./teamWork.js";

const at = "2026-12-01T09:00:00.000Z";

const step = (threadId: string, command: string, status: ThreadActivityProjection["status"], detail?: string) =>
  ({
    activityId: `${threadId}:${command}:${status}:${Math.random()}`,
    threadId,
    kind: "command",
    title: command,
    command,
    status,
    ...(detail ? { detail } : {}),
  }) as ThreadActivityProjection;

const job = (taskId: string, extra: Partial<TaskProjection> = {}): TaskProjection => ({
  taskId,
  buddyId: "b1",
  projectId: "p1",
  kind: "job",
  goal: taskId,
  origin: { kind: "primary", goalId: "g" },
  picks: [],
  handoffDepth: 0,
  status: "working",
  questions: [],
  revisions: [],
  reviews: [],
  createdAt: at,
  updatedAt: at,
  threadId: `th-${taskId}`,
  worktreeId: `w-${taskId}`,
  ...extra,
});

const team = (plan: TeamState["plan"]): GoalProjection & { team: TeamState } => ({
  goalId: "g",
  buddyId: "lead",
  text: "Build",
  projectId: "p1",
  status: "working",
  rounds: 1,
  resumes: 0,
  createdAt: at,
  updatedAt: at,
  team: { phase: "working", autoStart: true, reviewRounds: 0, buddyIds: [], plan },
});

describe("check runs", () => {
  it("does not verify a full suite from a filtered run or let it hide an exact failure", () => {
    const claims = [{ command: "pnpm test", passed: true }];
    const filtered = { command: "pnpm test login", passed: true };
    expect(checkEvidence(claims, [filtered])[0]?.verdict).toBe("unverified");
    expect(checkEvidence(claims, [filtered, { command: "pnpm test", passed: false }])[0]?.verdict).toBe("contradicted");
  });

  it("keeps the last run of each check, so a test fixed after failing counts as passed", () => {
    const runs = checkRuns([
      step("t", "pnpm test", "failed", "2 failing\nsaves the theme"),
      step("t", "ls -la", "completed"),
      step("t", "pnpm lint", "failed", "1 error"),
      step("t", "pnpm test", "completed"),
      step("t", "pnpm build", "running"),
    ]);
    expect(runs).toEqual([
      { command: "pnpm lint", passed: false, detail: "1 error" },
      { command: "pnpm test", passed: true },
    ]);
  });

  it("lines claims up with the record", () => {
    const rows = checkEvidence(
      [
        { command: "pnpm test", passed: true },
        { command: "pnpm typecheck", passed: true },
        { command: "pnpm lint", passed: false },
      ],
      [
        { command: "pnpm test -- --run", passed: false, detail: "1 failing" },
        { command: "pnpm lint", passed: false },
        { command: "pnpm build", passed: true },
      ],
    );
    expect(rows.map((row) => [row.command, row.verdict])).toEqual([
      ["pnpm test", "contradicted"],
      ["pnpm typecheck", "unverified"],
      ["pnpm lint", "failed"],
      ["pnpm build", "passed"],
    ]);
    expect(rows[0]?.detail).toBe("1 failing");
    expect(rows[3]?.claimed).toBeUndefined();
  });
});

describe("spend", () => {
  it("flags incomplete cost reporting even after another turn reported a price", () => {
    const state = {
      tasks: [job("a")],
      threads: [],
      usage: [{ threadId: "th-a", turnId: "1", usage: { costUsd: 0.25 } }],
      turns: [{ threadId: "th-a", turnId: "2", completedAt: at }],
    } as unknown as Parameters<typeof teamSpend>[0];
    expect(teamSpend(state, "g")).toEqual({ usd: 0.25, unmetered: 1 });
  });

  it("adds every chat a job ran in its own worktree, and counts chats that reported no cost", () => {
    const state = {
      tasks: [job("a", { threadId: "th-a2" }), job("b")],
      threads: [
        { threadId: "th-a", worktreeId: "w-a", unattended: true as const },
        { threadId: "th-a2", worktreeId: "w-a", unattended: true as const },
        // The person's own chat in the same worktree is not the job's.
        { threadId: "mine", worktreeId: "w-a" },
        { threadId: "th-b", worktreeId: "w-b", unattended: true as const },
      ],
      usage: [
        { usageId: "1", threadId: "th-a", turnId: "1", provider: "claude-code", usage: { costUsd: 0.25 } },
        { usageId: "2", threadId: "th-a2", turnId: "1", provider: "claude-code", usage: { costUsd: 0.5 } },
        { usageId: "3", threadId: "mine", turnId: "1", provider: "claude-code", usage: { costUsd: 9 } },
        { usageId: "4", threadId: "th-b", turnId: "1", provider: "codex", usage: { inputTokens: 100 } },
      ],
      // Ids are plain strings here; the projection brands them.
    } as unknown as Parameters<typeof teamSpend>[0] & { tasks: TaskProjection[] };
    expect(taskSpend(state, state.tasks[0] as TaskProjection)).toEqual({ usd: 0.75, unmetered: 0 });
    expect(taskSpend(state, state.tasks[1] as TaskProjection)).toEqual({ usd: 0, unmetered: 1 });
    expect(teamSpend(state, "g")).toEqual({ usd: 0.75, unmetered: 1 });
  });
});

describe("team blocks and overlaps", () => {
  it("names tasks held by a failed or dropped prerequisite, and says the team is stuck when nothing can move", () => {
    const goal = team([
      { planTaskId: "a", title: "API", taskId: "a" },
      { planTaskId: "b", title: "Client", taskId: "b", dependsOn: ["a"] },
      { planTaskId: "c", title: "Tests", taskId: "c", dependsOn: ["b"] },
    ]);
    const state = {
      tasks: [job("a", { status: "failed" }), job("b", { status: "queued" }), job("c", { status: "queued" })],
      threads: [],
    };
    expect(teamBlocks(state, goal)).toEqual([
      { planTaskId: "b", waitsOn: [{ planTaskId: "a", title: "API", state: "failed" }] },
      { planTaskId: "c", waitsOn: [{ planTaskId: "a", title: "API", state: "failed" }] },
    ]);
    expect(teamStalled(state, goal)).toBe(true);
    const retried = { ...state, tasks: [job("a", { status: "working" }), ...state.tasks.slice(1)] };
    expect(teamBlocks(retried, goal)).toEqual([]);
    expect(teamStalled(retried, goal)).toBe(false);
    expect(dependentsOf(goal.team.plan, "a").map((item) => item.planTaskId)).toEqual(["b", "c"]);
  });

  it("warns about files two side-by-side tasks both changed, but not about a task built on another", () => {
    const goal = team([
      { planTaskId: "a", title: "API", taskId: "a" },
      { planTaskId: "b", title: "Client", taskId: "b" },
      { planTaskId: "c", title: "Tests", taskId: "c", dependsOn: ["a"] },
    ]);
    const checkpoint = (threadId: string, paths: string[]) => ({
      checkpointId: `${threadId}-cp`,
      threadId,
      worktreeId: `w-${threadId.slice(3)}`,
      turnId: "1",
      startTree: "a".repeat(40),
      endTree: "b".repeat(40),
      files: paths.map((path) => ({ path, kind: "modified" as const, additions: 1, deletions: 0, binary: false })),
      fileCount: paths.length,
      additions: paths.length,
      deletions: 0,
    });
    const state = {
      tasks: [job("a"), job("b"), job("c")],
      threads: [],
      checkpoints: [
        checkpoint("th-a", ["src/api.ts", "src/types.ts"]),
        checkpoint("th-b", ["src/types.ts", "src/client.ts"]),
        checkpoint("th-c", ["src/api.ts"]),
      ],
    } as unknown as Parameters<typeof teamOverlaps>[0];
    expect(teamOverlaps(state, goal)).toEqual([{ planTaskIds: ["a", "b"], paths: ["src/types.ts"] }]);
  });
});

describe("taskThreadIds", () => {
  it("leaves the buddy's own chat out of a web job, though both are in its home folder", () => {
    const thread = (threadId: string, extra: object = {}) => ({
      threadId,
      worktreeId: "home",
      unattended: true as const,
      ...extra,
    });
    const task = { taskId: "web", threadId: "now", worktreeId: "home" };
    const threads = [thread("before"), thread("now"), thread("chat", { buddyChat: "b1" })] as never[];
    expect(taskThreadIds({ threads, tasks: [] }, task)).toEqual(["now", "before"]);
  });
});
