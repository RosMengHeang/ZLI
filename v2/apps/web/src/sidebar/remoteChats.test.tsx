// @vitest-environment jsdom

import {
  EnvironmentId,
  type MachineChat,
  type MachineSummary,
  ProjectId,
  type RuntimeProjection,
  WorktreeId,
} from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetPullRequestStoreForTests } from "../review/pullRequestStore.js";
import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import type { AgentSession } from "../sessions/sessions.js";
import { updateAppSettings } from "../settings/appSettings.js";
import { Sidebar } from "./Sidebar.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const id = (number: number) => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const noop = () => undefined;

const SANDBOX = "ssh:sbx-1";
const PC = "peer:msi";
const machineOf = (machineId: string, label: string, patch: Partial<MachineSummary>) =>
  ({ machineId, kind: "ssh", label, link: "connected", runtime: "running", ...patch }) as MachineSummary;
const cloud = (state = "running") => ({ provider: "e2b", remoteId: "sbx-1", state }) as MachineSummary["cloud"];
const sandbox = machineOf(SANDBOX, "dev-box", { cloud: cloud() });
const pc = machineOf(PC, "MSI", { kind: "peer" });

const chatOf = (number: number, title: string, patch: Partial<MachineChat> = {}) =>
  ({
    threadId: id(number),
    chatId: `chat-${number}`,
    title,
    provider: "codex",
    status: "idle",
    project: "storefront",
    branch: "main",
    worktreeId: id(900 + number),
    checkout: true,
    createdAt: ago(number * 10),
    updatedAt: ago(number * 10),
    ...patch,
  }) as MachineChat;

const projectId = ProjectId.parse(id(10));
const checkoutId = WorktreeId.parse(id(11));
const projection = (withProject = true): RuntimeProjection => ({
  environment: {
    environmentId: EnvironmentId.parse(id(1)),
    label: "Local",
    protocolVersion: 1,
    capabilities: { worktrees: true, terminals: true, browser: true, eventReplay: true },
  },
  projects: withProject ? [{ projectId, path: "/work/storefront", name: "Storefront" }] : [],
  worktrees: withProject
    ? [
        {
          worktreeId: checkoutId,
          projectId,
          path: "/work/storefront",
          branch: "main",
          status: "ready",
          kind: "checkout",
        },
      ]
    : [],
  threads: [],
  terminals: [],
  browserTabs: [],
  attention: [],
  lastSequence: 1,
});
const localChat = (number: number, name: string): AgentSession => ({
  sessionId: `local-${number}`,
  worktreeId: checkoutId,
  provider: "claude",
  status: "ready",
  mode: "terminal",
  createdAt: ago(number * 10),
  updatedAt: ago(number * 10),
  terminal: { name } as unknown as NonNullable<AgentSession["terminal"]>,
});

const roots = new Set<Root>();
beforeEach(() => {
  window.localStorage.clear();
  resetPullRequestStoreForTests();
  updateAppSettings((current) => ({ ...current, sidebarView: "activity" }));
});
afterEach(async () => {
  for (const root of roots) await act(async () => root.unmount());
  roots.clear();
  document.body.replaceChildren();
});

