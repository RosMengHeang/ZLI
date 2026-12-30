import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  APP_DRAFT_PREFIX,
  CommandId,
  type EnvironmentDescriptor,
  EnvironmentId,
  MAX_OPEN_JOBS,
  type ProviderDiscovery,
  type RuntimeCommand,
  type RuntimeProjection,
  ThreadId,
} from "@zli-v2/contracts";
import { afterEach, describe, expect, it } from "vitest";

import { Database } from "../db/Database.js";
import { parkableThreads } from "../db/StepParking.js";
import { Engine } from "../orchestration/Engine.js";
import { CONTINUE_PROMPT } from "../providers/ProviderReactor.js";
import { budgetReserved, stableId, TaskReactor, type TaskReactorOptions } from "./TaskReactor.js";

const environment: EnvironmentDescriptor = {
  environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000001"),
  label: "Buddies",
  protocolVersion: 1,
  capabilities: {},
};
const providers: ProviderDiscovery[] = [
  {
    provider: "claude-code",
    displayName: "Claude Code",
    status: "found",
    path: "claude",
    models: [
      { id: "claude-sonnet-5-5", label: "Sonnet" },
      { id: "claude-opus-5-5", label: "Opus" },
    ],
  },
];

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const step of cleanup.splice(0).reverse()) step();
});

let counter = 0;
async function send(engine: Engine, command: RuntimeCommand) {
  counter += 1;
  return engine.dispatchPromise({
    protocolVersion: 1,
    commandId: CommandId.parse(stableId(`test:${counter}`)),
    command,
  });
}

async function setup(options: Partial<TaskReactorOptions> = {}) {
  const database = new Database({ path: ":memory:" });
  const engine = new Engine({ database, environment });
  const reactor = new TaskReactor(engine, { providers: async () => providers, ...options });
  const folder = mkdtempSync(join(tmpdir(), "zli-buddies-"));
  cleanup.push(
    () => rmSync(folder, { recursive: true, force: true }),
    () => database.close(),
    () => reactor.stop(),
  );
  const registered = await send(engine, { type: "project.register", path: folder } as RuntimeCommand);
  const projectId = registered.result?.projectId as string;
  for (const [buddyId, name] of [
    ["b1", "Builder"],
    ["b2", "Tester"],
  ] as const)
    await send(engine, {
      type: "buddy.create",
      buddy: {
        buddyId,
        name,
        color: "jade",
        role: "buddy",
        engine: { mode: "auto" },
        permissionMode: "full-access",
        maxActiveJobs: 2,
        handoffs: [],
      },
    });
  const settle = async (): Promise<RuntimeProjection> => {
    for (let round = 0; round < 5; round += 1) await reactor.waitForIdle();
    return engine.projection();
  };
  /** Plays the parts the runtime would: makes worktrees ready and chats idle after one answer. */
  const runtime = async (finish?: { taskId: string; summary: string }) => {
    let state = await settle();
    for (const worktree of state.worktrees)
      if (worktree.status !== "ready")
        await send(engine, {
          type: "worktree.status",
          worktreeId: worktree.worktreeId,
          status: "ready",
        } as RuntimeCommand);
    state = await settle();
    for (const thread of state.threads)
      if (thread.status === "starting") {
        await send(engine, { type: "thread.status", threadId: thread.threadId, status: "working" } as RuntimeCommand);
        for (const queued of state.queuedMessages ?? [])
          if (queued.threadId === thread.threadId)
            await send(engine, {
              type: "thread.queue.remove",
              threadId: thread.threadId,
              queueId: queued.queueId,
            } as RuntimeCommand);
        await send(engine, {
          type: "thread.message",
          message: { messageId: `m-${thread.threadId}`, threadId: thread.threadId, role: "assistant", text: "On it." },
        } as RuntimeCommand);
      }
    if (finish) await send(engine, { type: "task.finish", taskId: finish.taskId, summary: finish.summary });
    for (const thread of (await settle()).threads)
      if (thread.status === "working")
        await send(engine, { type: "thread.status", threadId: thread.threadId, status: "idle" } as RuntimeCommand);
    return settle();
  };
  return { engine, reactor, projectId, settle, runtime };
}

