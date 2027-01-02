// @vitest-environment jsdom

import {
  CommandId,
  EnvironmentId,
  type PhoneRunAction,
  type PhoneRunAnswer,
  type PhoneRunGroup,
  ProjectId,
  type RuntimeProjection,
  ThreadId,
  type UpdateStatus,
  type WhatsNew,
  WorktreeId,
} from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetAccountsStore } from "./accounts/accounts.js";
import { refreshPullRequest, resetPullRequestStoreForTests } from "./review/pullRequestStore.js";
import { resetShippedPullRequestsForTests } from "./review/shippedPullRequests.js";
import type { MobileBridge, ZliBridge } from "./runtime/bridge.js";
import { DEFAULT_SETTINGS, updateAppSettings } from "./settings/appSettings.js";
import { AppShell } from "./shell/AppShell.js";

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options = {};
    unicode = { activeVersion: "6" };
    loadAddon(): void {}
    open(): void {}
    focus(): void {}
    write(): void {}
    reset(): void {}
    onData() {
      return { dispose: () => undefined };
    }
    registerLinkProvider() {
      return { dispose: () => undefined };
    }
    onRender() {
      return { dispose: () => undefined };
    }
    dispose(): void {}
  },
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit(): void {}
  },
}));
vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class {
    onContextLoss() {
      return { dispose: () => undefined };
    }
    dispose(): void {}
  },
}));
vi.mock("@xterm/addon-unicode11", () => ({ Unicode11Addon: class {} }));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const projectId = ProjectId.parse("00000000-0000-4000-8000-000000000010");
const worktreeId = WorktreeId.parse("00000000-0000-4000-8000-000000000011");

const projection: RuntimeProjection = {
  environment: {
    environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000001"),
    label: "Local",
    protocolVersion: 1,
    capabilities: { worktrees: true, terminals: true, browser: true, eventReplay: true },
  },
  projects: [{ projectId, path: "C:/repo", name: "repo" }],
  worktrees: [{ worktreeId, projectId, path: "C:/repo", branch: "main", status: "ready" }],
  threads: [],
  terminals: [],
  browserTabs: [],
  attention: [],
  lastSequence: 1,
};

const discovered: RuntimeProjection = {
  ...projection,
  providers: [
    { provider: "codex", displayName: "Codex", status: "missing", reason: "Codex CLI was not found." },
    {
      provider: "claude-code",
      displayName: "Claude Code",
      status: "found",
      path: "/home/dev/.local/bin/claude",
      version: "claude 2.1.0",
    },
  ],
};

const agentSessionId = "00000000-0000-4000-8000-000000000201";
const agentTerminalId = "00000000-0000-4000-8000-000000000301";

const withAgent: RuntimeProjection = {
  ...discovered,
  terminals: [
    {
      terminalId: agentTerminalId,
      worktreeId,
      title: "Claude Code",
      status: "running",
      kind: "agent",
      agent: { provider: "claude-code", permissionMode: "full-access" },
      sessionId: agentSessionId,
    } as RuntimeProjection["terminals"][number],
  ],
};

function commands(dispatched: unknown[]): Record<string, unknown>[] {
  return dispatched.map((request) => (request as { command: Record<string, unknown> }).command);
}

function firstBrowserTab() {
  const browserTab = projection.browserTabs[0];
  if (!browserTab) throw new Error("The test projection has no browser tab.");
  return browserTab;
}

let revealListener: ((event: { browserTabId: string; worktreeId: string }) => void) | undefined;

function makeBridge(current: RuntimeProjection, dispatched: unknown[] = []): ZliBridge {
  return {
    runtime: {
      dispatch: async (request: unknown) => {
        dispatched.push(request);
        return { commandId: CommandId.parse("00000000-0000-4000-8000-000000000099"), accepted: true as const };
      },
      getProjection: async () => current,
      onProjection: () => () => undefined,
      attachTerminal: async () => ({ accepted: true }),
      onTerminal: () => () => undefined,
    },
    browser: {
      create: async () => firstBrowserTab(),
      close: async () => undefined,
      activate: async () => firstBrowserTab(),
      navigate: async () => firstBrowserTab(),
      hide: async () => undefined,
      setBounds: async () => undefined,
      back: async () => undefined,
      forward: async () => undefined,
      reload: async () => undefined,
      stop: async () => undefined,
      openDevTools: async () => undefined,
      setViewport: async () => firstBrowserTab(),
      onReveal: (listener) => {
        revealListener = listener;
        return () => {
          revealListener = undefined;
        };
      },
      snapshot: async () => undefined,
      click: async () => undefined,
      fill: async () => undefined,
      press: async () => undefined,
      waitForNetworkIdle: async () => ({ idle: true }),
      screenshot: async () => undefined,
      inspectElement: async () => undefined,
      designInspect: async () => undefined,
      consoleEntries: async () => [],
      networkEntries: async () => [],
    },
    dialog: {
      openProject: async () => undefined,
      saveSupportBundle: async () => undefined,
      openLegacySnapshot: async () => undefined,
    },
    menu: { trigger: async () => undefined },
    app: { getVersion: async () => "0.0.0", quit: async () => undefined },
  };
}

const roots: Root[] = [];

async function render(bridge: ZliBridge) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<AppShell bridge={bridge} />);
  });
  return container;
}

/** New chat opens a chat at once; the dialog with every option is New agent with options in the palette. */
async function openNewAgentOptions(container: HTMLElement) {
  await act(async () => {
    openPalette();
  });
  const search = container.querySelector<HTMLInputElement>('input[aria-label="Search commands"]');
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(search, "options");
    search?.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    button(container, "New agent with options")?.click();
  });
  await act(() => vi.dynamicImportSettled());
}

function button(container: HTMLElement, name: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll("button")].find(
    (candidate) => candidate.getAttribute("aria-label") === name || candidate.textContent?.trim() === name,
  );
}

// These read the sidebar's project tree; the activity list has tests of its own.
beforeEach(() => updateAppSettings((current) => ({ ...current, sidebarView: "projects" })));

afterEach(async () => {
  // An app left mounted redraws in every later test, which made the last ones time out on slow runners.
  await act(async () => {
    for (const root of roots.splice(0)) root.unmount();
  });
  document.body.replaceChildren();
  window.localStorage.clear();
});

/** Opens the command palette with its shortcut, the way it opens now that the top bar has no Search button. */
function openPalette() {
  window.dispatchEvent(
    new KeyboardEvent("keydown", { key: "k", code: "KeyK", ctrlKey: true, bubbles: true, cancelable: true }),
  );
}