type Setup = {
  machines?: MachineSummary[];
  chats?: Record<string, MachineChat[]>;
  sessions?: AgentSession[];
  projects?: boolean;
  dispatch?: (machineId: string, request: unknown) => Promise<unknown>;
  openMachineId?: string;
};
async function mount({ machines = [sandbox, pc], chats = {}, sessions = [], ...options }: Setup) {
  let send: ((list: { machineId: string; chats: MachineChat[] }) => void) | undefined;
  const onOpenMachine = vi.fn();
  const machine = {
    current: () => ({ machineId: "local", epoch: 0, kind: "local", label: "This PC", platform: "windows" }),
    view: async () => ({ activeMachineId: "local", epoch: 0, machines }),
    onView: () => noop,
    frames: {
      chats: async (machineId: string) => chats[machineId] ?? [],
      onChats: (listener: typeof send) => {
        send = listener;
        return noop;
      },
      ...(options.dispatch ? { dispatch: options.dispatch } : {}),
    },
  } as unknown as Parameters<typeof Sidebar>[0]["machine"];
  const bridge = {
    runtime: { dispatch: async () => undefined, getProjection: async () => undefined, onProjection: () => noop },
  } as unknown as ZliBridge;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  roots.add(root);
  await act(async () =>
    root.render(
      <RuntimeProvider bridge={bridge}>
        <Sidebar
          projection={projection(options.projects ?? true)}
          sessions={sessions}
          activeSessionId={undefined}
          activeWorktreeId={undefined}
          backgroundSessionIds={new Set()}
          onSelectSession={noop}
          onDeleteSession={noop}
          onSelectWorktree={noop}
          onNewAgent={noop}
          onOpenProject={noop}
          onRemoveProject={async () => undefined}
          onRenameProject={noop}
          onWorktreeAction={noop}
          onReviewSetup={noop}
          onShowSetupOutput={noop}
          onOpenSettings={noop}
          onOpenUsage={noop}
          machine={machine}
          openMachineId={options.openMachineId}
          onOpenMachine={onOpenMachine}
        />
      </RuntimeProvider>,
    ),
  );
  return { host, onOpenMachine, send: (machineId: string, list: MachineChat[]) => send?.({ machineId, chats: list }) };
}

const rows = (root: ParentNode) => [...root.querySelectorAll<HTMLButtonElement>(".session-row")];
const rowOf = (root: ParentNode, title: string) => {
  const row = rows(root).find((entry) => entry.querySelector(".session-title")?.textContent === title);
  if (!row) throw new Error(`No row ${title}`);
  return row;
};
const titles = (root: ParentNode) => rows(root).map((row) => row.querySelector(".session-title")?.textContent);
const press = (target: Element | null | undefined) => act(async () => (target as HTMLElement).click());
const labeled = (root: ParentNode, label: string) => root.querySelector(`button[aria-label="${label}"]`);
const menuItem = (label: string) =>
  [...document.querySelectorAll('[role="menu"] button')].find(
    (item) => item.querySelector(".menu-item-label")?.textContent === label,
  );
const pick = async (host: ParentNode, label: string) => {
  await press(host.querySelector(".sidebar-scope"));
  await press(menuItem(label));
};
const type = (host: ParentNode, value: string) =>
  act(async () => {
    const input = host.querySelector<HTMLInputElement>("input");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input?.dispatchEvent(new Event("input", { bubbles: true }));
  });

