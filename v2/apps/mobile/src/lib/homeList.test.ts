import type { PhoneRunGroup } from "@zli-v2/contracts";
import { PhoneMachine } from "@zli-v2/remote-protocol";
import { describe, expect, it } from "vitest";

import { demoProjection } from "./demoDesktop.js";
import { ids } from "./fixtures.js";
import { byFolder, byNeed, edgeOf, FOLDER_CHATS_SHOWN, machineItems } from "./homeList.js";
import { runsLine } from "./runs.js";
import { projectSections } from "./views.js";

const projection = demoProjection();

describe("byNeed", () => {
  it("folds Done behind its newest chat while something else is going on", () => {
    const items = byNeed(projection, undefined);
    expect(items.filter((item) => item.kind === "group").map((item) => item.title)).toEqual([
      "Needs you",
      "Working",
      "Terminals",
      "Done",
    ]);
    const done = items.at(-1);
    expect(done).toMatchObject({ kind: "group", key: "done", folded: true, newest: { name: expect.any(String) } });
  });

  it("lists every finished chat once the person opens Done", () => {
    const folded = byNeed(projection, false);
    const open = byNeed(projection, true);
    const done = open.find((item) => item.key === "done");
    expect(done?.kind === "group" && done.count).toBe(open.length - folded.length);
  });

  it("opens Done by itself when nothing else is listed", () => {
    const quiet = {
      ...projection,
      requests: [],
      terminals: [],
      threads: projection.threads.map((thread) => ({ ...thread, status: "idle" as const, usageLimit: undefined })),
    } as unknown as typeof projection;
    expect(byNeed(quiet, undefined)[0]).toMatchObject({ key: "done", folded: false });
  });

  it("rounds only the ends of each island", () => {
    const items = byNeed(projection, true);
    for (const [index, item] of items.entries()) {
      if (item.kind === "group") continue;
      expect(edgeOf(items, index)).toEqual({
        first: items[index - 1]?.kind === "group",
        last: items[index + 1] === undefined || items[index + 1]?.kind === "group",
      });
    }
  });
});

describe("byFolder", () => {
  const sections = projectSections(projection);
  const first = sections[0]?.project.projectId ?? "";

  it("hides a collapsed folder's rows but still counts them", () => {
    const items = byFolder(projection, sections.slice(0, 1), { collapsed: [first], expanded: new Set() });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "folder", collapsed: true });
  });

  it("folds long folders under Show more", () => {
    const [section] = sections;
    const entry = section?.worktrees.find((candidate) => candidate.agents.length > 0);
    const [agent] = entry?.agents ?? [];
    if (!section || !entry || !agent) throw new Error("The demo has no chat in its first folder.");
    const long = { ...section, worktrees: [{ ...entry, shells: [], agents: Array.from({ length: 8 }, () => agent) }] };
    const count = (expanded: ReadonlySet<string>) =>
      byFolder(projection, [long], { collapsed: [], expanded }).filter((item) => item.kind === "chat").length;
    expect(count(new Set())).toBe(FOLDER_CHATS_SHOWN);
    expect(count(new Set([first]))).toBe(8);
  });
});