describe("AppShell", () => {
  it("shows the project, an empty agent board, and a terminal drawer on demand", async () => {
    const container = await render(makeBridge(projection));
    expect(container.querySelector(".project-label")?.textContent).toContain("repo");
    expect(container.textContent).toContain("main");
    expect(container.textContent).toContain("What should we work on?");
    expect(container.querySelector('[aria-label="Terminal panel"]')).toBeNull();
    await act(async () => {
      button(container, "Terminal")?.click();
    });
    expect(container.querySelector('[aria-label="Terminal panel"]')).not.toBeNull();
    expect(button(container, "Start terminal")).not.toBeUndefined();
  });

  it("starts a chat that came from another machine with the picked account, however late the accounts load", async () => {
    resetAccountsStore();
    const picked = "00000000-0000-4000-8000-0000000000a2";
    const account = (id: string, label: string) => ({ id, label, provider: "claude-code", kind: "sign-in" });
    const accounts = [
      { ...account("00000000-0000-4000-8000-0000000000a1", "Home"), default: true },
      account(picked, "Work"),
    ];
    let answerAccounts: () => void = () => undefined;
    const answered = new Promise<void>((resolve) => {
      answerAccounts = resolve;
    });
    const bridge = makeBridge(discovered);
    const { dispatch } = bridge.runtime;
    bridge.runtime.dispatch = async (request) => {
      const reply = await dispatch(request);
      if (commands([request])[0]?.type !== "accounts.list") return reply;
      await answered;
      return { ...reply, result: { accounts } } as typeof reply;
    };
    const show = {
      draft: {
        worktreeId,
        text: "Add a dark theme",
        agent: { provider: "claude-code", permissionMode: "supervised", accountId: picked },
      },
    };
    const waiting = [{ machineId: "local", show }];
    const arrived = vi.fn(async () => undefined);
    bridge.machine = {
      current: () => ({ machineId: "local", epoch: 0, kind: "local", label: "Desk", platform: "windows" }),
      view: async () => ({ activeId: "local", epoch: 0, machines: [] }),
      onView: () => () => undefined,
      move: { arrival: async () => waiting.shift(), arrived, list: async () => [], onMoves: () => () => undefined },
    } as unknown as NonNullable<ZliBridge["machine"]>;
    const container = await render(bridge);
    const drafts = () => JSON.parse(window.localStorage.getItem("zli.workbench.v1") ?? "{}").pending ?? [];
    expect(drafts()).toEqual([]);
    expect(arrived).not.toHaveBeenCalled();
    await act(async () => answerAccounts());
    await act(() => vi.dynamicImportSettled());
    expect(container.querySelector<HTMLTextAreaElement>(".composer textarea")?.value).toBe("Add a dark theme");
    expect(drafts()).toEqual([expect.objectContaining({ provider: "claude-code", accountId: picked, draft: true })]);
    expect(arrived).toHaveBeenCalledWith(show);
    expect(container.textContent).not.toContain("no longer on this machine");
    resetAccountsStore();
  });

  it("provides a keyboard-accessible command palette with working pane actions", async () => {
    const container = await render(makeBridge(projection));
    await act(async () => {
      openPalette();
    });
    const browserAction = button(container, "Focus browser");
    expect(browserAction).not.toBeUndefined();
    await act(async () => {
      browserAction?.click();
    });
    expect(container.querySelector('[aria-label="Browser panel"]')).not.toBeNull();
    expect(button(container, "Right panel")?.getAttribute("aria-pressed")).toBe("true");
  });

  it("opens the right panel on a list of panels when none is open yet, and opens nothing by itself", async () => {
    const container = await render(makeBridge(projection));
    await act(async () => button(container, "Right panel")?.click());
    expect(container.querySelector(".panel-start")).not.toBeNull();
    expect(container.querySelectorAll('.panel-strip [role="tab"]')).toHaveLength(0);
    const changes = [...container.querySelectorAll<HTMLButtonElement>(".panel-start-item")].find((item) =>
      item.textContent?.includes("Changes"),
    );
    await act(async () => changes?.click());
    expect(container.querySelector('[aria-label="Changes panel"]')).not.toBeNull();
    expect(container.querySelector('.panel-strip [aria-selected="true"]')?.getAttribute("aria-label")).toBe("Changes");
    await act(async () => button(container, "Right panel")?.click());
    expect(container.querySelector(".tool-panel")).toBeNull();
  });

  it("adds panels from the plus, switches between their tabs, and reopens on the last one", async () => {
    const container = await render(makeBridge(projection));
    await act(async () => button(container, "Right panel")?.click());
    const add = async (label: string) => {
      await act(async () => button(container, "Add a panel")?.click());
      const item = [...container.querySelectorAll<HTMLButtonElement>('[role="menu"] [role="menuitem"]')].find(
        (candidate) => candidate.querySelector(".menu-item-label")?.textContent === label,
      );
      await act(async () => item?.click());
    };
    await add("Files");
    await add("Browser");
    const strip = () => [...container.querySelectorAll<HTMLButtonElement>('.panel-strip [role="tab"]')];
    expect(strip().map((tab) => tab.getAttribute("aria-label"))).toEqual(["Files", "Browser"]);
    expect(container.querySelector('[aria-label="Browser panel"]')).not.toBeNull();
    await act(async () => strip()[0]?.click());
    expect(container.querySelector('[aria-label="Files panel"]')).not.toBeNull();
    await act(async () => strip()[1]?.click());
    await act(async () => button(container, "Right panel")?.click());
    await act(async () => button(container, "Right panel")?.click());
    expect(container.querySelector('[aria-label="Browser panel"]')).not.toBeNull();
    await act(async () => button(container, "Close Browser")?.click());
    expect(container.querySelector('[aria-label="Files panel"]')).not.toBeNull();
    expect(strip().map((tab) => tab.getAttribute("aria-label"))).toEqual(["Files"]);
  });

  it("opens a terminal in the right panel apart from the drawer at the bottom", async () => {
    const container = await render(makeBridge(projection));
    await act(async () => button(container, "Right panel")?.click());
    const terminal = [...container.querySelectorAll<HTMLButtonElement>(".panel-start-item")].find((item) =>
      item.textContent?.includes("Terminal"),
    );
    await act(async () => terminal?.click());
    expect(container.querySelector('[aria-label="Side terminal"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Terminal panel"]')).toBeNull();
    await act(async () => button(container, "Close Terminal")?.click());
    expect(container.querySelector(".tool-panel")).toBeNull();
  });

  it("opens the Browser panel when an agent opens a page", async () => {
    const container = await render(makeBridge(projection));
    expect(container.querySelector('[aria-label="Browser panel"]')).toBeNull();
    await act(async () => {
      revealListener?.({ browserTabId: "00000000-0000-4000-8000-000000000021", worktreeId });
    });
    expect(container.querySelector('[aria-label="Browser panel"]')).not.toBeNull();
    expect(button(container, "Right panel")?.getAttribute("aria-pressed")).toBe("true");
  });

  it("leaves the screen alone when an agent in another worktree opens a page", async () => {
    const otherWorktreeId = WorktreeId.parse("00000000-0000-4000-8000-000000000012");
    const container = await render(
      makeBridge({
        ...projection,
        worktrees: [
          ...projection.worktrees,
          { worktreeId: otherWorktreeId, projectId, path: "C:/repo-other", branch: "feature", status: "ready" },
        ],
      }),
    );
    await act(async () => {
      revealListener?.({ browserTabId: "00000000-0000-4000-8000-000000000021", worktreeId: otherWorktreeId });
    });
    expect(container.querySelector('[aria-label="Browser panel"]')).toBeNull();
    expect(button(container, "Right panel")?.getAttribute("aria-pressed")).not.toBe("true");
  });

  it("filters palette commands and closes the palette before opening help", async () => {
    const container = await render(makeBridge(projection));
    await act(async () => {
      openPalette();
    });
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Search commands"]');
    expect(input).not.toBeNull();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "help");
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(container.textContent).toContain("Help and diagnostics");
    expect(container.textContent).not.toContain("Focus agent");
    await act(async () => {
      button(container, "Help and diagnostics")?.click();
    });
    expect(container.querySelector('[aria-label="Command palette"]')).toBeNull();
    expect(container.querySelector('[aria-label="Help and diagnostics"]')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(container.querySelector('[aria-label="Help and diagnostics"]')).toBeNull();
  });

  it("pops the selected mobile device out from the palette, and offers it only with pop-out windows", async () => {
    const popOut = vi.fn(async (deviceId: string) => [{ deviceId, pinned: false }]);
    const device = {
      deviceId: "android-avd:Pixel_8",
      platform: "android",
      kind: "emulator",
      name: "Pixel_8",
      state: "online",
      lease: null,
    } as const;
    const withoutPopOut = {
      status: async () => {
        throw new Error("not needed");
      },
      devices: async () => [device],
      onDevices: () => () => undefined,
      onReveal: () => () => undefined,
      getSettings: async () => ({ agentTools: true, crashWatch: true }),
      startStream: async (deviceId: string) => ({ deviceId, mode: "stills" as const, width: 0, height: 0 }),
      stopStream: async () => undefined,
      onStream: () => () => undefined,
      popOuts: async () => [],
      onPopOuts: () => () => undefined,
    };
    const mobile = { ...withoutPopOut, popOut } as unknown as MobileBridge;
    const showPalette = async (_container: HTMLElement) =>
      act(async () => {
        openPalette();
      });

    const plain = await render({ ...makeBridge(projection), mobile: withoutPopOut as unknown as MobileBridge });
    await showPalette(plain);
    expect(button(plain, "Focus mobile")).not.toBeUndefined();
    expect(button(plain, "Pop out mobile device")).toBeUndefined();
    document.body.replaceChildren();

    const container = await render({ ...makeBridge(projection), mobile });
    await showPalette(container);
    await act(async () => {
      button(container, "Pop out mobile device")?.click();
    });
    // The Mobile pane loads lazily and pops the device out once its list arrives, which a busy runner takes a while to do.
    await vi.waitFor(() => expect(popOut).toHaveBeenCalledWith(device.deviceId), { timeout: 5000 });
    expect(popOut).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(container.textContent).toContain("Pixel_8 is open in its own window."), {
      timeout: 5000,
    });
  });

  it("starts a new agent CLI in a terminal tile in the chosen worktree", async () => {
    const dispatched: unknown[] = [];
    const container = await render(makeBridge(discovered, dispatched));
    await openNewAgentOptions(container);
    const dialog = container.querySelector('[role="dialog"][aria-label="New agent"]');
    expect(dialog).not.toBeNull();
    const claude = dialog?.querySelector<HTMLInputElement>('input[value="claude-code"]');
    expect(claude?.checked).toBe(true);
    expect(dialog?.querySelector('input[value="codex"]')).toBeNull();
    await act(async () => {
      button(container, "Show 1 not installed")?.click();
    });
    expect(dialog?.querySelector<HTMLInputElement>('input[value="codex"]')?.disabled).toBe(true);
    await act(async () => {
      button(container, "Start agent")?.click();
    });
    expect(container.querySelector('[aria-label="New agent"][role="dialog"]')).toBeNull();
    // The first agent in a project waits until the person lets agents work there.
    await vi.waitFor(() =>
      expect(container.querySelector('[role="dialog"][aria-label="Let agents work in this project"]')).not.toBeNull(),
    );
    expect(commands(dispatched).some((command) => command.type === "terminal.create")).toBe(false);
    await act(async () => {
      button(container, "Let agents work")?.click();
    });
    expect(commands(dispatched)).toContainEqual({ type: "project.agents", projectId, trusted: true });
    await vi.waitFor(() =>
      expect(commands(dispatched).some((command) => command.type === "terminal.create")).toBe(true),
    );
    const create = commands(dispatched).find((command) => command.type === "terminal.create");
    expect(create).toMatchObject({
      worktreeId,
      cwd: "C:/repo",
      agent: { provider: "claude-code", permissionMode: "supervised" },
    });
    expect(typeof create?.sessionId).toBe("string");
    expect(container.querySelector(".agent-tile")?.textContent).toContain("Claude Code");
  });

  it("does not start an agent when the person does not let agents work in the project", async () => {
    const dispatched: unknown[] = [];
    const container = await render(makeBridge(discovered, dispatched));
    await openNewAgentOptions(container);
    await act(async () => {
      button(container, "Start agent")?.click();
    });
    await vi.waitFor(() => expect(button(container, "Not now")).not.toBeUndefined());
    await act(async () => {
      button(container, "Not now")?.click();
    });
    await vi.waitFor(() => expect(container.textContent).toContain("only after you let them work here"));
    expect(commands(dispatched).some((command) => command.type === "terminal.create")).toBe(false);
    expect(commands(dispatched).some((command) => command.type === "project.agents")).toBe(false);
  });

  it("shows running agent terminals as tiles and sidebar rows grouped under the project", async () => {
    const container = await render(makeBridge(withAgent));
    expect(container.querySelectorAll(".agent-tile")).toHaveLength(1);
    await vi.waitFor(() => expect(container.querySelector('[aria-label="Claude Code terminal"]')).not.toBeNull());
    // The view is chosen when the agent starts, so the tile has no Terminal or Chat switch.
    expect(container.querySelector('.agent-tile [aria-label="Chat view"]')).toBeNull();
    expect(container.querySelector(".session-row")?.getAttribute("aria-label")).toBe("Claude Code, Claude Code, Ready");
    await act(async () => {
      button(container, "Close tile")?.click();
    });
    await act(() => vi.dynamicImportSettled());
    expect(container.querySelector('[role="dialog"][aria-label="Close agent"]')).not.toBeNull();
    await act(async () => {
      button(container, "Keep running")?.click();
    });
    expect(container.querySelectorAll(".agent-tile")).toHaveLength(0);
    expect(container.textContent).toContain("pick a chat in the sidebar");
    expect(container.querySelector(".session-row")?.getAttribute("aria-label")).toBe(
      "Claude Code, Claude Code, Ready, in the background",
    );
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".session-row")?.click();
    });
    expect(container.querySelectorAll(".agent-tile")).toHaveLength(1);
  });

  it("stops the agent when closing its tile with Stop and close", async () => {
    const dispatched: unknown[] = [];
    const container = await render(makeBridge(withAgent, dispatched));
    await act(async () => {
      button(container, "Close tile")?.click();
    });
    await act(() => vi.dynamicImportSettled());
    await act(async () => {
      button(container, "Stop and close")?.click();
    });
    expect(container.querySelectorAll(".agent-tile")).toHaveLength(0);
    expect(commands(dispatched)).toContainEqual({ type: "terminal.stop", terminalId: agentTerminalId });
  });

  it("deletes a running agent for good", async () => {
    const dispatched: unknown[] = [];
    const container = await render(makeBridge(withAgent, dispatched));
    await act(async () => {
      button(container, "Agent actions")?.click();
    });
    await act(async () => {
      button(document.body, "Delete agent")?.click();
    });
    await act(() => vi.dynamicImportSettled());
    const dialog = container.querySelector('[role="dialog"][aria-label="Delete agent"]');
    expect(dialog?.textContent).toContain("Stops Claude Code");
    await act(async () => {
      button(container, "Delete agent")?.click();
    });
    expect(container.querySelector('[role="dialog"][aria-label="Delete agent"]')).toBeNull();
    const sent = commands(dispatched);
    expect(sent).toContainEqual({ type: "session.delete", sessionId: agentSessionId });
    expect(sent.some((command) => command.type === "worktree.remove")).toBe(false);
  });

  it("deletes a stopped agent with its worktree when asked", async () => {
    const dispatched: unknown[] = [];
    const stopped: RuntimeProjection = {
      ...withAgent,
      terminals: withAgent.terminals.map((terminal) => ({ ...terminal, status: "exited" as const })),
    };
    const container = await render(makeBridge(stopped, dispatched));
    await act(async () => {
      button(container, "Agent actions")?.click();
    });
    await act(async () => {
      button(document.body, "Delete agent")?.click();
    });
    await act(() => vi.dynamicImportSettled());
    const dialog = container.querySelector('[role="dialog"][aria-label="Delete agent"]');
    expect(dialog?.textContent).not.toContain("Stops");
    const checkbox = dialog?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(checkbox).not.toBeNull();
    await act(async () => {
      checkbox?.click();
    });
    await act(async () => {
      button(container, "Delete agent and worktree")?.click();
    });
    expect(container.querySelector('[role="dialog"][aria-label="Delete agent"]')).toBeNull();
    const sent = commands(dispatched);
    expect(sent).toContainEqual({ type: "session.delete", sessionId: agentSessionId });
    expect(sent).toContainEqual({ type: "worktree.remove", worktreeId, force: true });
    expect(sent.findIndex((command) => command.type === "session.delete")).toBeLessThan(
      sent.findIndex((command) => command.type === "worktree.remove"),
    );
  });

  it("keeps a chat's name when another agent takes over, and gives it back if that agent can't start", async () => {
    const named = "00000000-0000-4000-8000-000000000404";
    const chats: RuntimeProjection = {
      ...discovered,
      projects: discovered.projects.map((project) => ({ ...project, agentsTrusted: true })),
      providers: [
        ...(discovered.providers ?? []).filter((provider) => provider.provider !== "codex"),
        {
          provider: "droid",
          displayName: "Droid",
          status: "found",
          path: "droid",
          login: { status: "signed-in", method: "api-key" },
        },
      ],
      threads: [
        {
          threadId: named,
          worktreeId,
          provider: "claude-code",
          status: "idle",
          name: "Login",
          capabilities: {},
          sessionId: agentSessionId,
          createdAt: "2026-01-01T09:00:00.000Z",
        },
      ] as RuntimeProjection["threads"],
      messages: [
        { messageId: "m1", threadId: named, role: "user", text: "Fix the login form" },
      ] as RuntimeProjection["messages"],
    };
    const switchToDroid = async (container: HTMLElement) => {
      await act(async () =>
        container.querySelector<HTMLButtonElement>('.agent-tile button[aria-label^="Model: "]')?.click(),
      );
      const option = (list: string, label: string) =>
        [...document.querySelectorAll<HTMLButtonElement>(`${list} [role="option"]`)].find(
          (candidate) => candidate.dataset.label === label,
        );
      await act(async () => option('[aria-label="Agent"]', "Droid")?.focus());
      await act(async () => option('[aria-label$=" models"]', "Auto")?.click());
    };
    const sent = (dispatched: unknown[]) =>
      (commands(dispatched) as Record<string, unknown>[]).filter((command) =>
        ["thread.stop", "thread.rename", "thread.start"].includes(String(command.type)),
      );

    const dispatched: unknown[] = [];
    await switchToDroid(await render(makeBridge(chats, dispatched)));
    // The runtime frees a name only once its agent has stopped, so the old agent has to give it up first.
    expect(sent(dispatched)).toEqual([
      { type: "thread.stop", threadId: named },
      { type: "thread.rename", threadId: named, name: null },
      expect.objectContaining({ type: "thread.start", provider: "droid", name: "Login", continues: named }),
    ]);
    document.body.replaceChildren();

    const refused: unknown[] = [];
    const bridge = makeBridge(chats, refused);
    const accept = bridge.runtime.dispatch;
    bridge.runtime.dispatch = async (request) => {
      const answer = await accept(request);
      return (request as { command: { type: string } }).command.type === "thread.start"
        ? ({ ...answer, accepted: false, error: { code: "internal", message: "No.", retryable: false } } as const)
        : answer;
    };
    await switchToDroid(await render(bridge));
    expect(sent(refused).at(-1)).toEqual({ type: "thread.rename", threadId: named, name: "Login" });
  });

  it("continues a chat in a new one and opens an earlier one from its history", async () => {
    const dispatched: unknown[] = [];
    const olderId = "00000000-0000-4000-8000-000000000402";
    const latestId = "00000000-0000-4000-8000-000000000403";
    const chats: RuntimeProjection = {
      ...discovered,
      projects: discovered.projects.map((project) => ({ ...project, agentsTrusted: true })),
      threads: [
        {
          threadId: olderId,
          worktreeId,
          provider: "claude-code",
          status: "stopped",
          capabilities: {},
          sessionId: agentSessionId,
          providerSessionId: "claude-1",
          createdAt: "2026-01-01T09:00:00.000Z",
        },
        {
          threadId: latestId,
          worktreeId,
          provider: "claude-code",
          status: "idle",
          capabilities: {},
          sessionId: agentSessionId,
          createdAt: "2026-01-01T10:00:00.000Z",
        },
      ] as RuntimeProjection["threads"],
      messages: [
        { messageId: "m1", threadId: olderId, role: "user", text: "Fix the login form" },
        { messageId: "m2", threadId: latestId, role: "user", text: "Add a test" },
      ] as RuntimeProjection["messages"],
    };
    const container = await render(makeBridge(chats, dispatched));
    expect(container.querySelector(".tile-title")?.textContent).toBe("Add a test");
    // The chat's header carries no status chip and no Stop: the chat and its message box show both.
    expect(container.querySelector(".tile-header .badge")).toBeNull();
    expect(container.querySelector(".tile-header .tile-stop")).toBeNull();
    const menuItem = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]')].find(
        (item) => item.querySelector(".menu-item-label")?.textContent === label,
      );

    await act(async () => {
      container
        .querySelector(".tile-header")
        ?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 20 }));
    });
    expect(menuItem("Add a test")?.getAttribute("aria-checked")).toBe("true");
    // The chat list and "Continue in new chat" share the header's right-click menu; the title renames on double-click.
    expect(menuItem("Continue in new chat")).toBeDefined();
    expect(menuItem("Blank chat")).toBeUndefined();
    expect(menuItem("Rename chat")).toBeUndefined();
    // The header has no "..." button: its actions open on a right-click.
    expect(container.querySelectorAll('.tile-header button[aria-haspopup="menu"]')).toHaveLength(0);
    await act(async () => {
      menuItem("Fix the login form")?.click();
    });
    expect(commands(dispatched)).toContainEqual({ type: "thread.stop", threadId: latestId });
    expect(container.querySelector(".tile-title")?.textContent).toBe("Fix the login form");
    // A stopped chat with a saved agent conversation keeps its composer and resumes on send.
    expect(container.querySelector(".agent-tile textarea")).not.toBeNull();

    await act(async () => {
      container
        .querySelector(".tile-header")
        ?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 20 }));
    });
    await act(async () => {
      menuItem("Continue in new chat")?.click();
    });
    // A separate chat starts beside this one; the old chat keeps running and keeps its history.
    await vi.waitFor(() => expect(commands(dispatched).some((command) => command.type === "thread.start")).toBe(true));
    const started = commands(dispatched).find((command) => command.type === "thread.start");
    expect(started?.sessionId).not.toBe(agentSessionId);
    expect(commands(dispatched).filter((command) => command.type === "thread.stop")).toHaveLength(1);
  });

  it("asks before a plugin action runs a command, then remembers the approval", async () => {
    const dispatched: unknown[] = [];
    const bridge = makeBridge(projection, dispatched);
    const action = { plugin: "kit", name: "Test", description: "", command: "npm test" };
    const kit = {
      name: "kit",
      displayName: "Kit",
      description: "",
      format: "claude",
      enabled: true,
      path: "/data/plugins/kit",
      source: "https://github.com/acme/kit",
      installedAt: "2025-01-01T00:00:00.000Z",
      components: { skills: [], mcpServers: [], prompts: [], actions: [action], ignored: [] },
      config: [],
      configured: [],
      problems: [],
      origin: "other",
      sourceKind: "github",
    };
    bridge.runtime.dispatch = async (request: unknown) => {
      dispatched.push(request);
      const { type } = (request as { command: { type: string } }).command;
      const result =
        type === "plugins.contributions"
          ? { prompts: [], actions: [action] }
          : type === "plugins.list"
            ? { plugins: [kit], pluginsPath: "/data/plugins" }
            : undefined;
      return {
        commandId: CommandId.parse("00000000-0000-4000-8000-000000000099"),
        accepted: true as const,
        ...(result ? { result } : {}),
      };
    };
    const container = await render(bridge);
    const runFromPalette = async () => {
      await act(async () => {
        openPalette();
      });
      await act(async () => {
        button(container, "Test (kit)")?.click();
      });
    };
    const terminals = () => commands(dispatched).filter((command) => command.type === "terminal.create");

    await runFromPalette();
    // The approval's hash is worked out on another thread, so the dialog can open well after the click.
    const dialog = await vi.waitFor(
      () => {
        const shown = container.querySelector('[role="dialog"][aria-label="Run plugin action"]');
        expect(shown).not.toBeNull();
        return shown;
      },
      { timeout: 5000 },
    );
    expect(dialog?.querySelector(".dialog-title")?.textContent).toBe("Run Test from Kit?");
    expect(dialog?.querySelector("pre code")?.textContent).toBe("npm test");
    expect(dialog?.textContent).toContain("Unknown source");
    expect(terminals()).toHaveLength(0);
    await act(async () => {
      button(container, "Run")?.click();
    });
    expect(container.querySelector('[aria-label="Run plugin action"]')).toBeNull();
    expect(terminals()).toEqual([expect.objectContaining({ args: ["-lc", "npm test"], worktreeId })]);

    await runFromPalette();
    await vi.waitFor(() => expect(terminals()).toHaveLength(2), { timeout: 5000 });
    expect(container.querySelector('[aria-label="Run plugin action"]')).toBeNull();
  });
});

