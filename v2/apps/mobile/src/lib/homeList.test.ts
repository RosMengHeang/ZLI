import type { PhoneRunGroup } from "@zli-v2/contracts";
import { PhoneMachine } from "@zli-v2/remote-protocol";
import { describe, expect, it } from "vitest";

import { demoProjection } from "./demoDesktop.js";
import { ids } from "./fixtures.js";
import {
  byFolder,
  byNeed,
  edgeOf,
  FOLDER_CHATS_SHOWN,
  machineItems,
  machinesWaiting,
  waitsOnPerson,
} from "./homeList.js";
import { runsLine } from "./runs.js";
import { projectSections } from "./views.js";

const projection = demoProjection();

describe("byNeed", () => {
  it("folds Done behind its newest chat while something else is going on", () => {
    const items = byNeed(projection, undefined);
    expect(items.filter((item) => item.kind === "group").map((item) => item.title)).toEqual([
      "Needs you",
      "Working",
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

  it("boxes the group that waits on the person and nothing else", () => {
    const items = byNeed(projection, true);
    const next = items.findIndex((item, index) => index > 0 && item.kind === "group");
    expect(items[0]?.key).toBe("waiting");
    expect(items.map((_, index) => waitsOnPerson(items, index))).toEqual(items.map((_, index) => index < next));
  });

  it("marks the first and last row of each group", () => {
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
    // Every chat still has its own row, and no run has one. Runs may move their folder's worktrees about.
    const whole = { collapsed: [], expanded: new Set<string>([ids.project]) };
    const chatKeys = (list: typeof items) => list.flatMap((item) => (item.kind === "chat" ? [item.key] : [])).sort();
    expect(chatKeys(byFolder(withRuns, sections, whole, [group]))).toEqual(
      chatKeys(byFolder(projection, projectSections(projection), whole)),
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
    kind: "computer",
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
      title: "Laptop upstairs",
      cloud: false,
      note: "Another computer",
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

  it("keeps Done last, with what finished on every machine in it", () => {
    const [chat] = machine.chats;
    if (!chat) throw new Error("no chat");
    const ran = {
      ...chat,
      threadId: ids.stopped as typeof chat.threadId,
      title: "Load test",
      status: "idle",
      lastAt: "2099-01-01T00:00:00.000Z",
    };
    const box: PhoneMachine = { ...machine, id: "box", name: "Load test box", kind: "sandbox", chats: [ran] };
    const mixed: PhoneMachine = {
      ...machine,
      chats: [...machine.chats, { ...ran, status: "failed", lastAt: undefined }],
    };
    const own = byNeed(projection, true).filter((item) => item.kind === "chat").length;

    const folded = byNeed(projection, undefined, [], [mixed, box]);
    expect(folded.slice(-3).map((item) => item.key)).toEqual([
      "machine:demo-laptop",
      `machine:demo-laptop:${chat.threadId}`,
      "done",
    ]);
    expect(folded.at(-3)).toMatchObject({ count: 1 });
    expect(folded.at(-1)).toMatchObject({ folded: true, newest: { name: "Load test" } });

    const open = byNeed(projection, true, [], [mixed, box]);
    const at = open.findIndex((item) => item.key === "done");
    // The newest comes first wherever it ran, and one with no time comes last.
    expect(open[at + 1]).toMatchObject({ kind: "machineChat", machineName: "Load test box", cloud: true, mixed: true });
    expect(open.at(-1)).toMatchObject({ kind: "machineChat", machineName: "Laptop upstairs", cloud: false });
    expect(open.filter((item) => item.kind === "chat")).toHaveLength(own);
    const head = open[at];
    expect(head?.kind === "group" && head.count).toBe(open.length - at - 1);
  });

  it("puts what waits on the person on any machine under Needs you, unless it cannot take an answer", () => {
    const asks = `machine:demo-laptop:${machine.chats[1]?.threadId}`;
    const items = byNeed(projection, false, [], [machine]);
    const at = items.findIndex((item) => item.key === asks);
    expect(waitsOnPerson(items, at)).toBe(true);
    expect(items[at]).toMatchObject({ mixed: true, machineName: "Laptop upstairs" });
    const own = byNeed(projection, false)[0];
    expect(items[0]).toMatchObject({ key: "waiting", count: (own?.kind === "group" ? own.count : 0) + 1 });
    expect(machinesWaiting([machine])).toBe(1);

    // With nothing of the desktop's own to answer, the group is still there.
    const calm = { ...projection, threads: [], requests: [] } as unknown as typeof projection;
    expect(
      byNeed(calm, false, [], [machine])
        .map((item) => item.key)
        .slice(0, 2),
    ).toEqual(["waiting", asks]);

    const offline: PhoneMachine = { ...machine, state: "offline" };
    const away = byNeed(projection, false, [], [offline]);
    expect(
      waitsOnPerson(
        away,
        away.findIndex((item) => item.key === asks),
      ),
    ).toBe(false);
    expect(machinesWaiting([offline])).toBe(0);
    expect(machinesWaiting(undefined)).toBe(0);
  });

  it("leaves out machines without chats and notes the ones it cannot reach", () => {
    expect(machineItems([{ ...machine, chats: [] }])).toEqual([]);
    expect(machineItems([{ ...machine, state: "offline" }])[0]).toMatchObject({
      kind: "machine",
      title: "Laptop upstairs",
      note: "Another computer, not connected",
      tone: "neutral",
      count: 2,
    });
    expect(machineItems([{ ...machine, state: "connecting" }])[0]).toMatchObject({
      note: "Another computer, connecting",
    });
    expect(machineItems([{ ...machine, kind: "sandbox" }])[0]).toMatchObject({ note: "Cloud sandbox", cloud: true });
    // A desktop from before this does not say what the machine is.
    expect(machineItems([{ ...machine, kind: undefined }])[0]).toMatchObject({ note: "Another machine", cloud: false });
  });
});
