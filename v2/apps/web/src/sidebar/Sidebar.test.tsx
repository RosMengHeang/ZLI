// @vitest-environment jsdom

import {
  type Account,
  buddyChatRule,
  buddyWorkRule,
  EnvironmentId,
  ProjectId,
  type RuntimeProjection,
  WorktreeId,
} from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readDraft, resetDraftsForTests, sideDraftKey, writeDraft } from "../chat/drafts.js";
import { recordShippedPullRequest, resetShippedPullRequestsForTests } from "../review/shippedPullRequests.js";
import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import { type AgentSession, deriveSessions } from "../sessions/sessions.js";
import { updateAppSettings } from "../settings/appSettings.js";
import { type ProjectAgentActions, Sidebar, sessionMatches, type WorktreeAction } from "./Sidebar.js";
import { parseSidebarCollapsed } from "./sidebarLayout.js";

const bridge = {
  runtime: {
    dispatch: async () => undefined,
    getProjection: async () => undefined,
    onProjection: () => () => undefined,
  },
} as unknown as ZliBridge;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const mountedRoots = new Set<Root>();

// Most of these read the second line under each chat; one test below covers the one-line rows.
beforeEach(() => {
  updateAppSettings((current) => ({ ...current, compactChats: false, sidebarView: "projects" }));
});

afterEach(async () => {
  for (const root of [...mountedRoots]) {
    mountedRoots.delete(root);
    await act(async () => {
      root.unmount();
    });
  }
  document.body.replaceChildren();
  window.localStorage.clear();
});

const projectId = ProjectId.parse("00000000-0000-4000-8000-000000000010");
const checkoutId = WorktreeId.parse("00000000-0000-4000-8000-000000000011");
const featureId = WorktreeId.parse("00000000-0000-4000-8000-000000000012");

function projection(worktrees: RuntimeProjection["worktrees"]): RuntimeProjection {
  return {
    environment: {
      environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000001"),
      label: "Local",
      protocolVersion: 1,
      capabilities: {
        worktrees: true,
        terminals: true,
        browser: true,
        eventReplay: true,
      },
    },
    projects: [{ projectId, path: "/work/repo", name: "repo" }],
    worktrees,
    threads: [],
    terminals: [],
    browserTabs: [],
    attention: [],
    lastSequence: 1,
  };
}

const noop = () => undefined;

type MountOptions = {
  sessions?: AgentSession[];
  draftSessions?: AgentSession[];
  activeSessionId?: string;
  onSelectSession?: (session: AgentSession) => void;
  onDeleteSession?: (session: AgentSession) => void;
  onRenameSession?: (session: AgentSession) => void;
  onWorktreeAction?: (worktree: { worktreeId: string }, action: WorktreeAction) => void;
  onRemoveProject?: (projectId: string) => Promise<string | undefined>;
  onRenameProject?: (projectId: string, name: string) => void;
  onNewAgent?: (project?: { projectId: string }) => void;
  currentProjectId?: string;
  activeWorktreeId?: string;
  sidebarStyle?: "tree" | "branches" | "rail";
  selectedProjectId?: string;
  projectAgentActions?: (projectId: string) => ProjectAgentActions;
  onOpenSettings?: (section?: string) => void;

  onOpenUsage?: (section?: string) => void;
  scratchProjectId?: string;
  accounts?: readonly Account[];
  machine?: Parameters<typeof Sidebar>[0]["machine"];
  openMachineId?: string;
  onOpenMachine?: Parameters<typeof Sidebar>[0]["onOpenMachine"];
  onMuteChat?: Parameters<typeof Sidebar>[0]["onMuteChat"];
  onManageChat?: Parameters<typeof Sidebar>[0]["onManageChat"];
};

async function mount(current: RuntimeProjection | undefined, options: MountOptions = {}) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  mountedRoots.add(root);
  const render = (options: MountOptions) =>
    root.render(
      <RuntimeProvider bridge={bridge}>
        <Sidebar
          sidebarStyle={options.sidebarStyle ?? "tree"}
          projection={current}
          sessions={options.sessions ?? []}
          accounts={options.accounts}
          draftSessions={options.draftSessions}
          activeSessionId={options.activeSessionId}
          backgroundSessionIds={new Set()}
          activeWorktreeId={options.activeWorktreeId}
          currentProjectId={options.currentProjectId}
          selectedProjectId={options.selectedProjectId}
          onSelectSession={options.onSelectSession ?? noop}
          onDeleteSession={options.onDeleteSession ?? noop}
          onRenameSession={options.onRenameSession}
          onSelectWorktree={noop}
          onNewAgent={options.onNewAgent ?? noop}
          onOpenProject={noop}
          onRemoveProject={options.onRemoveProject ?? (async () => undefined)}
          onRenameProject={options.onRenameProject ?? noop}
          onWorktreeAction={options.onWorktreeAction ?? noop}
          onReviewSetup={noop}
          onShowSetupOutput={noop}
          onOpenSettings={options.onOpenSettings ?? noop}
          onOpenUsage={options.onOpenUsage ?? noop}
          projectAgentActions={options.projectAgentActions}
          scratchProjectId={options.scratchProjectId}
          machine={options.machine}
          openMachineId={options.openMachineId}
          onOpenMachine={options.onOpenMachine}
          onMuteChat={options.onMuteChat}
          onManageChat={options.onManageChat}
        />
      </RuntimeProvider>,
    );
  await act(async () => render(options));
  return {
    container,
    update: (next: MountOptions) => act(async () => render(next)),
    unmount: () => {
      mountedRoots.delete(root);
      return act(async () => root.unmount());
    },
  };
}

function button(root: ParentNode, label: string): HTMLButtonElement {
  const found = [...root.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === label || candidate.getAttribute("aria-label") === label,
  );
  if (!found) throw new Error(`No button ${label}`);
  return found;
}