describe("best-of runs", () => {
  const template = projection.threads.find((thread) => thread.status === "working");
  if (!template) throw new Error("The demo has no working chat to start runs from.");
  const runThreads = [1, 2].map((number) => ({
    ...template,
    threadId: `run-thread-${number}`,
    sessionId: `run-session-${number}`,
    name: `Run ${number}`,
  }));
  const withRuns = {
    ...projection,
    threads: [...projection.threads, ...runThreads],
  } as unknown as typeof projection;

  const runGroup = (
    runs: { state: "running" | "done" | "failed"; threadId: string; sessionId: string }[],
  ): PhoneRunGroup => ({
    groupId: "runs-1",
    sourceSessionId: "source-session",
    sourceThreadId: ids.working,
    label: "feature/login",
    prompt: "Fix the login form three ways",
    createdAt: "2026-12-02T10:00:00.000Z",
    runs: runs.map((run, index) => ({
      number: index + 1,
      sessionId: run.sessionId,
      threadId: run.threadId,
      state: run.state,
      provider: "codex",
      agent: "Codex",
      modelLabel: "GPT-5.5 Codex",
      worktreeId: ids.feature,
      branch: `feature/login-run${index + 1}`,
      deletesBranch: true,
      files: 1,
      additions: 2,
      deletions: 0,
    })),
  });

  it("lists a group's runs under the chat they came from, never as chats of their own", () => {
    const group = runGroup([
      { state: "done", threadId: "run-thread-1", sessionId: "run-session-1" },
      { state: "running", threadId: "run-thread-2", sessionId: "run-session-2" },
    ]);
    const items = byNeed(withRuns, true, [group]);
    const chatAt = items.findIndex((item) => item.kind === "chat" && item.key === ids.working);
    expect(items[chatAt + 1]).toMatchObject({ kind: "runs", key: "runs:runs-1", group, asking: [] });
    expect(runsLine(group)).toEqual({ text: "1 of 2 runs finished", ready: false });
    // The runs are not chats: the list is the same as one without them at all.
    expect(items.filter((item) => item.kind === "chat")).toEqual(
      byNeed(projection, true).filter((item) => item.kind === "chat"),
    );
    expect(items.filter((item) => item.kind === "chat" && item.key.startsWith("run-thread"))).toEqual([]);
  });

  it("offers to compare once all runs stopped, and says which one asks something", () => {
    const finished = runGroup([
      { state: "done", threadId: "run-thread-1", sessionId: "run-session-1" },
      { state: "failed", threadId: "run-thread-2", sessionId: "run-session-2" },
    ]);
    expect(runsLine(finished)).toEqual({ text: "Compare 2 runs", ready: true });
    const [request] = projection.requests ?? [];
    const asked = {
      ...withRuns,
      requests: [{ ...request, requestId: "run-asks", threadId: "run-thread-2" }],
    } as unknown as typeof projection;
    const row = byNeed(asked, true, [finished]).find((item) => item.kind === "runs");
    expect(row).toMatchObject({ asking: [2] });
    expect(runsLine(finished, [2])).toEqual({ text: "Run 2 needs you", ready: false });
  });

  it("keeps a group whose chat is not listed under a heading of its own", () => {
    const orphan = {
      ...runGroup([
        { state: "done", threadId: "run-thread-1", sessionId: "run-session-1" },
        { state: "done", threadId: "run-thread-2", sessionId: "run-session-2" },
      ]),
      sourceThreadId: "not-in-the-list",
      sourceSessionId: "not-in-the-list",
    };
    const items = byNeed(withRuns, undefined, [orphan]);
    const head = items.findIndex((item) => item.kind === "group" && item.key === "runs-from:runs-1");
    expect(head).toBeGreaterThanOrEqual(0);
    expect(items[head + 1]?.kind).toBe("runs");
  });

  it("keeps runs with their folder, and hides them when it folds", () => {
    const sections = projectSections(withRuns);
    const group = runGroup([
      { state: "done", threadId: "run-thread-1", sessionId: "run-session-1" },
      { state: "done", threadId: "run-thread-2", sessionId: "run-session-2" },
    ]);
    const items = byFolder(withRuns, sections, { collapsed: [], expanded: new Set() }, [group]);
    const chatAt = items.findIndex((item) => item.kind === "chat" && item.key === ids.working);
    expect(items[chatAt + 1]?.kind).toBe("runs");
    expect(items.filter((item) => item.kind === "chat")).toEqual(
      byFolder(projection, projectSections(projection), { collapsed: [], expanded: new Set() }).filter(
        (item) => item.kind === "chat",
      ),
    );

    const stopped = { ...group, sourceThreadId: "not-listed", sourceSessionId: "not-listed" };
    const elsewhere = byFolder(withRuns, sections, { collapsed: [], expanded: new Set() }, [stopped]);
    expect(elsewhere.filter((item) => item.kind === "runs")).toMatchObject([{ title: "Runs from feature/login" }]);

    const folded = byFolder(withRuns, sections, { collapsed: [ids.project], expanded: new Set() }, [group]);
    expect(folded.filter((item) => item.kind === "runs")).toEqual([]);
  });
});

describe("machineItems", () => {
  const machine: PhoneMachine = PhoneMachine.parse({
    id: "demo-laptop",
    name: "Laptop upstairs",
    state: "connected",
    chats: [
      {
        threadId: "aa000000-0000-4000-8000-000000000002",
        title: "Add the dark theme",
        provider: "claude-code",
        project: "app",
        branch: "feat/dark-theme",
        status: "working",
        needsYou: false,
        text: "Editing src/theme.ts",
        lastAt: "2026-12-01T08:00:00.000Z",
      },
      {
        threadId: "aa000000-0000-4000-8000-000000000003",
        title: "Draft the release notes",
        provider: "codex",
        project: "app",
        branch: "main",
        status: "waiting",
        needsYou: true,
        text: "Can I run the build? It writes to dist/.",
        lastAt: "2026-12-01T07:40:00.000Z",
      },
    ],
  });

  it("heads another machine's chats with its name, after the desktop's own", () => {
    const own = byNeed(demoProjection(), true);
    const items = [...own, ...machineItems([machine])];
    expect(items.slice(own.length).map((item) => item.kind)).toEqual(["machine", "machineChat", "machineChat"]);
    expect(items[own.length]).toMatchObject({
      kind: "machine",
      key: "machine:demo-laptop",
      title: "On Laptop upstairs",
      tone: "green",
      count: 2,
    });
    const last = items.at(-1);
    expect(last).toMatchObject({ kind: "machineChat", machineId: "demo-laptop", machineName: "Laptop upstairs" });
    // The machine's rows sit in an island of their own, below the desktop's last one.
    expect(edgeOf(items, own.length + 1)).toEqual({ first: true, last: false });
    // With no machines, the desktop's own chats still end the list.
    expect(byNeed(demoProjection(), undefined).at(-1)?.kind).toBe("group");
    expect(machineItems(undefined)).toEqual([]);
  });

  it("leaves out machines without chats and notes the ones it cannot reach", () => {
    expect(machineItems([{ ...machine, chats: [] }])).toEqual([]);
    expect(machineItems([{ ...machine, state: "offline" }])[0]).toMatchObject({
      kind: "machine",
      title: "On Laptop upstairs",
      note: "Not connected",
      tone: "neutral",
      count: 2,
    });
    expect(machineItems([{ ...machine, state: "connecting" }])[0]).toMatchObject({ note: "Connecting" });
  });
});
