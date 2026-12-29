import { describe, expect, it } from "vitest";

import {
  applyBuddyEvent,
  type BuddyEvent,
  type BuddyProjection,
  BuddyProjection as BuddyProjectionSchema,
  type BuddyState,
  buddiesInOrder,
  buddyChatRule,
  firstSentence,
  guessProject,
  isBuddyHome,
  isBuddyToolCall,
  jobAccess,
  needsYou,
  overBudget,
  playbooksFor,
  RuntimeCommand,
  RuntimeEvent,
  rulesOf,
  rulesText,
  runsUntilDone,
  spentThisWeek,
  type TaskProjection,
  type ThreadUsageRecord,
  workProjects,
} from "./index.js";

const at = "2026-11-15T09:00:00.000Z";
const buddy = (buddyId: string, name: string, role: "primary" | "buddy" = "buddy") => ({
  buddyId,
  name,
  color: "sky" as const,
  role,
  engine: { mode: "auto" as const },
  permissionMode: "full-access" as const,
  maxActiveJobs: 2,
  handoffs: [],
});

function fold(events: BuddyEvent[], state: BuddyState = {}): Required<BuddyState> {
  let next = state as Required<BuddyState>;
  for (const event of events) next = applyBuddyEvent(next, event, at);
  return next;
}

const assign = (taskId: string, buddyId: string, extra: Record<string, unknown> = {}): BuddyEvent => ({
  type: "task.assigned",
  task: {
    taskId,
    buddyId,
    projectId: "p1",
    kind: "job",
    goal: "Fix the flaky checkout test. It fails on CI.",
    origin: { kind: "chat" },
    ...extra,
  },
  handoffDepth: 0,
});

describe("jobAccess", () => {
  const team = [
    { ...buddy("full", "Full"), chatThreadId: "chat-full" },
    {
      ...buddy("ask", "Ask"),
      permissionMode: "supervised" as const,
      chatThreadId: "chat-ask",
      home: { worktreeId: "h" },
    },
    { ...buddy("read", "Read"), permissionMode: "read-only" as const },
  ] as unknown as BuddyProjection[];
  const job = (buddyId: string, origin: TaskProjection["origin"], parentTaskId?: string) =>
    ({ taskId: `${buddyId}-job`, buddyId, origin, parentTaskId }) as TaskProjection;
  const goal = (autoStart: boolean) =>
    [{ goalId: "g", buddyId: "ask", team: { autoStart } }] as unknown as BuddyState["goals"];

  it("gives a job the person started its buddy's own access", () => {
    const state = { buddies: team, goals: goal(false) };
    expect(jobAccess(state, job("full", { kind: "chat", threadId: "read-only-chat" }))).toBe("full-access");
    expect(jobAccess(state, job("full", { kind: "routine", routineId: "r" }))).toBe("full-access");
    expect(jobAccess(state, job("full", { kind: "primary", goalId: "g" }))).toBe("full-access");
    expect(jobAccess(state, job("ask", { kind: "chat" }))).toBe("supervised");
  });

  it("holds a job to the buddy that had it started, however far it was handed on", () => {
    const first = job("ask", { kind: "chat" });
    const second = job("full", { kind: "agent" }, first.taskId);
    const state = { buddies: team, tasks: [first, second], goals: goal(true) };
    expect(jobAccess(state, second)).toBe("supervised");
    expect(jobAccess(state, { ...second, parentTaskId: second.taskId.replace("full", "gone") })).toBe("supervised");
    expect(jobAccess(state, job("full", { kind: "buddy", threadId: "chat-ask" }))).toBe("supervised");
    expect(jobAccess(state, job("read", { kind: "buddy", threadId: "chat-full" }))).toBe("read-only");
    // A chat that started over since still ran in the same buddy's home.
    const threads = [{ threadId: "chat-old", worktreeId: "h" }];
    expect(jobAccess({ ...state, threads }, job("full", { kind: "buddy", threadId: "chat-old" }))).toBe("supervised");
    // Asked for by a buddy on Read only, it asks first; on Read only it could do nothing.
    const reader = job("read", { kind: "chat" });
    const handed = job("full", { kind: "agent" }, reader.taskId);
    expect(jobAccess({ buddies: team, tasks: [reader, handed] }, handed)).toBe("supervised");
    // A plan that went without the person's Go is its lead's.
    expect(jobAccess(state, job("full", { kind: "primary", goalId: "g" }))).toBe("supervised");
  });
});