describe("chats on other machines", () => {
  it("lists them among this computer's, each with its folder, branch and machine", async () => {
    const { host, onOpenMachine } = await mount({
      chats: {
        [SANDBOX]: [chatOf(1, "Build the API", { status: "working", branch: "feat/api" }), chatOf(2, "Seed the data")],
        [PC]: [chatOf(3, "Approve the deploy", { status: "waiting", project: "landing" })],
      },
      sessions: [localChat(4, "Rename the env files")],
    });
    expect(titles(host)).toHaveLength(4);
    expect(host.querySelector('.activity-group[aria-label="Needs input"]')?.textContent).toContain(
      "Approve the deploy",
    );
    expect(host.querySelector(".is-working .sidebar-settled-count")?.textContent).toBe("1");
    const row = rowOf(host, "Build the API");
    expect(row.querySelector(".activity-project")?.textContent).toBe("storefront");
    expect(row.querySelector(".activity-branch")?.textContent).toBe("feat/api");
    expect(row.querySelector(".machine-tag")?.textContent).toBe("dev-box");
    expect(row.getAttribute("aria-label")).toBe("Build the API, storefront, on dev-box (Sandbox), Working");
    // At rest it is listed too, and a chat here carries no tag.
    expect(rowOf(host, "Seed the data").querySelector(".machine-tag")).not.toBeNull();
    expect(host.querySelectorAll(".machine-tag")).toHaveLength(3);
    expect(host.textContent).not.toContain("Other machines");
    await press(row);
    expect(onOpenMachine).toHaveBeenCalledWith(SANDBOX, id(1));
  });

  it("marks the one that is open", async () => {
    const { host } = await mount({ chats: { [SANDBOX]: [chatOf(1, "Build the API")] }, openMachineId: SANDBOX });
    expect(rowOf(host, "Build the API").getAttribute("aria-current")).toBeNull();
    const detail = { machineId: SANDBOX, threadId: id(1) };
    await act(async () => window.dispatchEvent(new CustomEvent("zli:machine-focus", { detail })));
    expect(rowOf(host, "Build the API").getAttribute("aria-current")).toBe("page");
  });

  it("asks each machine for its pull requests, and again when an agent there stops", async () => {
    const dispatch = vi.fn(async (_machineId: string, request: unknown) => {
      const { commandId } = request as { commandId: string };
      return {
        commandId,
        accepted: true,
        result: {
          uncommittedFiles: 0,
          defaults: { title: "", body: "", base: "main" },
          branch: "feat/api",
          pullRequest: {
            number: 342,
            title: "Orders API",
            url: "https://github.com/o/r/pull/342",
            state: "OPEN",
            isDraft: false,
            headRefName: "feat/api",
            baseRefName: "main",
            checks: [{ name: "test", state: "failed" }],
          },
        },
      };
    });
    const busy = chatOf(1, "Build the API", { status: "working", branch: "feat/api", checkout: false });
    const { host, send } = await mount({ chats: { [SANDBOX]: [busy] }, dispatch });
    const badge = rowOf(host, "Build the API").querySelector(".worktree-pr");
    expect(badge?.textContent).toBe("#342");
    expect(badge?.classList.contains("is-danger")).toBe(true);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]?.[0]).toBe(SANDBOX);
    await act(async () => send(SANDBOX, [{ ...busy, status: "idle" }]));
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it("narrows the list to a machine, this computer, or a folder", async () => {
    const { host, onOpenMachine } = await mount({
      chats: {
        [SANDBOX]: [chatOf(1, "On the sandbox")],
        [PC]: [chatOf(2, "On the other PC", { project: "landing" })],
      },
      sessions: [localChat(3, "Here")],
    });
    await press(host.querySelector(".sidebar-scope"));
    expect(menuItem("dev-box")?.querySelector(".menu-note")?.textContent).toBe("Sandbox · Connected");
    expect(menuItem("All activity")?.getAttribute("aria-checked")).toBe("true");
    await press(menuItem("dev-box"));
    expect(titles(host)).toEqual(["On the sandbox"]);
    expect(host.querySelector(".sidebar-scope")?.textContent).toBe("dev-box");
    await press(labeled(host, "Open dev-box"));
    expect(onOpenMachine).toHaveBeenCalledWith(SANDBOX);
    await pick(host, "This computer");
    expect(rows(host)).toHaveLength(1);
    expect(host.querySelector(".machine-tag")).toBeNull();
    await pick(host, "Storefront");
    expect(rows(host)).toHaveLength(2);
    await pick(host, "landing");
    expect(titles(host)).toEqual(["On the other PC"]);
    await pick(host, "All activity");
    expect(rows(host)).toHaveLength(3);
  });

  it("offers the way into a machine that is asleep, and points out a dropped one", async () => {
    const asleep = machineOf(SANDBOX, "dev-box", { link: "idle", cloud: cloud("paused") });
    const { host, onOpenMachine } = await mount({ machines: [asleep] });
    expect(host.querySelector(".sidebar-scope-dot")).toBeNull();
    await pick(host, "dev-box");
    expect(host.textContent).toContain("Sandbox · Paused");
    expect(host.textContent).toContain("Open dev-box to see its chats.");
    await press(labeled(host, "Open dev-box"));
    expect(onOpenMachine).toHaveBeenCalledWith(SANDBOX);
    const dropped = await mount({ machines: [machineOf(PC, "MSI", { kind: "peer", link: "disconnected" })] });
    expect(dropped.host.querySelector(".sidebar-scope-dot")?.textContent).toContain("disconnected");
  });

  it("marks one done with an undo, pins one, and brings a done one back when the person writes", async () => {
    const chat = chatOf(1, "Build the API");
    const { host, send } = await mount({ chats: { [SANDBOX]: [chat, chatOf(2, "Seed the data")] } });
    await press(labeled(rowOf(host, "Build the API").parentElement as HTMLElement, "Mark as done"));
    expect(titles(host)).toEqual(["Seed the data"]);
    await press([...host.querySelectorAll("button")].find((entry) => entry.textContent === "Undo"));
    expect(titles(host)).toHaveLength(2);
    await press(labeled(rowOf(host, "Build the API").parentElement as HTMLElement, "Mark as done"));
    await press(host.querySelector(".sidebar-settled > .sidebar-settled-toggle"));
    expect(rowOf(host, "Build the API").classList.contains("is-settled")).toBe(true);
    // The chat goes on in a new thread there; it is still the same chat.
    const asked = new Date(Date.now() + 1000).toISOString();
    await act(async () => send(SANDBOX, [{ ...chat, threadId: id(77) as never, askedAt: asked }]));
    expect(rowOf(host, "Build the API").classList.contains("is-settled")).toBe(false);
    await press(labeled(rowOf(host, "Build the API").parentElement as HTMLElement, "Agent actions"));
    await press(menuItem("Pin chat"));
    expect(host.querySelector('.activity-group[aria-label="Pinned"]')?.textContent).toContain("Build the API");
  });

  it("puts each under its own folder when listed by project", async () => {
    updateAppSettings((current) => ({ ...current, sidebarView: "projects" }));
    const { host } = await mount({
      chats: {
        [SANDBOX]: [chatOf(1, "Newest", { status: "working" }), chatOf(3, "Older one")],
        [PC]: [chatOf(2, "Elsewhere", { project: "landing" })],
      },
      sessions: [localChat(2, "Here")],
    });
    const section = host.querySelector('.sidebar-project[aria-label="Storefront"]') as HTMLElement;
    expect(rows(section)).toHaveLength(3);
    expect(titles(section)[0]).toBe("Newest");
    expect(titles(section)[2]).toBe("Older one");
    expect(section.querySelectorAll(".machine-tag")).toHaveLength(2);
    const other = host.querySelector('.sidebar-project[aria-label="landing"]') as HTMLElement;
    expect(titles(other)).toEqual(["Elsewhere"]);
    await press(other.querySelector(".project-toggle"));
    expect(rows(other)).toHaveLength(0);
    // The head's menu is the way to a machine from here too.
    await pick(host, "MSI");
    expect(titles(host)).toEqual(["Elsewhere"]);
    expect(labeled(host, "Open MSI")).not.toBeNull();
  });

  it("folds past the newest five of a folder, wherever they run", async () => {
    updateAppSettings((current) => ({ ...current, sidebarView: "projects" }));
    const { host } = await mount({
      chats: { [SANDBOX]: [1, 2, 3, 4, 5, 6, 7].map((number) => chatOf(number, `Chat ${number}`)) },
    });
    expect(rows(host)).toHaveLength(5);
    await press(host.querySelector(".older-toggle"));
    expect(rows(host)).toHaveLength(7);
  });

  it("finds them by title, folder, branch and machine", async () => {
    const { host } = await mount({
      chats: {
        [SANDBOX]: [chatOf(1, "Build the API", { branch: "feat/orders" })],
        [PC]: [chatOf(2, "Approve the deploy")],
      },
    });
    for (const words of ["build", "orders", "dev-box"]) {
      await type(host, words);
      expect(titles(host)).toEqual(["Build the API"]);
    }
    await type(host, "storefront");
    expect(host.querySelector(".sidebar-results h2")?.textContent).toBe("2 chats");
    await type(host, "nothing like it");
    expect(host.textContent).toContain("What was said on other machines is not searched here.");
  });

  it("lists them before this computer has a project", async () => {
    const { host } = await mount({ projects: false, chats: { [SANDBOX]: [chatOf(1, "Build the API")] } });
    expect(titles(host)).toEqual(["Build the API"]);
    const none = await mount({ projects: false });
    expect(none.host.textContent).toContain("No projects yet.");
    expect(none.host.querySelector(".sidebar-scope")).not.toBeNull();
  });
});
