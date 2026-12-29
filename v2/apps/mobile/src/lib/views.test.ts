import type { RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { buddyRows } from "./buddies.js";
import { waitingJobs } from "./buddyTeam.js";
import { ids, sampleProjection } from "./fixtures.js";
import { liveStatus } from "./liveStatus.js";
import { limitedAgents } from "./usageLimit.js";
import {
  activityGroups,
  agentTitle,
  checkoutWorktree,
  conversationMessages,
  currentActivity,
  importCheckoutCommand,
  installedProviders,
  moveProjectOrder,
  newShellCommand,
  newWorktreeCommand,
  orderProjectSections,
  pendingRequests,
  projectSections,
  readyWorktrees,
  runningShells,
  safeBranchName,
  shellForPath,
  startAgentCommand,
  suggestedBranch,
  threadMessages,
} from "./views.js";

describe("projectSections", () => {
  it("lists live agents with the one that needs a person first, and counts stopped ones", () => {
    const [section] = projectSections(sampleProjection());
    expect(section?.stoppedAgents).toBe(1);
    const feature = section?.worktrees[0];
    expect(feature?.worktree.branch).toBe("feature/login");
    expect(feature?.agents.map((agent) => [agent.name, agent.status.label])).toEqual([
      ["New chat", "Needs you"],
      ["Fix the login form", "Working"],
    ]);
    expect(feature?.agents.map((agent) => agent.helpers)).toEqual([0, 0]);
    expect(feature?.shells.map((shell) => shell.terminalId)).toEqual([ids.shell]);
    expect(section?.worktrees[1]?.agents).toEqual([]);
  });

  it("groups chats into Needs you, Working, and Done at the bottom", () => {
    const groups = activityGroups(sampleProjection());
    expect(groups.map((group) => [group.bucket, group.title, group.items.map((item) => item.agent.name)])).toEqual([
      ["waiting", "Needs you", ["New chat"]],
      ["working", "Working", ["Fix the login form"]],
      ["done", "Done", ["New chat"]],
    ]);
    expect(groups[0]?.items[0]?.line.text).toContain("rm -rf build");
    expect(groups[1]?.items[0]?.line.text).toBe("npm test");
    expect(runningShells(sampleProjection(), ids.feature).map((shell) => shell.terminalId)).toEqual([ids.shell]);
  });

  it("leaves what buddies are on to the Buddies page, but not a chat one started for the person", () => {
    const base = sampleProjection();
    const [first] = base.threads;
    const chat = (threadId: string, extra: object = {}) => ({ ...first, threadId, status: "waiting", ...extra });
    const projection = {
      ...base,
      threads: [
        chat("own", { unattended: true, usageLimit: {} }),
        chat("job", { unattended: true }),
        chat("in the job", { startedBy: "job" }),
        chat("for you", { startedBy: "own", name: "For you" }),
        chat("old job", { unattended: true, status: "stopped" }),
      ],
      requests: ["own", "job", "in the job", "for you"].map((threadId) => ({
        requestId: `ask ${threadId}`,
        threadId,
        kind: "approval",
        payload: {},
      })),
      buddies: [
        { buddyId: "nova", name: "Nova", role: "primary", order: 0, chatThreadId: "own" },
        { buddyId: "tess", name: "Tess", role: "buddy", order: 1 },
      ],
      tasks: [{ taskId: "t", buddyId: "tess", threadId: "job", status: "working", goal: "Fix", origin: {} }],
    } as unknown as RuntimeProjection;
    const [section] = projectSections(projection);
    const listed = section?.worktrees.flatMap((entry) => entry.agents.map((agent) => agent.thread.threadId));
    expect([listed, section?.stoppedAgents]).toEqual([["for you"], 0]);
    const recent = activityGroups(projection).flatMap((group) => group.items.map((item) => item.agent.name));
    expect(recent).toEqual(["For you"]);
    // The Chats badge counts what is listed there, and each buddy that asks is marked on its own page.
    expect(pendingRequests(projection).map((entry) => entry.request.requestId)).toEqual(["ask for you"]);
    expect(limitedAgents(projection)).toEqual([]);
    expect(pendingRequests(projection, "own")).toHaveLength(1);
    expect(buddyRows(projection).map((row) => row.status.label)).toEqual(["Needs you", "Needs you"]);
    expect(liveStatus({ ...projection, requests: projection.requests?.slice(0, 1) })).toMatchObject({
      agent: "Nova",
      page: "nova",
    });
  });

  it("shows everything that asks the person in exactly one place", () => {
    const base = sampleProjection();
    const [first] = base.threads;
    const work = { unattended: true };
    const chat = (threadId: string, extra: object = {}) => ({ ...first, threadId, status: "waiting", ...extra });
    const job = (threadId: string, extra: object = {}) => ({
      taskId: `task ${threadId}`,
      buddyId: "nova",
      threadId,
      status: "working",
      goal: threadId,
      questions: [],
      origin: { kind: "buddy", groupId: "g" },
      ...extra,
    });
    const inside = (startedBy: string) => chat("inside", { startedBy });
    // The first thread of each case is the one that asks. `opens` is a job card on Nova's page.
    const cases: { name: string; threads: object[]; tasks?: object[]; chats: boolean; nova: string; opens?: true }[] = [
      { name: "a buddy's own chat", threads: [chat("own", work)], chats: false, nova: "Needs you" },
      {
        name: "a group's job",
        threads: [chat("job", work)],
        tasks: [job("job")],
        chats: false,
        nova: "Needs you in Launch",
      },
      {
        name: "an agent inside a group's job",
        threads: [inside("job"), chat("job", { ...work, status: "idle" })],
        tasks: [job("job")],
        chats: false,
        nova: "Needs you",
        opens: true,
      },
      {
        name: "a removed buddy's job",
        threads: [chat("job", work)],
        tasks: [job("job", { buddyId: "gone" })],
        chats: true,
        nova: "Free",
      },
      {
        name: "a removed buddy's own chat, stopped in its home",
        threads: [chat("gone's", { ...work, status: "stopped", worktreeId: "home" })],
        chats: true,
        nova: "Free",
      },
      {
        name: "a removed buddy's own chat, still running",
        threads: [chat("gone's", { ...work, worktreeId: "home" })],
        chats: true,
        nova: "Free",
      },
      {
        name: "an ordinary chat named like a buddy's",
        threads: [chat("mine", { name: "Nova chat" })],
        chats: true,
        nova: "Free",
      },
      {
        name: "an agent whose job went on with another model",
        threads: [inside("old"), chat("old", { ...work, status: "stopped" }), chat("new", work)],
        tasks: [job("new")],
        chats: true,
        nova: "Working",
      },
      {
        name: "an agent whose job failed",
        threads: [inside("job"), chat("job", { ...work, status: "failed" })],
        tasks: [job("job", { status: "failed" })],
        chats: true,
        nova: "Free",
      },
    ];
    for (const { name, threads, tasks = [], chats, nova, opens } of cases) {
      const { threadId } = threads[0] as { threadId: string };
      const projection = {
        ...base,
        projects: [...base.projects, { projectId: "homes", name: "homes", path: "/data/zli-buddy-homes" }],
        worktrees: [...base.worktrees, { ...base.worktrees[0], worktreeId: "home", projectId: "homes" }],
        threads,
        tasks,
        requests: [{ requestId: "r", threadId, kind: "approval", payload: {} }],
        buddyGroups: [{ groupId: "g", name: "Launch" }],
        buddies: [
          { buddyId: "nova", name: "Nova", role: "primary", order: 0, chatThreadId: "own" },
          { buddyId: "gone", name: "Gone", role: "buddy", order: 1, chatThreadId: "gone's", archived: true },
        ],
      } as unknown as RuntimeProjection;
      const agents = projectSections(projection).flatMap((section) =>
        section.worktrees.flatMap((entry) => entry.agents),
      );
      const waiting = activityGroups(projection).find((group) => group.bucket === "waiting")?.items ?? [];
      expect(
        {
          folders: agents.some((agent) => agent.thread.threadId === threadId),
          recent: waiting.some((item) => item.agent.thread.threadId === threadId),
          badge: pendingRequests(projection).length,
          nova: buddyRows(projection).map((row) => row.status.label),
          opens: waitingJobs(projection, { buddyId: "nova" }).length,
          page: liveStatus(projection)?.page,
        },
        name,
      ).toEqual({
        folders: chats,
        recent: chats,
        badge: chats ? 1 : 0,
        nova: [nova],
        opens: opens ? 1 : 0,
        page: threadId === "own" ? "nova" : undefined,
      });
    }
  });

  it("lists the chat that leads to a question no buddy's page shows", () => {
    const base = sampleProjection();
    const chat = (threadId: string, extra: object) => ({ ...base.threads[0], threadId, status: "idle", ...extra });
    const listed = (extra: object) =>
      projectSections({
        ...base,
        projects: [...base.projects, { projectId: "homes", name: "homes", path: "/data/zli-buddy-homes" }],
        worktrees: [...base.worktrees, { ...base.worktrees[0], worktreeId: "home", projectId: "homes" }],
        requests: [],
        ...extra,
      } as unknown as RuntimeProjection).flatMap((section) =>
        section.worktrees.flatMap((entry) => entry.agents.map((agent) => agent.thread.threadId)),
      );
    // A job keeps its own question, and a removed buddy has no page for it.
    const task = { taskId: "t", buddyId: "gone", threadId: "job", status: "needs_you", questions: [] };
    const removed = { buddyId: "gone", name: "Gone", role: "buddy", order: 0, archived: true };
    expect(listed({ threads: [chat("job", { unattended: true })], tasks: [task], buddies: [removed] })).toEqual([
      "job",
    ]);
    // An agent started in a buddy's home, whose own helper asks.
    const threads = [chat("agent", { worktreeId: "home" }), chat("helper", { worktreeId: "home", startedBy: "agent" })];
    const requests = [{ requestId: "r", threadId: "helper", kind: "approval", payload: {} }];
    expect(listed({ threads, requests })).toEqual(["agent"]);
    expect(listed({ threads })).toEqual([]);
  });

  it("hides chats marked done or with merged/closed PRs unless they are busy", () => {
    const projection = sampleProjection();
    const baseThread = projection.threads[0];
    if (!baseThread) throw new Error("fixture has a thread");
    const idleId = "8b000000-0000-4000-8000-000000000001" as typeof baseThread.threadId;
    const mainWt = projection.worktrees[0];
    if (!mainWt) throw new Error("fixture has a worktree");
    projection.threads.push({
      threadId: idleId,
      worktreeId: mainWt.worktreeId,
      provider: "codex",
      status: "idle",
      capabilities: {},
    });

    const filteredByDone = projectSections(projection, { doneThreadIds: [idleId, ids.working, ids.waiting] });
    const mainDone = filteredByDone[0]?.worktrees.find((w) => w.worktree.worktreeId === ids.main);
    const featDone = filteredByDone[0]?.worktrees.find((w) => w.worktree.worktreeId === ids.feature);
    expect(mainDone?.agents).toEqual([]);
    // Working and waiting chats stay visible even if their id is in doneThreadIds.
    expect(featDone?.agents.map((a) => a.thread.threadId)).toEqual([ids.waiting, ids.working]);

    const filteredByPr = projectSections(projection, {
      pullRequestStates: { [ids.main]: "MERGED", [ids.feature]: "CLOSED" },
    });
    const mainPr = filteredByPr[0]?.worktrees.find((w) => w.worktree.worktreeId === ids.main);
    const featPr = filteredByPr[0]?.worktrees.find((w) => w.worktree.worktreeId === ids.feature);
    expect(mainPr?.agents).toEqual([]);
    expect(featPr?.agents.map((a) => a.thread.threadId)).toEqual([ids.waiting, ids.working]);
  });

  it("orders folders with pinned first, custom order next, and moves folders top to bottom", () => {
    const baseProject = sampleProjection().projects[0];
    if (!baseProject) throw new Error("fixture has a project");
    const makeSection = (projectId: string, name: string) => ({
      project: { ...baseProject, projectId: projectId as typeof baseProject.projectId, name, path: `/dev/${name}` },
      worktrees: [],
      stoppedAgents: 0,
    });
    const sections = [makeSection("a", "Alpha"), makeSection("b", "Beta"), makeSection("c", "Gamma")];

    expect(orderProjectSections(sections, ["c"], []).map((s) => s.project.projectId)).toEqual(["c", "a", "b"]);
    expect(orderProjectSections(sections, [], ["b", "c", "a"]).map((s) => s.project.projectId)).toEqual([
      "b",
      "c",
      "a",
    ]);

    const movedTop = moveProjectOrder(sections, "c", "top", [], []);
    expect(movedTop).toEqual(["c", "a", "b"]);
    const movedDown = moveProjectOrder(sections, "c", "down", [], movedTop);
    expect(movedDown).toEqual(["a", "c", "b"]);
    const movedBottom = moveProjectOrder(sections, "a", "bottom", [], movedDown);
    expect(movedBottom).toEqual(["c", "b", "a"]);
    const movedUp = moveProjectOrder(sections, "a", "up", [], movedBottom);
    expect(movedUp).toEqual(["c", "a", "b"]);
  });
});

describe("thread details", () => {
  it("drops empty messages and finds the running tool call", () => {
    const projection = sampleProjection();
    expect(threadMessages(projection, ids.working).map((message) => message.messageId)).toEqual(["m1", "m2"]);
    const thread = projection.threads.find((candidate) => candidate.threadId === ids.working);
    expect(thread && currentActivity(projection, thread)?.title).toBe("npm test");
  });

  it("shows a chat that moved to another agent as one conversation, and does not count its old part as stopped", () => {
    const sample = sampleProjection();
    const old = sample.threads.find((candidate) => candidate.threadId === ids.working);
    if (!old) throw new Error("The sample has no working agent.");
    const next = {
      ...old,
      threadId: "next" as typeof old.threadId,
      provider: "claude-code",
      continues: old.threadId,
    } as typeof old;
    const projection = {
      ...sample,
      threads: [...sample.threads.filter((thread) => thread !== old), { ...old, status: "stopped" as const }, next],
    };
    expect(conversationMessages(projection, next).map((message) => message.text)).toEqual([
      ...threadMessages(sample, ids.working).map((message) => message.text),
      "Switched from Codex to Claude Code",
    ]);
    expect(projectSections(projection)[0]?.stoppedAgents).toBe(1);
    const done = activityGroups(projection).find((group) => group.bucket === "done");
    expect(done?.items.map((item) => item.agent.thread.threadId)).not.toContain(ids.working);
  });

  it("pairs requests with their chat", () => {
    expect(pendingRequests(sampleProjection()).map((pending) => [pending.request.requestId, pending.name])).toEqual([
      ["r1", "New chat"],
    ]);
    expect(pendingRequests(sampleProjection(), ids.working)).toEqual([]);
    expect(pendingRequests(undefined)).toEqual([]);
  });

  it("offers only installed agents", () => {
    expect(installedProviders(sampleProjection()).map((provider) => provider.provider)).toEqual([
      "codex",
      "claude-code",
    ]);
  });
});

describe("commands", () => {
  it("puts a new worktree where the desktop and the gateway expect it", () => {
    const project = sampleProjection().projects[0];
    if (!project) throw new Error("fixture has a project");
    expect(newWorktreeCommand(project, " fix/Login page ", "wt")).toEqual({
      type: "worktree.create",
      worktreeId: "wt",
      projectId: ids.project,
      path: "/home/dev/app-worktrees/fix-Login-page-wt",
      workspaceRoot: "/home/dev/app-worktrees",
      branch: "fix/Login-page",
    });
    expect(safeBranchName("//")).toBe("");
  });

  it("checks out a branch that exists as it is named, or starts a new one from a base", () => {
    const project = sampleProjection().projects[0];
    if (!project) throw new Error("fixture has a project");
    expect(newWorktreeCommand(project, "release/1.4", "wt", { checkoutExistingBranch: true })).toMatchObject({
      path: "/home/dev/app-worktrees/release-1.4-wt",
      branch: "release/1.4",
      checkoutExistingBranch: true,
    });
    expect(newWorktreeCommand(project, "codex-ab12", "wt", { baseRef: "main" })).toMatchObject({
      branch: "codex-ab12",
      baseRef: "main",
    });
    expect(newWorktreeCommand(project, "codex-ab12", "wt")).not.toHaveProperty("baseRef");
  });

  it("starts an agent in its worktree folder and marks a shared worktree", () => {
    const projection = sampleProjection();
    const worktree = projection.worktrees[1];
    if (!worktree) throw new Error("fixture has a worktree");
    expect(
      startAgentCommand({
        threads: projection.threads,
        worktree,
        provider: "codex",
        model: undefined,
        permissionMode: "supervised",
        threadId: "t",
        sessionId: "s",
      }),
    ).toEqual({
      type: "thread.start",
      threadId: "t",
      worktreeId: ids.feature,
      provider: "codex",
      cwd: "/home/dev/app-worktrees/feature-login",
      sessionId: "s",
      permissionMode: "supervised",
      shareWorktree: true,
    });
  });

  it("names a new branch the way the desktop does", () => {
    expect(suggestedBranch("claude-code", () => "k3x9")).toBe("claude-k3x9");
    expect(suggestedBranch("codex", () => "a1b2")).toBe("codex-a1b2");
    expect(suggestedBranch(undefined, () => "zzzz")).toBe("agent-zzzz");
  });

  it("keeps the project's checkout apart from its worktrees", () => {
    const projection = sampleProjection();
    const project = projection.projects[0];
    if (!project) throw new Error("fixture has a project");
    expect(readyWorktrees(projection, project).map((worktree) => worktree.worktreeId)).toEqual([ids.feature]);
    expect(checkoutWorktree(projection, project)?.worktreeId).toBe(ids.main);
    expect(checkoutWorktree({ worktrees: [] }, project)).toBeUndefined();
    expect(importCheckoutCommand(project, "wt")).toEqual({
      type: "worktree.import",
      worktreeId: "wt",
      projectId: ids.project,
      path: "/home/dev/app",
      branch: "HEAD",
      kind: "checkout",
    });
  });

  it("calls an agent by the name the person gave it", () => {
    const providers = sampleProjection().providers;
    expect(agentTitle({ provider: "codex", name: "Bob" }, providers)).toBe("Bob");
    expect(agentTitle({ provider: "codex", chatTitle: "Login fix" }, providers)).toBe("Login fix");
    expect(agentTitle({ provider: "codex" }, providers)).toBe("Codex");
  });

  it("opens a shell that suits the desktop's system", () => {
    expect(shellForPath("C:\\Users\\dev\\app")).toBe("powershell.exe");
    expect(shellForPath("/Users/dev/app")).toBe("/bin/bash");
    expect(newShellCommand({ worktreeId: ids.main, path: "/home/dev/app" }, "term")).toMatchObject({
      type: "terminal.create",
      cwd: "/home/dev/app",
      shell: "/bin/bash",
    });
  });
});
