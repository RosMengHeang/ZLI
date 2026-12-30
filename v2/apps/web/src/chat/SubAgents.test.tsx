// @vitest-environment jsdom

import type {
  TerminalId,
  TerminalProjection,
  ThreadActivityProjection,
  ThreadId,
  ThreadProjection,
  WorktreeId,
  WorktreeProjection,
} from "@zli-v2/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentHandoffRow, isAgentHandoffMessage, parseAgentHandoff } from "./agentHandoff.js";
import type { RoomHelper } from "./room.js";
import { buildSubAgents, SubAgentsCard, summarizeSubAgents } from "./SubAgents.js";
import { groupTurns } from "./turns.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const worktreeId = "wt-main" as WorktreeId;
const otherWorktreeId = "wt-other" as WorktreeId;
const worktrees = [
  { worktreeId, projectId: "p1", path: "C:/repo", branch: "main", status: "ready" },
  { worktreeId: otherWorktreeId, projectId: "p1", path: "C:/repo-wt", branch: "feat/audit", status: "ready" },
] as WorktreeProjection[];

function chatHelper(overrides: Omit<Partial<ThreadProjection>, "threadId"> & { threadId: string }): RoomHelper {
  const threadId = overrides.threadId as ThreadId;
  return {
    kind: "chat",
    id: threadId,
    thread: {
      worktreeId,
      provider: "claude-code",
      status: "working",
      capabilities: {},
      createdAt: "2026-12-12T10:00:00.000Z",
      ...overrides,
      threadId,
    } as ThreadProjection,
  };
}

