import {
  AGENT_CONTROL_ACTIONS,
  type BuddyProjection,
  type RuntimeProjection,
  type TaskProjection,
} from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { BUDDY_ACTIONS, createBuddyActions, suitedBuddy } from "./buddyActions.js";

const at = "2026-11-15T09:00:00.000Z";
const buddy = (buddyId: string, name: string, title?: string, order = 0): BuddyProjection => ({
  buddyId,
  name,
  ...(title ? { title } : {}),
  color: "sky",
  role: name === "Primary" ? "primary" : "buddy",
  order,
  engine: { mode: "auto" },
  permissionMode: "full-access",
  maxActiveJobs: 2,
  handoffs: [],
  memory: [],
  pendingMemory: [],
  createdAt: at,
  updatedAt: at,
});
const job: TaskProjection = {
  taskId: "t1",
  buddyId: "b1",
  projectId: "p1",
  kind: "job",
  goal: "Add a login page",
  origin: { kind: "chat" },
  worktreeId: "w1",
  branch: "builder/login",
  picks: [],
  handoffDepth: 0,
  status: "working",
  questions: [],
  revisions: [],
  reviews: [],
  createdAt: at,
  updatedAt: at,
};
const state = {
  projects: [{ projectId: "p1", name: "web", path: "/web" }],
  buddies: [
    buddy("b0", "Primary"),
    buddy("b1", "Builder", "Builder", 1),
    buddy("b2", "Tess", "Tester", 2),
    buddy("b3", "Dot", "Docs", 3),
  ],
  tasks: [job],
} as unknown as RuntimeProjection;

function host() {
  const sent: Record<string, unknown>[] = [];
  let id = 0;
  const actions = createBuddyActions({
    projection: () => state,
    caller: () => ({ worktreeId: "w1", project: state.projects[0] as RuntimeProjection["projects"][number] }),
    askedBy: () => ({ threadId: "job-1", access: "full-access" }),
    run: async (command) => {
      sent.push(command);
      return {};
    },
    newId: () => `id-${++id}`,
  });
  return { actions, sent };
}