describe("Chat + terminal", () => {
  afterEach(() => updateAppSettings(() => DEFAULT_SETTINGS));
  it("asks for the agent on New chat and leaves the terminal drawer closed", async () => {
    updateAppSettings((current) => ({ ...current, defaults: { mode: "chat", withTerminal: true } }));
    const container = await render(makeBridge(discovered));
    await act(async () => button(container, "New chat")?.click());
    expect(container.querySelector('[role="dialog"][aria-label="New agent"]')).not.toBeNull();
    expect(container.querySelector(".terminal-drawer")).toBeNull();
  });
});

describe("Project boards", () => {
  // Boards put several agents on screen at once.
  beforeEach(() => {
    updateAppSettings((current) => ({ ...current, severalChats: true }));
    // A board that was started before these agents were, so each of them opened on it.
    window.localStorage.setItem("zli.workbench.v1", JSON.stringify({ setAside: [], boardMachines: ["local"] }));
  });
  const shopId = ProjectId.parse("00000000-0000-4000-8000-000000000020");
  const shopWorktreeId = WorktreeId.parse("00000000-0000-4000-8000-000000000021");
  const ids = {
    a1: "00000000-0000-4000-8000-000000000211",
    a2: "00000000-0000-4000-8000-000000000212",
    b1: "00000000-0000-4000-8000-000000000213",
  };
  // Every agent is called Bob, so only the session id tells them apart.
  const bob = (sessionId: string, worktree: string) =>
    ({
      terminalId: sessionId.replace(/2(\d\d)$/u, "3$1"),
      worktreeId: worktree,
      title: "Claude Code",
      status: "running",
      kind: "agent",
      name: "Bob",
      agent: { provider: "claude-code", permissionMode: "full-access" },
      sessionId,
    }) as RuntimeProjection["terminals"][number];
  const twoProjects: RuntimeProjection = {
    ...discovered,
    projects: [...discovered.projects, { projectId: shopId, path: "C:/shop", name: "shop" }],
    worktrees: [
      ...discovered.worktrees,
      { worktreeId: shopWorktreeId, projectId: shopId, path: "C:/shop", branch: "trunk", status: "ready" },
    ],
    terminals: [bob(ids.a1, worktreeId), bob(ids.a2, worktreeId), bob(ids.b1, shopWorktreeId)],
  };
  const shown = (container: HTMLElement) =>
    [...container.querySelectorAll(".agent-tile")].map((tile) => tile.getAttribute("data-session-id"));
  const menuItem = (label: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]')].find(
      (item) => item.querySelector(".menu-item-label")?.textContent === label,
    );
  const fromProjectMenu = async (container: HTMLElement, project: string, label: string) => {
    await act(async () => button(container, `${project} actions`)?.click());
    const item = menuItem(label);
    if (!item) throw new Error(`The ${project} menu has no ${label}.`);
    await act(async () => item.click());
  };

  for (const mode of ["terminal", "chat"] as const) {
    it(`turning on several chats keeps the one ${mode} on screen and adds only what is opened`, async () => {
      window.localStorage.removeItem("zli.workbench.v1");
      updateAppSettings((current) => ({ ...current, severalChats: false }));
      const many = Array.from(
        { length: 30 },
        (_, index) => `00000000-0000-4000-8000-0000000004${String(index).padStart(2, "0")}`,
      );
      const chat = (sessionId: string) =>
        ({
          threadId: sessionId,
          worktreeId,
          sessionId,
          provider: "claude-code",
          status: "ready",
          permissionMode: "full-access",
          capabilities: {},
        }) as unknown as RuntimeProjection["threads"][number];
      const container = await render(
        makeBridge({
          ...discovered,
          terminals: mode === "terminal" ? many.map((id) => ({ ...bob(id, worktreeId), terminalId: id }) as never) : [],
          threads: mode === "chat" ? many.map(chat) : [],
        }),
      );
      const [first] = shown(container);
      expect(shown(container)).toHaveLength(1);

      await act(async () => updateAppSettings((current) => ({ ...current, severalChats: true })));
      expect(shown(container)).toEqual([first]);

      const row = container.querySelector<HTMLButtonElement>(".session-row:not(.is-active)");
      await act(async () => row?.click());
      expect(shown(container)).toHaveLength(2);

      await act(async () => updateAppSettings((current) => ({ ...current, severalChats: false })));
      expect(shown(container)).toHaveLength(1);
      expect(JSON.parse(window.localStorage.getItem("zli.workbench.v1") ?? "{}").closed).toEqual([]);
    });
  }

  it("swaps one project's agents for another's and back, without stopping any agent", async () => {
    const dispatched: unknown[] = [];
    const container = await render(makeBridge(twoProjects, dispatched));
    expect(shown(container)).toEqual([ids.a1, ids.a2, ids.b1]);
    await act(async () => button(container, "repo actions")?.click());
    expect(menuItem("Open all agents")?.getAttribute("aria-disabled")).toBe("true");
    await act(async () => document.body.dispatchEvent(new Event("pointerdown")));

    await fromProjectMenu(container, "shop", "Show only this project");
    expect(shown(container)).toEqual([ids.b1]);
    expect(container.querySelector(".topbar-project")?.textContent).toBe("shop");
    expect(container.querySelector(".topbar-branch")?.textContent).toBe("trunk");
    const repoRows = container.querySelectorAll('section[aria-label="repo"] .session-row');
    expect([...repoRows].map((row) => row.getAttribute("aria-label")?.endsWith(", in the background"))).toEqual([
      true,
      true,
    ]);

    await fromProjectMenu(container, "repo", "Show only this project");
    expect(shown(container)).toEqual([ids.a1, ids.a2]);
    expect(container.querySelector(".topbar-project")?.textContent).toBe("repo");

    await fromProjectMenu(container, "repo", "Close all agents");
    expect(shown(container)).toEqual([]);
    expect(container.querySelector('[role="dialog"][aria-label="Close agent"]')).toBeNull();
    await fromProjectMenu(container, "shop", "Show only this project");
    expect(shown(container)).toEqual([ids.b1]);
    await fromProjectMenu(container, "repo", "Open all agents");
    expect(shown(container)).toEqual([ids.a1, ids.a2, ids.b1]);
    await fromProjectMenu(container, "shop", "Show only this project");
    expect(shown(container)).toEqual([ids.b1]);
    expect(commands(dispatched).filter((command) => String(command.type).endsWith(".stop"))).toEqual([]);

    // The boards survive a reload.
    document.body.replaceChildren();
    const again = await render(makeBridge(twoProjects));
    expect(shown(again)).toEqual([ids.b1]);
    await fromProjectMenu(again, "repo", "Show only this project");
    expect(shown(again)).toEqual([ids.a1, ids.a2]);
  });

  it("shows only the focused agent's project from the keyboard and the palette", async () => {
    const container = await render(makeBridge(twoProjects));
    await act(async () =>
      container.querySelector<HTMLButtonElement>('section[aria-label="shop"] .session-row')?.click(),
    );
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "P", code: "KeyP", ctrlKey: true, shiftKey: true, cancelable: true }),
      );
    });
    expect(shown(container)).toEqual([ids.b1]);

    await act(async () =>
      container.querySelector<HTMLButtonElement>('section[aria-label="repo"] .session-row')?.click(),
    );
    expect(shown(container)).toEqual([ids.a1, ids.b1]);
    await act(async () => openPalette());
    const command = button(container, "Show only this project");
    expect(command?.textContent).toContain("CtrlShiftP");
    await act(async () => command?.click());
    expect(shown(container)).toEqual([ids.a1, ids.a2]);
  });
});