describe("TaskReactor", () => {
  it("rejects cycles and holds dependent jobs on failure while independent tasks run", async () => {
    const { engine, projectId, settle } = await setup();
    await send(engine, {
      type: "goal.create",
      goal: { goalId: "g", buddyId: "b1", projectId, text: "Build", team: { autoStart: true } },
    });
    const plan = [
      { planTaskId: "a", title: "API", buddyId: "b2" },
      { planTaskId: "b", title: "Client", buddyId: "b1", dependsOn: ["a"] },
      { planTaskId: "c", title: "Docs", buddyId: "b2" },
    ];
    const invalid = await send(engine, {
      type: "goal.plan.submit",
      goalId: "g",
      plan: [{ planTaskId: "a", title: "API", dependsOn: ["b"] }, ...plan.slice(1)],
    });
    expect(invalid.status).toBe("rejected");
    expect((await send(engine, { type: "goal.plan.submit", goalId: "g", plan })).status).toBe("accepted");
    const initial = await settle();
    expect(initial.tasks?.map((task) => task.status)).toEqual(["preparing", "queued", "preparing"]);
    await send(engine, { type: "task.status", taskId: "a", status: "failed" });
    expect((await settle()).tasks?.map((task) => task.status)).toEqual(["failed", "queued", "preparing"]);
    expect((await send(engine, { type: "goal.task.drop", goalId: "g", taskId: "a" })).status).toBe("rejected");
    await send(engine, { type: "task.retry", taskId: "a" });
    expect((await settle()).tasks?.map((task) => task.status)).toEqual(["preparing", "queued", "preparing"]);
  });

  it("pauses the next task at the team budget and releases it when the budget increases", async () => {
    const { engine, projectId, settle, runtime } = await setup();
    const budget = (budgetUsd: number) =>
      send(engine, { type: "buddies.team", team: { autoStart: true, reviewRounds: 0, maxParallel: 1, budgetUsd } });
    await budget(1);
    await send(engine, {
      type: "goal.create",
      goal: { goalId: "g", buddyId: "b1", projectId, text: "Build", team: {} },
    });
    await send(engine, {
      type: "goal.plan.submit",
      goalId: "g",
      plan: [
        { planTaskId: "a", title: "API", buddyId: "b2" },
        { planTaskId: "b", title: "Client", buddyId: "b1" },
      ],
    });
    await runtime();
    await send(engine, {
      type: "task.result",
      taskId: "a",
      result: {
        summary: "API done",
        files: 1,
        insertions: 1,
        deletions: 0,
        costUsd: 1,
        screenshots: [],
        durationMs: 10,
        overlaps: [],
      },
    });
    expect((await settle()).tasks?.map((task) => task.status)).toEqual(["ready", "queued"]);
    await budget(5);
    expect((await settle()).tasks?.map((task) => task.status)).toEqual(["ready", "preparing"]);
  });

  it("runs a job from assignment to a result card", async () => {
    const { engine, projectId, runtime } = await setup();
    await send(engine, {
      type: "task.assign",
      task: {
        taskId: "t1",
        buddyId: "b1",
        projectId,
        kind: "job",
        goal: "Fix the flaky checkout test",
        origin: { kind: "chat" },
      },
    });
    let state = await runtime();
    const task = state.tasks?.find((candidate) => candidate.taskId === "t1");
    expect(task?.status).toBe("working");
    expect(task?.pick?.provider).toBe("claude-code");
    expect(task?.branch).toMatch(/^builder\/fix-the-flaky-checkout-test-/u);
    const first = state.queuedMessages?.find((message) => message.threadId === task?.threadId);
    if (first) {
      expect(first.text).toBe("Fix the flaky checkout test");
      expect(first.context).toContain("You are Builder");
    }
    state = await runtime({ taskId: "t1", summary: "Made the test wait for the cart. Ran it 20 times." });
    const done = state.tasks?.find((candidate) => candidate.taskId === "t1");
    expect(done?.status).toBe("ready");
    expect(done?.result?.summary).toMatch(/^Made the test wait/u);
    expect(state.buddies?.find((buddy) => buddy.buddyId === "b1")?.lastLine?.text).toMatch(
      /^Done: Made the test wait/u,
    );
  });

  it("starts a job from a buddy chat at home without copying the home's files into the project", async () => {
    const { engine, projectId, runtime } = await setup();
    const home = mkdtempSync(join(tmpdir(), "zli-buddy-home-"));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    const registered = await send(engine, { type: "project.register", path: home } as RuntimeCommand);
    const homeTree = stableId("builder-home");
    await send(engine, {
      type: "worktree.import",
      worktreeId: homeTree,
      projectId: registered.result?.projectId,
      path: home,
      branch: "HEAD",
    } as RuntimeCommand);
    const threadId = stableId("builder-chat");
    await send(engine, {
      type: "thread.start",
      threadId,
      worktreeId: homeTree,
      provider: "claude-code",
      cwd: home,
      shareWorktree: true,
    } as RuntimeCommand);
    await send(engine, {
      type: "task.assign",
      task: {
        taskId: "t1",
        buddyId: "b1",
        projectId,
        kind: "job",
        goal: "Add a login page",
        origin: { kind: "buddy", threadId },
      },
    } as RuntimeCommand);
    const state = await runtime();
    expect(state.tasks?.find((task) => task.taskId === "t1")?.status).toBe("working");
    const [requested] = await engine.eventsOfTypes(["worktree.create.requested"]);
    expect(requested?.event).not.toHaveProperty("snapshotOf");
  });

  it("hands finished work to the reviewer named in a rule", async () => {
    const { engine, projectId, runtime } = await setup();
    await send(engine, {
      type: "buddy.handoff.set",
      buddyId: "b1",
      rule: { ruleId: "r1", when: "finished", to: "b2", action: "check", maxRounds: 2, enabled: true },
    });
    await send(engine, {
      type: "task.assign",
      task: {
        taskId: "t1",
        buddyId: "b1",
        projectId,
        kind: "job",
        goal: "Add a dark mode toggle",
        origin: { kind: "chat" },
      },
    });
    await runtime();
    const state = await runtime({ taskId: "t1", summary: "Added the toggle." });
    const review = state.tasks?.find((candidate) => candidate.parentTaskId === "t1");
    expect(review).toMatchObject({ buddyId: "b2", kind: "review", round: 1 });
    expect(review?.goal).toMatch(/^Check Builder's work/u);
  });

  it("holds jobs past the buddy's limit in the queue", async () => {
    const { engine, projectId, settle } = await setup();
    for (const taskId of ["t1", "t2", "t3"])
      await send(engine, {
        type: "task.assign",
        task: { taskId, buddyId: "b1", projectId, kind: "job", goal: `Job ${taskId}`, origin: { kind: "chat" } },
      });
    const state = await settle();
    expect(state.tasks?.map((task) => task.status)).toEqual(["preparing", "preparing", "queued"]);
  });

  it("lets the Primary do the person's jobs itself, each on its own branch", async () => {
    const { engine, projectId, settle } = await setup();
    const project = (await engine.projection()).projects.find((entry) => entry.projectId === projectId);
    await send(engine, {
      type: "worktree.import",
      worktreeId: stableId("checkout"),
      projectId,
      path: project?.path ?? "",
      branch: "main",
      kind: "checkout",
    } as RuntimeCommand);
    for (const taskId of ["p1", "p2"])
      await send(engine, {
        type: "task.assign",
        task: { taskId, buddyId: "b1", projectId, kind: "job", goal: `Fix ${taskId}`, origin: { kind: "buddy" } },
      });
    for (const worktree of (await settle()).worktrees)
      if (worktree.status !== "ready")
        await send(engine, {
          type: "worktree.status",
          worktreeId: worktree.worktreeId,
          status: "ready",
        } as RuntimeCommand);
    const state = await settle();
    expect(state.tasks?.map((task) => task.status)).toEqual(["working", "working"]);
    const places = state.tasks?.map((task) => task.worktreeId);
    expect(new Set([...(places ?? []), stableId("checkout")]).size).toBe(3);
    expect(state.queuedMessages).toHaveLength(2);
    for (const { context } of state.queuedMessages ?? []) expect(context).not.toContain("Do not edit files yourself");
  });

  it("runs one of the Primary's own jobs at a time in a project's checkout, so its tools always find the right job", async () => {
    const { engine, projectId, settle } = await setup();
    const state0 = await engine.projection();
    // The first buddy made is the Primary; it works in the project's checkout.
    expect(state0.buddies?.find((buddy) => buddy.buddyId === "b1")?.role).toBe("primary");
    const project = state0.projects.find((entry) => entry.projectId === projectId);
    await send(engine, {
      type: "worktree.import",
      worktreeId: stableId("checkout"),
      projectId,
      path: project?.path ?? "",
      branch: "main",
      kind: "checkout",
    } as RuntimeCommand);
    for (const taskId of ["p1", "p2"])
      await send(engine, {
        type: "task.assign",
        task: { taskId, buddyId: "b1", projectId, kind: "job", goal: `Job ${taskId}`, origin: { kind: "routine" } },
      });
    const state = await settle();
    expect(state.tasks?.map((task) => [task.taskId, task.status])).toEqual([
      ["p1", "working"],
      ["p2", "queued"],
    ]);
  });

  it("keeps a new Primary job out of the checkout while a review of the last one reads it", async () => {
    const { engine, projectId, runtime, settle } = await setup();
    const project = (await engine.projection()).projects.find((entry) => entry.projectId === projectId);
    await send(engine, {
      type: "worktree.import",
      worktreeId: stableId("checkout"),
      projectId,
      path: project?.path ?? "",
      branch: "main",
      kind: "checkout",
    } as RuntimeCommand);
    await send(engine, {
      type: "buddy.handoff.set",
      buddyId: "b1",
      rule: { ruleId: "r1", when: "finished", to: "b2", action: "check", maxRounds: 2, enabled: true },
    });
    await send(engine, {
      type: "task.assign",
      task: { taskId: "p1", buddyId: "b1", projectId, kind: "job", goal: "Job p1", origin: { kind: "routine" } },
    });
    await runtime();
    await runtime({ taskId: "p1", summary: "Done p1." });
    await send(engine, {
      type: "task.assign",
      task: { taskId: "p2", buddyId: "b1", projectId, kind: "job", goal: "Job p2", origin: { kind: "routine" } },
    });
    await settle();
    const state = await runtime();
    const review = state.tasks?.find((task) => task.parentTaskId === "p1");
    expect(review?.worktreeId).toBe(stableId(`buddy-worktree:${review?.taskId}`));
    expect(state.threads.find((thread) => thread.threadId === review?.threadId)?.permissionMode).toBe("read-only");
    expect(["preparing", "working", "needs_you"]).toContain(review?.status);
    expect(state.tasks?.find((task) => task.taskId === "p2")?.status).toBe("queued");
  });

  it("makes a failed worktree again once, and again on Try again, instead of failing the job at once", async () => {
    const { engine, projectId, settle } = await setup();
    await send(engine, {
      type: "task.assign",
      task: { taskId: "w1", buddyId: "b2", projectId, kind: "job", goal: "Fix it", origin: { kind: "chat" } },
    });
    let state = await settle();
    const worktreeId = state.tasks?.[0]?.worktreeId ?? state.worktrees.at(-1)?.worktreeId ?? "";
    const fail = () =>
      send(engine, { type: "worktree.status", worktreeId, status: "failed" } as RuntimeCommand).then(settle);
    // A first failure: made again, the job still preparing.
    state = await fail();
    expect(state.worktrees.find((entry) => entry.worktreeId === worktreeId)?.status).toBe("queued");
    expect(state.tasks?.[0]?.status).toBe("preparing");
    // Failing again in the same attempt ends the job.
    state = await fail();
    expect(state.tasks?.[0]?.status).toBe("failed");
    // Try again makes it once more. A step is named by the millisecond the job last changed, so that the same step is
    // never taken twice. All of the above can fit in one millisecond, which no person's click does, so let it pass.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await send(engine, { type: "task.retry", taskId: "w1" });
    // Remaking the worktree takes a few reactor passes; a busy machine can need more than settle's fixed rounds.
    await expect
      .poll(async () => {
        state = await settle();
        return state.worktrees.find((entry) => entry.worktreeId === worktreeId)?.status;
      })
      .toBe("queued");
    expect(state.tasks?.[0]?.status).toBe("preparing");
  });

  it("forgets a worktree retry once the job is no longer preparing", async () => {
    const { engine, reactor, projectId, settle } = await setup();
    const retries = (reactor as unknown as { worktreeRetries: Set<string> }).worktreeRetries;
    await send(engine, {
      type: "task.assign",
      task: { taskId: "w2", buddyId: "b2", projectId, kind: "job", goal: "Fix it", origin: { kind: "chat" } },
    });
    let state = await settle();
    const worktreeId = state.tasks?.[0]?.worktreeId ?? state.worktrees.at(-1)?.worktreeId ?? "";
    await send(engine, { type: "worktree.status", worktreeId, status: "failed" } as RuntimeCommand);
    state = await settle();
    expect(state.tasks?.[0]?.status).toBe("preparing");
    expect(retries.size).toBe(1);
    await send(engine, { type: "task.cancel", taskId: "w2" });
    state = await settle();
    expect(state.tasks?.[0]?.status).not.toBe("preparing");
    expect(retries.size).toBe(0);
  });

  it("stops a job whose agent runs one turn past the limit, and says why", async () => {
    let clock = Date.now();
    const { engine, projectId, settle, runtime } = await setup({ now: () => new Date(clock), checkEveryMs: 5 });
    await send(engine, {
      type: "task.assign",
      task: { taskId: "t1", buddyId: "b1", projectId, kind: "job", goal: "Refactor", origin: { kind: "chat" } },
    });
    let state = await runtime();
    const threadId = state.tasks?.[0]?.threadId as string;
    await send(engine, {
      type: "thread.status",
      threadId,
      status: "working",
      turnId: "00000000-0000-4000-8000-0000000000aa",
    } as RuntimeCommand);
    state = await settle();
    expect(state.tasks?.[0]?.status).toBe("working");

    clock += 91 * 60_000;
    await new Promise((resolve) => setTimeout(resolve, 30));
    state = await settle();
    expect(state.tasks?.[0]).toMatchObject({
      status: "failed",
      needs: { kind: "stuck", text: expect.stringContaining("over 90 minutes") },
    });
  });

  /** A job whose agent handed in its work and stopped, with the save of its last turn's files still going. */
  async function stoppedJob() {
    const listeners = new Set<(threadId: string) => void>();
    let saving = false;
    const changes = {
      savingChanges: () => saving,
      onChangesSaved: (listener: (threadId: string) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    // The regular check is far off, so only the end of the save can take the job on.
    const { engine, projectId, settle, runtime } = await setup({ changes, checkEveryMs: 60_000 });
    await send(engine, {
      type: "task.assign",
      task: { taskId: "t1", buddyId: "b1", projectId, kind: "job", goal: "Add hello.txt", origin: { kind: "chat" } },
    });
    const task = (await runtime()).tasks?.[0];
    const threadId = task?.threadId as string;
    const turn = (status: "working" | "idle") =>
      send(engine, { type: "thread.status", threadId, status, providerTurnId: "turn-2" } as RuntimeCommand);
    await turn("working");
    await send(engine, { type: "task.finish", taskId: "t1", summary: "Added hello.txt." });
    saving = true;
    await turn("idle");
    // The turn ended, but its files are not saved yet: no result.
    expect((await settle()).tasks?.[0]?.status).toBe("working");
    const saved = async () => {
      saving = false;
      for (const listener of listeners) listener(threadId);
      return (await settle()).tasks?.[0];
    };
    return { engine, threadId, worktreeId: task?.worktreeId, saved };
  }

  it("waits for the last turn's files to be saved before counting them", async () => {
    const { engine, threadId, worktreeId, saved } = await stoppedJob();
    await send(engine, {
      type: "thread.checkpoint",
      checkpoint: {
        checkpointId: "00000000-0000-4000-8000-0000000000c1",
        threadId,
        worktreeId,
        turnId: "turn-2",
        startTree: "a".repeat(40),
        endTree: "b".repeat(40),
        files: [{ path: "hello.txt", kind: "added", additions: 1, deletions: 0, binary: false }],
        fileCount: 1,
        additions: 1,
        deletions: 0,
      },
    } as RuntimeCommand);
    expect(await saved()).toMatchObject({ status: "ready", result: { files: 1, insertions: 1 } });
  });

  it("finishes a job at once when its last turn changed no files", async () => {
    const { saved } = await stoppedJob();
    const started = performance.now();
    expect(await saved()).toMatchObject({ status: "ready", result: { files: 0 } });
    // It used to sit out 15 seconds for a snapshot that never came, then wait for the next regular check.
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("holds a job while a sub-agent of its idle chat works, but not one that is stuck", async () => {
    let clock = Date.now();
    const { engine, projectId, settle, runtime } = await setup({ now: () => new Date(clock), checkEveryMs: 5 });
    await send(engine, {
      type: "task.assign",
      task: { taskId: "t1", buddyId: "b1", projectId, kind: "job", goal: "Build it", origin: { kind: "chat" } },
    });
    const threadId = (await runtime()).tasks?.[0]?.threadId as string;
    const helper = (activityId: string, status: "running" | "completed") =>
      send(engine, {
        type: "thread.activity",
        activity: { activityId, threadId, kind: "tool", title: "Helper", subAgent: "Write the tests", status },
      } as RuntimeCommand);
    const finish = async (activityId: string) => {
      await send(engine, { type: "thread.status", threadId, status: "working", providerTurnId: activityId } as never);
      await helper(activityId, "running");
      await send(engine, { type: "task.finish", taskId: "t1", summary: "Built it." });
      await send(engine, { type: "thread.status", threadId, status: "idle", providerTurnId: activityId } as never);
      return (await settle()).tasks?.[0]?.status;
    };
    expect(await finish("helper-1")).toBe("working");
    await helper("helper-1", "completed");
    expect((await settle()).tasks?.[0]?.status).toBe("ready");

    await send(engine, { type: "task.revise", taskId: "t1", note: "Add docs" });
    await settle();
    expect(await finish("helper-2")).toBe("working");
    clock += 91 * 60_000;
    await expect.poll(async () => (await settle()).tasks?.[0]?.status).toBe("ready");
  });

  it("does not finish a job whose change was stopped before it reached the agent", async () => {
    const { engine, projectId, settle, runtime } = await setup();
    await send(engine, {
      type: "task.assign",
      task: { taskId: "t1", buddyId: "b1", projectId, kind: "job", goal: "Build it", origin: { kind: "chat" } },
    });
    const threadId = (await runtime({ taskId: "t1", summary: "Built it." })).tasks?.[0]?.threadId as string;
    expect((await settle()).tasks?.[0]?.status).toBe("ready");
    await send(engine, { type: "task.revise", taskId: "t1", note: "Add docs" });
    // Sending it makes the chat work. Stop then lands before the agent has started a turn on it.
    expect((await settle()).threads.find((thread) => thread.threadId === threadId)?.status).toBe("working");
    await send(engine, {
      type: "thread.message",
      message: { messageId: "m-revise", threadId, role: "user", text: "Add docs" },
    } as RuntimeCommand);
    await send(engine, { type: "thread.status", threadId, status: "idle" } as RuntimeCommand);
    const note = "You stopped it before it got its last message. Steer it to send the change again, or drop it";
    expect((await settle()).tasks?.[0]).toMatchObject({ status: "needs_you", needs: { kind: "stuck", text: note } });
    // Asking again goes on, also when the person types it in the job's own chat.
    await send(engine, { type: "thread.send", threadId, text: "Add docs, please" } as RuntimeCommand);
    expect((await settle()).tasks?.[0]).toMatchObject({ status: "working" });
    const turn = (status: "working" | "idle") =>
      send(engine, { type: "thread.status", threadId, status, providerTurnId: "typed" } as RuntimeCommand);
    await turn("working");
    await send(engine, { type: "task.finish", taskId: "t1", summary: "Added docs." });
    await turn("idle");
    expect((await settle()).tasks?.[0]).toMatchObject({ status: "ready", result: { summary: "Added docs." } });
  });

  it("refuses more jobs than a buddy may hold open", async () => {
    const { engine, projectId } = await setup();
    await send(engine, { type: "buddies.pause" } as RuntimeCommand);
    for (let index = 0; index < MAX_OPEN_JOBS; index += 1)
      await send(engine, {
        type: "task.assign",
        task: {
          taskId: `t${index}`,
          buddyId: "b1",
          projectId,
          kind: "job",
          goal: `Job ${index}`,
          origin: { kind: "chat" },
        },
      });
    const refused = await send(engine, {
      type: "task.assign",
      task: { taskId: "t-over", buddyId: "b1", projectId, kind: "job", goal: "One more", origin: { kind: "chat" } },
    });
    expect(refused).toMatchObject({ status: "rejected", error: { code: "job_limit" } });
  });

  it("starts nothing while buddies are paused", async () => {
    const { engine, projectId, settle } = await setup();
    await send(engine, { type: "buddies.pause" });
    await send(engine, {
      type: "task.assign",
      task: { taskId: "t1", buddyId: "b1", projectId, kind: "job", goal: "Job", origin: { kind: "chat" } },
    });
    expect((await settle()).tasks?.[0]?.status).toBe("queued");
  });
});

describe("TaskReactor approvals", () => {
  const settings = (engine: Engine, buddyId: string, permissionMode: string) =>
    send(engine, { type: "buddy.update", buddyId, changes: { permissionMode } } as RuntimeCommand);
  const responses = async (engine: Engine) =>
    (await engine.eventsOfTypes(["thread.respond.requested"])).map(({ event }) => event);

  /** Runs a job up to an approval its agent asked for, as the provider reports it. */
  async function asking(test: Awaited<ReturnType<typeof setup>>, options: { origin?: Record<string, unknown> } = {}) {
    const { engine, projectId, settle } = test;
    await send(engine, {
      type: "task.assign",
      task: {
        taskId: "t1",
        buddyId: "b1",
        projectId,
        kind: "job",
        goal: "Add a login page",
        origin: options.origin ?? { kind: "chat" },
      },
    } as RuntimeCommand);
    for (const worktree of (await settle()).worktrees)
      if (worktree.status !== "ready")
        await send(engine, {
          type: "worktree.status",
          worktreeId: worktree.worktreeId,
          status: "ready",
        } as RuntimeCommand);
    const threadId = (await settle()).tasks?.[0]?.threadId as string;
    await send(engine, {
      type: "thread.status",
      threadId,
      status: "working",
      capabilities: { permissionSwitch: "in-session" },
    } as RuntimeCommand);
    await request(engine, threadId, "approval", "0");
    await send(engine, { type: "thread.status", threadId, status: "waiting" } as RuntimeCommand);
    return { threadId, state: await settle() };
  }
  const request = (engine: Engine, threadId: string, kind: "approval" | "user-input", requestId: string) =>
    send(engine, {
      type: "thread.request",
      request: { requestId, threadId: ThreadId.parse(threadId), kind, payload: { toolName: "Bash" } },
    } as RuntimeCommand);

  it("lets the waiting step go on, in the same chat, when the person gives the buddy full access", async () => {
    const test = await setup();
    const { engine, settle } = test;
    await settings(engine, "b1", "supervised");
    const { threadId, state } = await asking(test);
    expect(state.tasks?.[0]).toMatchObject({ status: "needs_you", needs: { kind: "approval" } });
    expect(await responses(engine)).toEqual([]);

    await settings(engine, "b1", "full-access");
    expect((await settle()).tasks?.[0]?.status).toBe("working");
    // A second look, before the agent took the answer, does not answer again.
    await send(engine, { type: "buddies.pause" });
    await settle();
    expect(await responses(engine)).toMatchObject([{ threadId, requestId: "0", decision: { approved: true } }]);
    expect(await engine.eventsOfTypes(["thread.stop.requested", "thread.interrupt.requested"])).toEqual([]);

    // The next message moves the chat itself to full access.
    await send(engine, { type: "task.revise", taskId: "t1", note: "Use the new header" });
    const queued = (await settle()).queuedMessages?.filter((message) => message.threadId === threadId);
    expect(queued?.at(-1)?.permissionMode).toBe("full-access");
  });

  it("leaves questions and app drafts to the person when a buddy gets full access", async () => {
    const test = await setup();
    const { engine, settle } = test;
    await settings(engine, "b1", "supervised");
    const { threadId } = await asking(test);
    await request(engine, threadId, "user-input", "zli-ask-1");
    await request(engine, threadId, "approval", `${APP_DRAFT_PREFIX}1`);
    await settings(engine, "b1", "full-access");
    const state = await settle();
    expect((await responses(engine)).map((event) => (event as { requestId: string }).requestId)).toEqual(["0"]);
    expect(await engine.eventsOfTypes(["thread.user-input.requested"])).toEqual([]);
    expect(state.tasks?.[0]?.status).toBe("needs_you");
  });

  it("lets a buddy's own chat go on too when the buddy gets full access", async () => {
    const { engine, projectId, settle } = await setup();
    await settings(engine, "b1", "supervised");
    const worktreeId = stableId("chat-tree");
    const threadId = stableId("chat");
    await send(engine, {
      type: "worktree.import",
      worktreeId,
      projectId,
      path: (await settle()).projects[0]?.path,
      branch: "HEAD",
      kind: "checkout",
    } as RuntimeCommand);
    await send(engine, {
      type: "thread.start",
      threadId,
      worktreeId,
      provider: "claude-code",
      cwd: "unused",
      permissionMode: "supervised",
      unattended: true,
    } as RuntimeCommand);
    await send(engine, { type: "buddy.chat.thread", buddyId: "b1", threadId } as RuntimeCommand);
    await send(engine, { type: "thread.status", threadId, status: "working" } as RuntimeCommand);
    await request(engine, threadId, "approval", "0");
    await send(engine, { type: "thread.status", threadId, status: "waiting" } as RuntimeCommand);
    await settle();
    expect(await responses(engine)).toEqual([]);
    await settings(engine, "b1", "full-access");
    await settle();
    expect(await responses(engine)).toMatchObject([{ threadId, decision: { approved: true } }]);
  });

  it("holds a job to the buddy that asked for it, until the person says otherwise", async () => {
    const test = await setup();
    const { engine, settle } = test;
    await settings(engine, "b2", "supervised");
    await send(engine, { type: "buddy.chat.thread", buddyId: "b2", threadId: "tester-chat" } as RuntimeCommand);
    const { state } = await asking(test, { origin: { kind: "buddy", threadId: "tester-chat" } });
    expect(state.threads.at(-1)?.permissionMode).toBe("supervised");
    expect(state.tasks?.[0]?.needs?.text).toBe("Waiting for your OK: the buddy that gave it this job asks first");
    expect(await responses(engine)).toEqual([]);
    await settings(engine, "b1", "full-access");
    await settle();
    expect(await responses(engine)).toHaveLength(1);

    // That go was for the turn it waited in. A note from the buddy that asks first starts one that asks again.
    const threadId = state.tasks?.[0]?.threadId as string;
    await send(engine, { type: "task.revise", taskId: "t1", note: "Also remove the old page" });
    const queued = (await settle()).queuedMessages?.filter((message) => message.threadId === threadId);
    expect(queued?.at(-1)?.permissionMode).toBe("supervised");
    await send(engine, { type: "thread.request.resolved", threadId, requestId: "0" } as RuntimeCommand);
    for (const status of ["idle", "working"])
      await send(engine, { type: "thread.status", threadId, status } as RuntimeCommand);
    await request(engine, threadId, "approval", "1");
    await send(engine, { type: "thread.status", threadId, status: "waiting" } as RuntimeCommand);
    expect((await settle()).tasks?.[0]?.status).toBe("needs_you");
    expect(await responses(engine)).toHaveLength(1);
  });
});

describe("TaskReactor learning and budget", () => {
  it("keeps the person's answers and change requests as lessons, at once", async () => {
    const { engine, projectId, runtime } = await setup();
    await send(engine, {
      type: "task.assign",
      task: { taskId: "t1", buddyId: "b1", projectId, kind: "job", goal: "Add a dark mode", origin: { kind: "chat" } },
    });
    await runtime();
    await send(engine, { type: "task.question.ask", taskId: "t1", questionId: "q1", text: "Which color for dark?" });
    await send(engine, { type: "task.question.answer", taskId: "t1", questionId: "q1", answer: "Charcoal, not black" });
    await runtime({ taskId: "t1", summary: "Added it." });
    await send(engine, { type: "task.revise", taskId: "t1", note: "Use our tokens instead of raw hex colors" });
    const state = await runtime();
    const memory = state.buddies?.find((buddy) => buddy.buddyId === "b1")?.memory ?? [];
    expect(memory.map((note) => note.text)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Charcoal, not black"),
        expect.stringContaining("Use our tokens instead of raw hex colors"),
      ]),
    );
    expect(memory.every((note) => note.source === "you" && note.projectId === projectId)).toBe(true);
  });

  it("holds a buddy's new jobs once its week's spending passes its budget", async () => {
    const { engine, projectId, runtime } = await setup();
    await send(engine, {
      type: "task.assign",
      task: { taskId: "t1", buddyId: "b1", projectId, kind: "job", goal: "First job", origin: { kind: "chat" } },
    });
    await runtime();
    await send(engine, {
      type: "task.result",
      taskId: "t1",
      result: {
        summary: "Done.",
        files: 1,
        insertions: 1,
        deletions: 0,
        screenshots: [],
        costUsd: 6,
        durationMs: 1,
        overlaps: [],
      },
    });
    await send(engine, { type: "buddy.update", buddyId: "b1", changes: { budgetUsd: 5 } });
    await send(engine, {
      type: "task.assign",
      task: { taskId: "t2", buddyId: "b1", projectId, kind: "job", goal: "Second job", origin: { kind: "chat" } },
    });
    let state = await runtime();
    expect(state.tasks?.find((task) => task.taskId === "t2")?.status).toBe("queued");
    // Raising the limit lets it start.
    await send(engine, { type: "buddy.update", buddyId: "b1", changes: { budgetUsd: 0 } });
    state = await runtime();
    expect(state.buddies?.find((buddy) => buddy.buddyId === "b1")?.budgetUsd).toBeUndefined();
    expect(state.tasks?.find((task) => task.taskId === "t2")?.status).toBe("working");
  });
});

describe("TaskReactor take over", () => {
  it("stops the buddy's turn while the person drives, and tells it where they left off", async () => {
    const { engine, projectId, runtime, settle } = await setup();
    await send(engine, {
      type: "task.assign",
      task: { taskId: "t1", buddyId: "b1", projectId, kind: "job", goal: "Compare plans", origin: { kind: "chat" } },
    });
    let state = await runtime();
    const threadId = state.tasks?.find((task) => task.taskId === "t1")?.threadId as string;
    await send(engine, { type: "task.takeover", taskId: "t1" });
    state = await runtime();
    expect(state.tasks?.find((task) => task.taskId === "t1")).toMatchObject({
      status: "needs_you",
      needs: { kind: "takeover" },
    });
    await send(engine, { type: "task.handback", taskId: "t1", note: "The browser is now on https://example.com/cart" });
    state = await settle();
    expect(state.tasks?.find((task) => task.taskId === "t1")?.status).toBe("working");
    // The note went to its chat as a new turn: the chat was idle while the person drove, and works again.
    expect(state.threads.find((thread) => thread.threadId === threadId)?.status).toBe("working");
  });
});

describe("TaskReactor team coordination", () => {
  async function team(setupResult: Awaited<ReturnType<typeof setup>>, plan: Record<string, unknown>[], text = "Build") {
    const { engine, projectId } = setupResult;
    await send(engine, { type: "buddies.team", team: { autoStart: true, reviewRounds: 0, maxParallel: 4 } });
    await send(engine, { type: "goal.create", goal: { goalId: "g", buddyId: "b1", projectId, text, team: {} } });
    return send(engine, { type: "goal.plan.submit", goalId: "g", plan } as RuntimeCommand);
  }

  it("stops a task's turn at its spending limit and lets it go on under a higher one", async () => {
    const context = await setup();
    const { engine, runtime, settle } = context;
    await team(context, [{ planTaskId: "a", title: "API", buddyId: "b2", budgetUsd: 0.05 }]);
    let state = await runtime();
    const threadId = state.tasks?.find((task) => task.taskId === "a")?.threadId as string;
    await send(engine, {
      type: "thread.status",
      threadId,
      status: "working",
      providerTurnId: "turn-2",
    } as RuntimeCommand);
    await send(engine, { type: "thread.usage", threadId, turnId: "turn-2", usage: { costUsd: 0.1 } } as RuntimeCommand);
    state = await settle();
    expect(state.tasks?.find((task) => task.taskId === "a")).toMatchObject({
      status: "needs_you",
      needs: { kind: "budget", text: expect.stringContaining("$0.10 of its $0.05 limit") },
    });
    await send(engine, { type: "thread.status", threadId, status: "idle", providerTurnId: "turn-2" } as RuntimeCommand);

    // A limit at or under what it spent cannot let it go on.
    const low = await send(engine, { type: "goal.task.budget", goalId: "g", taskId: "a", budgetUsd: 0.08 });
    expect(low.status).toBe("rejected");
    expect(low.error?.message).toContain("$0.10");
    await send(engine, { type: "goal.task.budget", goalId: "g", taskId: "a", budgetUsd: 1 });
    state = await settle();
    expect(state.goals?.[0]?.team?.plan[0]?.budgetUsd).toBe(1);
    expect(state.tasks?.find((task) => task.taskId === "a")?.status).toBe("working");
    // It was told to carry on: the idle chat takes the note as a new turn.
    expect(state.threads.find((thread) => thread.threadId === threadId)?.status).toBe("working");
  });

  it("lets a budget-stopped task go on after a restart stopped its chat", async () => {
    const context = await setup();
    const { engine, runtime, settle } = context;
    await team(context, [{ planTaskId: "a", title: "API", buddyId: "b2", budgetUsd: 0.05 }]);
    let state = await runtime();
    const threadId = state.tasks?.find((task) => task.taskId === "a")?.threadId as string;
    await send(engine, {
      type: "thread.status",
      threadId,
      status: "working",
      providerTurnId: "turn-2",
    } as RuntimeCommand);
    await send(engine, { type: "thread.usage", threadId, turnId: "turn-2", usage: { costUsd: 0.1 } } as RuntimeCommand);
    await settle();
    await send(engine, { type: "thread.provider-session", threadId, providerSessionId: "conv-1" } as RuntimeCommand);
    // ZLI restarted: the chat lost its live session and was marked stopped, though nobody stopped it.
    await send(engine, { type: "thread.status", threadId, status: "stopped" } as RuntimeCommand);
    state = await settle();
    expect(state.tasks?.find((task) => task.taskId === "a")?.status).toBe("needs_you");
    await send(engine, { type: "goal.task.budget", goalId: "g", taskId: "a", budgetUsd: 1 });
    state = await settle();
    expect(state.tasks?.find((task) => task.taskId === "a")?.status).toBe("working");
    expect(state.queuedMessages?.find((message) => message.threadId === threadId)?.text).toContain(
      "raised your spending limit",
    );
    expect(await engine.eventsOfTypes(["thread.resume.requested"])).toHaveLength(1);
  });

  it("counts what running team jobs reported against the team budget, not only finished ones", async () => {
    const context = await setup();
    const { engine, runtime, settle } = context;
    await send(engine, {
      type: "buddies.team",
      team: { autoStart: true, reviewRounds: 0, maxParallel: 1, budgetUsd: 1 },
    });
    await send(engine, {
      type: "goal.create",
      goal: { goalId: "g", buddyId: "b1", projectId: context.projectId, text: "Build", team: {} },
    });
    await send(engine, {
      type: "goal.plan.submit",
      goalId: "g",
      plan: [
        { planTaskId: "a", title: "API", buddyId: "b2" },
        { planTaskId: "b", title: "Client", buddyId: "b1" },
      ],
    });
    let state = await runtime();
    const threadId = state.tasks?.find((task) => task.taskId === "a")?.threadId as string;
    await send(engine, { type: "thread.usage", threadId, turnId: "turn-1", usage: { costUsd: 1.5 } } as RuntimeCommand);
    // The first job is dropped mid-way: the team still spent what it reported.
    await send(engine, { type: "goal.task.drop", goalId: "g", taskId: "a" });
    state = await settle();
    expect(state.tasks?.find((task) => task.taskId === "b")?.status).toBe("queued");
  });

  it("records the checks a job's chat ran, and fails a team task whose claim the record contradicts", async () => {
    const context = await setup();
    const { engine, projectId, runtime, settle } = context;
    await send(engine, {
      type: "task.assign",
      task: { taskId: "solo", buddyId: "b1", projectId, kind: "job", goal: "Fix it", origin: { kind: "chat" } },
    });
    await team(context, [{ planTaskId: "a", title: "API", buddyId: "b2" }]);
    let state = await runtime();
    for (const task of state.tasks ?? [])
      await send(engine, {
        type: "thread.activity",
        activity: {
          activityId: `run-${task.taskId}`,
          threadId: task.threadId,
          kind: "command",
          title: "Run the tests",
          command: "pnpm test",
          status: "failed",
          detail: "1 failing: saves the theme",
        },
      } as RuntimeCommand);
    for (const taskId of ["solo", "a"])
      await send(engine, {
        type: "task.finish",
        taskId,
        summary: "Done, tests pass.",
        checks: [{ command: "pnpm test", passed: true }],
      });
    for (const thread of (await settle()).threads)
      await send(engine, { type: "thread.status", threadId: thread.threadId, status: "idle" } as RuntimeCommand);
    state = await settle();
    // Outside a team the result keeps both: the claim, and the run ZLI saw.
    expect(state.tasks?.find((task) => task.taskId === "solo")).toMatchObject({
      status: "ready",
      result: { checks: [{ command: "pnpm test", passed: true }], ran: [{ command: "pnpm test", passed: false }] },
    });
    expect(state.tasks?.find((task) => task.taskId === "a")).toMatchObject({
      status: "failed",
      needs: { text: expect.stringContaining("said pnpm test passed, but the last run ZLI saw failed: 1 failing") },
    });
  });

  it("still holds a retried task to the failed checks of an earlier chat whose steps left memory", async () => {
    const context = await setup();
    const { engine, runtime, settle } = context;
    await team(context, [{ planTaskId: "a", title: "API", buddyId: "b2" }]);
    const taskA = (state: RuntimeProjection) => state.tasks?.find((task) => task.taskId === "a");
    const claim = {
      type: "task.finish" as const,
      taskId: "a",
      summary: "Done, tests pass.",
      checks: [{ command: "pnpm test", passed: true }],
    };
    let state = await runtime();
    const first = taskA(state)?.threadId as string;
    await send(engine, {
      type: "thread.activity",
      activity: {
        activityId: "run-a",
        threadId: first,
        kind: "command",
        title: "Run the tests",
        command: "pnpm test",
        status: "failed",
        detail: "1 failing: saves the theme",
      },
    } as RuntimeCommand);
    await send(engine, { type: "task.status", taskId: "a", status: "failed" });
    await send(engine, { type: "thread.status", threadId: first, status: "idle" } as RuntimeCommand);
    await settle();
    const tomorrow = Date.now() + 24 * 60 * 60_000;
    expect(await engine.parkSteps((projection) => parkableThreads(projection, tomorrow))).toBe(1);

    await send(engine, { type: "task.retry", taskId: "a" });
    state = await runtime();
    expect(taskA(state)?.threadId).not.toBe(first);
    await send(engine, claim);
    await send(engine, { type: "thread.status", threadId: taskA(state)?.threadId, status: "idle" } as RuntimeCommand);
    state = await settle();
    expect(taskA(state)).toMatchObject({
      status: "failed",
      needs: { text: expect.stringContaining("said pnpm test passed, but the last run ZLI saw failed: 1 failing") },
    });

    // The second attempt fixes the tests and goes quiet; then someone writes in the first chat, which takes a step.
    const ran = (threadId: string | undefined, command: string) =>
      send(engine, {
        type: "thread.activity",
        activity: {
          activityId: `${threadId}:${command}`,
          threadId,
          kind: "command",
          title: command,
          status: "completed",
        },
      } as RuntimeCommand);
    await ran(taskA(state)?.threadId, "pnpm test");
    expect(await engine.parkSteps((projection) => parkableThreads(projection, tomorrow))).toBe(1);
    await ran(first, "git status");
    await send(engine, { type: "task.retry", taskId: "a" });
    state = await runtime();
    await send(engine, claim);
    await send(engine, { type: "thread.status", threadId: taskA(state)?.threadId, status: "idle" } as RuntimeCommand);
    // The last run of the tests passed, whichever chat's steps are in memory.
    expect(taskA(await settle())?.status).toBe("ready");
  });

  it("drops a task with what waits on it only when asked to, and runs the same team goal once", async () => {
    const context = await setup();
    const { engine, projectId, settle } = context;
    await team(context, [
      { planTaskId: "a", title: "API", buddyId: "b2" },
      { planTaskId: "b", title: "Client", buddyId: "b1", dependsOn: ["a"] },
      { planTaskId: "c", title: "Tests", buddyId: "b2", dependsOn: ["b"] },
      { planTaskId: "d", title: "Docs", buddyId: "b2" },
    ]);
    await settle();
    const refused = await send(engine, { type: "goal.task.drop", goalId: "g", taskId: "a" });
    expect(refused.status).toBe("rejected");
    expect(refused.error?.message).toContain("“Client”, “Tests” wait on this task");
    await send(engine, { type: "goal.task.drop", goalId: "g", taskId: "a", cascade: true });
    const state = await settle();
    expect(state.goals?.[0]?.team?.plan.map((item) => item.planTaskId)).toEqual(["d"]);
    expect(["a", "b", "c"].map((taskId) => state.tasks?.find((task) => task.taskId === taskId)?.status)).toEqual([
      "cancelled",
      "cancelled",
      "cancelled",
    ]);

    const again = await send(engine, {
      type: "goal.create",
      goal: { goalId: "g2", buddyId: "b1", projectId, text: "  build ", team: {} },
    });
    expect(again.status).toBe("rejected");
    expect(again.error?.message).toContain("already working on");
    await send(engine, { type: "goal.stop", goalId: "g" });
    const after = await send(engine, {
      type: "goal.create",
      goal: { goalId: "g3", buddyId: "b1", projectId, text: "Build", team: {} },
    });
    expect(after.status).toBe("accepted");
  });
});

describe("budgetReserved", () => {
  const now = new Date("2026-11-19T12:00:00.000Z");
  const buddy = { buddyId: "b1", budgetUsd: 10 } as never;
  const finished = (taskId: string, costUsd: number) => ({
    taskId,
    buddyId: "b1",
    updatedAt: "2026-11-19T10:00:00.000Z",
    endedAt: "2026-11-19T10:00:00.000Z",
    result: { costUsd },
  });
  it("counts running jobs at the week's average cost, so jobs side by side do not overshoot together", () => {
    const state = { tasks: [finished("t1", 4)] } as unknown as RuntimeProjection;
    // 4 spent; one running job at about 4 leaves room, a second running one would reach 12.
    expect(budgetReserved(state, buddy, 1, now)).toBe(false);
    expect(budgetReserved(state, buddy, 2, now)).toBe(true);
  });
  it("holds nothing back with no running jobs or no budget", () => {
    const state = { tasks: [finished("t1", 4)] } as unknown as RuntimeProjection;
    expect(budgetReserved(state, buddy, 0, now)).toBe(false);
    expect(budgetReserved(state, { buddyId: "b1" } as never, 3, now)).toBe(false);
  });
  it("runs one job at a time while no job this week has reported a cost", () => {
    const state = { tasks: [] } as unknown as RuntimeProjection;
    expect(budgetReserved(state, buddy, 0, now)).toBe(false);
    expect(budgetReserved(state, buddy, 1, now)).toBe(true);
  });
  it("counts a new buddy's running jobs at the team's average", () => {
    const state = { tasks: [{ ...finished("t1", 6), buddyId: "b2" }] } as unknown as RuntimeProjection;
    // Nothing spent by b1; one running job at the team's 6 leaves room, a second would reach 12.
    expect(budgetReserved(state, buddy, 1, now)).toBe(false);
    expect(budgetReserved(state, buddy, 2, now)).toBe(true);
  });
  it("counts what a failed job spent", () => {
    const failed = {
      taskId: "t2",
      buddyId: "b1",
      status: "failed",
      threadId: "th2",
      updatedAt: "2026-11-19T11:00:00.000Z",
      endedAt: "2026-11-19T11:00:00.000Z",
    };
    const state = {
      tasks: [finished("t1", 4), failed],
      usage: [{ threadId: "th2", usage: { costUsd: 7 } }],
    } as unknown as RuntimeProjection;
    // 4 + 7 spent is past the budget of 10, so nothing new starts.
    expect(budgetReserved(state, buddy, 0, now)).toBe(true);
    const cheap = { ...state, usage: [{ threadId: "th2", usage: { costUsd: 2 } }] } as unknown as RuntimeProjection;
    // 6 spent at an average of 3: one more job fits, two would reach 12.
    expect(budgetReserved(cheap, buddy, 1, now)).toBe(false);
    expect(budgetReserved(cheap, buddy, 2, now)).toBe(true);
  });
});

describe("a job that runs until it is done", () => {
  const EDIT = { kind: "file-edit", files: ["src/login.ts"] };
  const check = (passed: boolean) => ({
    kind: "command",
    command: "pnpm test",
    detail: passed ? "12 passed" : "1 failed",
    status: passed ? "completed" : "failed",
  });

  /** A job in its first turn, a reader that gives these replies in turn, and the turns its agent takes. */
  async function start(replies: (string | undefined)[], options: Partial<TaskReactorOptions> = {}, extra: object = {}) {
    const asked: string[] = [];
    const made = await setup({
      decide: async (_state, _reader, ask) => {
        asked.push(ask.text);
        return replies.shift();
      },
      ...options,
    });
    const { engine, projectId, settle } = made;
    await send(engine, {
      type: "task.assign",
      task: {
        taskId: "t1",
        buddyId: "b1",
        projectId,
        kind: "job",
        goal: "Fix the login",
        origin: { kind: "buddy" },
        ...extra,
      },
    } as RuntimeCommand);
    for (const worktree of (await settle()).worktrees)
      await send(engine, {
        type: "worktree.status",
        worktreeId: worktree.worktreeId,
        status: "ready",
      } as RuntimeCommand);
    const job = async () => (await settle()).tasks?.find((entry) => entry.taskId === "t1");
    let started = "";
    const threadId = async () => {
      started = (await job())?.threadId as string;
      return started;
    };
    const sent: string[] = [];
    const seen: string[] = [];
    /** The agent takes what waits for it. */
    const take = async () => {
      const chat = await threadId();
      for (const { threadId: to, queueId } of (await engine.projection()).queuedMessages ?? [])
        if (to === chat) await send(engine, { type: "thread.queue.remove", threadId: chat, queueId } as RuntimeCommand);
    };
    cleanup.push(
      engine.subscribe(({ event }) => {
        seen.push(event.type);
        if (event.type === "thread.send.requested") sent.push(event.text);
      }),
    );
    /** Takes what waits in the queue, does these steps and ends the turn. */
    const begin = async (turn: string) => {
      await take();
      const chat = await threadId();
      const status = (value: string) =>
        send(engine, { type: "thread.status", threadId: chat, status: value, providerTurnId: turn } as RuntimeCommand);
      await status("working");
      return async () => {
        await status("idle");
        return job();
      };
    };
    const turn = async (id: string, steps: object[] = [], finish?: string, ends = true) => {
      const end = await begin(id);
      const chat = await threadId();
      for (const [index, step] of steps.entries())
        await send(engine, {
          type: "thread.activity",
          activity: { activityId: `${id}-${index}`, threadId: chat, title: "step", status: "completed", ...step },
        } as RuntimeCommand);
      await send(engine, {
        type: "thread.message",
        message: { messageId: `said-${id}`, threadId: chat, role: "assistant", text: `Turn ${id} is over.` },
      } as RuntimeCommand);
      if (finish) await send(engine, { type: "task.finish", taskId: "t1", summary: finish });
      return ends ? end() : job();
    };
    const chat = () => started;
    return { ...made, asked, sent, seen, job, chat, turn };
  }

  it("shows the checks that count as proof, not every command that names a test", async () => {
    const { turn } = await start(["[[done]]Fixed.[[/done]]"]);
    const read = { kind: "command", command: "cat login.test.ts", detail: "test(...)", status: "completed" };
    const piped = { ...check(true), command: "cd app && pnpm test 2>&1 | tail -5" };
    expect((await turn("1", [EDIT, piped, read], "Fixed."))?.result).toMatchObject({
      proof: "checked",
      ran: [{ command: "pnpm test", passed: true }],
    });
  });

  it("waits for the teammate it gave a part to, and then goes on with what came of it", async () => {
    const { engine, projectId, turn, job, settle, asked } = await start(["[[done]]The docs are written.[[/done]]"]);
    await send(engine, {
      type: "task.assign",
      task: {
        taskId: "part",
        buddyId: "b2",
        projectId,
        kind: "job",
        goal: "Write the docs",
        origin: { kind: "primary" },
        parentTaskId: "t1",
      },
    });
    expect(await turn("1")).toMatchObject({ status: "working" });
    expect(asked).toEqual([]);
    await send(engine, { type: "task.status", taskId: "part", status: "failed" });
    await settle();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("A teammate's part, failed");
    expect(asked[0]).toContain("Write the docs");
    expect((await job())?.tries).toBeUndefined();
  });

  it("goes on after it stopped early, and ends with what proves it", async () => {
    const { turn, sent, asked } = await start([
      "[[next]]Now fix the logout page too.[[/next]]",
      "[[done]]Both pages work.[[/done]]",
    ]);
    const stopped = await turn("1", [EDIT]);
    expect(stopped).toMatchObject({ status: "working", tries: [{ note: "Now fix the logout page too." }] });
    const ended = await turn("2", [EDIT, check(true)], "Fixed login and logout.");
    expect(sent.at(-1)).toContain("Now fix the logout page too.");
    expect(ended).toMatchObject({
      status: "ready",
      result: { summary: "Fixed login and logout.", proof: "checked" },
    });
    expect(asked).toHaveLength(2);
    expect(asked[0]).toContain("Turn 1 is over.");
  });

  it("sends a failed or missing check back without asking the reader", async () => {
    const { turn, sent, asked } = await start(["[[done]]Works.[[/done]]"]);
    await turn("1", [EDIT, check(false)], "Fixed it.");
    expect(sent.at(-1)).toContain("The last check failed: pnpm test");
    await turn("2", [EDIT], "Fixed it now.");
    expect(sent.at(-1)).toContain("Run the tests or checks");
    expect(await turn("3", [check(true)], "Fixed and tested.")).toMatchObject({ status: "ready" });
    expect(asked).toHaveLength(1);
  });

  it("asks the person what only they can settle, and goes on with the answer", async () => {
    const { engine, turn, job, sent, asked } = await start(["[[ask]]Which port?[[/ask]]", "[[done]]Done.[[/done]]"]);
    const waits = await turn("1");
    expect(waits).toMatchObject({
      status: "needs_you",
      needs: { kind: "question" },
      questions: [{ text: "Which port?" }],
    });
    const questionId = waits?.questions[0]?.questionId as string;
    await send(engine, { type: "task.question.answer", taskId: "t1", questionId, answer: "8080" });
    expect(await job()).toMatchObject({ status: "working" });
    expect(asked).toHaveLength(1);
    expect(await turn("2", [], "Uses 8080.")).toMatchObject({ status: "ready", result: { proof: "unchecked" } });
    expect(sent.at(-1)).toContain("8080");
  });

  it("asks before a big step, gives the whole step on a yes, and keeps no lesson from it", async () => {
    const step = `Push the branch. ${"Then look at the page again. ".repeat(12)}Last word.`;
    const { engine, turn, settle, sent } = await start([`[[next]]${step}[[/next]]`, "[[done]]Done.[[/done]]"]);
    const waits = await turn("1");
    expect(waits?.questions[0]).toMatchObject({ options: ["Yes, do it", "No, leave that out"] });
    const questionId = waits?.questions[0]?.questionId as string;
    await send(engine, { type: "task.question.answer", taskId: "t1", questionId, answer: "Yes, do it" });
    await settle();
    await turn("2", [], "Pushed.");
    expect(sent.at(-1)).toContain("Last word.");
    expect((await engine.projection()).buddies?.find((buddy) => buddy.buddyId === "b1")?.memory).toEqual([]);
  });

  it("stops after 8 tries until the person says to keep going", async () => {
    const replies = Array.from({ length: 12 }, (_, index) => `[[next]]Write test ${index + 1}.[[/next]]`);
    const { engine, turn, job, settle } = await start(replies);
    for (let id = 1; id <= 7; id += 1) expect(await turn(`${id}`)).toMatchObject({ status: "working" });
    expect(await turn("8")).toMatchObject({ status: "needs_you", needs: { kind: "stuck" } });
    expect((await job())?.needs?.text).toMatch(/^I tried 8 times/u);
    await send(engine, { type: "task.revise", taskId: "t1", note: "Keep going" });
    expect(await job()).toMatchObject({ status: "working" });
    expect((await turn("9"))?.tries).toHaveLength(1);
    expect((await settle()).buddies?.find((buddy) => buddy.buddyId === "b1")?.memory).toEqual([]);
  });

  it("goes by what it knows when the reader cannot be asked", async () => {
    const finished = await start(["limit"]);
    expect(await finished.turn("1", [EDIT, check(true)], "Fixed.")).toMatchObject({
      status: "ready",
      result: { proof: "checked" },
    });
    const open = await start(["limit", "limit"]);
    expect(await open.turn("1")).toMatchObject({ status: "working", nudged: true });
    expect(await open.turn("2")).toMatchObject({ status: "needs_you", needs: { kind: "stuck" } });
  });

  it("asks the reader once more when its first reply says nothing", async () => {
    const { turn, asked } = await start(["Hm.", "[[done]]Done.[[/done]]"]);
    expect(await turn("1", [], "Looked it up.")).toMatchObject({ status: "ready" });
    expect(asked).toHaveLength(2);
  });

  it("drops a decision that the person wrote past", async () => {
    let answer: (reply: string) => void = () => {};
    const asked: string[] = [];
    const { turn, engine, reactor, job } = await start([], {
      decide: (_state, _reader, ask) => {
        asked.push(ask.text);
        return asked.length === 1
          ? new Promise((resolve) => {
              answer = resolve;
            })
          : Promise.resolve("[[done]]Done.[[/done]]");
      },
    });
    const first = turn("1");
    await expect.poll(() => asked.length).toBe(1);
    // The person writes in the job's chat, and its agent starts on that.
    const chat = (await engine.projection()).tasks?.[0]?.threadId as string;
    await send(engine, {
      type: "thread.status",
      threadId: chat,
      status: "working",
      providerTurnId: "2",
    } as RuntimeCommand);
    answer("[[next]]Delete nothing, add a test.[[/next]]");
    await first;
    await reactor.waitForIdle();
    expect((await job())?.tries).toBeUndefined();
    await send(engine, {
      type: "thread.status",
      threadId: chat,
      status: "idle",
      providerTurnId: "2",
    } as RuntimeCommand);
    expect(await job()).toBeDefined();
    expect(asked).toHaveLength(2);
  });

  it("sends nothing while buddies are paused, and goes on after", async () => {
    const { engine, turn, job, asked } = await start(["[[next]]Add a test.[[/next]]"]);
    await send(engine, { type: "buddies.pause" });
    expect(await turn("1")).toMatchObject({ status: "working" });
    expect(asked).toEqual([]);
    await send(engine, { type: "buddies.resume" });
    expect((await job())?.tries).toHaveLength(1);
  });

  it("sends a step once when ZLI closed before it was noted", async () => {
    const { engine, reactor, turn, job, sent } = await start(["[[next]]Add a test.[[/next]]"]);
    const dispatch = engine.dispatchPromise.bind(engine);
    engine.dispatchPromise = (request) =>
      request.command.type === "task.continue" ? Promise.reject(new Error("closed")) : dispatch(request);
    await turn("1");
    reactor.stop();
    engine.dispatchPromise = dispatch;
    const again = new TaskReactor(engine, {
      providers: async () => providers,
      decide: async () => "[[done]]Done.[[/done]]",
    });
    cleanup.push(() => again.stop());
    await turn("2", [], "Added it.");
    await again.waitForIdle();
    expect(await job()).toMatchObject({ status: "ready" });
    expect(sent.filter((text) => text.includes("Add a test."))).toHaveLength(1);
  });

  it("does not hold up another job while a reader thinks", async () => {
    const asked: string[] = [];
    const { engine, projectId, turn } = await start([], {
      decide: (_state, _reader, ask) => {
        asked.push(ask.key);
        return new Promise(() => {});
      },
    });
    void turn("1");
    await expect.poll(() => asked.length).toBe(1);
    await send(engine, {
      type: "task.assign",
      task: { taskId: "t2", buddyId: "b1", projectId, kind: "job", goal: "Other", origin: { kind: "chat" } },
    });
    await expect
      .poll(async () => (await engine.projection()).tasks?.find((task) => task.taskId === "t2")?.status)
      .toBe("preparing");
  });

  /** Its agent stops at the plan's usage limit. */
  const limited = (resetsAt?: string) => ({ status: "failed", usageLimit: resetsAt ? { resetsAt } : {} });
  const inHours = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();

  it("waits for a usage limit to reset when no other agent can take over, and then goes on", async () => {
    const { engine, turn, job, chat, seen } = await start(["[[done]]Done.[[/done]]"]);
    await turn("1", [], undefined, false);
    await send(engine, { type: "thread.provider-session", threadId: chat(), providerSessionId: "s" } as RuntimeCommand);
    const status = (extra: object) =>
      send(engine, { type: "thread.status", threadId: chat(), providerTurnId: "1", ...extra } as RuntimeCommand);
    const until = inHours(3);
    await status(limited(until));
    expect(await job()).toMatchObject({ status: "working", waitsUntil: until });
    await send(engine, { type: "buddies.jobs.set", keepAwake: true });
    await job();
    expect(seen.filter((type) => type === "thread.limit.resume.changed")).toHaveLength(1);
    await status({ status: "working", providerTurnId: "2" });
    expect(await job()).not.toHaveProperty("waitsUntil");
  });

  it("needs the person when nobody knows when the limit resets, or it did not go on after", async () => {
    for (const resetsAt of [undefined, inHours(1)]) {
      let ahead = 0;
      const { engine, turn, job, chat } = await start([], { now: () => new Date(Date.now() + ahead) });
      await turn("1", [], undefined, false);
      await send(engine, {
        type: "thread.provider-session",
        threadId: chat(),
        providerSessionId: "s",
      } as RuntimeCommand);
      // An hour past the reset, in a ZLI that was open all along.
      ahead = resetsAt ? 2 * 3_600_000 : 0;
      await send(engine, { type: "thread.status", threadId: chat(), ...limited(resetsAt) } as RuntimeCommand);
      expect(await job()).toMatchObject({ status: "needs_you", needs: { kind: "stuck" } });
    }
  });

  it("gives a chat time to go on when its limit reset while ZLI was closed", async () => {
    const { engine, reactor, turn, job, chat } = await start([]);
    await turn("1", [], undefined, false);
    await send(engine, { type: "thread.provider-session", threadId: chat(), providerSessionId: "s" } as RuntimeCommand);
    const until = inHours(3);
    await send(engine, { type: "thread.status", threadId: chat(), ...limited(until) } as RuntimeCommand);
    expect(await job()).toMatchObject({ waitsUntil: until });
    reactor.stop();
    let ahead = 5 * 3_600_000;
    const again = new TaskReactor(engine, {
      providers: async () => [],
      now: () => new Date(Date.now() + ahead),
      decide: async () => undefined,
    });
    cleanup.push(() => again.stop());
    const later = async () => {
      await send(engine, { type: "buddies.jobs.set", keepAwake: ahead % 2 === 0 });
      await again.waitForIdle();
      return (await engine.projection()).tasks?.find((entry) => entry.taskId === "t1");
    };
    expect(await later()).toMatchObject({ status: "working" });
    ahead += 11 * 60_000 + 1;
    expect(await later()).toMatchObject({ status: "needs_you", needs: { kind: "stuck" } });
  });

  /** ZLI starts again: every chat loses its live agent and is marked stopped, though nobody stopped it. */
  const restart = async (engine: Engine, threadId: string) => {
    await send(engine, { type: "thread.provider-session", threadId, providerSessionId: "s" } as RuntimeCommand);
    await send(engine, { type: "thread.status", threadId, status: "stopped" } as RuntimeCommand);
  };

  it("goes on when ZLI closed while the job was between two turns", async () => {
    const { engine, turn, job, chat } = await start(["[[next]]Add a test.[[/next]]"]);
    await send(engine, { type: "buddies.pause" });
    await turn("1");
    await restart(engine, chat());
    expect(await job()).toMatchObject({ status: "working" });
    await send(engine, { type: "buddies.resume" });
    expect(await job()).toMatchObject({ status: "working", tries: [{ note: "Add a test." }] });
  });

  it("goes on when ZLI closed in the first turn, before its agent said a word", async () => {
    const { engine, job, chat, asked } = await start(["[[next]]Start with the form.[[/next]]"]);
    await job();
    const threadId = (await job())?.threadId as string;
    for (const { queueId } of (await engine.projection()).queuedMessages ?? [])
      await send(engine, { type: "thread.queue.remove", threadId, queueId } as RuntimeCommand);
    await send(engine, {
      type: "thread.message",
      message: { messageId: "brief", threadId, role: "user", text: "Fix the login", queueId: "buddy:t1:brief:x" },
    } as RuntimeCommand);
    await send(engine, { type: "thread.status", threadId, status: "working", providerTurnId: "1" } as RuntimeCommand);
    await restart(engine, chat() || threadId);
    expect(await job()).toMatchObject({ status: "working", tries: [{ note: "Start with the form." }] });
    expect(asked).toHaveLength(1);
  });

  it("wakes a stopped chat for a message that was already on its way", async () => {
    const { engine, turn, job, chat, seen } = await start(["[[next]]Add a test.[[/next]]"]);
    await send(engine, { type: "buddies.pause" });
    await turn("1");
    await send(engine, { type: "thread.status", threadId: chat(), status: "working" } as RuntimeCommand);
    await send(engine, {
      type: "thread.queue",
      threadId: chat(),
      queueId: "buddy:t1:go:x",
      text: "Go on",
    } as RuntimeCommand);
    await restart(engine, chat());
    expect(await job()).toMatchObject({ status: "working" });
    expect(seen).toContain("thread.resume.requested");
  });

  it("stays stopped when the person stopped its chat", async () => {
    const { engine, turn, job, chat } = await start(["[[next]]Add a test.[[/next]]"]);
    await turn("1", [], undefined, false);
    await send(engine, { type: "thread.stop", threadId: chat() } as RuntimeCommand);
    await restart(engine, chat());
    expect(await job()).toMatchObject({ status: "stopped" });
  });

  it("goes on when the person writes in the chat of a job that waits for them", async () => {
    const write = async (engine: Engine, threadId: string, queueId: string, text = "Use 8080.") => {
      // A person never writes in the very millisecond the job stopped.
      await new Promise((resolve) => setTimeout(resolve, 5));
      await send(engine, {
        type: "thread.message",
        message: { messageId: `said-${queueId}`, threadId, role: "user", text, queueId },
      } as RuntimeCommand);
      await send(engine, {
        type: "thread.status",
        threadId,
        status: "working",
        providerTurnId: queueId,
      } as RuntimeCommand);
    };
    const asks = await start(["[[ask]]Which port?[[/ask]]", "[[done]]Done.[[/done]]"]);
    expect(await asks.turn("1")).toMatchObject({ status: "needs_you", needs: { kind: "question" } });
    // A teammate's report starts a turn too, and answers nothing.
    await write(asks.engine, asks.chat(), "buddy:t1:report:x");
    expect(await asks.job()).toMatchObject({ status: "needs_you" });
    // ZLI picks up a turn it was closed in with words of its own.
    await write(asks.engine, asks.chat(), "resumed", CONTINUE_PROMPT);
    expect(await asks.job()).toMatchObject({ status: "needs_you" });
    await write(asks.engine, asks.chat(), "typed");
    const freed = await asks.job();
    expect(freed).toMatchObject({ status: "working" });
    expect(freed?.questions.every((question) => question.answer)).toBe(true);

    const stuck = await start(["[[next]]Add a test.[[/next]]", "[[next]]Add a test.[[/next]]"]);
    await stuck.turn("1");
    expect(await stuck.turn("2")).toMatchObject({ status: "needs_you", needs: { kind: "stuck" } });
    await write(stuck.engine, stuck.chat(), "typed");
    expect(await stuck.job()).toMatchObject({ status: "working" });
    expect(await stuck.job()).not.toHaveProperty("tries");
  });

  it("ends with a check that cannot pass once the reader takes the work as done", async () => {
    const { turn } = await start(["[[done]]Fixed. That test failed before too.[[/done]]"]);
    await turn("1", [EDIT, check(false)], "Fixed it.");
    expect(await turn("2", [check(false)], "Fixed. The test was broken before.")).toMatchObject({
      status: "ready",
      result: { proof: "unchecked", ran: [{ command: "pnpm test", passed: false }] },
    });
  });

  it("waits for a teammate's part that has not started, and lets it start beside the job", async () => {
    const { engine, projectId, turn, settle, asked } = await start(["[[done]]Done.[[/done]]"]);
    await send(engine, { type: "buddy.update", buddyId: "b2", changes: { maxActiveJobs: 1 } } as RuntimeCommand);
    const assign = (taskId: string, buddyId: string, extra: object = {}) =>
      send(engine, {
        type: "task.assign",
        task: { taskId, buddyId, projectId, kind: "job", goal: taskId, origin: { kind: "primary" }, ...extra },
      } as RuntimeCommand);
    await assign("busy", "b2");
    await settle();
    await assign("part", "b2", { parentTaskId: "t1" });
    const status = async (taskId: string) => (await settle()).tasks?.find((entry) => entry.taskId === taskId)?.status;
    expect(await status("part")).toBe("queued");
    expect(await turn("1")).toMatchObject({ status: "working" });
    expect(asked).toEqual([]);
  });

  it("lets a part start when only jobs that wait for a part fill its buddy's places", async () => {
    const { engine, projectId, turn, settle } = await start(["[[done]]Done.[[/done]]"]);
    await send(engine, { type: "buddy.update", buddyId: "b1", changes: { maxActiveJobs: 1 } } as RuntimeCommand);
    await send(engine, {
      type: "task.assign",
      task: {
        taskId: "part",
        buddyId: "b1",
        projectId,
        kind: "job",
        goal: "Write the docs",
        origin: { kind: "primary" },
        parentTaskId: "t1",
      },
    } as RuntimeCommand);
    const status = async () => (await settle()).tasks?.find((entry) => entry.taskId === "part")?.status;
    expect(await status()).toBe("queued");
    await turn("1");
    expect(await status()).toBe("preparing");
  });

  it("stops at the job budget, and gives it as much again on Keep going", async () => {
    const { engine, turn, chat, job } = await start(["[[next]]Write a test.[[/next]]"]);
    await send(engine, { type: "buddies.jobs.set", budgetUsd: 1 } as RuntimeCommand);
    const spend = (turnId: string, costUsd: number) =>
      send(engine, {
        type: "thread.usage",
        threadId: chat(),
        turnId,
        usage: { inputTokens: 1, outputTokens: 1, costUsd },
      } as RuntimeCommand);
    await turn("1", [], undefined, false);
    await spend("1", 1.2);
    await send(engine, {
      type: "thread.status",
      threadId: chat(),
      status: "idle",
      providerTurnId: "1",
    } as RuntimeCommand);
    const stopped = await job();
    expect(stopped).toMatchObject({ status: "needs_you", needs: { kind: "budget" } });
    expect(stopped?.needs?.text).toBe(
      "Spent $1.20 of its $1.00 budget, so I stopped it. Keep going gives it $1.00 more",
    );
    await send(engine, { type: "task.revise", taskId: "t1", note: "Keep going" });
    expect(await turn("2")).toMatchObject({ status: "working", tries: [{ note: "Write a test." }] });
  });

  it("keeps the one reminder for routines and hand-offs", async () => {
    for (const extra of [{ origin: { kind: "handoff" } }, { origin: { kind: "routine" } }]) {
      const { turn, asked } = await start(["[[next]]More.[[/next]]"], {}, extra);
      expect(await turn("1")).toMatchObject({ nudged: true });
      expect(await turn("2")).toMatchObject({ status: "ready" });
      expect(asked).toEqual([]);
    }
  });
});