/** Opens a row's "..." menu and returns its item labels; the menu renders in a portal on the body. */
async function openMenu(root: ParentNode, label: string): Promise<string[]> {
  await act(async () => button(root, label).click());
  return [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map((item) => item.textContent ?? "");
}

const has = (root: ParentNode, label: string) => {
  try {
    button(root, label);
    return true;
  } catch {
    return false;
  }
};

const agent = (worktreeId: string): AgentSession => ({
  sessionId: "session-1",
  worktreeId,
  provider: "claude",
  status: "working",
  mode: "terminal",
  createdAt: "2025-01-01T00:00:00.000Z",
  updatedAt: "2025-01-01T00:00:00.000Z",
});

const addProjectButtons = (root: ParentNode) =>
  [...root.querySelectorAll("button")].filter(
    (entry) => entry.textContent?.trim() === "Add project" || entry.getAttribute("aria-label") === "Add project",
  );

/** The top row, in order: search when there are projects, New chat, Add project. */
const primaryLabels = (root: ParentNode) =>
  [...root.querySelectorAll(".sidebar-actions > button, .sidebar-actions > label")].map((entry) =>
    entry.matches("label") ? "Search" : (entry.getAttribute("aria-label") ?? entry.textContent?.trim()),
  );

describe("Sidebar primary actions", () => {
  it("leads with one row: search wide, then New chat and Add project as squares beside it", async () => {
    const { container } = await mount(projection([]));
    expect(primaryLabels(container)).toEqual(["Search", "New chat", "Add project"]);
    // The shortcut lives in the tooltip and aria-keyshortcuts, not as words on the button.
    expect(container.querySelector(".sidebar-new-agent")?.getAttribute("aria-label")).toBe("New chat");
    expect(container.querySelector('input[aria-label="Find a chat"]')).not.toBeNull();
    expect(addProjectButtons(container)).toHaveLength(1);
    const newAgent = container.querySelector<HTMLButtonElement>(".sidebar-new-agent");
    expect(newAgent?.disabled).toBe(false);
    // Projects are headings with their initials, so no "Projects" label sits over them.
    expect(container.querySelector(".sidebar-heading")).toBeNull();
  });

  it("lists the scratch folder first, as No project", async () => {
    const scratchId = ProjectId.parse("00000000-0000-4000-8000-000000000030");
    const scratchCheckout = WorktreeId.parse("00000000-0000-4000-8000-000000000031");
    const current = projection([
      { worktreeId: checkoutId, projectId, path: "/work/repo", branch: "main", status: "ready", kind: "checkout" },
      {
        worktreeId: scratchCheckout,
        projectId: scratchId,
        path: "/data/Scratch",
        branch: "main",
        status: "ready",
        kind: "checkout",
      },
    ]);
    current.projects = [...current.projects, { projectId: scratchId, path: "/data/Scratch", name: "Scratch" }];
    const { container } = await mount(current, {
      sessions: [agent(checkoutId), { ...agent(scratchCheckout), sessionId: "session-2" }],
      scratchProjectId: scratchId,
    });
    const sections = [...container.querySelectorAll(".sidebar-project")].map((entry) =>
      entry.getAttribute("aria-label"),
    );
    expect(sections).toEqual(["No project", "repo"]);
  });

  it("keeps Add project at the top of an empty sidebar, and New chat open before any project", async () => {
    const { container } = await mount({ ...projection([]), projects: [] });
    // With no project there is nothing to search, so the square leaves the row.
    expect(primaryLabels(container)).toEqual(["New chat", "Add project"]);
    expect(container.querySelector('input[aria-label="Find a chat"]')).toBeNull();
    expect(addProjectButtons(container)).toHaveLength(1);
    expect(container.querySelector(".sidebar-heading")).toBeNull();
    // A chat opens before any project; its folder tab adds the first one.
    expect(container.querySelector<HTMLButtonElement>(".sidebar-new-agent")?.disabled).toBe(false);
  });
});

describe("Sidebar next step in an empty project", () => {
  const checkout: RuntimeProjection["worktrees"][number] = {
    worktreeId: checkoutId,
    projectId,
    path: "/work/repo",
    branch: "main",
    status: "ready",
    kind: "checkout",
  };
  const newAgentButton = (root: ParentNode) => root.querySelector('[aria-label="New chat in repo"]');

  it("keeps an empty project quiet: no note and no New chat button, with New chat in its menu", async () => {
    const onNewAgent = vi.fn();
    const { container } = await mount(projection([checkout]), { onNewAgent, currentProjectId: projectId });
    expect(container.querySelector(".sidebar-project .sidebar-note")).toBeNull();
    expect(container.textContent).not.toContain("No chats yet.");
    expect(newAgentButton(container)).toBeNull();
    expect(await openMenu(container, "repo actions")).toContain("New chat");
    const item = [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')].find(
      (entry) => entry.textContent === "New chat",
    );
    await act(async () => item?.click());
    expect(onNewAgent).toHaveBeenCalledWith(expect.objectContaining({ projectId }));
  });

  it("opens a folded project when it is the one just added", async () => {
    window.localStorage.setItem("zli.sidebar.collapsed", JSON.stringify({ projects: [projectId] }));
    const { container } = await mount(projection([checkout]), { selectedProjectId: projectId });
    expect(button(container, "repo, collapse").getAttribute("aria-expanded")).toBe("true");
    expect(parseSidebarCollapsed(window.localStorage.getItem("zli.sidebar.collapsed")).projects).toEqual([]);
  });
});

describe("Sidebar projects", () => {
  it("folds projects without agents into one row once several sit beside a project in use", async () => {
    const current = projection([
      { worktreeId: checkoutId, projectId, path: "/work/repo", branch: "main", status: "ready", kind: "checkout" },
    ]);
    const quiet = ["api", "docs", "site"].map((name, index) => ({
      projectId: ProjectId.parse(`00000000-0000-4000-8000-00000000002${index}`),
      path: `/work/${name}`,
      name,
    }));
    current.projects = [...current.projects, ...quiet];
    const onNewAgent = vi.fn();
    const { container } = await mount(current, { sessions: [agent(checkoutId)], onNewAgent });
    expect(container.querySelector('[aria-label="api"]')).toBeNull();
    const more = button(container, "3 more projects");
    expect(more.getAttribute("aria-expanded")).toBe("false");

    await act(async () => more.click());
    await act(async () => button(container, "Start a chat in docs").click());
    expect(onNewAgent).toHaveBeenCalledWith(expect.objectContaining({ name: "docs" }));
  });

  it("keeps a short list of empty projects listed in full", async () => {
    const current = projection([]);
    current.projects = [
      ...current.projects,
      { projectId: ProjectId.parse("00000000-0000-4000-8000-000000000020"), path: "/work/api", name: "api" },
    ];
    const { container } = await mount(current);
    expect(container.querySelector(".sidebar-more")).toBeNull();
    expect(container.querySelector('[aria-label="api"]')).not.toBeNull();
  });

  it("folds a project and remembers it after a restart", async () => {
    const current = projection([
      {
        worktreeId: checkoutId,
        projectId,
        path: "/work/repo",
        branch: "main",
        status: "ready",
        kind: "checkout",
      },
    ]);
    const sessions = [agent(checkoutId)];
    const first = await mount(current, { sessions });
    const toggle = button(first.container, "repo, collapse");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(first.container.querySelector(".session-list")).not.toBeNull();

    await act(async () => toggle.click());
    expect(button(first.container, "repo, expand").getAttribute("aria-expanded")).toBe("false");
    expect(first.container.querySelector(".session-list")).toBeNull();
    expect(first.container.querySelector(".project-summary")).toBeNull();
    await first.unmount();

    const again = await mount(current, { sessions });
    expect(again.container.querySelector(".session-list")).toBeNull();
    await act(async () => button(again.container, "repo, expand").click());
    expect(again.container.querySelector(".session-list")).not.toBeNull();
    expect(parseSidebarCollapsed(window.localStorage.getItem("zli.sidebar.collapsed")).projects).toEqual([]);
  });

  it("leaves worktrees without chats out of the folder view unless they need the person", async () => {
    const current = projection([
      {
        worktreeId: checkoutId,
        projectId,
        path: "/work/repo",
        branch: "main",
        status: "ready",
        kind: "checkout",
      },
      {
        worktreeId: featureId,
        projectId,
        path: "/work/repo-feat",
        branch: "feat",
        status: "ready",
      },
    ]);
    const quiet = await mount(current);
    expect(quiet.container.querySelector(".worktree-toggle")).toBeNull();
    expect(quiet.container.querySelectorAll(".worktree-row")).toHaveLength(0);
    await quiet.unmount();
    document.body.replaceChildren();

    // The folder view keeps to chats, so the branch the person is in gets no row of its own either.
    const inside = await mount(current, { activeWorktreeId: featureId });
    expect(inside.container.querySelectorAll(".worktree-row")).toHaveLength(0);
    await inside.unmount();
    document.body.replaceChildren();

    const rail = await mount(current, { activeWorktreeId: featureId, sidebarStyle: "rail" });
    expect(rail.container.querySelectorAll(".worktree-row")).toHaveLength(1);
  });

  it("lists an agent in its own worktree under a row for the branch, not a second line", async () => {
    const { container } = await mount(
      projection([
        {
          worktreeId: checkoutId,
          projectId,
          path: "/work/repo",
          branch: "main",
          status: "ready",
          kind: "checkout",
        },
        {
          worktreeId: featureId,
          projectId,
          path: "/work/repo-feat",
          branch: "feat/login",
          status: "ready",
        },
      ]),
      { sessions: [agent(featureId)] },
    );
    // Under its folder the chat is one line, title and time; its worktree's branch is in the tooltip.
    const row = container.querySelector(".session-row");
    expect(row?.classList.contains("is-one-line")).toBe(true);
    expect(row?.getAttribute("title")).toContain("feat/login");
    expect(row?.querySelector(".worktree-status")).toBeNull();
    expect(container.querySelector(".worktree-toggle")).toBeNull();
  });

  it("names a chat's branch on its second line, and the agent for chats on the checkout", async () => {
    const chat = (sessionId: string, worktreeId: string, createdAt: string): AgentSession => ({
      ...agent(worktreeId),
      sessionId,
      mode: "chat",
      status: "ready",
      createdAt,
    });
    const { container } = await mount(
      projection([
        { worktreeId: checkoutId, projectId, path: "/work/repo", branch: "main", status: "ready", kind: "checkout" },
        { worktreeId: featureId, projectId, path: "/work/repo-feat", branch: "feat/login", status: "ready" },
      ]),
      {
        sessions: [
          chat("a", checkoutId, "2025-01-03T00:00:00.000Z"),
          chat("b", featureId, "2025-01-02T00:00:00.000Z"),
          chat("c", checkoutId, "2025-01-01T00:00:00.000Z"),
          chat("d", featureId, "2024-12-31T00:00:00.000Z"),
        ],
      },
    );
    // One line each under the folder; a chat in its own worktree names the branch in its tooltip.
    const rows = [...container.querySelectorAll(".session-row")];
    expect(rows.every((row) => row.classList.contains("is-one-line"))).toBe(true);
    expect(rows.filter((row) => row.getAttribute("title")?.includes("feat/login"))).toHaveLength(2);
    expect(container.querySelectorAll(".session-row")).toHaveLength(4);
  });

  it("shows a quiet chat on one line and keeps the second line for one that is working", async () => {
    updateAppSettings((current) => ({ ...current, compactChats: true }));
    const chat = (sessionId: string, status: AgentSession["status"]): AgentSession => ({
      ...agent(checkoutId),
      sessionId,
      mode: "chat",
      status,
      createdAt: "2025-01-03T00:00:00.000Z",
    });
    const { container } = await mount(
      projection([
        { worktreeId: checkoutId, projectId, path: "/work/repo", branch: "main", status: "ready", kind: "checkout" },
      ]),
      {
        sessions: [
          chat("quiet", "ready"),
          {
            ...chat("failed", "failed"),
            pending: { errorMessage: "The agent crashed" } as NonNullable<AgentSession["pending"]>,
          },
        ],
      },
    );
    const rows = [...container.querySelectorAll(".session-row")];
    // Under its folder every chat is one line; the failed one says so with its red mark.
    expect(rows.map((row) => row.className.includes("is-one-line"))).toEqual([true, true]);
    expect(rows[1]?.querySelector(".session-face .working-matrix.is-failed")).not.toBeNull();
    expect(rows[0]?.querySelector(".session-sub")).toBeNull();
    expect(rows[0]?.querySelector(".session-time")).not.toBeNull();
  });

  it("keeps a chat in its place while it compacts", async () => {
    updateAppSettings((current) => ({ ...current, sidebarView: "activity" }));
    const at = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
    const compacting = {
      ...agent(checkoutId),
      sessionId: "compacting",
      mode: "chat" as const,
      status: "working" as const,
      compacted: true as const,
      createdAt: at,
      updatedAt: at,
    };
    const { container } = await mount(
      projection([
        { worktreeId: checkoutId, projectId, path: "/work/repo", branch: "main", status: "ready", kind: "checkout" },
      ]),
      { sessions: [compacting] },
    );
    const groups = [...container.querySelectorAll(".activity-group")].map((group) => group.getAttribute("aria-label"));
    expect(groups).toEqual(["Chats"]);
    expect(container.querySelector(".activity-state.is-working")?.textContent).toBe("Working");
  });

  it("lists every chat by when it moved, naming its project and branch, and narrows to one project", async () => {
    updateAppSettings((current) => ({ ...current, sidebarView: "activity" }));
    const now = Date.now();
    const chat = (
      sessionId: string,
      worktreeId: string,
      minutesAgo: number,
      status: AgentSession["status"] = "ready",
    ) => ({
      ...agent(worktreeId),
      sessionId,
      mode: "chat" as const,
      status,
      createdAt: new Date(now - minutesAgo * 60_000).toISOString(),
      updatedAt: new Date(now - minutesAgo * 60_000).toISOString(),
    });
    const { container } = await mount(
      projection([
        { worktreeId: checkoutId, projectId, path: "/work/repo", branch: "main", status: "ready", kind: "checkout" },
        { worktreeId: featureId, projectId, path: "/work/repo-feat", branch: "feat/login", status: "ready" },
      ]),
      { sessions: [chat("old", checkoutId, 3 * 24 * 60), chat("busy", featureId, 600, "working")] },
    );
    const groups = [...container.querySelectorAll(".activity-group")].map((group) => group.getAttribute("aria-label"));
    // The busy chat sits under the Working row at the top of the list, which starts open; the rest follow, each row
    // with its own time, so there are no day headings.
    expect(groups).toEqual(["Working chats", "Chats"]);
    expect(container.querySelector(".activity-heading")).toBeNull();
    const working = container.querySelector(".activity-group.is-working");
    const toggle = working?.querySelector<HTMLButtonElement>(".sidebar-settled-toggle");
    expect(toggle?.textContent).toBe("Working1");
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    const rows = [...container.querySelectorAll(".session-row.is-activity")];
    expect(rows.map((row) => row.querySelector(".activity-branch")?.textContent)).toEqual(["feat/login", "main"]);
    const busy = working?.querySelector(".session-row.is-activity");
    expect(busy?.querySelector(".activity-project")?.textContent).toBe("repo");
    // A working chat keeps its agent's logo plain and says "Working" on the right.
    expect(busy?.querySelector(".activity-mark .provider-mark")).not.toBeNull();
    expect(busy?.querySelector(".activity-state.is-working")?.textContent).toBe("Working");
    expect(container.querySelector(".project-label")).toBeNull();
    // Folding Working hides its chats and keeps the count.
    await act(async () => toggle?.click());
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(working?.querySelector(".session-row")).toBeNull();
    expect(container.querySelectorAll(".session-row.is-activity")).toHaveLength(1);

    // Up and Down walk from the Working row into the list below it and back.
    await act(async () => toggle?.click());
    const workingRow = working?.querySelector<HTMLButtonElement>(".session-row");
    const listRow = container.querySelector<HTMLButtonElement>('.activity-group[aria-label="Chats"] .session-row');
    workingRow?.focus();
    const press = (row: Element | null | undefined, key: string) =>
      act(async () => row?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));
    await press(workingRow, "ArrowDown");
    expect(document.activeElement).toBe(listRow);
    await press(listRow, "ArrowUp");
    expect(document.activeElement).toBe(workingRow);

    // Grouping by project goes back to the project tree.
    await act(async () => updateAppSettings((current) => ({ ...current, sidebarView: "projects" })));
    expect(container.querySelector(".project-label")).not.toBeNull();
  });

  it("keeps the open chat in place while it is read, and lists it on top once its turn ends", async () => {
    updateAppSettings((current) => ({ ...current, sidebarView: "activity" }));
    const now = Date.now();
    const chat = (sessionId: string, minutesAgo: number, status: AgentSession["status"] = "ready"): AgentSession => ({
      ...agent(checkoutId),
      sessionId,
      mode: "chat",
      status,
      createdAt: new Date(now - 600 * 60_000).toISOString(),
      updatedAt: new Date(now - minutesAgo * 60_000).toISOString(),
      pending: { name: sessionId } as NonNullable<AgentSession["pending"]>,
    });
    const others = [chat("a", 10), chat("b", 20), chat("c", 30), chat("d", 40)];
    const current = projection([
      { worktreeId: checkoutId, projectId, path: "/work/repo", branch: "main", status: "ready", kind: "checkout" },
    ]);
    const view = await mount(current, { sessions: [...others, chat("open", 50)], activeSessionId: "open" });
    const order = () =>
      [...view.container.querySelectorAll(".session-row.is-activity .activity-agent")].map((name) => name.textContent);
    const show = (open: AgentSession) => view.update({ sessions: [...others, open], activeSessionId: "open" });
    expect(order()).toEqual(["a", "b", "c", "d", "open"]);

    await show(chat("open", 5));
    expect(order()).toEqual(["a", "b", "c", "d", "open"]);

    await show(chat("open", 0, "working"));
    expect(order()).toEqual(["open", "a", "b", "c", "d"]);

    await show(chat("open", 0));
    expect(order()).toEqual(["open", "a", "b", "c", "d"]);
  });

  it("moves chats archived by an older version into Settled, and unsettles them from the menu", async () => {
    updateAppSettings((current) => ({ ...current, sidebarView: "activity" }));
    const project2Id = ProjectId.parse("00000000-0000-4000-8000-000000000020");
    const checkout2Id = WorktreeId.parse("00000000-0000-4000-8000-000000000021");
    const activeId = "activity-active-chat";
    const archivedRepoId = "activity-archived-repo";
    const archivedApiId = "activity-archived-api";
    const current = projection([
      { worktreeId: checkoutId, projectId, path: "/work/repo", branch: "main", status: "ready", kind: "checkout" },
      {
        worktreeId: checkout2Id,
        projectId: project2Id,
        path: "/work/api",
        branch: "main",
        status: "ready",
        kind: "checkout",
      },
    ]);
    current.projects = [...current.projects, { projectId: project2Id, path: "/work/api", name: "api" }];
    current.messages = [
      { messageId: "m-active", threadId: `t-${activeId}`, role: "user", text: "Active chat" },
      { messageId: "m-repo", threadId: `t-${archivedRepoId}`, role: "user", text: "Repo archived" },
      { messageId: "m-api", threadId: `t-${archivedApiId}`, role: "user", text: "Api archived" },
    ] as RuntimeProjection["messages"];
    const chat = (sessionId: string, worktreeId: string, updatedAt: string): AgentSession => ({
      ...agent(worktreeId),
      sessionId,
      mode: "chat",
      status: "ready",
      createdAt: updatedAt,
      updatedAt,
      thread: {
        threadId: `t-${sessionId}`,
        worktreeId,
        provider: "claude",
        status: "idle",
        capabilities: {},
        sessionId,
        createdAt: updatedAt,
        updatedAt,
      } as unknown as NonNullable<AgentSession["thread"]>,
    });
    window.localStorage.setItem("zli.chat.archived", JSON.stringify([archivedRepoId, archivedApiId]));
    window.localStorage.setItem("zli.chat.archive-decided", JSON.stringify([archivedRepoId, archivedApiId]));
    const { container } = await mount(current, {
      sessions: [
        chat(activeId, checkoutId, "2026-01-01T10:00:00.000Z"),
        chat(archivedRepoId, checkoutId, "2026-01-01T09:00:00.000Z"),
        chat(archivedApiId, checkout2Id, "2026-01-01T09:30:00.000Z"),
      ],
    });
    expect(
      [...container.querySelectorAll(".session-row.is-activity .session-title")].map((n) => n.textContent),
    ).toEqual(["Active chat"]);
    expect(container.querySelector(".sidebar-settled .sidebar-settled-count")?.textContent).toBe("2");
    expect(window.localStorage.getItem("zli.chat.archived")).toBeNull();
    expect(window.localStorage.getItem("zli.chat.archive-decided")).toBeNull();
    // The runtime is told, so it does not compact chats the person is done with.
    expect(window.localStorage.getItem("zli.idleCompact.done")).toMatch(
      new RegExp(`^\\d+ t-${archivedApiId} t-${archivedRepoId}$`, "u"),
    );

    await act(async () => container.querySelector<HTMLButtonElement>(".sidebar-settled-toggle")?.click());
    expect([...container.querySelectorAll(".sidebar-settled .session-title")].map((n) => n.textContent)).toEqual([
      "Api archived",
      "Repo archived",
    ]);

    // Unsettling brings the chat back into the activity list.
    const more = container.querySelector<HTMLButtonElement>(
      '.sidebar-settled .session-entry:first-child .row-more button[aria-label="Agent actions"]',
    );
    await act(async () => more?.click());
    await act(async () => button(document.body, "Move back to chats").click());
    expect(container.querySelector(".sidebar-settled .sidebar-settled-count")?.textContent).toBe("1");
    expect(
      [...container.querySelectorAll(".session-row.is-activity .session-title")].map((n) => n.textContent),
    ).toEqual(["Active chat", "Api archived"]);
  });

  it("marks a chat done from its row, offers Undo, and brings it back when the person writes again", async () => {
    updateAppSettings((current) => ({ ...current, sidebarView: "activity" }));
    const current = projection([
      { worktreeId: checkoutId, projectId, path: "/work/repo", branch: "main", status: "ready", kind: "checkout" },
    ]);
    const said = (messageId: string, createdAt: string) => ({
      messageId,
      threadId: "t-one",
      role: "user",
      text: "Fix login",
      createdAt,
    });
    current.messages = [said("m-1", "2026-01-01T09:00:00.000Z")] as RuntimeProjection["messages"];
    const one: AgentSession = {
      ...agent(checkoutId),
      sessionId: "one",
      mode: "chat",
      status: "ready",
      createdAt: "2026-01-01T09:00:00.000Z",
      updatedAt: "2026-01-01T09:00:00.000Z",
      thread: {
        threadId: "t-one",
        worktreeId: checkoutId,
        provider: "claude",
        status: "idle",
        capabilities: {},
        sessionId: "one",
        createdAt: "2026-01-01T09:00:00.000Z",
        updatedAt: "2026-01-01T09:00:00.000Z",
      } as unknown as NonNullable<AgentSession["thread"]>,
    };
    const { container } = await mount(current, { sessions: [one] });
    const count = () => container.querySelector(".sidebar-settled-count")?.textContent;

    await act(async () => button(container, "Mark as done").click());
    expect(count()).toBe("1");
    await act(async () => button(container, "Undo").click());
    expect(count()).toBeUndefined();

    await act(async () => button(container, "Mark as done").click());
    expect(count()).toBe("1");
    const later = new Date(Date.now() + 60_000).toISOString();
    const again = { ...current, messages: [...(current.messages ?? []), said("m-2", later)] } as RuntimeProjection;
    const reopened = await mount(again, { sessions: [one] });
    expect(reopened.container.querySelector(".sidebar-settled-count")).toBeNull();
    expect(reopened.container.querySelector(".session-row.is-activity .session-title")?.textContent).toBe("Fix login");
  });

  it("keeps a merged chat in Settled after its worktree is removed", async () => {
    updateAppSettings((current) => ({ ...current, sidebarView: "activity" }));
    const removedChatId = "activity-removed-worktree";
    const current = projection([
      { worktreeId: checkoutId, projectId, path: "/work/repo", branch: "main", status: "ready", kind: "checkout" },
    ]);
    current.messages = [
      { messageId: "m-live", threadId: "t-live", role: "user", text: "Live chat" },
      { messageId: "m-removed", threadId: `t-${removedChatId}`, role: "user", text: "Shipped chat" },
    ] as RuntimeProjection["messages"];
    const chat = (sessionId: string, threadId: string, worktreeId: string): AgentSession => ({
      ...agent(worktreeId),
      sessionId,
      mode: "chat",
      status: "ready",
      createdAt: "2026-01-01T09:00:00.000Z",
      updatedAt: "2026-01-01T09:00:00.000Z",
      thread: {
        threadId,
        worktreeId,
        provider: "claude",
        status: "idle",
        capabilities: {},
        sessionId,
        createdAt: "2026-01-01T09:00:00.000Z",
        updatedAt: "2026-01-01T09:00:00.000Z",
      } as unknown as NonNullable<AgentSession["thread"]>,
    });
    recordShippedPullRequest(removedChatId, {
      number: 205,
      url: "https://github.com/acme/repo/pull/205",
      state: "MERGED",
      isDraft: false,
    });
    try {
      // The chat's worktree (featureId) is gone from the projection, as after Remove worktree.
      const { container } = await mount(current, {
        sessions: [chat("live", "t-live", checkoutId), chat(removedChatId, `t-${removedChatId}`, featureId)],
      });
      expect(
        [...container.querySelectorAll(".session-row.is-activity .session-title")].map((n) => n.textContent),
      ).toEqual(["Live chat"]);
      expect(container.querySelector(".sidebar-settled .sidebar-settled-count")?.textContent).toBe("1");
    } finally {
      resetShippedPullRequestsForTests();
    }
  });

  it("folds quiet chats past the newest five into one row that opens", async () => {
    const sessions = Array.from(
      { length: 8 },
      (_, index): AgentSession => ({
        ...agent(checkoutId),
        sessionId: `s${index}`,
        mode: "chat",
        // The oldest chat is still working, so it stays in view.
        status: index === 7 ? "working" : "ready",
        createdAt: `2025-01-0${8 - index}T00:00:00.000Z`,
      }),
    );
    const { container } = await mount(
      projection([
        { worktreeId: checkoutId, projectId, path: "/work/repo", branch: "main", status: "ready", kind: "checkout" },
      ]),
      { sessions },
    );
    expect(container.querySelectorAll(".session-row")).toHaveLength(6);
    const toggle = container.querySelector<HTMLButtonElement>(".older-toggle");
    expect(toggle?.textContent).toBe("2 older chats");
    await act(async () => toggle?.click());
    expect(container.querySelectorAll(".session-row")).toHaveLength(8);
    expect(toggle?.textContent).toBe("Hide older chats");
  });

  it("marks a chat that needs the person on its own row, and clears finished marks from the head", async () => {
    window.localStorage.setItem("zli.sidebar.unread", JSON.stringify(["done"]));
    const base = { ...agent(checkoutId), mode: "chat" as const };
    const { container } = await mount(
      projection([
        { worktreeId: checkoutId, projectId, path: "/work/repo", branch: "main", status: "ready", kind: "checkout" },
      ]),
      {
        sessions: [
          { ...base, sessionId: "done", status: "ready" },
          { ...base, sessionId: "asks", status: "waiting" },
        ],
      },
    );
    expect(container.querySelectorAll(".session-row")).toHaveLength(2);
    expect(container.querySelectorAll(".session-status.is-waiting")).toHaveLength(1);
    expect(container.querySelectorAll(".session-row.is-unread")).toHaveLength(1);
    await act(async () => button(container, "Mark all read").click());
    expect(container.querySelectorAll(".session-row.is-unread")).toHaveLength(0);
    expect(container.querySelectorAll(".session-status.is-waiting")).toHaveLength(1);
    expect(has(container, "Mark all read")).toBe(false);
    expect(window.localStorage.getItem("zli.sidebar.unread")).toBe("[]");
  });

  it("lists no sub-agents: their chat says when one needs the person, opens it, and has them all in its menu", async () => {
    window.localStorage.setItem("zli.sidebar.unread", JSON.stringify(["broke"]));
    const onSelectSession = vi.fn();
    const lead = {
      ...agent(checkoutId),
      sessionId: "lead",
      mode: "chat",
      status: "ready",
      thread: { threadId: "thread-lead", worktreeId: checkoutId, name: "Lead" },
    } as unknown as AgentSession;
    const helper = (sessionId: string, status: AgentSession["status"], startedBy = "thread-lead") =>
      ({
        ...agent(checkoutId),
        sessionId,
        mode: "chat",
        status,
        thread: { threadId: `thread-${sessionId}`, worktreeId: checkoutId, name: sessionId, startedBy },
      }) as unknown as AgentSession;
    const { container } = await mount(
      projection([
        { worktreeId: checkoutId, projectId, path: "/work/repo", branch: "main", status: "ready", kind: "checkout" },
      ]),
      {
        sessions: [
          lead,
          helper("passed", "ready"),
          helper("broke", "failed"),
          helper("asks", "waiting"),
          helper("relay", "ready"),
          helper("deep", "working", "thread-relay"),
        ],
        onSelectSession,
      },
    );
    const rows = container.querySelectorAll<HTMLButtonElement>(".sidebar-project .session-row");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.getAttribute("aria-label")).toContain("opens asks, which needs you");
    expect(rows[0]?.querySelector(".session-status")?.textContent).toContain("Needs");
    expect(rows[0]?.querySelector(".working-matrix.is-waiting")).not.toBeNull();
    // A finished mark on a row that is not listed gives the head nothing to clear.
    expect(has(container, "Mark all read")).toBe(false);
    await act(async () => rows[0]?.click());
    expect(onSelectSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "asks" }));
    const items = await openMenu(container, "Agent actions");
    expect(items.filter((item) => item.startsWith("Open ")).sort()).toEqual([
      "Open asks",
      "Open broke",
      "Open deep",
      "Open passed",
      "Open relay",
    ]);
  });

  it("finds chats across projects as the person types, and Escape brings the list back", async () => {
    const chat = (sessionId: string, name: string): AgentSession => ({
      ...agent(checkoutId),
      sessionId,
      status: "ready",
      terminal: {
        terminalId: `terminal-${sessionId}`,
        worktreeId: checkoutId,
        title: "Codex",
        status: "running",
        name,
      } as unknown as NonNullable<AgentSession["terminal"]>,
    });
    const { container } = await mount(
      projection([
        { worktreeId: checkoutId, projectId, path: "/work/repo", branch: "main", status: "ready", kind: "checkout" },
      ]),
      { sessions: [chat("a", "Login fix"), chat("b", "Docs")] },
    );
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Find a chat"]');
    const type = async (value: string) =>
      act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(input, value);
        input?.dispatchEvent(new Event("input", { bubbles: true }));
      });
    await type("login");
    const results = container.querySelector('[aria-label="Chats found"]') as HTMLElement;
    expect(results.querySelector(".sidebar-heading")?.textContent).toBe("1 chat");
    expect(results.querySelector(".session-name")?.textContent).toBe("Login fix");
    expect(results.querySelector(".session-project")?.textContent).toBe("repo");
    expect(container.querySelector(".project-label")).toBeNull();
    await type("docs");
    expect(container.querySelector('[aria-label="Chats found"] .session-name')?.textContent).toBe("Docs");
    // The branch is looked up for every chat, and both chats sit on main.
    await type("main");
    expect(container.querySelector('[aria-label="Chats found"] .sidebar-heading')?.textContent).toBe("2 chats");
    // Up and Down walk the rows; each row is a button, so Enter opens it.
    const rows = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Chats found"] .session-row')];
    expect(rows.every((row) => row.tagName === "BUTTON")).toBe(true);
    rows[0]?.focus();
    await act(async () => rows[0]?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    expect(document.activeElement).toBe(rows[1]);
    await act(async () => rows[1]?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })));
    expect(document.activeElement).toBe(rows[0]);
    await type("nothing like it");
    expect(container.querySelector('[aria-label="Chats found"] .sidebar-heading')?.textContent).toBe("No chats found");
    await act(async () => input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(container.querySelector('[aria-label="Chats found"]')).toBeNull();
    expect(container.querySelector(".project-label")).not.toBeNull();
  });

  it("pins a chat to the top of its own project and remembers it", async () => {
    const chat = (sessionId: string, name: string, createdAt: string): AgentSession => ({
      ...agent(checkoutId),
      sessionId,
      status: "ready",
      createdAt,
      updatedAt: createdAt,
      terminal: {
        terminalId: `terminal-${sessionId}`,
        worktreeId: checkoutId,
        title: "Codex",
        status: "running",
        name,
      } as unknown as NonNullable<AgentSession["terminal"]>,
    });
    const older = chat("session-1", "Older chat", "2025-01-01T00:00:00.000Z");
    const newer = chat("session-2", "Newer chat", "2025-01-02T00:00:00.000Z");
    const { container } = await mount(
      projection([
        { worktreeId: checkoutId, projectId, path: "/work/repo", branch: "main", status: "ready", kind: "checkout" },
      ]),
      { sessions: [older, newer] },
    );
    const titles = () =>
      [...container.querySelectorAll(".sidebar-project .session-name")].map((node) => node.textContent);
    expect(titles()).toEqual(["Newer chat", "Older chat"]);
    const menus = [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Agent actions"]')];
    await act(async () => menus[1]?.click());
    await act(async () => button(document.body, "Pin chat").click());
    // It stays in the project, above the others, with no list of its own.
    expect(titles()).toEqual(["Older chat", "Newer chat"]);
    expect(container.querySelector('[aria-label="Pinned chats"]')).toBeNull();
    expect(container.querySelectorAll(".sidebar-project .session-pin")).toHaveLength(1);
    expect(parseSidebarCollapsed(window.localStorage.getItem("zli.sidebar.collapsed")).chats).toEqual(["session-1"]);
  });

  it("puts the fix for a failed worktree under its agent", async () => {
    const onWorktreeAction = vi.fn<(worktree: { worktreeId: string }, action: WorktreeAction) => void>();
    const { container } = await mount(
      projection([
        {
          worktreeId: featureId,
          projectId,
          path: "/work/repo-feat",
          branch: "feat",
          status: "failed",
          errorMessage: "Branch already exists.",
        },
      ]),
      { sessions: [agent(featureId)], onWorktreeAction },
    );
    const entry = container.querySelector(".session-entry") as HTMLElement;
    expect(entry.querySelector(".session-row")?.getAttribute("title")).toContain("feat");
    expect(entry.textContent).toContain("Branch already exists.");
    await act(async () => button(entry, "Retry").click());
    expect(onWorktreeAction).toHaveBeenCalledWith(expect.objectContaining({ worktreeId: featureId }), "retry");
    expect(entry.querySelector(".session-row")).not.toBeNull();
  });

  it("keeps an agent's delete in its ... menu, with no stop", async () => {
    const onDeleteSession = vi.fn();
    const session: AgentSession = {
      ...agent(featureId),
      terminal: {
        terminalId: "terminal-1",
        worktreeId: featureId,
        title: "Codex",
        status: "running",
      } as unknown as NonNullable<AgentSession["terminal"]>,
    };
    const { container } = await mount(
      projection([
        {
          worktreeId: featureId,
          projectId,
          path: "/work/repo-feat",
          branch: "feat",
          status: "ready",
        },
      ]),
      { sessions: [session], onDeleteSession },
    );
    expect(container.querySelector(".session-entry [data-tooltip='Stop agent']")).toBeNull();
    const menuButton = container.querySelector<HTMLButtonElement>(".session-entry .row-more button");
    expect(menuButton?.getAttribute("aria-haspopup")).toBe("menu");
    await act(async () => menuButton?.click());
    const items = [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map((item) => item.textContent);
    expect(items).toContain("Delete agent");
    expect(items).not.toContain("Stop agent");
    await act(async () => button(document.body, "Delete agent").click());
    expect(onDeleteSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "session-1" }));
  });

  it("keeps the account a chat runs under out of its name", async () => {
    const session = { ...agent(featureId), thread: { accountId: "work" } } as unknown as AgentSession;
    const { container } = await mount(
      projection([{ worktreeId: featureId, projectId, path: "/work/repo-feat", branch: "feat", status: "ready" }]),
      { sessions: [session], accounts: [{ id: "work", provider: "claude", label: "Work" } as unknown as Account] },
    );
    expect(container.querySelector(".session-name")).toBeNull();
    expect(container.querySelector(".session-row")?.getAttribute("aria-label")).not.toMatch(/^Work, /u);
  });

  it("shows an agent's name and renames it from the ... menu", async () => {
    const onRenameSession = vi.fn();
    const session: AgentSession = {
      ...agent(featureId),
      terminal: {
        terminalId: "terminal-1",
        worktreeId: featureId,
        title: "Codex",
        status: "running",
        name: "Bob",
      } as unknown as NonNullable<AgentSession["terminal"]>,
    };
    const { container } = await mount(
      projection([{ worktreeId: featureId, projectId, path: "/work/repo-feat", branch: "feat", status: "ready" }]),
      { sessions: [session], onRenameSession },
    );
    expect(container.querySelector(".session-name")?.textContent).toBe("Bob");
    expect(container.querySelector(".session-row")?.getAttribute("aria-label")).toMatch(/^Bob, /u);
    const items = await openMenu(container, "Agent actions");
    expect(items[0]).toBe("Rename agent");
    await act(async () => button(document.body, "Rename agent").click());
    expect(onRenameSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "session-1" }));
  });

  it("keeps an idle Droid parent working only while its native task runs", async () => {
    const state = projection([
      { worktreeId: checkoutId, projectId, path: "/work/repo", branch: "main", status: "ready", kind: "checkout" },
    ]);
    const thread = {
      threadId: "thread-droid",
      worktreeId: checkoutId,
      provider: "droid",
      status: "idle",
    } as NonNullable<AgentSession["thread"]>;
    const session: AgentSession = { ...agent(checkoutId), mode: "chat", status: "ready", thread };
    const task = {
      threadId: thread.threadId,
      activityId: "t",
      title: "Task: Read",
      subAgent: "Read",
      kind: "tool" as const,
    };
    for (const status of ["running", "completed"] as const) {
      const get = vi
        .spyOn(bridge.runtime, "getProjection")
        .mockResolvedValue({ ...state, threads: [thread], activities: [{ ...task, status }] });
      try {
        const { container } = await mount(state, { sessions: [session] });
        expect(container.querySelector(".session-status.is-working")?.textContent).toBe(
          status === "running" ? "Working" : undefined,
        );
      } finally {
        get.mockRestore();
      }
    }
  });

  it.each([
    ["ready", "Limit reached"],
    ["working", "Working · Needs attention"],
  ] as const)("shows a blocked helper on its %s parent", async (status, label) => {
    const lead: AgentSession = {
      ...agent(featureId),
      mode: "chat",
      status,
      thread: { threadId: "lead", worktreeId: featureId, name: "Lead" } as unknown as NonNullable<
        AgentSession["thread"]
      >,
    };
    const helper: AgentSession = {
      ...agent(checkoutId),
      mode: "chat",
      sessionId: "helper",
      status: "failed",
      thread: {
        threadId: "child",
        worktreeId: checkoutId,
        name: "Child",
        startedBy: "lead",
        usageLimit: {},
      } as unknown as NonNullable<AgentSession["thread"]>,
    };
    const { container } = await mount(
      projection([
        { worktreeId: checkoutId, projectId, path: "/work/repo", branch: "main", status: "ready", kind: "checkout" },
        { worktreeId: featureId, projectId, path: "/work/repo-feat", branch: "feat", status: "ready" },
      ]),
      { sessions: [helper, lead] },
    );
    expect(container.querySelector(".sidebar-project .session-row .session-status")?.textContent).toBe(label);
  });

  it("shows a chat whose sub-agent runs as running, without a row for the sub-agent", async () => {
    const lead: AgentSession = {
      ...agent(featureId),
      mode: "chat",
      status: "ready",
      thread: { threadId: "thread-lead", worktreeId: featureId, name: "Lead" } as unknown as NonNullable<
        AgentSession["thread"]
      >,
    };
    const helper: AgentSession = {
      ...agent(checkoutId),
      sessionId: "session-2",
      status: "working",
      createdAt: "2025-01-02T00:00:00.000Z",
      terminal: {
        terminalId: "terminal-helper",
        worktreeId: checkoutId,
        title: "Codex",
        status: "running",
        name: "Helper",
        startedBy: "thread-lead",
      } as unknown as NonNullable<AgentSession["terminal"]>,
    };
    const { container } = await mount(
      projection([
        { worktreeId: checkoutId, projectId, path: "/work/repo", branch: "main", status: "ready", kind: "checkout" },
        { worktreeId: featureId, projectId, path: "/work/repo-feat", branch: "feat", status: "ready" },
      ]),
      { sessions: [helper, lead] },
    );
    const rows = [...container.querySelectorAll(".sidebar-project .session-row")];
    expect(rows.map((row) => row.querySelector(".session-name")?.textContent)).toEqual(["Lead"]);
    expect(rows[0]?.querySelector(".working-matrix.is-working")).not.toBeNull();
    expect(await openMenu(container, "Agent actions")).toContain("Open Helper");
  });

  it("lets a stuck checkout be removed, but only cancels a worktree still being created", async () => {
    const onWorktreeAction = vi.fn<(worktree: { worktreeId: string }, action: WorktreeAction) => void>();
    const { container } = await mount(
      projection([
        {
          worktreeId: checkoutId,
          projectId,
          path: "/work/repo",
          branch: "HEAD",
          status: "queued",
          kind: "checkout",
        },
        {
          worktreeId: featureId,
          projectId,
          path: "/work/repo-feat",
          branch: "feat",
          status: "creating",
        },
      ]),
      { onWorktreeAction },
    );
    const [checkoutRow, featureRow] = [...container.querySelectorAll<HTMLElement>(".worktree-entry")] as [
      HTMLElement,
      HTMLElement,
    ];
    expect(await openMenu(featureRow, "Worktree actions")).toEqual(["Cancel"]);
    await act(async () => button(featureRow, "Worktree actions").click());
    expect(await openMenu(checkoutRow, "Worktree actions")).toEqual(["Cancel", "Forget checkout"]);
    await act(async () => button(document.body, "Forget checkout").click());
    await act(async () => button(checkoutRow, "Forget checkout").click());
    expect(onWorktreeAction).toHaveBeenCalledWith(expect.objectContaining({ worktreeId: checkoutId }), "remove");
  });

  it("names a worktree delete as a worktree, not a checkout", async () => {
    const { container } = await mount(
      projection([
        {
          worktreeId: featureId,
          projectId,
          path: "/work/repo-feat",
          branch: "feat",
          status: "ready",
        },
      ]),
      { activeWorktreeId: featureId, sidebarStyle: "rail" },
    );
    expect(await openMenu(container, "Worktree actions")).toEqual(["Delete worktree"]);
    await act(async () => button(document.body, "Delete worktree").click());
    expect(has(container, "Delete worktree")).toBe(true);
    expect(has(container, "Keep")).toBe(true);
    expect(has(container, "Forget checkout")).toBe(false);
  });

  const rightClick = async (container: HTMLElement) => {
    const label = container.querySelector<HTMLElement>(".project-label");
    await act(async () => {
      label?.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          clientX: 20,
          clientY: 20,
        }),
      );
    });
    return [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map((item) => item.textContent);
  };

  it("offers pin and edit on right-click, but not in the ... menu", async () => {
    const { container } = await mount(projection([]));
    expect(await rightClick(container)).toEqual(["Pin", "Edit", "New chat", "Remove project"]);
    await act(async () => document.body.dispatchEvent(new Event("pointerdown")));
    await act(async () => button(container, "repo actions").click());
    expect([...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map((item) => item.textContent)).toEqual([
      "New chat",
      "Remove project",
    ]);
  });

  it("pins a project and remembers it", async () => {
    const { container } = await mount(projection([]));
    await rightClick(container);
    await act(async () => button(document.body, "Pin").click());
    expect(container.querySelector(".project-pin")).not.toBeNull();
    expect(parseSidebarCollapsed(window.localStorage.getItem("zli.sidebar.collapsed")).pinned).toEqual([projectId]);
    expect(await rightClick(container)).toContain("Unpin");
  });

  it("renames a project from Edit, and Escape keeps the old name", async () => {
    const onRenameProject = vi.fn();
    const { container } = await mount(projection([]), { onRenameProject });
    await rightClick(container);
    await act(async () => button(document.body, "Edit").click());
    const input = container.querySelector<HTMLInputElement>(".project-rename");
    expect(input?.value).toBe("repo");
    await act(async () => {
      if (!input) return;
      input.value = "  Shop  ";
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onRenameProject).toHaveBeenCalledWith(projectId, "Shop");
    expect(container.querySelector(".project-rename")).toBeNull();

    await rightClick(container);
    await act(async () => button(document.body, "Edit").click());
    await act(async () => {
      const again = container.querySelector<HTMLInputElement>(".project-rename");
      if (!again) return;
      again.value = "Other";
      again.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onRenameProject).toHaveBeenCalledTimes(1);
  });

  it("offers board actions for the project's agents, and says why one would do nothing", async () => {
    const focus = vi.fn();
    const close = vi.fn();
    const projectAgentActions = vi.fn(() => ({ focus, close }));
    const { container } = await mount(
      projection([{ worktreeId: featureId, projectId, path: "/work/repo-feat", branch: "feat", status: "ready" }]),
      { sessions: [agent(featureId)], projectAgentActions },
    );
    expect(await openMenu(container, "repo actions")).toEqual([
      "New chat",
      "Show only this project",
      "Open all agents",
      "Close all agents",
      "Remove project",
    ]);
    expect(projectAgentActions).toHaveBeenCalledWith(projectId);
    const item = (label: string) =>
      [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')].find(
        (entry) => entry.textContent === label,
      );
    expect(item("Open all agents")?.getAttribute("aria-disabled")).toBe("true");
    expect(item("Open all agents")?.title).toBe("All agents here are open.");
    expect(item("Close all agents")?.getAttribute("aria-disabled")).toBeNull();
    expect(item("Close all agents")?.title).toBe("Hide their tiles. The agents keep running.");
    await act(async () => item("Close all agents")?.click());
    expect(close).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="menu"]')).toBeNull();

    expect(await rightClick(container)).toContain("Show only this project");
    await act(async () => item("Show only this project")?.click());
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it("turns the board actions off for a project with no agents", async () => {
    const { container } = await mount(projection([]), { projectAgentActions: () => ({}) });
    await openMenu(container, "repo actions");
    const items = [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')].filter((entry) =>
      ["Show only this project", "Open all agents", "Close all agents"].includes(entry.textContent ?? ""),
    );
    expect(items).toHaveLength(3);
    for (const entry of items) {
      expect(entry.getAttribute("aria-disabled")).toBe("true");
      expect(entry.title).toBe("This project has no agents yet.");
    }
  });

  it("removes a project only after the confirm under its row", async () => {
    const onRemoveProject = vi.fn(async () => undefined);
    const { container } = await mount(projection([]), { onRemoveProject });
    await act(async () => button(container, "repo actions").click());
    await act(async () => button(document.body, "Remove project").click());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Remove repo from ZLI?");
    expect(onRemoveProject).not.toHaveBeenCalled();
    await act(async () => button(document.body, "Remove").click());
    expect(onRemoveProject).toHaveBeenCalledWith(projectId);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("keeps the confirm open and says why the project could not be removed", async () => {
    const onRemoveProject = vi.fn(async () => "The runtime is not connected.");
    const { container } = await mount(projection([]), { onRemoveProject });
    await act(async () => button(container, "repo actions").click());
    await act(async () => button(document.body, "Remove project").click());
    await act(async () => button(document.body, "Remove").click());
    expect(document.querySelector(".project-confirm-problem")?.textContent).toBe("The runtime is not connected.");
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });
});
describe("parseSidebarCollapsed", () => {
  it("keeps only string ids and survives bad storage", () => {
    expect(parseSidebarCollapsed('{"projects":["a",1],"idle":"b"}')).toEqual({
      projects: ["a"],
      idle: [],
      pinned: [],
      chats: [],
    });
    expect(parseSidebarCollapsed("not json")).toEqual({
      projects: [],
      idle: [],
      pinned: [],
      chats: [],
    });
    expect(parseSidebarCollapsed(null)).toEqual({
      projects: [],
      idle: [],
      pinned: [],
      chats: [],
    });
  });
});

describe("Sidebar footer", () => {
  it("keeps Usage and a Settings icon in the footer, and no Help, while no plan reports limits", async () => {
    const onOpenSettings = vi.fn();
    const onOpenUsage = vi.fn();
    const { container } = await mount(projection([]), { onOpenSettings, onOpenUsage });
    const footer = container.querySelector(".sidebar-footer");
    if (!footer) throw new Error("No footer");
    const buttons = [...footer.querySelectorAll("button")];
    const usage = buttons.find((entry) => entry.textContent?.trim() === "Usage");
    const settings = buttons.filter((entry) => entry.getAttribute("aria-label") === "Settings");
    expect(settings).toHaveLength(1);
    expect(buttons.some((entry) => entry.getAttribute("aria-label") === "Help")).toBe(false);
    await act(async () => usage?.click());
    expect(onOpenUsage).toHaveBeenCalled();
    await act(async () => settings[0]?.click());
    expect(onOpenSettings).toHaveBeenCalledWith();
    expect(footer.querySelector('[role="status"]')?.textContent).toBe("Runtime connected");
  });

  it("says it is waiting until the runtime connects", async () => {
    const { container } = await mount(undefined);
    const footer = container.querySelector(".sidebar-footer");
    expect(footer?.querySelector(".sidebar-waiting")?.textContent).toBe("Waiting for runtime");
    expect(footer?.querySelector('[role="status"]')?.textContent).toBe("");
    expect(has(footer as ParentNode, "Settings")).toBe(true);
  });
});

describe("Sidebar buddy chats", () => {
  const session = (thread: Partial<NonNullable<AgentSession["thread"]>>) =>
    ({
      sessionId: "s1",
      worktreeId: "w1",
      provider: "claude",
      status: "idle",
      mode: "chat",
      thread,
    }) as unknown as AgentSession;

  const buddies = { buddies: [{ name: "Primary", chatThreadId: "t-chat" }] } as unknown as RuntimeProjection;

  it("leaves out a buddy's chats and jobs, which live on the Buddies page", () => {
    const isBuddyWork = buddyWorkRule(buddies);
    expect(sessionMatches(session({ unattended: true }), isBuddyWork)).toBe(true);
    expect(sessionMatches(session({ name: "Primary chat" }), isBuddyWork)).toBe(true);
    expect(sessionMatches(session({ name: "Fix login" }), isBuddyWork)).toBe(false);
  });

  it("lists a buddy's jobs and keeps only its own conversation out", () => {
    const isBuddyChat = buddyChatRule(buddies);
    expect(sessionMatches(session({ unattended: true, threadId: "t-job" as never }), isBuddyChat)).toBe(false);
    expect(sessionMatches(session({ unattended: true, threadId: "t-chat" as never }), isBuddyChat)).toBe(true);
    expect(sessionMatches(session({ name: "Primary chat", threadId: "t-old" as never }), isBuddyChat)).toBe(true);
  });
});

describe("Sidebar chats the Primary watches", () => {
  const thread = { threadId: "t1", worktreeId: checkoutId, provider: "codex", status: "idle" };
  const session = { ...agent(checkoutId), mode: "chat", status: "ready", thread } as unknown as AgentSession;
  const menuWith = async (watch: object | undefined, shown = session, managed: object[] = []) => {
    const onMuteChat = vi.fn();
    const onManageChat = vi.fn();
    const base = projection([
      { worktreeId: checkoutId, projectId, path: "/work/repo", branch: "main", status: "ready", kind: "checkout" },
    ]);
    const current = {
      ...base,
      threads: [shown.thread],
      buddies: [{ buddyId: "p", name: "Pip", role: "primary" }],
      buddySettings: { paused: false, quality: "balanced", watch },
      managed,
    } as unknown as RuntimeProjection;
    const { container } = await mount(current, { sessions: [shown], onMuteChat, onManageChat });
    return { items: await openMenu(container, "Agent actions"), onMuteChat, onManageChat };
  };
  const pick = (label: string) =>
    act(async () =>
      [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
        .find((item) => item.textContent === label)
        ?.click(),
    );

  it("can be taken out and put back, while watching is on", async () => {
    const out = await menuWith({ on: true, muted: [] });
    await pick("Don't report to Pip");
    expect(out.onMuteChat).toHaveBeenCalledWith("t1", true);
    const back = await menuWith({ on: true, muted: ["t1"] });
    await pick("Report to Pip");
    expect(back.onMuteChat).toHaveBeenCalledWith("t1", false);
  });

  it("can be given to the Primary and taken back, whether or not it watches", async () => {
    const free = await menuWith(undefined);
    await pick("Give to Pip");
    expect(free.onManageChat).toHaveBeenCalledWith("t1", true);
    const given = await menuWith(undefined, session, [{ chat: "t1", at: "2026-12-29T09:00:00Z" }]);
    expect(document.querySelector(".session-with")?.textContent).toBe("With Pip");
    await pick("Take back from Pip");
    expect(given.onManageChat).toHaveBeenCalledWith("t1", false);
  });

  it("says who has it under the title in the activity list, so the name keeps its room", async () => {
    updateAppSettings((current) => ({ ...current, sidebarView: "activity" }));
    await menuWith(undefined, session, [{ chat: "t1", at: "2026-12-29T09:00:00Z" }]);
    expect(document.querySelector(".activity-line .session-with")?.textContent).toBe("With Pip");
    expect(document.querySelector(".activity-title .session-with")).toBeNull();
  });

  it("says nothing about it otherwise", async () => {
    const joined = { ...session, thread: { ...thread, startedBy: "t0" } } as unknown as AgentSession;
    for (const { items } of [await menuWith({ on: false, muted: [] }), await menuWith({ on: true, muted: [] }, joined)])
      expect(items.filter((item) => item.includes("eport to Pip"))).toEqual([]);
  });
});

describe("Sidebar with a buddy's earlier chats", () => {
  it("shows none of them under All activity, also one that has no name", async () => {
    updateAppSettings((current) => ({ ...current, sidebarView: "activity" }));
    // The window's projection has no homes project, only its worktree.
    const home = { worktreeId: "home", projectId: "homes", path: "/data/zli-buddy-homes/b1", branch: "HEAD" };
    const thread = (threadId: string, extra: object = {}) => ({
      threadId,
      worktreeId: "home",
      provider: "claude-code",
      status: "failed",
      capabilities: {},
      unattended: true,
      createdAt: "2026-12-25T14:18:00.000Z",
      updatedAt: "2026-12-25T14:18:00.000Z",
      ...extra,
    });
    const threads = [thread("old"), thread("web-job", { name: "Price check" })];
    const current = {
      ...projection([{ ...home, status: "ready", kind: "checkout" }] as unknown as RuntimeProjection["worktrees"]),
      threads,
      buddies: [
        {
          buddyId: "b1",
          name: "Primary",
          color: "sky",
          chatThreadId: "now",
          home: { worktreeId: "home", path: home.path },
        },
      ],
      tasks: [{ taskId: "t1", buddyId: "b1", threadId: "web-job" }],
    } as unknown as RuntimeProjection;
    const { container } = await mount(current, { sessions: deriveSessions(current) });
    // Only the web job is left, listed under the buddy that does it.
    const rows = [...container.querySelectorAll(".session-row")];
    expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual([expect.stringContaining("Primary")]);
  });
});

describe("Sidebar unsent drafts", () => {
  const checkout: RuntimeProjection["worktrees"][number] = {
    worktreeId: checkoutId,
    projectId,
    path: "/work/repo",
    branch: "main",
    status: "ready",
    kind: "checkout",
  };
  const draft: AgentSession = {
    sessionId: "draft-1",
    worktreeId: checkoutId,
    provider: "claude",
    status: "ready",
    mode: "chat",
    pending: {
      sessionId: "draft-1",
      worktreeId: checkoutId,
      provider: "claude",
      mode: "chat",
      draft: true,
      createdAt: "2025-01-01T00:00:00.000Z",
    },
    createdAt: "2025-01-01T00:00:00.000Z",
  };
  const chat: AgentSession = { ...agent(checkoutId), sessionId: "chat-1", mode: "chat", status: "ready" };

  beforeEach(() => resetDraftsForTests());

  it("lists a new chat with typed text at the top of its project, and opens it on a click", async () => {
    writeDraft("draft-1", "  \n  Fix the   login redirect\nand the tests");
    const onSelectSession = vi.fn();
    const { container } = await mount(projection([checkout]), {
      sessions: [chat],
      draftSessions: [draft],
      onSelectSession,
    });
    const list = container.querySelector(".sidebar-project .session-list");
    const card = list?.querySelector<HTMLButtonElement>(".draft-card");
    // The draft sits first, above the chats it will join, and reads as one line of what was typed.
    expect(list?.firstElementChild?.classList.contains("draft-entry")).toBe(true);
    expect(card?.querySelector(".draft-card-label")?.textContent).toBe("Draft");
    expect(card?.querySelector(".draft-card-text")?.textContent).toBe("Fix the login redirect");
    expect(card?.getAttribute("aria-label")).toBe("Unsent draft to claude: Fix the login redirect");
    await act(async () => card?.click());
    expect(onSelectSession).toHaveBeenCalledWith(draft);
  });

  it("follows the text as it changes, hides an empty or blank draft, and discards from the menu", async () => {
    writeDraft("draft-1", "   ");
    const { container } = await mount(projection([checkout]), { draftSessions: [draft] });
    expect(container.querySelector(".draft-card")).toBeNull();
    await act(async () => writeDraft("draft-1", "Half a thought"));
    expect(container.querySelector(".draft-card-text")?.textContent).toBe("Half a thought");
    await act(async () => writeDraft("draft-1", "Half a thought, finished"));
    expect(container.querySelector(".draft-card-text")?.textContent).toBe("Half a thought, finished");
    expect(await openMenu(container, "Draft actions")).toEqual(["Discard draft"]);
    const discard = document.querySelector<HTMLElement>('[role="menu"] [role="menuitem"]');
    await act(async () => discard?.click());
    expect(container.querySelector(".draft-card")).toBeNull();
    expect(readDraft("draft-1")).toBe("");
  });

  it("names the project on a draft in the activity list, above every chat", async () => {
    updateAppSettings((current) => ({ ...current, sidebarView: "activity" }));
    writeDraft("draft-1", "Plan the release");
    const { container } = await mount(projection([checkout]), {
      sessions: [chat],
      draftSessions: [draft],
    });
    const first = container.querySelector(".sidebar-scroll .session-list");
    expect(first?.classList.contains("draft-list")).toBe(true);
    const card = first?.querySelector(".draft-card");
    expect(card?.querySelector(".draft-card-meta")?.textContent).toBe("claude · repo");
  });

  it("marks nothing as a draft in the open chat, only once the person switches away", async () => {
    writeDraft("draft-1", "Plan the release");
    writeDraft("chat-1", "Also check the logs");
    const open = await mount(projection([checkout]), {
      sessions: [chat],
      draftSessions: [draft],
      activeSessionId: "draft-1",
    });
    expect(open.container.querySelector(".draft-card")).toBeNull();
    expect(open.container.querySelector(".session-draft-tag")?.textContent).toBe("Draft");
    const typing = await mount(projection([checkout]), {
      sessions: [chat],
      draftSessions: [draft],
      activeSessionId: "chat-1",
    });
    expect(typing.container.querySelector(".draft-card")).not.toBeNull();
    expect(typing.container.querySelector(".session-draft-tag")).toBeNull();
  });

  it("tags a sent chat whose message box or side question holds unsent text", async () => {
    const { container } = await mount(projection([checkout]), { sessions: [chat] });
    const tag = () => container.querySelector(".session-row .session-draft-tag");
    expect(tag()).toBeNull();
    await act(async () => writeDraft("chat-1", "Also check the logs"));
    expect(tag()?.textContent).toBe("Draft");
    expect(container.querySelector(".session-row")?.getAttribute("aria-label")).toContain(", unsent draft");
    await act(async () => writeDraft("chat-1", ""));
    expect(tag()).toBeNull();
    await act(async () => writeDraft(sideDraftKey("chat-1"), "What does this flag do?"));
    expect(tag()?.textContent).toBe("Draft");
  });
});