describe("playbooks", () => {
  const save = (playbookId: string, title: string, steps: string[], projectId = "p1"): BuddyEvent => ({
    type: "buddy.playbook.saved",
    buddyId: "a",
    playbook: { playbookId, projectId, title, steps },
  });

  it("keeps one playbook per title in a project, the newest steps winning", () => {
    const state = fold([
      { type: "buddy.created", buddy: buddy("a", "Builder"), order: 0 },
      save("p-1", "Add an API route", ["Add the handler in src/routes"]),
      save("p-2", "add an api route", ["Add the handler in src/api", "Run pnpm test:api"]),
      save("p-3", "Add an API route", ["Elsewhere"], "p2"),
    ]);
    const playbooks = state.buddies?.[0]?.playbooks ?? [];
    expect(playbooks.map((entry) => [entry.projectId, entry.steps.length])).toEqual([
      ["p1", 2],
      ["p2", 1],
    ]);
    const removed = fold([{ type: "buddy.playbook.removed", buddyId: "a", playbookId: "p-3" }], state);
    expect(removed.buddies?.[0]?.playbooks).toHaveLength(1);
  });

  it("offers a job the playbooks of its project that share the most words with it", () => {
    const state = fold([
      { type: "buddy.created", buddy: buddy("a", "Builder"), order: 0 },
      save("p-1", "Release a version", ["Bump package.json", "Tag and push"]),
      save("p-2", "Add an API route", ["Add the handler in src/api", "Run the api tests"]),
      save("p-3", "Add an API route elsewhere", ["Other project"], "p2"),
    ]);
    const found = playbooksFor(state.buddies?.[0] as never, "p1", "Add a route to the API for invoices");
    expect(found.map((entry) => entry.title)).toEqual(["Add an API route", "Release a version"]);
  });
});

describe("buddies", () => {
  it("keeps the Primary on top and the rest in the order the person set", () => {
    const state = fold([
      { type: "buddy.created", buddy: buddy("a", "Builder"), order: 0 },
      { type: "buddy.created", buddy: buddy("b", "Tester"), order: 1 },
      { type: "buddy.created", buddy: buddy("c", "Primary", "primary"), order: 2 },
      { type: "buddy.reordered", buddyIds: ["b", "a", "c"] },
    ]);
    expect(buddiesInOrder(state).map((entry) => entry.name)).toEqual(["Primary", "Tester", "Builder"]);
  });

  it("writes the buddy's row as a sentence about its latest job", () => {
    const state = fold([{ type: "buddy.created", buddy: buddy("a", "Builder"), order: 0 }, assign("t1", "a")]);
    expect(state.buddies?.[0]?.lastLine?.text).toBe("Up next: fix the flaky checkout test");
    const working = fold([{ type: "task.status.changed", taskId: "t1", status: "working" }], state);
    expect(working.buddies?.[0]?.lastLine?.text).toBe("Working on fix the flaky checkout test");
  });

  it("shows what the buddy last said in its own chat on its row, never what it said in a group", () => {
    const replied = (messageId: string, text: string, extra: object = {}) =>
      ({ type: "buddy.chat.replied", buddyId: "a", messageId, text, ...extra }) as const;
    const state = fold([
      { type: "buddy.created", buddy: buddy("a", "Builder"), order: 0 },
      replied("m1", "All yours."),
      replied("m2", "The release is ready.", { team: "team-1" }),
    ]);
    expect(state.buddies?.[0]?.lastLine?.text).toBe("All yours");
  });

  it("puts open questions and ready jobs in Needs you, and clears them once answered", () => {
    const state = fold([
      { type: "buddy.created", buddy: buddy("a", "Builder"), order: 0 },
      assign("t1", "a"),
      { type: "task.question.asked", taskId: "t1", question: { questionId: "q1", text: "Which API version?" } },
    ]);
    expect(needsYou(state).map((task) => task.taskId)).toEqual(["t1"]);
    const answered = fold([{ type: "task.question.answered", taskId: "t1", questionId: "q1", answer: "v2" }], state);
    expect(needsYou(answered)).toEqual([]);
    expect(answered.tasks?.[0]?.status).toBe("working");
  });

  it("pauses a routine after three failed runs in a row", () => {
    let state = fold([
      { type: "buddy.created", buddy: buddy("a", "Builder"), order: 0 },
      {
        type: "routine.created",
        routine: {
          routineId: "r1",
          buddyId: "a",
          projectId: "p1",
          goal: "Run tests",
          trigger: { kind: "schedule", cron: "0 9 * * 1-5" },
          paused: false,
        },
      },
    ]);
    for (const taskId of ["t1", "t2", "t3"])
      state = fold(
        [
          assign(taskId, "a", { origin: { kind: "routine", routineId: "r1" } }),
          { type: "task.status.changed", taskId, status: "failed" },
        ],
        state,
      );
    expect(state.routines?.[0]).toMatchObject({ failuresInRow: 3, paused: true });
  });

  it("keeps a proposed lesson only when the person accepts it, with their edit", () => {
    const state = fold([
      { type: "buddy.created", buddy: buddy("a", "Builder"), order: 0 },
      { type: "buddy.memory.proposed", buddyId: "a", note: { noteId: "n1", text: "Run pnpm test", source: "lesson" } },
      { type: "buddy.memory.accepted", buddyId: "a", noteId: "n1", text: "Run pnpm verify" },
    ]);
    expect(state.buddies?.[0]?.pendingMemory).toEqual([]);
    expect(state.buddies?.[0]?.memory.map((note) => note.text)).toEqual(["Run pnpm verify"]);
  });

  it("parses buddy commands and events as runtime ones", () => {
    expect(RuntimeCommand.safeParse({ type: "buddies.pause" }).success).toBe(true);
    expect(RuntimeEvent.safeParse({ type: "buddies.paused" }).success).toBe(true);
  });

  it("shortens to the first sentence", () => {
    expect(firstSentence("Add a login page. Then tests.")).toBe("Add a login page");
  });
});