describe("Add project", () => {
  const addedId = ProjectId.parse("00000000-0000-4000-8000-000000000020");
  const added = { projectId: addedId, path: "C:/guider-crm", name: "guider-crm" };
  const accepted = (result?: unknown) => ({
    commandId: CommandId.parse("00000000-0000-4000-8000-000000000099"),
    accepted: true as const,
    ...(result ? { result } : {}),
  });

  /** A runtime whose projection learns about a registered folder only after the command is answered. */
  function addingBridge(
    start: RuntimeProjection,
    options: { picked?: string | undefined; arrives?: boolean; reject?: string } = {},
  ) {
    const { arrives = true, reject } = options;
    const picked = "picked" in options ? options.picked : "C:/guider-crm";
    const dispatched: unknown[] = [];
    let current = start;
    let emit: (next: RuntimeProjection) => void = () => undefined;
    const bridge = makeBridge(start, dispatched);
    bridge.runtime.getProjection = async () => current;
    bridge.runtime.onProjection = (listener) => {
      emit = listener;
      return () => {
        emit = () => undefined;
      };
    };
    bridge.dialog.openProject = async () => picked;
    bridge.runtime.dispatch = async (request: unknown) => {
      dispatched.push(request);
      const command = (request as { command: { type: string } }).command;
      if (command.type === "worktree.import") {
        // Like the runtime, a new chat's first checkout shows up in the projection a moment later.
        const imported = command as unknown as { worktreeId: string; projectId: string; path: string };
        setTimeout(() => {
          current = {
            ...current,
            worktrees: [
              ...current.worktrees,
              {
                worktreeId: WorktreeId.parse(imported.worktreeId),
                projectId: ProjectId.parse(imported.projectId),
                path: imported.path,
                branch: "main",
                status: "ready",
              },
            ],
            lastSequence: current.lastSequence + 1,
          };
          emit(current);
        }, 50);
        return accepted();
      }
      if (command.type !== "project.register") return accepted();
      if (reject) {
        return {
          commandId: CommandId.parse("00000000-0000-4000-8000-000000000099"),
          accepted: false as const,
          error: { code: "invalid_request" as const, message: reject, retryable: false },
        };
      }
      if (arrives) {
        setTimeout(() => {
          current = { ...current, projects: [...current.projects, added], lastSequence: current.lastSequence + 1 };
          emit(current);
        }, 150);
      }
      return accepted({ projectId: addedId });
    };
    const addElsewhere = () => {
      current = { ...current, projects: [...current.projects, added], lastSequence: current.lastSequence + 1 };
      emit(current);
    };
    return { bridge, dispatched, addElsewhere };
  }

  const newAgentDialog = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="New agent"]');
  const clickAddProject = async (container: HTMLElement) => {
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".sidebar-add-project")?.click();
    });
  };
  const registered = (dispatched: unknown[]) =>
    commands(dispatched).filter((command) => command.type === "project.register");

  const chatBox = (container: HTMLElement) => container.querySelector<HTMLTextAreaElement>(".agent-tile textarea");

  it("opens a new chat in the added project instead of the New agent dialog", async () => {
    const { bridge } = addingBridge(withAgent);
    const container = await render(bridge);
    expect(container.querySelectorAll(".agent-tile")).toHaveLength(1);
    await clickAddProject(container);
    await vi.waitFor(() => expect(chatBox(container)).not.toBeNull());
    expect(newAgentDialog()).toBeNull();
    expect(container.querySelector(".composer-workspace .is-folder")?.textContent).toContain("guider-crm");
  });

  it("opens a new chat on an empty board too", async () => {
    const { bridge } = addingBridge(discovered);
    const container = await render(bridge);
    expect(container.textContent).toContain("What should we work on?");
    await clickAddProject(container);
    expect(newAgentDialog()).toBeNull();
    await vi.waitFor(() =>
      expect(container.querySelector(".composer-workspace .is-folder")?.textContent).toContain("guider-crm"),
    );
  });

  it("does nothing when the folder picker is cancelled", async () => {
    const { bridge, dispatched } = addingBridge(withAgent, { picked: undefined });
    const container = await render(bridge);
    await clickAddProject(container);
    expect(registered(dispatched)).toHaveLength(0);
    expect(newAgentDialog()).toBeNull();
    expect(container.querySelector(".board-project-notice")).toBeNull();
  });

  it("shows why a folder could not be added, without opening New agent", async () => {
    const { bridge, dispatched } = addingBridge(withAgent, { reject: "Choose a folder, not a file." });
    const container = await render(bridge);
    await clickAddProject(container);
    expect(registered(dispatched)).toHaveLength(1);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Choose a folder, not a file.");
    expect(newAgentDialog()).toBeNull();
  });

  it("opens a new chat in a folder that is already a project instead of adding it again", async () => {
    const { bridge, dispatched } = addingBridge(withAgent, { picked: "C:/repo" });
    const container = await render(bridge);
    await clickAddProject(container);
    expect(registered(dispatched)).toHaveLength(0);
    expect(container.textContent).toContain("repo is already in ZLI.");
    expect(newAgentDialog()).toBeNull();
    await vi.waitFor(() =>
      expect(container.querySelector(".composer-workspace .is-folder")?.textContent).toContain("repo"),
    );
  });

  it("opens nothing for a project added from somewhere else", async () => {
    const { bridge, addElsewhere } = addingBridge(withAgent);
    const container = await render(bridge);
    await act(async () => addElsewhere());
    expect(container.querySelector('.sidebar-project[aria-label="guider-crm"]')).not.toBeNull();
    expect(newAgentDialog()).toBeNull();
    expect(container.querySelector(".board-project-notice")).toBeNull();
  });

  it("gives up quietly when the added project never shows up", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { bridge, dispatched } = addingBridge(withAgent, { arrives: false });
      const container = await render(bridge);
      await clickAddProject(container);
      expect(registered(dispatched)).toHaveLength(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9000);
      });
      expect(newAgentDialog()).toBeNull();
      expect(container.querySelector(".board-project-notice")).toBeNull();
      expect(container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

// Each test renders the whole shell and lazy-loads the dialog, which can pass the default 5s on macOS CI.
describe("Settings", { timeout: 30_000 }, () => {
  const setValue = async (element: HTMLInputElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(element, value);
      element.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const picker = (scope: HTMLElement, label: string) => {
    const trigger = scope.querySelector<HTMLButtonElement>(`button[aria-haspopup="listbox"][aria-label^="${label}: "]`);
    if (!trigger) throw new Error(`The ${label} picker is missing.`);
    return trigger;
  };
  const choose = async (scope: HTMLElement, label: string, option: string) => {
    const trigger = picker(scope, label);
    await act(async () => trigger.click());
    const choice = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(
      (entry) => entry.dataset.label === option,
    );
    if (!choice) throw new Error(`${label} has no ${option} option.`);
    await act(async () => choice.click());
    return trigger;
  };
  const press = async (target: EventTarget, init: KeyboardEventInit) => {
    await act(async () => {
      target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
    });
  };
  const dialog = (name: string) => document.querySelector<HTMLElement>(`[role="dialog"][aria-label="${name}"]`);
  const openSettings = async (container: HTMLElement, tab?: string) => {
    await act(async () => {
      button(container, "Settings")?.click();
    });
    const settings = await vi.waitFor(
      () => {
        const found = dialog("Settings");
        if (!found || found.querySelectorAll('[role="tab"]').length === 0) {
          throw new Error("Settings did not open.");
        }
        return found;
      },
      { timeout: 5000 },
    );
    if (tab) {
      await act(async () => {
        [...settings.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
          .find((entry) => entry.textContent === tab)
          ?.click();
      });
      // The dialog is lazy-loaded, so slow runners (Windows CI) can take over a second to commit the tab change.
      await vi.waitFor(
        () =>
          expect(
            [...(dialog("Settings")?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [])]
              .find((entry) => entry.textContent === tab)
              ?.getAttribute("aria-selected"),
          ).toBe("true"),
        { timeout: 5000 },
      );
      return dialog("Settings") ?? settings;
    }
    return settings;
  };

  afterEach(() => {
    updateAppSettings(() => structuredClone(DEFAULT_SETTINGS));
  });

  it("rebinds a shortcut, refuses one that is taken, and runs the new keys", async () => {
    const container = await render(makeBridge(discovered));
    const settings = await openSettings(container, "Shortcuts");
    const newAgent = button(settings, "New agent, Ctrl+N. Change shortcut");
    if (!newAgent) throw new Error("The New agent shortcut is missing.");
    await act(async () => {
      newAgent.click();
    });
    await press(newAgent, { key: "k", code: "KeyK", ctrlKey: true });
    expect(settings.querySelector('[role="alert"]')?.textContent).toBe("Ctrl+K: Already used by Command palette.");
    expect(dialog("Settings")).not.toBeNull();
    await press(newAgent, { key: "N", code: "KeyN", ctrlKey: true, shiftKey: true });
    expect(settings.querySelector('[role="alert"]')).toBeNull();
    expect(button(settings, "New agent, Ctrl+Shift+N. Change shortcut")).not.toBeUndefined();
    expect(container.querySelector(".sidebar-new-agent")?.getAttribute("aria-keyshortcuts")).toBe("Control+Shift+N");

    await press(window, { key: "Escape", code: "Escape" });
    expect(dialog("Settings")).toBeNull();
    await press(window, { key: "n", code: "KeyN", ctrlKey: true });
    expect(dialog("New agent")).toBeNull();
    // The new keys open a new chat at once, like the New chat button.
    await press(window, { key: "N", code: "KeyN", ctrlKey: true, shiftKey: true });
    expect(dialog("New agent")).toBeNull();
    expect(container.querySelector(".agent-tile")).not.toBeNull();
  });

  it("opens a new chat as a draft and starts its agent only with the first message", async () => {
    const dispatched: unknown[] = [];
    const trusted: RuntimeProjection = {
      ...discovered,
      projects: [{ projectId, path: "C:/repo", name: "repo", agentsTrusted: true }],
    };
    const container = await render(makeBridge(trusted, dispatched));
    const agents = await openSettings(container);
    await choose(agents, "View", "Chat");
    await press(window, { key: "Escape", code: "Escape" });
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".sidebar-new-agent")?.click();
    });
    const box = container.querySelector<HTMLTextAreaElement>(".agent-tile textarea");
    expect(box).not.toBeNull();
    // Nothing runs before the person asks for something.
    expect(commands(dispatched).some((command) => command.type === "thread.start")).toBe(false);
    // Nor does it show in the sidebar until then.
    expect(container.querySelectorAll(".sidebar .session-row")).toHaveLength(0);
    const projectMenu = () => container.querySelector('button[aria-label^="Move this chat to another project"]');
    // Before the first message the project is a picker.
    expect(projectMenu()).not.toBeNull();
    if (!box) return;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(box, "Add a health check");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await vi.waitFor(() => expect(commands(dispatched).some((command) => command.type === "thread.queue")).toBe(true));
    const start = commands(dispatched).find((command) => command.type === "thread.start");
    const queue = commands(dispatched).find((command) => command.type === "thread.queue");
    expect(start?.provider).toBe("claude-code");
    expect(queue).toMatchObject({ threadId: start?.threadId, text: "Add a health check" });
    // Once it is sent the agent runs in that folder, so the project is no longer a picker.
    expect(projectMenu()).toBeNull();
  });

  it("starts a chat at once in Chat, and keeps the saved defaults and branch template in New agent with options", async () => {
    const container = await render(makeBridge(discovered));
    const agents = await openSettings(container);
    expect((await choose(agents, "View", "Chat")).getAttribute("aria-label")).toBe("View: Chat");
    await act(async () => {
      [...agents.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
        .find((entry) => entry.textContent === "Worktrees")
        ?.click();
    });
    const template = agents.querySelector<HTMLInputElement>('input[aria-label="Branch name template"]');
    if (!template) throw new Error("The branch template field is missing.");
    await setValue(template, "zli/{agent}-{random}");
    expect(agents.textContent).toContain("zli/claude-k3f9");

    await press(window, { key: "Escape", code: "Escape" });
    // In Chat a new agent is a new chat at once; the model list moves it to another agent.
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".sidebar-new-agent")?.click();
    });
    expect(dialog("New agent")).toBeFalsy();
    await act(async () => {
      openPalette();
    });
    const search = container.querySelector<HTMLInputElement>('input[aria-label="Search commands"]');
    await setValue(search as HTMLInputElement, "options");
    await act(async () => {
      button(container, "New agent with options")?.click();
    });
    const newAgent = dialog("New agent");
    // Chat only: every new agent is a chat, so the dialog does not offer the terminal.
    expect(newAgent?.querySelectorAll('input[name="agent-mode"]')).toHaveLength(0);
    await act(async () => {
      [...(newAgent?.querySelectorAll<HTMLInputElement>('input[name="agent-placement"]') ?? [])]
        .find((input) => input.closest("label")?.textContent === "New worktree")
        ?.click();
    });
    expect(newAgent?.querySelector<HTMLInputElement>('input[aria-label="Branch name"]')?.value).toMatch(
      /^zli\/claude-[a-z0-9]{4}$/u,
    );
  });

  it("picks permissions in the New agent dialog, and Escape closes only the open list", async () => {
    const container = await render(makeBridge(discovered));
    await openNewAgentOptions(container);
    const trigger = dialog("New agent")?.querySelector<HTMLButtonElement>('button[aria-label^="Permissions"]');
    await act(async () => trigger?.click());
    const list = () => document.querySelector('[role="listbox"][aria-label="Permissions"]');
    expect(list()).not.toBeNull();
    await press(document.activeElement ?? window, { key: "Escape", code: "Escape" });
    expect(list()).toBeNull();
    expect(dialog("New agent")).not.toBeNull();
    expect(document.activeElement).toBe(trigger);
    await act(async () => trigger?.click());
    await act(async () =>
      [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')]
        .find((option) => option.textContent?.startsWith("Plan mode"))
        ?.click(),
    );
    // Claude Code's own names for the levels.
    expect(trigger?.getAttribute("aria-label")).toBe("Permissions: Plan mode");
    expect(dialog("New agent")?.textContent).toContain("Explores and writes a plan");
  });

  it("lets a project override the agent defaults", async () => {
    updateAppSettings((current) => ({ ...current, defaults: { permissionMode: "full-access" } }));
    const container = await render(makeBridge(discovered));
    const settings = await openSettings(container, "Projects");
    await act(async () => settings.querySelector<HTMLButtonElement>(".project-open")?.click());
    expect(picker(settings, "Permissions").getAttribute("aria-label")).toBe("Permissions: Default");
    await choose(settings, "Permissions", "Edit files");
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(button(settings, "Reset")).not.toBeUndefined();

    await press(window, { key: "Escape", code: "Escape" });
    await openNewAgentOptions(container);
    const permissionPicker = dialog("New agent")?.querySelector(
      'button[aria-haspopup="listbox"][aria-label^="Permissions"]',
    );
    expect(permissionPicker?.getAttribute("aria-label")).toBe("Permissions: Accept edits");
  });

  it("removes a project only after a second click, and leaves its folder alone", async () => {
    const dispatched: unknown[] = [];
    const stopped: RuntimeProjection = {
      ...withAgent,
      terminals: withAgent.terminals.map((terminal) => ({ ...terminal, status: "exited" as const })),
    };
    updateAppSettings((current) => ({ ...current, projects: { [projectId]: { permissionMode: "read-only" } } }));
    const container = await render(makeBridge(stopped, dispatched));
    const settings = await openSettings(container, "Projects");
    const list = settings.querySelector('[aria-label="Projects"]');
    expect(list?.textContent).toContain("repo");
    expect(list?.textContent).toContain("C:/repo");
    await act(async () => settings.querySelector<HTMLButtonElement>(".project-open")?.click());
    await act(async () => button(settings, "Remove")?.click());
    const warning = () => document.querySelector<HTMLElement>(".dialog-warning");
    expect(warning()?.textContent).toContain("Remove repo from ZLI?");
    expect(warning()?.textContent).toContain("1 agent and its chat are deleted from ZLI.");
    expect(warning()?.textContent).toContain("The folder and its files stay on disk.");
    expect(document.activeElement?.textContent).toBe("Cancel");
    await press(document.activeElement as HTMLElement, { key: "Escape", code: "Escape" });
    expect(warning()).toBeNull();
    // Escape answers the question without closing Settings under it.
    expect(settings.isConnected).toBe(true);
    expect(commands(dispatched).some((command) => command.type === "project.archive")).toBe(false);

    await act(async () => button(settings, "Remove")?.click());
    await act(async () => document.querySelector<HTMLButtonElement>(".dialog-warning .btn-danger")?.click());
    const sent = commands(dispatched);
    expect(sent).toContainEqual({ type: "session.delete", sessionId: agentSessionId });
    expect(sent.at(-1)).toEqual({ type: "project.archive", projectId });
    expect(sent.some((command) => command.type === "worktree.remove")).toBe(false);
    expect(settings.textContent).toContain("Removed repo from ZLI. Its folder is still on disk.");
    expect(button(settings, "Add project")).not.toBeUndefined();
    await press(window, { key: "Escape", code: "Escape" });
    updateAppSettings((current) => {
      expect(current.projects[projectId]).toBeUndefined();
      return current;
    });
  });

  it("keeps the confirmation open with the reason when removal fails", async () => {
    const bridge = makeBridge(projection);
    bridge.runtime.dispatch = async (request: unknown) => {
      const command = (request as { command: { type: string } }).command;
      if (command.type !== "project.archive") {
        return { commandId: CommandId.parse("00000000-0000-4000-8000-000000000099"), accepted: true as const };
      }
      return {
        commandId: CommandId.parse("00000000-0000-4000-8000-000000000099"),
        accepted: false as const,
        error: {
          code: "invalid_request" as const,
          message: "Stop the agents and terminals in this project first.",
          retryable: false,
        },
      };
    };
    const container = await render(bridge);
    const settings = await openSettings(container, "Projects");
    await act(async () => settings.querySelector<HTMLButtonElement>(".project-open")?.click());
    await act(async () => button(settings, "Remove")?.click());
    await act(async () => document.querySelector<HTMLButtonElement>(".dialog-warning .btn-danger")?.click());
    expect(document.querySelector('.dialog-warning [role="alert"]')?.textContent).toBe(
      "Stop the agents and terminals in this project first.",
    );
  });
});

