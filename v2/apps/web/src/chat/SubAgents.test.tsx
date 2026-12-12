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
import { buildSubAgents, SubAgentsCard, SubAgentsTray, summarizeSubAgents } from "./SubAgents.js";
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

describe("SubAgentsCard & SubAgentsTray", () => {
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

  it("groups 12 sub-agents in SubAgentsCard with filters, Open, and Stop", async () => {
    const items = makeItems();
    const onOpen = vi.fn();
    const onStop = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);

    await act(async () => {
      createRoot(container).render(<SubAgentsCard items={items} onOpen={onOpen} onStop={onStop} />);
    });

    expect(container.querySelector(".sub-agents-pill")?.textContent).toBe("7 running · 5 done");
    expect(container.querySelector(".sub-agents-total")?.textContent).toBe("12 total");
    expect(container.querySelectorAll(".sub-agent-row").length).toBe(12);

    const runningTab = [...container.querySelectorAll<HTMLButtonElement>(".sub-agents-filter")].find((btn) =>
      btn.textContent?.includes("Running 7"),
    );
    expect(runningTab).toBeTruthy();
    await act(async () => {
      runningTab?.click();
    });
    expect(container.querySelectorAll(".sub-agent-row").length).toBe(7);

    const firstOpen = container.querySelector<HTMLButtonElement>(".sub-agent-open");
    await act(async () => {
      firstOpen?.click();
    });
    expect(onOpen).toHaveBeenCalledTimes(1);

    const firstStop = container.querySelector<HTMLButtonElement>(".sub-agent-stop");
    await act(async () => {
      firstStop?.click();
    });
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("starts SubAgentsTray collapsed, expands on click, supports Stop all, and hides when idle", async () => {
    const items = makeItems();
    const onStopAll = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<SubAgentsTray items={items} onStopAll={onStopAll} />);
    });

    expect(container.querySelector(".tray-title")?.textContent).toBe("7 of 12 sub-agents working");
    expect(container.querySelector(".sub-agents-tray-body")).toBeNull();

    const toggle = container.querySelector<HTMLButtonElement>(".sub-agents-tray-toggle");
    await act(async () => {
      toggle?.click();
    });
    expect(container.querySelector(".sub-agents-tray-body")).not.toBeNull();
    expect(container.querySelectorAll(".sub-agent-row").length).toBe(12);

    const stopAll = container.querySelector<HTMLButtonElement>(".sub-agents-stop-all");
    await act(async () => {
      stopAll?.click();
    });
    expect(onStopAll).toHaveBeenCalledTimes(1);

    const doneOnly = items.map((item) => ({ ...item, status: "done" as const }));
    await act(async () => {
      root.render(<SubAgentsTray items={doneOnly} onStopAll={onStopAll} />);
    });
    expect(container.querySelector(".sub-agents-tray")).toBeNull();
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
    await act(async () => {
      createRoot(container).render(<SubAgentsCard items={items} />);
    });

    expect(container.querySelector(".sub-agent-logo")).not.toBeNull();
    expect(container.querySelector(".buddy-avatar")).toBeNull();
    expect(container.querySelector(".sub-agent-account")?.textContent).toBe("Work Pro");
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