describe("isBuddyToolCall", () => {
  it("knows ZLI's buddy tools in each agent's naming, and nothing else", () => {
    for (const name of [
      "mcp__zli__task_done",
      "zli___remember",
      "zli_ask_person",
      "zli:hand_off",
      "task_done (zli MCP Server)",
    ])
      expect(isBuddyToolCall(name), name).toBe(true);
    for (const name of [
      "Bash",
      "mcp__zli__browser_open",
      "mcp__zli-browser__task_done",
      "zli-mobile:task_done",
      "task_done",
      "mcp__other__task_done",
      "task_done (zli-mobile MCP Server)",
    ])
      expect(isBuddyToolCall(name), name).toBe(false);
  });
});

describe("a job that runs until it is done", () => {
  const started: BuddyEvent[] = [
    { type: "buddy.created", buddy: buddy("a", "Builder"), order: 0 },
    assign("t1", "a"),
    { type: "task.status.changed", taskId: "t1", status: "working", nudged: true },
    { type: "task.finished", taskId: "t1", summary: "Fixed it.", screenshots: [] },
  ];
  const more = (note: string): BuddyEvent => ({ type: "task.continued", taskId: "t1", note });
  const job = (events: BuddyEvent[]) => fold([...started, ...events]).tasks?.[0];

  it("keeps each time it was sent on, and takes back that it finished", () => {
    const task = job([more("Run the tests."), more("Fix the last one.")]);
    expect(task).toMatchObject({
      status: "working",
      tries: [{ note: "Run the tests.", at }, { note: "Fix the last one." }],
    });
    expect(task).not.toHaveProperty("finished");
    expect(task).not.toHaveProperty("nudged");
  });

  it("starts counting again once the person has their say", () => {
    const asked: BuddyEvent = {
      type: "task.question.asked",
      taskId: "t1",
      question: { questionId: "q", text: "Which?" },
    };
    for (const events of [
      [{ type: "task.revised", taskId: "t1", note: "Keep going" }],
      [asked, { type: "task.question.answered", taskId: "t1", questionId: "q", answer: "This" }],
      [{ type: "task.retried", taskId: "t1" }],
    ] as BuddyEvent[][])
      expect(job([more("Run the tests."), ...events])?.tries ?? []).toEqual([]);
  });

  it("knows until when it waits, and forgets it once it goes on or ends", () => {
    const until = "2026-11-15T12:00:00.000Z";
    const waits: BuddyEvent = { type: "task.waiting", taskId: "t1", until };
    expect(job([waits])).toMatchObject({ status: "working", waitsUntil: until });
    for (const next of [
      { type: "task.waiting", taskId: "t1" },
      { type: "task.cancelled", taskId: "t1" },
      { type: "task.status.changed", taskId: "t1", status: "failed" },
      more("Go on."),
    ] as BuddyEvent[])
      expect(job([waits, next])).not.toHaveProperty("waitsUntil");
  });

  it("is what the person or a buddy asked for, not a review, a routine, a hand-off or a goal's job", () => {
    const runs = (extra: object) =>
      runsUntilDone(fold([assign("t1", "a", extra as Record<string, unknown>)]).tasks?.[0] as TaskProjection);
    for (const kind of ["chat", "buddy", "primary", "palette", "agent"]) expect(runs({ origin: { kind } })).toBe(true);
    for (const kind of ["routine", "handoff", "goal"]) expect(runs({ origin: { kind } })).toBe(false);
    expect(runs({ origin: { kind: "agent", goalId: "g1" } })).toBe(false);
    expect(runs({ kind: "review" })).toBe(false);
  });
});