// With the sidebar open, a new version shows in the sidebar's update card instead of the title bar.
const cardButton = (container: HTMLElement, label: string) =>
  [...container.querySelectorAll<HTMLButtonElement>('section[aria-label="Updates"] button')].find(
    (entry) => entry.textContent === label,
  );

describe("Updates", () => {
  const ready: UpdateStatus = {
    state: { status: "ready", version: "0.2.0", notes: "Faster startup" },
    currentVersion: "0.1.0",
    autoInstall: true,
    channel: "stable",
  };
  const working: RuntimeProjection = {
    ...withAgent,
    threads: [
      {
        threadId: "00000000-0000-4000-8000-000000000401",
        worktreeId,
        provider: "claude-code",
        status: "working",
        capabilities: {},
        sessionId: agentSessionId,
      } as RuntimeProjection["threads"][number],
    ],
  };
  const withUpdates = (base: ZliBridge, status: UpdateStatus, whatsNew?: WhatsNew) => {
    const calls: string[] = [];
    let listener: ((next: UpdateStatus) => void) | undefined;
    let showUpdates: (() => void) | undefined;
    const bridge: ZliBridge = {
      ...base,
      updates: {
        getStatus: async () => status,
        onStatus: (next) => {
          listener = next;
          return () => {
            listener = undefined;
          };
        },
        onShow: (listener) => {
          showUpdates = listener;
          return () => undefined;
        },
        check: async () => {
          calls.push("check");
          return status;
        },
        download: async () => {
          calls.push("download");
          return status;
        },
        quitAndInstall: async () => {
          calls.push("install");
          return true;
        },
        openReleasePage: async () => {
          calls.push("open-release");
        },
        setAutoInstall: async (autoInstall) => {
          calls.push(`auto-install:${autoInstall}`);
          return { ...status, autoInstall };
        },
        whatsNew: async () => whatsNew,
        dismissWhatsNew: async () => {
          calls.push("dismiss-whats-new");
        },
      },
    };
    return { bridge, calls, push: (next: UpdateStatus) => listener?.(next), show: () => showUpdates?.() };
  };
  const dialog = (name: string) => document.querySelector<HTMLElement>(`[role="dialog"][aria-label="${name}"]`);

  it("opens Settings at Updates when Check for Updates is picked in the app's menu", async () => {
    const { bridge, show } = withUpdates(makeBridge(working), ready);
    await render(bridge);
    await act(async () => show());
    await vi.waitFor(() => expect(document.body.textContent).toContain("Install updates automatically"));
  });

  it("restarts into a downloaded update from the sidebar, asking first while an agent works", async () => {
    const { bridge, calls } = withUpdates(makeBridge(working), ready);
    const container = await render(bridge);
    const pill = cardButton(container, "Restart");
    expect(pill).not.toBeUndefined();

    await act(async () => {
      pill?.click();
    });
    const confirm = dialog("Restart to update");
    expect(confirm?.textContent).toContain("An agent is still working");
    expect(calls).toEqual([]);
    await act(async () => {
      [...(confirm?.querySelectorAll("button") ?? [])].find((entry) => entry.textContent === "Restart anyway")?.click();
    });
    expect(calls).toEqual(["install"]);
    expect(dialog("Restart to update")).toBeNull();
  });

  it("restarts at once when no agent is mid-turn", async () => {
    const { bridge, calls } = withUpdates(makeBridge(withAgent), ready);
    const container = await render(bridge);
    await act(async () => {
      cardButton(container, "Restart")?.click();
    });
    expect(dialog("Restart to update")).toBeNull();
    expect(calls).toEqual(["install"]);
  });

  it("links unsigned macOS builds to the release page and follows pushed status", async () => {
    const idle: UpdateStatus = { ...ready, state: { status: "idle" } };
    const { bridge, calls, push } = withUpdates(makeBridge(projection), idle);
    const container = await render(bridge);
    expect(container.querySelector(".update-pill")).toBeNull();

    await act(async () => {
      push({
        ...idle,
        state: {
          status: "available",
          version: "0.3.0",
          releaseUrl: "https://github.com/RosMengHeang/ZLI/releases/tag/v0.3.0",
          canAutoInstall: false,
        },
      });
    });
    await act(async () => {
      cardButton(container, "Download")?.click();
    });
    expect(calls).toEqual(["open-release"]);
  });

  it("shows the version, status, channel, and automatic install switch in Settings", async () => {
    const status: UpdateStatus = { ...ready, state: { status: "idle" }, lastCheckedAt: "2025-01-02T03:04:05.000Z" };
    const { bridge, calls } = withUpdates(makeBridge(projection), status);
    const container = await render(bridge);
    await act(async () => {
      button(container, "Settings")?.click();
    });
    const settings = await vi.waitFor(() => {
      const found = dialog("Settings");
      if (!found) throw new Error("Settings did not open.");
      return found;
    });
    await act(async () => {
      [...(settings?.querySelectorAll<HTMLButtonElement>('[role="tab"]') ?? [])]
        .find((entry) => entry.textContent === "Updates")
        ?.click();
    });
    expect(settings?.textContent).toContain("0.1.0");
    expect(settings?.textContent).toContain("ZLI is up to date.");
    expect(settings?.textContent).toContain("Last checked");
    const channel = settings?.querySelector<HTMLButtonElement>('button[aria-label^="Update channel"]');
    expect(channel?.getAttribute("aria-disabled")).toBe("true");
    expect(channel?.getAttribute("aria-label")).toBe("Update channel: Stable");
    await act(async () => channel?.click());
    expect(document.querySelector('[role="listbox"]')).toBeNull();

    await act(async () => {
      button(settings ?? container, "Check for updates")?.click();
    });
    const toggle = settings?.querySelector<HTMLInputElement>('input[role="switch"]');
    expect(toggle?.checked).toBe(true);
    await act(async () => {
      toggle?.click();
    });
    expect(calls).toEqual(["check", "auto-install:false"]);
    expect(toggle?.checked).toBe(false);
  });

  it("shows What's new once and records it when closed", async () => {
    const { bridge, calls } = withUpdates(
      makeBridge(projection),
      { ...ready, state: { status: "idle" } },
      {
        version: "0.1.0",
        notes: "## Fixes\n\n- Faster startup",
        releaseUrl: "https://github.com/RosMengHeang/ZLI/releases/tag/v0.1.0",
      },
    );
    await render(bridge);
    // The dialog loads lazily, so wait for its module.
    for (let attempt = 0; attempt < 100 && !dialog("What's new"); attempt += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
    }
    const whatsNew = dialog("What's new");
    expect(whatsNew?.textContent).toContain("What's new in v0.1.0");
    expect(whatsNew?.querySelector("li")?.textContent).toBe("Faster startup");
    await act(async () => {
      [...(whatsNew?.querySelectorAll("button") ?? [])].find((entry) => entry.textContent === "Done")?.click();
    });
    expect(dialog("What's new")).toBeNull();
    expect(calls).toEqual(["dismiss-whats-new"]);
  });
});

