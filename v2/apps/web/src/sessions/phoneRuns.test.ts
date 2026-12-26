import type { PhoneRunAction, RuntimeProjection, ThreadProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import type { RunGroup } from "./bestOf.js";
import { phoneRunGroups, phoneRunSource, phoneRunToKeep, runsLaunching } from "./phoneRuns.js";
import type { AgentSession } from "./sessions.js";

const sourceThreadId = "t-source";
const runThreadId1 = "t-run-1";
const runThreadId2 = "t-run-2";
const runThreadIds = [runThreadId1, runThreadId2];

function thread(threadId: string, worktreeId: string): ThreadProjection {
  return {
    threadId,
    worktreeId,
    provider: "codex",
    status: "idle",
    capabilities: {},
    createdAt: "2026-12-02T10:00:00.000Z",
    updatedAt: "2026-12-02T10:02:00.000Z",
  } as ThreadProjection;
}

function session(
  sessionId: string,
  threadId: string,
  worktreeId: string,
  extra: Partial<AgentSession> = {},
): AgentSession {
  return {
    sessionId,
    worktreeId,
    provider: "codex",
    status: "ready",
    mode: "chat",
    thread: thread(threadId, worktreeId),
    threads: [thread(threadId, worktreeId)],
    ...extra,
  };
}

const runSessions = [session("s-run-1", runThreadId1, "w-run-1"), session("s-run-2", runThreadId2, "w-run-2")];
const sourceSession = session("s-source", sourceThreadId, "w-source");
const sessions = [...runSessions, sourceSession];

const group: RunGroup = {
  groupId: "g1",
  sourceSessionId: "s-source",
  label: "main",
  prompt: "Fix the login form",
  sessionIds: ["s-run-1", "s-run-2"],
  createdAt: "2026-12-02T10:00:00.000Z",
};

const projection = {
  worktrees: [
    { worktreeId: "w-source", projectId: "p1", path: "C:/repo", branch: "main", status: "ready" },
    { worktreeId: "w-run-1", projectId: "p1", path: "C:/repo-1", branch: "main-run1", status: "ready" },
    { worktreeId: "w-run-2", projectId: "p1", path: "C:/repo-2", branch: "main-run2", status: "ready" },
  ],
  projects: [{ projectId: "p1", path: "C:/repo", name: "repo" }],
  providers: [{ provider: "codex", displayName: "Codex", status: "found", path: "/codex" }],
  threads: [thread(sourceThreadId, "w-source"), ...runThreadIds.map((id, index) => thread(id, `w-run-${index + 1}`))],
  messages: [
    ...runThreadIds.flatMap((threadId) => [
      { messageId: `${threadId}-u`, threadId, role: "user", text: "Fix it", createdAt: "2026-12-02T10:00:00.000Z" },
      { messageId: `${threadId}-a`, threadId, role: "assistant", text: "Done", createdAt: "2026-12-02T10:01:00.000Z" },
    ]),
  ],
  checkpoints: [
    {
      checkpointId: "c1",
      threadId: runThreadIds[0],
      worktreeId: "w-run-1",
      turnId: "turn-1",
      startTree: "a",
      endTree: "b",
      fileCount: 1,
      additions: 3,
      deletions: 1,
      files: [{ path: "src/app.ts", kind: "modified", additions: 3, deletions: 1, binary: false }],
    },
  ],
  activities: [],
  usage: [],
} as unknown as RuntimeProjection;

const known = { projection, groups: [group], sessions };

describe("phoneRunGroups", () => {
  it("maps each run with its agent, branch, files, cost and time", () => {
    const published = phoneRunGroups(projection, [group], sessions)[0];
    if (!published) throw new Error("The runs were not published.");
    expect(published).toMatchObject({
      groupId: "g1",
      sourceSessionId: "s-source",
      sourceThreadId,
      label: "main",
      prompt: "Fix the login form",
      createdAt: group.createdAt,
    });
    const [first, second] = published.runs;
    expect(first).toMatchObject({
      number: 1,
      sessionId: "s-run-1",
      threadId: runThreadIds[0],
      state: "done",
      provider: "codex",
      agent: "Codex",
      modelLabel: "Auto",
      worktreeId: "w-run-1",
      branch: "main-run1",
      deletesBranch: true,
      files: 1,
      additions: 3,
      deletions: 1,
      durationMs: 120_000,
    });
    expect(second).toMatchObject({ number: 2, sessionId: "s-run-2", deletesBranch: true });
  });

  it("keeps only the start of a long prompt, and no time for a run still working", () => {
    const long = { ...group, prompt: "x".repeat(700) };
    const working = [...sessions];
    working[1] = { ...working[1], status: "working" } as AgentSession;
    const published = phoneRunGroups(projection, [long], working)[0];
    if (!published) throw new Error("The runs were not published.");
    expect(published.prompt).toHaveLength(600);
    expect(published.runs[1]).toMatchObject({ state: "running" });
    expect(published.runs[1]?.durationMs).toBeUndefined();
    expect(published.runs[0]).toMatchObject({ state: "done", durationMs: 120_000 });
  });

  it("passes on the reviewer's verdict and pick, cut to what a phone reads", () => {
    const judged = { ...group, verdict: { text: "y".repeat(5_000), pickedSessionId: "s-run-2" } } as RunGroup;
    const [published] = phoneRunGroups(projection, [judged], sessions);
    expect(published?.verdict?.text).toHaveLength(4_000);
    expect(published?.verdict?.sessionId).toBe("s-run-2");
    expect(phoneRunGroups(projection, [group], sessions)[0]).not.toHaveProperty("verdict");
  });

  it("does not delete the branch of a shared folder or a project's own checkout", () => {
    const shared = phoneRunGroups(projection, [group], [...sessions, session("s-out", "t-out", "w-run-2")]);
    expect(shared[0]?.runs.map((run) => run.deletesBranch)).toEqual([true, false]);

    const checkout = {
      ...projection,
      worktrees: projection.worktrees.map((worktree) =>
        worktree.worktreeId === "w-run-2" ? { ...worktree, kind: "checkout" } : worktree,
      ),
    } as RuntimeProjection;
    const own = phoneRunGroups(checkout, [group], sessions);
    expect(own[0]?.runs.map((run) => run.deletesBranch)).toEqual([true, false]);
  });
});

describe("phoneRunSource", () => {
  const start = (
    threadId: string,
    providers: { provider: string }[] = [],
  ): Extract<PhoneRunAction, { action: "start" }> => ({
    action: "start",
    threadId,
    prompt: "Fix it",
    runs: [...providers, { provider: "codex" }] as Extract<PhoneRunAction, { action: "start" }>["runs"],
  });

  it("finds the chat to start from", () => {
    expect(phoneRunSource(known, start(sourceThreadId))).toEqual({ source: sourceSession });
  });

  it("refuses a chat that is gone, or is itself a run", () => {
    expect(phoneRunSource(known, start("nope"))).toMatchObject({
      error: expect.stringContaining("no longer on the computer"),
    });
    expect(phoneRunSource(known, start(runThreadId1))).toMatchObject({ error: expect.stringContaining("run itself") });
  });

  it("refuses a folder that is not ready, has no Git, or an agent that is not", () => {
    const notReady = {
      ...projection,
      worktrees: projection.worktrees.map((worktree) =>
        worktree.worktreeId === "w-source" ? { ...worktree, status: "creating" } : worktree,
      ),
    } as RuntimeProjection;
    expect(phoneRunSource({ ...known, projection: notReady }, start(sourceThreadId))).toMatchObject({
      error: expect.stringContaining("not ready"),
    });

    const noGit = {
      ...projection,
      projects: [{ projectId: "p1", path: "C:/repo", name: "repo", git: false }],
    } as unknown as RuntimeProjection;
    expect(phoneRunSource({ ...known, projection: noGit }, start(sourceThreadId))).toMatchObject({
      error: expect.stringContaining("Git repository"),
    });

    const none = { ...projection, providers: [] } as RuntimeProjection;
    expect(phoneRunSource({ ...known, projection: none }, start(sourceThreadId))).toMatchObject({
      error: expect.stringContaining("not ready"),
    });
    expect(phoneRunSource(known, start(sourceThreadId, [{ provider: "made-up" }]))).toMatchObject({
      error: expect.stringContaining("not ready"),
    });
  });
});

describe("phoneRunToKeep", () => {
  const keep = (threadId: string): Extract<PhoneRunAction, { action: "keep" }> => ({
    action: "keep",
    groupId: "g1",
    threadId,
  });

  it("finds the group and the run to keep", () => {
    expect(phoneRunToKeep(known, keep(runThreadId1))).toEqual({ group, kept: runSessions[0] });
  });

  it("refuses a group that is gone, a chat outside it, and a run still working", () => {
    const elsewhere = { ...known, groups: [] as RunGroup[] };
    expect(phoneRunToKeep(elsewhere, keep(runThreadId1))).toMatchObject({ error: expect.stringContaining("gone") });
    expect(phoneRunToKeep(known, keep(sourceThreadId))).toMatchObject({
      error: expect.stringContaining("not one of these runs"),
    });
    const working = [...sessions];
    working[0] = { ...working[0], status: "working" } as AgentSession;
    expect(phoneRunToKeep({ ...known, sessions: working }, keep(runThreadId1))).toMatchObject({
      error: expect.stringContaining("still working"),
    });
  });
});

describe("runsLaunching", () => {
  const pending = (sessionId: string, errorMessage?: string) => ({
    sessionId,
    ...(errorMessage ? { errorMessage } : {}),
  });

  it("is true while a run has not started or not got its message yet", () => {
    expect(runsLaunching([], [pending("s-run-1")], {})).toBe(false);
    expect(runsLaunching([group], [pending("s-run-1")], {})).toBe(true);
    expect(runsLaunching([group], [pending("s-run-1", "The CLI is missing.")], {})).toBe(false);
    expect(runsLaunching([group], [pending("s-elsewhere")], {})).toBe(false);
    expect(runsLaunching([group], [], { "s-run-2": { text: "Hi" } })).toBe(true);
  });
});