function terminalHelper(
  overrides: Omit<Partial<TerminalProjection>, "terminalId"> & { terminalId: string },
): RoomHelper {
  const terminalId = overrides.terminalId as TerminalId;
  return {
    kind: "terminal",
    id: terminalId,
    terminal: {
      worktreeId,
      status: "running",
      agent: { provider: "codex" },
      createdAt: "2026-12-12T10:00:05.000Z",
      ...overrides,
      terminalId,
    } as TerminalProjection,
  };
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("buildSubAgents & summarizeSubAgents", () => {
  it("shows the native worker's model and stays active when the parent is idle", () => {
    const items = buildSubAgents({
      helpers: [],
      activities: [],
      providers: [],
      worktrees,
      hostWorktreeId: worktreeId,
      seenAt: new Map(),
      threads: [{ threadId: "lead", provider: "claude-code", status: "idle", model: "opus" }] as ThreadProjection[],
      nativeActivities: [
        {
          activityId: "call",
          threadId: "lead",
          subAgent: "Audit",
          status: "running",
          input: [{ key: "model", value: "sonnet" }],
        },
      ] as ThreadActivityProjection[],
    });
    expect(items[0]).toMatchObject({ status: "working", model: "sonnet" });
  });

  it("calls a task stopped only when it did not finish, whatever its report says", () => {
    const statusOf = (status: string) =>
      buildSubAgents({
        helpers: [],
        activities: [],
        providers: [],
        worktrees,
        hostWorktreeId: worktreeId,
        seenAt: new Map(),
        threads: [{ threadId: "lead", provider: "claude-code", status: "idle" }] as ThreadProjection[],
        nativeActivities: [
          { activityId: "call", threadId: "lead", subAgent: "Audit", status, detail: "Stopped" },
        ] as ThreadActivityProjection[],
      })[0]?.status;
    expect([statusOf("failed"), statusOf("completed")]).toEqual(["stopped", "done"]);
  });

  it("lets a task be continued again when the agent that took it over never started", () => {
    const attempt = (over: Partial<ThreadProjection>) =>
      buildSubAgents({
        helpers: [chatHelper({ threadId: "helper", startedBy: "lead" as ThreadId, nativeTaskId: "call", ...over })],
        activities: [],
        providers: [],
        worktrees,
        hostWorktreeId: worktreeId,
        seenAt: new Map(),
        threads: [{ threadId: "lead", provider: "claude-code", status: "idle" }] as ThreadProjection[],
        nativeActivities: [
          { activityId: "call", threadId: "lead", subAgent: "Audit", status: "failed" },
        ] as ThreadActivityProjection[],
      }).map((item) => [item.id, item.status]);
    expect(attempt({ status: "failed" })).toEqual([
      ["call", "failed"],
      ["helper", "failed"],
    ]);
    expect(attempt({ status: "failed", providerSessionId: "session" })).toEqual([["helper", "failed"]]);
    expect(attempt({ status: "starting" })).toEqual([["helper", "starting"]]);
  });

  it("retains a task across accounts, counting active turn time instead of the recovery delay", () => {
    const first = chatHelper({
      threadId: "old",
      name: "Review",
      status: "failed",
      usageLimit: {},
      originPromptId: "original",
      accountId: "account-one",
    });
    const middle = chatHelper({ threadId: "middle", continues: "old" as ThreadId, status: "stopped" });
    const next = chatHelper({
      threadId: "new",
      accountId: "account-two",
      continues: "middle" as ThreadId,
      provider: "droid",
      status: "idle",
    });
    const nested = chatHelper({ threadId: "nested", startedBy: "old" as ThreadId, status: "working" });
    const helpers = [first, next, nested, middle];
    const items = buildSubAgents({
      helpers,
      threads: helpers.flatMap((h) => (h.kind === "chat" ? [h.thread] : [])),
      turns: [
        {
          threadId: "old" as ThreadId,
          turnId: "1",
          startedAt: "2026-12-01T10:00:00Z",
          completedAt: "2026-12-01T10:00:40Z",
        },
        {
          threadId: "new" as ThreadId,
          turnId: "2",
          startedAt: "2026-12-01T10:05:40Z",
          completedAt: "2026-12-01T10:06:00Z",
        },
      ],
      activities: [],
      providers: undefined,
      worktrees,
      hostWorktreeId: worktreeId,
      seenAt: new Map(),
    });
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      taskId: "old",
      accountId: "account-two",
      name: "Review",
      id: "new",
      provider: "droid",
      elapsedMs: 60000,
      originPromptId: "original",
    });
    expect(items[1]?.parentId).toBe("new");
  });
  it("keeps a waiting grandchild with its parent even when the parent has finished", () => {
    const helpers = [
      chatHelper({ threadId: "p", name: "Builder", status: "idle" }),
      chatHelper({ threadId: "c", startedBy: "p" as ThreadId, status: "waiting" }),
    ];
    const items = buildSubAgents({
      helpers,
      activities: [],
      providers: undefined,
      worktrees,
      hostWorktreeId: worktreeId,
      seenAt: new Map(),
    });
    expect(items.map((item) => item.id)).toEqual(["p", "c"]);
    expect(items[1]?.parents).toEqual(["Builder"]);
    expect(summarizeSubAgents(items).waiting).toBe(1);
  });
  it("sorts waiting, then working, then failed, then done, and derives smart summaries", () => {
    const helpers: RoomHelper[] = [
      chatHelper({
        threadId: "t-done",
        name: "api-routes",
        status: "idle",
        createdAt: "2026-12-12T10:00:00.000Z",
        updatedAt: "2026-12-12T10:00:11.000Z",
      }),
      chatHelper({
        threadId: "t-failed",
        name: "db-check",
        status: "failed",
        errorMessage: "Connection refused\nstack line",
      }),
      chatHelper({
        threadId: "t-work",
        name: "auth-audit",
        status: "working",
        worktreeId: otherWorktreeId,
      }),
      chatHelper({
        threadId: "t-wait",
        name: "billing",
        status: "waiting",
      }),
      terminalHelper({ terminalId: "term-1", name: "runner" }),
    ];
    const activities = [
      {
        activityId: "a1",
        threadId: "t-done" as ThreadId,
        kind: "file-read",
        title: "Read routes.ts",
        status: "completed",
        files: ["src/routes.ts", "src/auth.ts"],
      },
      {
        activityId: "a2",
        threadId: "t-work" as ThreadId,
        kind: "file-read",
        title: "Read src/auth/session.ts",
        status: "running",
      },
    ] as unknown as ThreadActivityProjection[];

    const items = buildSubAgents({
      helpers,
      activities,
      providers: [
        { provider: "claude-code", displayName: "Claude Code", status: "found", path: "claude" },
        { provider: "codex", displayName: "Codex", status: "found", path: "codex" },
      ],
      worktrees,
      hostWorktreeId: worktreeId,
      seenAt: new Map(),
    });

    expect(items.map((item) => item.id)).toEqual(["t-wait", "term-1", "t-work", "t-failed", "t-done"]);
    expect(items[0]?.detail).toBe("Needs your input");
    expect(items[1]?.detail).toBe("Working in terminal");
    expect(items[2]?.branch).toBe("feat/audit");
    expect(items[3]?.detail).toBe("Connection refused");
    expect(items[4]?.detail).toBe("Done · 2 files reviewed");

    const stats = summarizeSubAgents(items);
    expect(stats.total).toBe(5);
    expect(stats.active).toBe(3);
    expect(stats.summary).toBe("1 waiting · 2 running · 1 done · 1 failed");
  });
});