describe("Welcome setup", () => {
  const fresh: RuntimeProjection = { ...projection, projects: [], worktrees: [] };
  const welcome = () => document.querySelector(".welcome-screen");

  it("opens on a fresh install, steps through the views, and stays away once skipped", async () => {
    // The dialog loads lazily, which can take a slow runner longer than waitFor allows.
    await import("./welcome/WelcomeDialog.js");
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let container: HTMLElement;
    try {
      container = await render(makeBridge({ ...fresh, providers: discovered.providers }));
      await vi.waitFor(() => expect(welcome()?.textContent).toContain("Welcome to ZLI"));
      await vi.waitFor(async () => {
        await act(async () => {
          vi.advanceTimersByTime(6_000);
        });
        expect((button(welcome() as HTMLElement, "Get started") as HTMLButtonElement | undefined)?.disabled).toBe(
          false,
        );
      });
      await act(async () => button(welcome() as HTMLElement, "Get started")?.click());
    } finally {
      vi.useRealTimers();
    }
    expect(welcome()?.textContent).toContain("Choose your agent.");
    await act(async () => button(welcome() as HTMLElement, "Continue")?.click());
    expect(welcome()?.textContent).toContain("Meet your buddies.");
    await act(async () => button(welcome() as HTMLElement, "Continue")?.click());
    expect(welcome()?.textContent).toContain("How do you want to work?");
    const chat = welcome()?.querySelector<HTMLInputElement>('input[value="chat"]');
    expect(chat?.checked).toBe(true);
    expect(welcome()?.textContent).toContain("Recommended");
    await act(async () => button(welcome() as HTMLElement, "Continue")?.click());
    expect(JSON.parse(window.localStorage.getItem("zli.settings.v1") ?? "{}").defaults?.mode).toBe("chat");
    expect(welcome()?.textContent).toContain("Pick your projects.");
    await act(async () => button(welcome() as HTMLElement, "Skip setup")?.click());
    expect(welcome()).toBeNull();
    expect(JSON.parse(window.localStorage.getItem("zli.settings.v1") ?? "{}").onboardedAt).toEqual(expect.any(String));
    container.remove();
    await render(makeBridge(fresh));
    expect(welcome()).toBeNull();
  });

  it("does not open when projects are already set up", async () => {
    await render(makeBridge(projection));
    expect(welcome()).toBeNull();
  });

  it("does not open on a fresh sandbox", async () => {
    const machine = { machineId: "ssh:box", name: "box-1", kind: "ssh", platform: "posix" };
    await render({
      ...makeBridge(fresh),
      machine: { current: () => machine, view: async () => undefined, onView: () => () => undefined },
    } as unknown as ZliBridge);
    expect(document.body.textContent).toContain("What should we work on?");
    expect(welcome()).toBeNull();
  });
});

