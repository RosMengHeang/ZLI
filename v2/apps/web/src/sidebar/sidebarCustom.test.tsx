// @vitest-environment jsdom

import { EnvironmentId, ProjectId, type RuntimeProjection, WorktreeId } from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import type { AgentSession } from "../sessions/sessions.js";
import { type AppSettings, DEFAULT_SETTINGS, updateAppSettings } from "../settings/appSettings.js";
import type { SidebarCustom } from "../settings/sidebarCustom.js";
import { Sidebar } from "./Sidebar.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const bridge = {
  runtime: {
    dispatch: async () => undefined,
    getProjection: async () => undefined,
    onProjection: () => () => undefined,
  },
} as unknown as ZliBridge;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const projectId = ProjectId.parse(id(10));
const worktreeId = WorktreeId.parse(id(12));

const projection = {
  environment: {
    environmentId: EnvironmentId.parse(id(1)),
    label: "Local",
    protocolVersion: 1,
    capabilities: { worktrees: true, terminals: true, browser: true, eventReplay: true },
  },
  projects: [{ projectId, path: "/work/repo", name: "repo" }],
  worktrees: [{ worktreeId, projectId, path: "/wt/a", branch: "fix/flicker", status: "ready", kind: "worktree" }],
  reviews: [{ worktreeId, files: [{ path: "a.ts", additions: 7, deletions: 2 }] }],
  threads: [],
  terminals: [],
  browserTabs: [],
  attention: [],
  lastSequence: 1,
} as unknown as RuntimeProjection;

const chat = (
  sessionId: string,
  status: AgentSession["status"],
  minutes: number,
  provider = "codex",
  made = minutes,
): AgentSession =>
  ({
    sessionId,
    worktreeId,
    provider,
    mode: "chat",
    status,
    thread: { threadId: sessionId, sessionId, chatTitle: sessionId },
    createdAt: new Date(Date.now() - made * 60_000).toISOString(),
    updatedAt: new Date(Date.now() - minutes * 60_000).toISOString(),
  }) as unknown as AgentSession;

const sessions = [
  chat("Bravo", "ready", 5, "codex", 500),
  chat("Alpha", "waiting", 20, "claude-code", 60),
  chat("Charlie", "failed", 30, "codex", 40),
];

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  window.localStorage.clear();
  updateAppSettings(() => structuredClone(DEFAULT_SETTINGS));
});

const custom = (patch: Partial<SidebarCustom>, settings: Partial<AppSettings> = {}) =>
  updateAppSettings((current) => ({
    ...current,
    ...settings,
    sidebarCustom: { ...current.sidebarCustom, ...patch },
  }));

async function mount(current = projection, list = sessions) {
  const spies = { onNewAgent: vi.fn(), onOpenProject: vi.fn(), onOpenPullRequests: vi.fn(), onOpenBuddies: vi.fn() };
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const noop = () => undefined;
  await act(async () =>
    root?.render(
      <RuntimeProvider bridge={bridge}>
        <Sidebar
          sidebarStyle="tree"
          projection={current}
          sessions={list}
          activeSessionId={undefined}
          backgroundSessionIds={new Set()}
          activeWorktreeId={undefined}
          onSelectSession={noop}
          onDeleteSession={noop}
          onSelectWorktree={noop}
          onRemoveProject={async () => undefined}
          onRenameProject={noop}
          onWorktreeAction={noop}
          onReviewSetup={noop}
          onShowSetupOutput={noop}
          onOpenSettings={noop}
          onOpenUsage={noop}
          {...spies}
        />
      </RuntimeProvider>,
    ),
  );
  return { container, ...spies };
}

const toolNames = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLElement>(".sidebar-nav :is(button, input)")].map(
    (node) => node.getAttribute("aria-label") ?? node.querySelector(".sidebar-nav-label")?.textContent,
  );
/** Bravo's row. Alpha waits on the person, so it leads the list under Needs input. */
const bravo = (container: HTMLElement) => container.querySelectorAll(".session-row.is-activity")[1];
const titles = (container: HTMLElement) =>
  [...container.querySelectorAll(".sidebar-scroll .session-title")].map((node) => node.textContent);
describe("the sidebar nobody has changed", () => {
  it("keeps Search, New chat and Add project together, and ZLI's own rows", async () => {
    const { container } = await mount();
    const group = container.querySelector(".sidebar-actions");
    expect(group?.querySelectorAll("input, button")).toHaveLength(3);
    expect(group?.getAttribute("style")).toBeNull();
    expect(toolNames(container)).toEqual(["Find a chat", "New chat", "Add project", "Buddies", "Pull requests"]);
    expect(container.querySelector(".sidebar-new-agent .sidebar-nav-label")).toBeNull();
    expect(container.querySelectorAll(".session-row.is-activity")).toHaveLength(3);
    expect(container.querySelector(".session-row.is-short")).toBeNull();
    expect(container.querySelectorAll(".activity-mark")).toHaveLength(3);
    expect(titles(container)).toEqual(["Alpha", "Bravo", "Charlie"]);
  });

  it("shows New chat with its name, then Add project, before the first project, whatever is hidden", async () => {
    custom({ toolbar: [] });
    const { container } = await mount({ ...projection, projects: [], worktrees: [] }, []);
    expect(toolNames(container)).toEqual(["New chat", "Add project"]);
    expect(container.querySelector(".sidebar-new-agent .sidebar-nav-label")?.textContent).toBe("New chat");
  });
});