describe("SubAgentsCard", () => {
  const makeItems = () =>
    buildSubAgents({
      helpers: Array.from({ length: 12 }, (_, index) =>
        chatHelper({
          threadId: `sub-${index + 1}`,
          name: `worker-${index + 1}`,
          status: index < 7 ? "working" : "idle",
          createdAt: `2026-12-12T10:00:${String(index).padStart(2, "0")}.000Z`,
          updatedAt: `2026-12-12T10:00:${String(index + 10).padStart(2, "0")}.000Z`,
        }),
      ),
      activities: [],
      providers: [{ provider: "claude-code", displayName: "Claude Code", status: "found", path: "claude" }],
      worktrees,
      hostWorktreeId: worktreeId,
      seenAt: new Map(),
    });

  it("offers reset only for blocked agents on the same provider and account", async () => {
    const helpers = ["a", "a", "b", "a", "b"].map((accountId, i) =>
      chatHelper({
        threadId: `id${i}`,
        accountId,
        providerSessionId: `saved-${i}`,
        provider: i === 3 ? "droid" : "claude-code",
        ...(i === 4 ? {} : { status: "failed", usageLimit: { resetsAt: "2099-01-01T00:00:00Z" } }),
      }),
    );
    const items = buildSubAgents({
      helpers,
      activities: [],
      providers: undefined,
      worktrees,
      hostWorktreeId: worktreeId,
      seenAt: new Map(),
      accountLabels: new Map([
        ["a", "Work"],
        ["b", "Other"],
      ]),
    });
    const container = document.createElement("div");
    const root = createRoot(container);
    const resume = vi.fn();
    await act(async () => root.render(<SubAgentsCard history items={items} onResumeAtReset={resume} />));
    const actions = [...container.querySelectorAll("button")].filter((b) => b.textContent?.startsWith("Resume"));
    expect(actions).toHaveLength(1);
    expect(actions[0]?.textContent).toContain("Resume 2 at reset");
    expect(resume).not.toHaveBeenCalled();
    await act(async () => actions[0]?.click());
    expect(resume).toHaveBeenCalledWith(items.filter((item) => item.id === "id0" || item.id === "id1"));
    await act(async () => root.unmount());
  });
  it("previews three, expands all, resets on collapse and folds when the last agent finishes", async () => {
    const items = makeItems();
    const onOpen = vi.fn();
    const onStop = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const show = async (rows: typeof items) => {
      await act(async () => root.render(<SubAgentsCard items={rows} onOpen={onOpen} onStop={onStop} />));
    };
    const click = async (selector: string) => {
      await act(async () => container.querySelector<HTMLButtonElement>(selector)?.click());
    };
    const count = () => container.querySelectorAll(".sub-agent-row").length;
    await show([]);
    expect(container.textContent).toBe("");
    await show(items.slice(0, 3));
    expect(count()).toBe(3);
    expect(container.querySelector(".sub-agents-more")).toBeNull();
    await show(items);
    expect(container.querySelector(".sub-agents-toggle")?.textContent).toBe("12 sub-agents");
    expect(container.querySelector(".sub-agents-more")?.textContent).toBe("Show 9 more");
    await click(".sub-agents-more");
    expect(count()).toBe(12);
    expect(container.querySelector(".is-working .sub-agent-row .sub-agent-detail")?.textContent).toBe("Working");
    expect(container.querySelector(".sub-agent-row.is-done .sub-agent-detail")?.textContent).toBe("Done");
    expect(container.querySelectorAll(".sub-agent-stop.is-danger")).toHaveLength(7);
    expect(container.querySelectorAll(".sub-agent-time")).toHaveLength(12);
    expect(container.querySelector(".sub-agent-row.is-done .sub-agent-time")?.textContent).toBe("10s");
    expect(container.querySelector(".working-matrix")).toBeNull();
    await click(".sub-agents-more");
    expect(count()).toBe(3);
    await click(".sub-agent-open");
    await click(".sub-agent-stop");
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledWith(items[0]?.id);
    expect(onStop).toHaveBeenCalledWith(items[0]);
    await click(".sub-agents-more");
    await click(".sub-agents-toggle");
    expect(count()).toBe(0);
    await click(".sub-agents-toggle");
    expect(count()).toBe(3);
    await show(items.map((item) => ({ ...item, status: "done" })));
    expect(count()).toBe(0);
    await show(items);
    expect(count()).toBe(3);
    await act(async () => root.unmount());
  });

  it("opens Computer history with three rows even when all ten agents have finished", async () => {
    const items = makeItems()
      .slice(0, 10)
      .map((item) => ({ ...item, status: "done" as const }));
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => root.render(<SubAgentsCard history items={items} />));
    expect(container.querySelector(".sub-agents-toggle")?.textContent).toBe("10 sub-agents");
    expect(container.querySelectorAll(".sub-agent-row")).toHaveLength(3);
    const more = container.querySelector<HTMLButtonElement>(".sub-agents-more");
    expect(more?.textContent).toBe("Show 7 more");
    await act(async () => more?.click());
    expect(container.querySelectorAll(".sub-agent-row")).toHaveLength(10);
    await act(async () => more?.click());
    expect(container.querySelectorAll(".sub-agent-row")).toHaveLength(3);
    await act(async () => root.unmount());
  });

  it("renders ProviderMark logo (no buddy avatar) and optional account badge in SubAgentsCard", async () => {
    const accountLabels = new Map([["acct-work", "Work Pro"]]);
    const items = buildSubAgents({
      helpers: [
        chatHelper({
          threadId: "t-acct",
          provider: "claude-code",
          name: "Reviewer",
          status: "working",
          accountId: "acct-work",
        }),
      ],
      activities: [],
      providers: undefined,
      worktrees,
      hostWorktreeId: worktreeId,
      seenAt: new Map(),
      accountLabels,
    });

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(<SubAgentsCard items={items} />));
    expect(container.querySelector(".sub-agent-name")?.textContent).toBe("Reviewer");
    expect(container.querySelector(".sub-agent-detail")?.textContent).toBe("Working");
    expect(container.querySelector(".sub-agent-account")).toBeNull();
    await act(async () => root.render(<SubAgentsCard history items={items} />));

    expect(container.querySelector(".sub-agent-logo")).not.toBeNull();
    expect(container.querySelector(".buddy-avatar")).toBeNull();
    expect(container.querySelector(".sub-agent-account")?.textContent).toBe("Work Pro");
    await act(async () => root.unmount());
  });
});