// 30 seconds, as vitest.config.ts gives Windows: a shorter block timeout would undercut it on slow Windows runners.
describe("Merged pull request settling", { timeout: 30_000 }, () => {
  it("keeps shared checkout chats in the list while settling isolated worktree chats in activity view", async () => {
    updateAppSettings((current) => ({ ...current, sidebarView: "activity" }));
    const project2Id = ProjectId.parse("00000000-0000-4000-8000-000000000020");
    const checkoutWtId = WorktreeId.parse("00000000-0000-4000-8000-000000000021");
    const legacyCheckoutWtId = WorktreeId.parse("00000000-0000-4000-8000-000000000022");
    const isolatedWtId = WorktreeId.parse("00000000-0000-4000-8000-000000000023");
    const checkoutChatId = "00000000-0000-4000-8000-000000000901";
    const legacyChatId = "00000000-0000-4000-8000-000000000902";
    const isolatedChatId = "00000000-0000-4000-8000-000000000903";
    const current: RuntimeProjection = {
      ...discovered,
      projects: [
        { projectId, path: "C:/repo", name: "repo", agentsTrusted: true },
        { projectId: project2Id, path: "C:/api", name: "api", agentsTrusted: true },
      ],
      worktrees: [
        {
          worktreeId: checkoutWtId,
          projectId,
          path: "C:/repo",
          branch: "feat/merged",
          status: "ready",
          kind: "checkout",
        },
        {
          worktreeId: legacyCheckoutWtId,
          projectId: project2Id,
          path: "C:/api",
          branch: "feat/legacy",
          status: "ready",
        },
        {
          worktreeId: isolatedWtId,
          projectId,
          path: "C:/repo-worktrees/feat",
          branch: "feat/isolated",
          status: "ready",
          kind: "worktree",
        },
      ],
      threads: [
        {
          threadId: "00000000-0000-4000-8000-000000000911",
          worktreeId: checkoutWtId,
          provider: "claude-code",
          status: "idle",
          capabilities: {},
          sessionId: checkoutChatId,
          createdAt: "2026-01-01T09:00:00.000Z",
          updatedAt: "2026-01-01T09:00:00.000Z",
        },
        {
          threadId: "00000000-0000-4000-8000-000000000912",
          worktreeId: legacyCheckoutWtId,
          provider: "claude-code",
          status: "idle",
          capabilities: {},
          sessionId: legacyChatId,
          createdAt: "2026-01-01T09:05:00.000Z",
          updatedAt: "2026-01-01T09:05:00.000Z",
        },
        {
          threadId: "00000000-0000-4000-8000-000000000913",
          worktreeId: isolatedWtId,
          provider: "claude-code",
          status: "idle",
          capabilities: {},
          sessionId: isolatedChatId,
          createdAt: "2026-01-01T09:10:00.000Z",
          updatedAt: "2026-01-01T09:10:00.000Z",
        },
      ] as RuntimeProjection["threads"],
      messages: [
        { messageId: "m-911", threadId: "00000000-0000-4000-8000-000000000911", role: "user", text: "Checkout chat" },
        {
          messageId: "m-912",
          threadId: "00000000-0000-4000-8000-000000000912",
          role: "user",
          text: "Legacy checkout chat",
        },
        {
          messageId: "m-913",
          threadId: "00000000-0000-4000-8000-000000000913",
          role: "user",
          text: "Isolated worktree chat",
        },
      ] as RuntimeProjection["messages"],
    };
    const bridge = makeBridge(current);
    bridge.runtime.dispatch = async (request: unknown) => {
      const command = (request as { command: { type: string; worktreeId?: string } }).command;
      if (command.type === "review.pr.status") {
        return {
          commandId: CommandId.parse("00000000-0000-4000-8000-000000000099"),
          accepted: true as const,
          result: {
            branch: "feat/merged",
            pullRequest: {
              number: 42,
              url: "https://github.com/acme/repo/pull/42",
              state: "MERGED",
              isDraft: false,
            },
            uncommittedFiles: 0,
            defaults: { title: "Merged", body: "", base: "main" },
          },
        };
      }
      return { commandId: CommandId.parse("00000000-0000-4000-8000-000000000099"), accepted: true as const };
    };
    try {
      const container = await render(bridge);
      await vi.waitFor(() => {
        expect(container.querySelector(".sidebar-settled .sidebar-settled-count")?.textContent).toBe("1");
      });
      const activeTitles = [...container.querySelectorAll(".session-row.is-activity .session-title")].map(
        (node) => node.textContent,
      );
      expect(activeTitles).toContain("Checkout chat");
      expect(activeTitles).toContain("Legacy checkout chat");
      expect(activeTitles).not.toContain("Isolated worktree chat");
    } finally {
      await act(async () => resetPullRequestStoreForTests());
    }
  });

  it("keeps a merged chat settled after its worktree moves to a branch without a pull request", async () => {
    updateAppSettings((current) => ({ ...current, sidebarView: "activity" }));
    const worktreeId = WorktreeId.parse("00000000-0000-4000-8000-000000000031");
    const chatId = "00000000-0000-4000-8000-000000000931";
    const threadId = "00000000-0000-4000-8000-000000000941";
    const current: RuntimeProjection = {
      ...discovered,
      projects: [{ projectId, path: "C:/repo", name: "repo", agentsTrusted: true }],
      worktrees: [
        {
          worktreeId,
          projectId,
          path: "C:/repo-worktrees/shipped",
          branch: "feat/shipped",
          status: "ready",
          kind: "worktree",
        },
      ],
      threads: [
        {
          threadId,
          worktreeId,
          provider: "claude-code",
          status: "idle",
          capabilities: {},
          sessionId: chatId,
          createdAt: "2026-01-01T09:00:00.000Z",
          updatedAt: "2026-01-01T09:00:00.000Z",
        },
      ] as RuntimeProjection["threads"],
      messages: [{ messageId: "m-931", threadId, role: "user", text: "Shipped chat" }] as RuntimeProjection["messages"],
    };
    const commandId = CommandId.parse("00000000-0000-4000-8000-000000000099");
    const merged = {
      branch: "feat/shipped",
      pullRequest: { number: 205, url: "https://github.com/acme/repo/pull/205", state: "MERGED", isDraft: false },
      uncommittedFiles: 0,
      defaults: { title: "Shipped", body: "", base: "main" },
    };
    const bridge = makeBridge(current);
    bridge.runtime.dispatch = async (request: unknown) => {
      const command = (request as { command: { type: string } }).command;
      if (command.type === "review.pr.status") return { commandId, accepted: true as const, result: merged };
      return { commandId, accepted: true as const };
    };
    const settledCount = (container: HTMLElement) =>
      container.querySelector(".sidebar-settled .sidebar-settled-count")?.textContent;
    try {
      const container = await render(bridge);
      await vi.waitFor(() => expect(settledCount(container)).toBe("1"));

      // The agent switches the folder back to its own branch, which has no pull request on GitHub.
      const moved = { ...merged, branch: "zli/chat", pullRequest: undefined };
      await act(async () => {
        await refreshPullRequest(async () => ({ commandId, accepted: true, result: moved }) as never, worktreeId, true);
      });
      expect(settledCount(container)).toBe("1");
      const activeTitles = [...container.querySelectorAll(".session-row.is-activity .session-title")].map(
        (node) => node.textContent,
      );
      expect(activeTitles).not.toContain("Shipped chat");
    } finally {
      await act(async () => {
        resetPullRequestStoreForTests();
        resetShippedPullRequestsForTests();
      });
    }
  });
});