describe("the toolbar", () => {
  it("follows the order, leaves hidden tools out, and still works", async () => {
    custom({ toolbar: [["prs"], ["new", "add"]] });
    const { container, onNewAgent, onOpenProject, onOpenPullRequests } = await mount();
    expect(toolNames(container)).toEqual(["Pull requests", "New chat", "Add project"]);
    const buttons = container.querySelectorAll<HTMLButtonElement>(".sidebar-nav button");
    for (const button of buttons) act(() => button.click());
    expect([onOpenPullRequests, onNewAgent, onOpenProject].map((spy) => spy.mock.calls.length)).toEqual([1, 1, 1]);
  });

  it("ends a search for good when Search is hidden", async () => {
    const { container } = await mount();
    const input = container.querySelector<HTMLInputElement>("input");
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "alpha");
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(titles(container)).toEqual(["Alpha"]);
    act(() => custom({ toolbar: [["new"]] }));
    expect(titles(container)).toHaveLength(3);
    act(() => custom({ toolbar: [["search"]] }));
    expect(container.querySelector<HTMLInputElement>("input")?.value).toBe("");
    expect(titles(container)).toHaveLength(3);
  });

  it("names one button on each line, and makes icons of the rest", async () => {
    custom({ toolbar: [["new"], ["add", "prs"], ["search", "buddies"]] });
    const { container } = await mount();
    const lines = [...(container.querySelector(".sidebar-nav")?.children ?? [])];
    expect(lines.map((line) => line.textContent)).toEqual(["New chat", "Add project", ""]);
    expect(container.querySelector('button[aria-label="Buddies"]')).not.toBeNull();
    act(() => custom({ toolbar: [["new", "add", "prs"]] }));
    expect(container.querySelectorAll(".sidebar-nav .sidebar-nav-label")).toHaveLength(1);
    expect(toolNames(container)).toEqual(["New chat", "Add project", "Pull requests"]);
  });
});

describe("what each chat shows", () => {
  it("hides and adds details in ZLI's own rows", async () => {
    custom({ chat: [["title", "changes"], ["branch"]] });
    const { container } = await mount();
    const row = bravo(container);
    expect(row?.querySelector(".chat-changes")?.textContent).toBe("+7−2");
    expect(row?.querySelector(".activity-branch")?.textContent).toBe("fix/flicker");
    expect(row?.querySelector(".activity-project")).toBeNull();
    expect(row?.querySelector(".activity-mark")).toBeNull();
    expect(row?.querySelector(".activity-state")).toBeNull();
  });

  it("always shows the title and the state, on one line when the rest is hidden", async () => {
    custom({ chat: [["title"]] });
    const { container } = await mount();
    expect(titles(container)).toEqual(["Alpha", "Bravo", "Charlie"]);
    expect([...container.querySelectorAll(".activity-state")].map((node) => node.textContent)).toEqual([
      "Needs input",
      "Failed",
    ]);
    expect(container.querySelectorAll(".session-row.is-short")).toHaveLength(3);
    expect(container.querySelector(".activity-meta")).toBeNull();
  });

  it("follows the order on each line, and shows the state after the time", async () => {
    custom({
      chat: [
        ["title", "time", "branch"],
        ["agent", "project"],
      ],
    });
    const { container } = await mount();
    const rows = [...container.querySelectorAll(".session-row.is-activity")];
    const top = (row?: Element) =>
      [...(row?.querySelector(".activity-title")?.children ?? [])].map((n) => n.textContent);
    expect(top(rows[0])).toEqual(["Alpha", "20m", "Needs input", "fix/flicker"]);
    expect(top(rows[1])).toEqual(["Bravo", "5m", "fix/flicker"]);
    expect(rows[1]?.querySelector(".activity-mark")).toBeNull();
    expect(rows[1]?.querySelector(".activity-meta")?.firstElementChild?.className).toBe("session-agents");
  });

  it("stacks as many lines as the person makes", async () => {
    custom({ chat: [["title"], ["project"], ["branch"], ["time"]] });
    const { container } = await mount();
    const row = bravo(container);
    expect([...(row?.querySelectorAll(".activity-meta") ?? [])].map((node) => node.textContent)).toEqual([
      "repo",
      "fix/flicker",
      "5m",
    ]);
  });

  it("adds them under a project too, without naming the project again", async () => {
    custom({}, { sidebarView: "projects" });
    const { container } = await mount();
    expect(container.querySelector(".sidebar-project .activity-meta")).toBeNull();
    expect(container.querySelector(".sidebar-project .session-time")).not.toBeNull();
    act(() =>
      custom({
        chat: [
          ["agent", "title"],
          ["project", "branch"],
        ],
      }),
    );
    const row = container.querySelector(".sidebar-project .session-row.has-meta");
    expect(row?.querySelector(".activity-branch")?.textContent).toBe("fix/flicker");
    expect(row?.querySelector(".activity-project")).toBeNull();
    expect(row?.querySelector(".session-agents")).not.toBeNull();
    expect(row?.querySelector(".session-time")).toBeNull();
  });
});

describe("the list", () => {
  it("switches to projects and back above the list", async () => {
    const { container } = await mount();
    const press = (label: string) =>
      act(() => container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)?.click());
    press("Group by project");
    expect(container.querySelectorAll(".sidebar-project")).toHaveLength(1);
    press("Show all activity");
    expect(container.querySelector(".sidebar-project")).toBeNull();
  });
});