describe("how jobs run", () => {
  it("keeps the budget and the awake switch apart, and drops a budget of none", () => {
    const set = (change: object) => ({ type: "buddies.jobs.changed", ...change }) as BuddyEvent;
    const state = fold([set({ budgetUsd: 5 }), set({ keepAwake: false })]);
    expect(state.buddySettings?.jobs).toEqual({ budgetUsd: 5, keepAwake: false });
    expect(fold([set({ budgetUsd: 0 })], state).buddySettings?.jobs).toEqual({ keepAwake: false });
  });
});

describe("buddyChatRule", () => {
  it("tells a buddy's earlier chats from a chat of the same name that a person started", () => {
    const isBuddyChat = buddyChatRule({ buddies: [{ name: "Nova", chatThreadId: "now" }] } as never);
    const thread = (threadId: string, extra: object = {}) => ({ threadId, name: "Nova chat", ...extra }) as never;
    const chats = {
      current: isBuddyChat(thread("now", { name: undefined, unattended: true })),
      retired: isBuddyChat(thread("retired", { unattended: true })),
      // Started before buddies' chats were marked unattended.
      oldest: isBuddyChat(thread("oldest")),
      ordinary: isBuddyChat(thread("mine", { sessionId: "session" })),
    };
    expect(chats).toEqual({ current: true, retired: true, oldest: true, ordinary: false });
  });

  it("knows a buddy's earlier chats without their name", () => {
    const isBuddyChat = buddyChatRule({
      buddies: [{ buddyId: "b1", name: "Primary", chatThreadId: "now", home: { worktreeId: "home", path: "C:/h" } }],
      tasks: [{ taskId: "t1", buddyId: "b1", threadId: "web-job" }],
    } as never);
    const thread = (threadId: string, extra: object = {}) =>
      ({ threadId, worktreeId: "home", unattended: true, ...extra }) as never;
    expect(isBuddyChat(thread("now"))).toBe(true);
    expect(isBuddyChat(thread("unnamed"))).toBe(true);
    expect(isBuddyChat(thread("marked", { worktreeId: "gone", buddyChat: "b1" }))).toBe(true);
    // A web job works in the same home, and is listed like every other job.
    expect(isBuddyChat(thread("web-job"))).toBe(false);
    expect(isBuddyChat(thread("mine", { worktreeId: "w1", unattended: undefined, sessionId: "s" }))).toBe(false);
  });
});