describe("paired phones' best-of runs", () => {
  afterEach(() => {
    delete window.zli;
  });

  /** The window's side of the phone connection, with what crossed it recorded. */
  function phoneBridge(current: RuntimeProjection, dispatched: unknown[]) {
    const base = makeBridge(current, dispatched);
    const published: PhoneRunGroup[][] = [];
    let takeRequest: ((action: PhoneRunAction) => PhoneRunAnswer | Promise<PhoneRunAnswer>) | undefined;
    let takeFollow: ((following: boolean) => void) | undefined;
    const bridge: ZliBridge = {
      ...base,
      phoneRuns: {
        publish: async (groups) => {
          published.push(groups);
        },
        onFollow: (listener) => {
          takeFollow = listener;
          return () => {
            takeFollow = undefined;
          };
        },
        onRequest: (listener) => {
          takeRequest = listener;
          return () => {
            takeRequest = undefined;
          };
        },
      },
    };
    return {
      bridge,
      published,
      ask: (action: PhoneRunAction): Promise<PhoneRunAnswer> => {
        const taken = takeRequest?.(action);
        return taken instanceof Promise ? taken : Promise.resolve(taken ?? { error: "The window is not listening." });
      },
      follow: () => takeFollow?.(true),
    };
  }

  it("starts the runs a phone asked for, without moving the window to them", async () => {
    const dispatched: unknown[] = [];
    const chatThreadId = ThreadId.parse("00000000-0000-4000-8000-000000000021");
    const current: RuntimeProjection = {
      ...discovered,
      threads: [
        {
          threadId: chatThreadId,
          sessionId: "00000000-0000-4000-8000-000000000020",
          worktreeId,
          provider: "claude-code",
          status: "idle",
          capabilities: {},
          name: "Fix login",
        } as RuntimeProjection["threads"][number],
      ],
    };
    const { bridge, published, ask, follow } = phoneBridge(current, dispatched);
    window.zli = bridge;
    await render(bridge);
    await act(async () => {
      follow();
    });
    await vi.waitFor(() => expect(published).toEqual([[]]), { timeout: 4_000 });

    const answers: PhoneRunAnswer[] = [];
    await act(async () => {
      void ask({
        action: "start",
        threadId: chatThreadId,
        prompt: "Fix the login form three ways",
        runs: [{ provider: "claude-code" }, { provider: "claude-code" }, { provider: "claude-code" }],
      }).then((answer) => answers.push(answer));
    });
    await vi.waitFor(() => expect(answers).toEqual([{}]), { timeout: 4_000 });

    expect(
      commands(dispatched)
        .filter((command) => command.type === "worktree.create")
        .map((command) => command.branch),
    ).toEqual(["main-run1", "main-run2", "main-run3"]);
    // The window stays where it was: nothing was opened or maximized for the phone.
    expect(JSON.parse(window.localStorage.getItem("zli.workbench.v1") ?? "{}").activeSessionId).toBeUndefined();
  });

  it("keeps the run a phone chose and deletes the others with their worktrees and branches", async () => {
    const dispatched: unknown[] = [];
    const runThreadIds = [1, 2, 3].map((number) => ThreadId.parse(`00000000-0000-4000-8000-00000000003${number}`));
    const runWorktreeIds = [1, 2, 3].map((number) => WorktreeId.parse(`00000000-0000-4000-8000-00000000004${number}`));
    const runSessions = [1, 2, 3].map((number) => `00000000-0000-4000-8000-00000000005${number}`);
    const current: RuntimeProjection = {
      ...discovered,
      worktrees: [
        ...discovered.worktrees,
        ...runWorktreeIds.map((worktreeId, index) => ({
          worktreeId,
          projectId,
          path: `C:/repo-run-${index + 1}`,
          branch: `main-run${index + 1}`,
          status: "ready",
        })),
      ] as RuntimeProjection["worktrees"],
      threads: runThreadIds.map((threadId, index) => ({
        threadId,
        sessionId: runSessions[index],
        worktreeId: runWorktreeIds[index],
        provider: "claude-code",
        status: "stopped",
        capabilities: {},
        createdAt: "2026-12-02T10:00:00.000Z",
        updatedAt: "2026-12-02T10:02:00.000Z",
      })) as RuntimeProjection["threads"],
      messages: runThreadIds.flatMap((threadId) => [
        { messageId: `${threadId}-u`, threadId, role: "user", text: "Fix it", createdAt: "2026-12-02T10:00:00.000Z" },
        {
          messageId: `${threadId}-a`,
          threadId,
          role: "assistant",
          text: "Done",
          createdAt: "2026-12-02T10:01:00.000Z",
        },
      ]) as RuntimeProjection["messages"],
    };
    window.localStorage.setItem(
      "zli.workbench.v1",
      JSON.stringify({
        groups: [
          {
            groupId: "phone-runs",
            sourceSessionId: "00000000-0000-4000-8000-000000000020",
            label: "main",
            prompt: "Fix the login form three ways",
            sessionIds: runSessions,
            createdAt: "2026-12-02T10:00:00.000Z",
          },
        ],
      }),
    );
    const { bridge, published, ask, follow } = phoneBridge(current, dispatched);
    window.zli = bridge;
    await render(bridge);
    await act(async () => {
      follow();
    });
    await vi.waitFor(() => expect(published.length).toBeGreaterThan(0), { timeout: 4_000 });
    expect(published[0]?.[0]).toMatchObject({ groupId: "phone-runs" });
    expect(published[0]?.[0]?.runs.map((run) => run.state)).toEqual(["done", "done", "done"]);

    const keptThread = runThreadIds[1];
    if (!keptThread) throw new Error("The test run threads are missing.");
    const answers: PhoneRunAnswer[] = [];
    await act(async () => {
      void ask({ action: "keep", groupId: "phone-runs", threadId: keptThread }).then((answer) => answers.push(answer));
    });
    await vi.waitFor(() => expect(answers).toEqual([{}]), { timeout: 4_000 });

    const sent = commands(dispatched);
    expect(
      sent
        .filter((command) => command.type === "session.delete")
        .map((command) => command.sessionId)
        .sort(),
    ).toEqual([runSessions[0], runSessions[2]].sort());
    expect(sent.filter((command) => command.type === "worktree.remove")).toEqual([
      { type: "worktree.remove", worktreeId: runWorktreeIds[0], force: true, deleteBranch: true },
      { type: "worktree.remove", worktreeId: runWorktreeIds[2], force: true, deleteBranch: true },
    ]);
    await vi.waitFor(() => expect(published.at(-1)).toEqual([]), { timeout: 4_000 });
  });
});