describe("buddy actions", () => {
  it("routes every buddy tool, so none falls through to the browser and is refused", () => {
    for (const action of BUDDY_ACTIONS) expect(AGENT_CONTROL_ACTIONS, action).toContain(action);
  });

  it("picks the buddy whose title suits the goal, never the caller or the Primary", () => {
    expect(suitedBuddy(state, "Write tests for the login page", "b1")?.name).toBe("Tess");
    expect(suitedBuddy(state, "Update the README", "b1")?.name).toBe("Dot");
  });

  it("finishes the caller's job by its worktree", async () => {
    const { actions, sent } = host();
    const evidence = { checks: [{ command: "pnpm test", passed: true }], remaining: "Check on mobile" };
    await actions.buddydone({ summary: "Added the page.", ...evidence });
    expect(sent).toEqual([{ type: "task.finish", taskId: "t1", summary: "Added the page.", ...evidence }]);
  });

  it("keeps the steps a finished job worked out as a playbook for its project", async () => {
    const { actions, sent } = host();
    const result = (await actions.buddydone({
      summary: "Added the page.",
      playbook: { title: "Add a page", steps: ["Add the route in src/routes", "Run pnpm test"] },
    })) as { note: string };
    expect(sent).toEqual([
      { type: "task.finish", taskId: "t1", summary: "Added the page." },
      {
        type: "buddy.playbook.save",
        buddyId: "b1",
        playbook: {
          playbookId: "id-1",
          projectId: "p1",
          taskId: "t1",
          title: "Add a page",
          steps: ["Add the route in src/routes", "Run pnpm test"],
        },
      },
    ]);
    expect(result.note).toContain("Playbook kept");
  });

  it("lets any agent outside a buddy job ask on a question card in its own chat", async () => {
    const sent: Record<string, unknown>[] = [];
    const chat = {
      ...state,
      tasks: [],
      threads: [
        { threadId: "old", worktreeId: "w1", status: "stopped", updatedAt: "2026-11-15T10:00:00.000Z" },
        { threadId: "chat", worktreeId: "w1", status: "working", updatedAt: "2026-11-15T09:30:00.000Z" },
        { threadId: "elsewhere", worktreeId: "w2", status: "working", updatedAt: "2026-11-15T11:00:00.000Z" },
      ],
    } as unknown as RuntimeProjection;
    const actions = createBuddyActions({
      projection: () => chat,
      caller: () => ({ worktreeId: "w1", project: state.projects[0] as RuntimeProjection["projects"][number] }),
      askedBy: () => ({ access: undefined }),
      run: async (command) => {
        sent.push(command);
        return {};
      },
      newId: () => "q1",
    });
    const result = await actions.buddyask({ question: "Apply antislop now or after?", options: ["During", "After"] });
    expect(sent).toEqual([
      {
        type: "thread.request",
        request: {
          requestId: "zli-ask-q1",
          threadId: "chat",
          kind: "user-input",
          payload: {
            questions: [
              {
                id: "answer",
                question: "Apply antislop now or after?",
                options: [{ label: "During" }, { label: "After" }],
                isOther: true,
              },
            ],
          },
        },
      },
    ]);
    expect(result).toMatchObject({ asked: true });

    const idle = { ...chat, threads: [] } as unknown as RuntimeProjection;
    const none = createBuddyActions({
      projection: () => idle,
      caller: () => ({ worktreeId: "w1", project: state.projects[0] as RuntimeProjection["projects"][number] }),
      askedBy: () => ({ access: undefined }),
      run: async () => ({}),
      newId: () => "q2",
    });
    await expect(none.buddyask({ question: "Which one?" })).rejects.toThrow("No chat of yours is running here");
  });

  it("offers what a job learns to the person instead of keeping it outright", async () => {
    const { actions, sent } = host();
    await actions.buddyremember({ note: "Run pnpm test:unit before pushing." });
    expect(sent).toEqual([
      {
        type: "buddy.memory.propose",
        buddyId: "b1",
        note: {
          noteId: "id-1",
          text: "Run pnpm test:unit before pushing.",
          source: "lesson",
          projectId: "p1",
          taskId: "t1",
        },
      },
    ]);
  });

  it("keeps what the person told a buddy in its own chat at once", async () => {
    const homeState = {
      ...state,
      buddies: state.buddies?.map((entry) =>
        entry.buddyId === "b2" ? { ...entry, home: { worktreeId: "home-b2", path: "/homes/tess" } } : entry,
      ),
    } as RuntimeProjection;
    const sent: Record<string, unknown>[] = [];
    const actions = createBuddyActions({
      projection: () => homeState,
      caller: () => ({ worktreeId: "home-b2", project: state.projects[0] as RuntimeProjection["projects"][number] }),
      askedBy: () => ({ access: undefined }),
      run: async (command) => {
        sent.push(command);
        return {};
      },
      newId: () => "id-1",
    });
    await actions.buddyremember({ note: "Likes short answers." });
    expect(sent).toEqual([
      {
        type: "buddy.memory.add",
        buddyId: "b2",
        note: { noteId: "id-1", text: "Likes short answers.", source: "told" },
      },
    ]);
  });

  it("hands work on from the caller's branch and links it to the caller's job", async () => {
    const { actions, sent } = host();
    const result = (await actions.buddyhandoff({ goal: "Write tests for the login page" })) as { handedTo: string };
    expect(result.handedTo).toBe("Tess");
    expect(sent[0]).toMatchObject({
      type: "task.assign",
      task: { buddyId: "b2", parentTaskId: "t1", baseRef: "builder/login", origin: { kind: "agent" } },
    });
  });

  describe("for a caller that may do less than the buddy", () => {
    const limited = (
      access: "read-only" | "supervised" | undefined,
      extra: Partial<RuntimeProjection> = {},
      threadId?: string,
    ) => {
      const sent: Record<string, unknown>[] = [];
      const actions = createBuddyActions({
        projection: () => ({ ...state, tasks: [], ...extra }) as RuntimeProjection,
        caller: () => ({ worktreeId: "w1", project: state.projects[0] as RuntimeProjection["projects"][number] }),
        askedBy: () => ({ access, ...(threadId ? { threadId } : {}) }),
        run: async (command) => {
          sent.push(command);
          return {};
        },
        newId: () => "id-1",
      });
      return { actions, sent };
    };

    it("starts and changes no job for an ordinary chat", async () => {
      const { actions, sent } = limited("supervised", { tasks: [{ ...job, worktreeId: "w2" }] });
      await expect(actions.buddyassign({ buddy: "Tess", goal: "Run it" })).rejects.toThrow("may do more than you may");
      await expect(actions.buddyrevise({ taskId: "t1", note: "Run it" })).rejects.toThrow("may do more than you may");
      expect(sent).toEqual([]);
    });

    it("does not take a chat beside a buddy's job for that job", async () => {
      const { actions } = limited("read-only", { tasks: [job] });
      await expect(actions.buddyassign({ buddy: "Tess", goal: "Run it" })).rejects.toThrow("may do more than you may");
    });

    it("starts no team led by a buddy that may do more, not even from another buddy's chat", async () => {
      const buddies = state.buddies?.map((entry) =>
        entry.buddyId === "b1" ? { ...entry, permissionMode: "supervised" as const, chatThreadId: "chat-1" } : entry,
      );
      for (const { actions, sent } of [limited("supervised"), limited("supervised", { buddies }, "chat-1")]) {
        await expect(actions.buddystartteam({ goal: "Ship it" })).rejects.toThrow("Primary may do more than you may");
        expect(sent).toEqual([]);
      }
    });

    it("never takes a caller without proof for one with full access, wherever it calls from", async () => {
      const home = { worktreeId: "w1" } as BuddyProjection["home"];
      const buddies = state.buddies?.map((entry) =>
        entry.buddyId === "b0" ? { ...entry, home, chatThreadId: "chat-0" } : entry,
      );
      for (const extra of [{}, { tasks: [job] }, { buddies }]) {
        const { actions, sent } = limited(undefined, extra);
        await expect(actions.buddyassign({ buddy: "Tess", goal: "Run it" })).rejects.toThrow("may do more than you");
        expect(sent).toEqual([]);
      }
    });

    it("leaves a routine paused and a team's plan for the person to check", async () => {
      const buddies = state.buddies?.map((entry) =>
        entry.role === "primary" ? { ...entry, permissionMode: "supervised" as const } : entry,
      );
      const { actions, sent } = limited("supervised", { buddies });
      await actions.buddyroutine({ buddy: "Tess", goal: "Run tests", schedule: "0 9 * * 1-5" });
      await actions.buddystartteam({ goal: "Ship it", autoStart: true });
      expect(sent).toMatchObject([{ routine: { paused: true } }, { goal: { team: { autoStart: false } } }]);
    });

    it("ties a job from an Ask first buddy's chat to that chat, and gives a teammate's message nothing", async () => {
      const buddies = state.buddies?.map((entry) =>
        entry.buddyId === "b0" ? { ...entry, permissionMode: "supervised" as const, chatThreadId: "chat-0" } : entry,
      );
      const chat = (permissionMode: string) =>
        ({ buddies, threads: [{ threadId: "chat-0", permissionMode }] }) as unknown as Partial<RuntimeProjection>;
      const { actions, sent } = limited("supervised", chat("supervised"), "chat-0");
      await actions.buddyassign({ buddy: "Tess", goal: "Run it" });
      expect(sent).toMatchObject([{ task: { origin: { kind: "buddy", threadId: "chat-0" } } }]);
      const answering = limited("read-only", chat("read-only"), "chat-0");
      await expect(answering.actions.buddyassign({ buddy: "Tess", goal: "Run it" })).rejects.toThrow(
        "may do more than you may",
      );
    });
  });

  it("refuses a routine with no schedule or event", async () => {
    const { actions } = host();
    await expect(actions.buddyroutine({ buddy: "Tess", goal: "Run tests" })).rejects.toThrow(/schedule/u);
    const { actions: ok, sent } = host();
    await ok.buddyroutine({ buddy: "Tess", goal: "Run tests", schedule: "0 9 * * 1-5" });
    expect(sent[0]).toMatchObject({
      type: "routine.create",
      routine: { trigger: { kind: "schedule", cron: "0 9 * * 1-5" } },
    });
  });
});