describe("buddy homes, rules and budgets", () => {
  it("knows the homes folder and keeps it out of project guesses", () => {
    const projects = [
      { projectId: "p1", name: "Shop", path: "D:/code/shop" },
      { projectId: "home", name: "zli-buddy-homes", path: "C:/data/zli-buddy-homes/" },
    ];
    expect(isBuddyHome(projects[1])).toBe(true);
    expect(isBuddyHome(projects[0])).toBe(false);
    expect(workProjects(projects).map((project) => project.projectId)).toEqual(["p1"]);
    // With the homes left out, one real project is the only answer.
    expect(guessProject("fix the cart", projects, [], "b1", undefined)).toEqual({ projectId: "p1", why: "named" });
  });

  it("counts a week of a buddy's spending against its budget", () => {
    const now = new Date("2026-11-18T12:00:00Z");
    const task = (taskId: string, endedAt: string, costUsd: number) =>
      ({
        taskId,
        buddyId: "b1",
        endedAt,
        updatedAt: endedAt,
        result: { costUsd },
      }) as unknown as TaskProjection;
    const tasks = [task("old", "2026-11-01T00:00:00Z", 50), task("new", "2026-11-17T00:00:00Z", 3)];
    expect(spentThisWeek({ tasks }, "b1", now)).toBe(3);
    const spender = { buddyId: "b1", budgetUsd: 2 } as BuddyProjection;
    expect(overBudget({ tasks }, spender, now)).toBe(true);
    expect(overBudget({ tasks }, { ...spender, budgetUsd: 5 }, now)).toBe(false);
    // An agent can report a turn's cost just after its job's result was written without it.
    const late = { ...task("late", "2026-11-17T00:00:00Z", 0), threadId: "t-late", result: {} } as TaskProjection;
    // What the buddy spent talking with the person, in the same home a web job runs in, is not the job's.
    Object.assign(late, { worktreeId: "home" });
    const usage = [
      { threadId: "t-late", turnId: "1", usage: { costUsd: 4 } },
      { threadId: "t-chat", turnId: "1", usage: { costUsd: 10 } },
    ] as unknown as ThreadUsageRecord[];
    const threads = ["t-late", "t-chat"].map((threadId) => ({ threadId, worktreeId: "home", unattended: true }));
    const state = { tasks: [...tasks, late], usage, threads };
    expect(spentThisWeek(state, "b1", now)).toBe(7);
    expect(overBudget(state, { ...spender, budgetUsd: 5 }, now)).toBe(true);
    expect(rulesText(rulesOf({})).join("\n")).toContain("Pay or buy anything");
  });
});

describe("buddy personality", () => {
  const saved = { ...buddy("a", "Builder"), order: 0, memory: [], pendingMemory: [], createdAt: at, updatedAt: at };

  it("still loads a buddy saved before personalities", () => {
    const parsed = BuddyProjectionSchema.parse(saved);
    expect(parsed.personality).toBeUndefined();
    expect(parsed.sampleReply).toBeUndefined();
  });

  it("loads a preset or custom voice with a sample, and refuses one that is too long", () => {
    const parsed = BuddyProjectionSchema.parse({
      ...saved,
      personality: " dry ",
      sampleReply: "Fixed. It was the cache.",
    });
    expect(parsed.personality).toBe("dry");
    expect(parsed.sampleReply).toBe("Fixed. It was the cache.");
    expect(BuddyProjectionSchema.safeParse({ ...saved, personality: "x".repeat(121) }).success).toBe(false);
    expect(BuddyProjectionSchema.safeParse({ ...saved, sampleReply: "x".repeat(301) }).success).toBe(false);
  });

  it("sets the voice through an update, and empty clears it", () => {
    const created = fold([{ type: "buddy.created", buddy: buddy("a", "Builder"), order: 0 }]);
    const set = fold(
      [
        {
          type: "buddy.updated",
          buddyId: "a",
          changes: { personality: "calm", sampleReply: "No rush. Done by noon." },
        },
      ],
      created,
    );
    expect(set.buddies?.[0]).toMatchObject({ personality: "calm", sampleReply: "No rush. Done by noon." });
    const cleared = fold([{ type: "buddy.updated", buddyId: "a", changes: { personality: "", sampleReply: "" } }], set);
    expect(cleared.buddies?.[0]?.personality).toBeUndefined();
    expect(cleared.buddies?.[0]?.sampleReply).toBeUndefined();
    expect(
      RuntimeCommand.safeParse({ type: "buddy.update", buddyId: "a", changes: { personality: "dry" } }).success,
    ).toBe(true);
  });
});