describe("AgentHandoffRow & parseAgentHandoff", () => {
  it("parses message_agent user-queued replies, excludes them from TurnRail prompts, and renders collapsible handoff row", async () => {
    const subId = "t-sub-1" as ThreadId;
    const hostId = "t-host-1" as ThreadId;
    const handoffMessage = {
      messageId: "m-1",
      threadId: hostId,
      role: "user" as const,
      text: "Message from bob, your sub-agent, working on branch codex-fix (reply to bob):\n\nAll 12 tests pass.\nReady to merge.",
      createdAt: "2026-04-01T10:01:00.000Z",
    };
    const userMessage = {
      messageId: "m-2",
      threadId: hostId,
      role: "user" as const,
      text: "Ship it",
      createdAt: "2026-04-01T10:02:00.000Z",
    };

    expect(isAgentHandoffMessage(handoffMessage)).toBe(true);
    expect(isAgentHandoffMessage(userMessage)).toBe(false);

    const turns = groupTurns([
      { kind: "message", message: handoffMessage },
      { kind: "message", message: userMessage },
    ]);
    expect(turns.prompts.map((p) => p.text)).toEqual(["Ship it"]);

    const handoff = parseAgentHandoff(handoffMessage);
    expect(handoff).toMatchObject({
      senderName: "bob",
      relation: "sub-agent",
      branch: "codex-fix",
      preview: "All 12 tests pass.",
    });
    if (!handoff) throw new Error("Expected parsed handoff");

    const onOpen = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    await act(async () => {
      createRoot(container).render(
        <AgentHandoffRow handoff={{ ...handoff, senderId: subId, provider: "codex" }} onOpen={onOpen} />,
      );
    });

    expect(container.querySelector(".agent-handoff-logo")).not.toBeNull();
    expect(container.querySelector(".buddy-avatar")).toBeNull();
    expect(container.querySelector(".agent-handoff-sender")?.textContent).toBe("bob");
    expect(container.querySelector(".agent-handoff-role")?.textContent).toBe("Sub-agent");
    expect(container.querySelector(".agent-handoff-branch")?.textContent).toBe("codex-fix");
    expect(container.querySelector(".agent-handoff-preview")?.textContent).toBe("All 12 tests pass.");
    expect(container.querySelector(".agent-handoff-body")).toBeNull();

    const toggle = container.querySelector<HTMLButtonElement>(".agent-handoff-toggle");
    await act(async () => {
      toggle?.click();
    });
    expect(container.querySelector(".agent-handoff-body")?.textContent).toContain("Ready to merge.");

    const openBtn = container.querySelector<HTMLButtonElement>(".agent-handoff-open");
    await act(async () => {
      openBtn?.click();
    });
    expect(onOpen).toHaveBeenCalledWith(subId);
  });
});
