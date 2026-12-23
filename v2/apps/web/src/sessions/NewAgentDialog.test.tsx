// @vitest-environment jsdom

import { type Account, EnvironmentId, ProjectId, type RpcResponse, type RuntimeProjection } from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_SETTINGS, updateAppSettings } from "../settings/appSettings.js";
import { NewAgentDialog, type NewAgentRequest } from "./NewAgentDialog.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const projectId = ProjectId.parse("00000000-0000-4000-8000-000000000010");
const roots: Root[] = [];

afterEach(async () => {
  // The dialog keeps an unsent message for its next opening, so an emptied box is what clears it between tests.
  if (!document.querySelector("textarea")) await render(false);
  await typeMessage("");
  await act(async () => {
    for (const root of roots.splice(0)) root.unmount();
  });
  document.body.replaceChildren();
  updateAppSettings(() => structuredClone(DEFAULT_SETTINGS));
  window.localStorage.clear();
});

function projectionFor(git: boolean | undefined): RuntimeProjection {
  return {
    environment: {
      environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000001"),
      label: "Local",
      protocolVersion: 1,
      capabilities: {},
    },
    projects: [{ projectId, path: "D:/taxzy_cli_web", name: "taxzy_cli_web", ...(git === undefined ? {} : { git }) }],
    worktrees: [],
    threads: [],
    terminals: [],
    browserTabs: [],
    attention: [],
    lastSequence: 1,
    providers: [{ provider: "droid", displayName: "Droid", status: "found", path: "droid" }],
  } as RuntimeProjection;
}

async function render(git: boolean | undefined, dispatch?: (request: unknown) => Promise<RpcResponse | undefined>) {
  return mount(projectionFor(git), dispatch);
}

async function mount(projection: RuntimeProjection, dispatch?: (request: unknown) => Promise<RpcResponse | undefined>) {
  const onSubmit = vi.fn(async (_request: NewAgentRequest) => undefined);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  const show = (shown: RuntimeProjection) =>
    act(async () => {
      root.render(
        <NewAgentDialog
          projection={shown}
          initialProject={shown.projects[0]}
          initialWorktreeId={undefined}
          {...(dispatch ? { dispatch } : {})}
          onClose={() => undefined}
          onSubmit={onSubmit}
        />,
      );
    });
  await show(projection);
  return { onSubmit, show, close: () => act(async () => root.unmount()) };
}

const picker = (label: string) => {
  const trigger = document.querySelector<HTMLButtonElement>(
    `button[aria-haspopup="listbox"][aria-label^="${label}: "]`,
  );
  if (!trigger) throw new Error(`The ${label} picker is missing.`);
  return trigger;
};
const openRows = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
const offered = async (label: string) => {
  await act(async () => picker(label).click());
  const labels = openRows().map((option) => option.dataset.label);
  await act(async () => picker(label).click());
  return labels;
};
const choose = async (label: string, option: string) => {
  await act(async () => picker(label).click());
  const row = openRows().find((entry) => entry.dataset.label === option);
  if (!row) throw new Error(`${label} has no ${option} option.`);
  await act(async () => row.click());
};
const openOptions = () =>
  act(async () => {
    document.querySelector<HTMLButtonElement>('.new-agent-options-toggle[aria-expanded="false"]')?.click();
  });
const messageBox = () => {
  const box = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="First message"]');
  if (!box) throw new Error("no message box");
  return box;
};
const typeMessage = async (value: string) => {
  const box = messageBox();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(box, value);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const submitButton = () =>
  [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.type === "submit");
const submit = () =>
  act(async () => {
    document.querySelector("form")?.requestSubmit();
  });

describe("NewAgentDialog workspace", () => {
  it("offers only the current checkout for a folder without Git", async () => {
    const { onSubmit } = await render(false);

    expect(await offered("Workspace")).toEqual(["Current checkout"]);
    expect(picker("Workspace").getAttribute("aria-label")).toBe("Workspace: Current checkout");
    expect(document.body.textContent).toContain("This folder is not a Git repository");

    await submit();
    expect(onSubmit.mock.calls[0]?.[0].placement).toEqual({ kind: "checkout" });
  });

  it("starts in a new worktree for a Git repository", async () => {
    const { onSubmit } = await render(undefined);

    expect(await offered("Workspace")).toEqual(["New worktree", "Current checkout"]);
    expect(picker("Workspace").getAttribute("aria-label")).toBe("Workspace: New worktree");

    await submit();
    expect(onSubmit.mock.calls[0]?.[0].placement.kind).toBe("new");
  });
});

describe("NewAgentDialog branch", () => {
  it("reads the branch of a folder that has no checkout yet and shows it", async () => {
    const dispatch = vi.fn(
      async (request: unknown) =>
        ({
          commandId: (request as { commandId: string }).commandId,
          accepted: true,
          result: { git: true, branch: "feature/login" },
        }) as RpcResponse,
    );
    await render(undefined, dispatch);
    await openOptions();

    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]?.[0]).toMatchObject({ command: { type: "project.branch", projectId } });
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Start from"]')?.placeholder).toBe(
      "feature/login",
    );

    await choose("Workspace", "Current checkout");
    expect(document.querySelector(".composer-below .folder-branch")?.textContent).toBe("feature/login");
  });

  const answers = (...results: (Record<string, unknown> | undefined)[]) => {
    const queue = [...results];
    return vi.fn(async (request: unknown) => {
      const result = queue.shift();
      return result
        ? ({ commandId: (request as { commandId: string }).commandId, accepted: true, result } as RpcResponse)
        : undefined;
    });
  };
  const status = () => document.querySelector(".workspace-hint .folder-branch");

  it("says the branch is being read until git answers", async () => {
    let answer: (value: RpcResponse | undefined) => void = () => undefined;
    const dispatch = vi.fn(() => new Promise<RpcResponse | undefined>((resolve) => (answer = resolve)));
    await render(undefined, dispatch);
    await openOptions();
    expect(status()?.textContent).toBe("Reading branch…");

    await act(async () => {
      answer({
        commandId: (dispatch.mock.calls[0] as unknown as [{ commandId: string }])[0].commandId,
        accepted: true,
        result: { git: true, branch: "main" },
      } as RpcResponse);
    });
    expect(status()).toBeNull();
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Start from"]')?.placeholder).toBe("main");
  });

  it("says when the branch could not be read and reads it again on Retry", async () => {
    const dispatch = answers(undefined, { git: true, branch: "main" });
    await render(undefined, dispatch);
    await openOptions();
    expect(status()?.textContent).toContain("Couldn't read the branch");
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Start from"]')?.placeholder).toBe("HEAD");

    await act(async () => {
      document.querySelector<HTMLButtonElement>(".folder-branch-retry")?.click();
    });
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(status()).toBeNull();
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Start from"]')?.placeholder).toBe("main");
  });

  it("names a detached HEAD by its commit instead of showing nothing", async () => {
    await render(undefined, answers({ git: true, detachedAt: "abc1234" }));
    await openOptions();
    expect(status()?.textContent).toBe("Detachedabc1234");

    await choose("Workspace", "Current checkout");
    expect(document.querySelector(".composer-below .folder-branch")?.textContent).toBe("Detachedabc1234");
  });
});

describe("NewAgentDialog name", () => {
  const typeName = async (value: string) => {
    const input = document.querySelector<HTMLInputElement>('input[aria-label="Name"]');
    if (!input) throw new Error("no name input");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return input;
  };

  it("sends a trimmed name and leaves it out when empty", async () => {
    const { onSubmit } = await render(false);
    await openOptions();
    await typeName("  Bob ");
    await submit();
    expect(onSubmit.mock.calls[0]?.[0].name).toBe("Bob");
  });

  it("blocks a name with a slash and says why", async () => {
    const { onSubmit } = await render(false);
    await openOptions();
    const input = await typeName("team/bob");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(document.querySelector('[role="alert"]')?.textContent).toMatch(/^Use letters, digits/u);
    expect(submitButton()?.disabled).toBe(true);
    await submit();
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe("NewAgentDialog project switch", () => {
  it("does not start in a worktree from the project it switched away from", async () => {
    const otherId = ProjectId.parse("00000000-0000-4000-8000-000000000011");
    const worktreeId = "00000000-0000-4000-8000-000000000012";
    const base = projectionFor(undefined);
    const projection = {
      ...base,
      projects: [...base.projects, { projectId: otherId, path: "D:/api", name: "api" }],
      worktrees: [{ worktreeId, projectId, path: "D:/taxzy_cli_web-worktrees/a", branch: "a", status: "ready" }],
    } as RuntimeProjection;
    const onSubmit = vi.fn(async (_request: NewAgentRequest) => undefined);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <NewAgentDialog
          projection={projection}
          initialProject={projection.projects[0]}
          initialWorktreeId={worktreeId}
          onClose={() => undefined}
          onSubmit={onSubmit}
        />,
      );
    });
    expect(picker("Workspace").getAttribute("aria-label")).toBe("Workspace: a");
    await choose("Project", "api");
    expect(picker("Workspace").getAttribute("aria-label")).toBe("Workspace: New worktree");
    await submit();
    const request = onSubmit.mock.calls[0]?.[0];
    expect(request?.project.name).toBe("api");
    expect(request?.placement.kind).toBe("new");
  });
});

describe("NewAgentDialog with agents and logins switched off", () => {
  const savedAccounts: Account[] = [
    { id: "work", provider: "codex", label: "Work", kind: "sign-in", status: "signed-in", default: true },
    { id: "home", provider: "codex", label: "Home", kind: "api-key", keyHint: "…1234" },
  ];
  const projection = (): RuntimeProjection => ({
    ...projectionFor(true),
    providers: [
      { provider: "codex", displayName: "Codex", status: "found", path: "codex" },
      { provider: "droid", displayName: "Droid", status: "found", path: "droid" },
    ],
  });

  async function open(accounts = savedAccounts) {
    const onSubmit = vi.fn(async (_request: NewAgentRequest) => undefined);
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const shown = projection();
    await act(async () => {
      root.render(
        <NewAgentDialog
          projection={shown}
          initialProject={shown.projects[0]}
          initialWorktreeId={undefined}
          accounts={accounts}
          onClose={() => undefined}
          onSubmit={onSubmit}
        />,
      );
    });
    return { onSubmit };
  }
  const accountButton = () => document.querySelector<HTMLButtonElement>('button[aria-label^="Account:"]');

  it("leaves an agent switched off out of the choices, and brings it back when it is on again", async () => {
    updateAppSettings((current) => ({ ...current, agentsOff: ["droid"] }));
    await open();
    expect(await offered("Agent")).toEqual(["Codex"]);
    await act(async () => {
      updateAppSettings((current) => ({ ...current, agentsOff: [] }));
    });
    expect(await offered("Agent")).toEqual(["Codex", "Droid"]);
  });

  it("counts an agent with every login off as off", async () => {
    updateAppSettings((current) => ({ ...current, accountsOff: ["codex:usual", "codex:work", "codex:home"] }));
    await open();
    expect(await offered("Agent")).toEqual(["Droid"]);
  });

  it("does not offer a login switched off, and starts on the next one on when the default is off", async () => {
    updateAppSettings((current) => ({ ...current, accountsOff: ["codex:work"] }));
    const { onSubmit } = await open();
    await choose("Agent", "Codex");
    await openOptions();
    expect(accountButton()?.getAttribute("aria-label")).toBe("Account: Usual login");
    await act(async () => accountButton()?.click());
    expect([...document.querySelectorAll('[role="option"]')].map((option) => option.textContent)).toEqual([
      "Usual login",
      "Home",
    ]);
    await act(async () => accountButton()?.click());
    await submit();
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ provider: "codex", accountId: "usual" });
  });

  it("drops the login picked for one agent when that agent goes away and another takes its place", async () => {
    const { onSubmit } = await open([
      ...savedAccounts,
      { id: "team", provider: "droid", label: "Team", kind: "api-key", keyHint: "…5678", default: true },
    ]);
    await openOptions();
    await choose("Account", "Usual login");
    await act(async () => {
      updateAppSettings((current) => ({ ...current, agentsOff: ["codex"] }));
    });
    expect(picker("Agent").getAttribute("aria-label")).toBe("Agent: Droid");
    await submit();
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ provider: "droid", accountId: "team" });
  });

  it("starts on the first saved login still on when the usual login is off too", async () => {
    updateAppSettings((current) => ({ ...current, accountsOff: ["codex:work", "codex:usual"] }));
    const { onSubmit } = await open();
    await choose("Agent", "Codex");
    await openOptions();
    // One login left needs no picker.
    expect(accountButton()).toBeNull();
    await submit();
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ provider: "codex", accountId: "home" });
  });
});

describe("NewAgentDialog view", () => {
  it("opens on Chat even when the last launch was a terminal", async () => {
    window.localStorage.setItem(
      "zli.lastLaunch.v1",
      JSON.stringify({ provider: "droid", mode: "terminal", permissionMode: "full-access" }),
    );
    const { onSubmit } = await render(false);
    expect(submitButton()?.textContent).toBe("Start chat");
    await submit();
    // The rest of the last launch still counts.
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ mode: "chat", permissionMode: "full-access" });
  });

  it("opens on Terminal when Settings says so", async () => {
    updateAppSettings((current) => ({ ...current, defaults: { mode: "terminal" } }));
    const { onSubmit } = await render(false);
    expect(submitButton()?.textContent).toBe("Start agent");
    await submit();
    expect(onSubmit.mock.calls[0]?.[0].mode).toBe("terminal");
  });
});

describe("NewAgentDialog message", () => {
  const pressEnter = async (init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init });
    await act(async () => {
      messageBox().dispatchEvent(event);
    });
    return event;
  };

  it("sends the typed message with Enter", async () => {
    const { onSubmit } = await render(false);
    await typeMessage("Fix the login form\n");
    await pressEnter();
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit.mock.calls[0]?.[0].prompt).toBe("Fix the login form");
  });

  it("does not start on Enter in an empty box, or on Shift+Enter", async () => {
    const { onSubmit } = await render(false);
    // Start itself is ready, so only the empty box holds Enter back.
    expect(submitButton()?.disabled).toBe(false);
    await pressEnter();
    await typeMessage("  ");
    await pressEnter();
    await typeMessage("Fix the login form");
    // Left to the browser, which adds the new line.
    expect((await pressEnter({ shiftKey: true })).defaultPrevented).toBe(false);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("keeps an unsent message for the next opening, until it is sent", async () => {
    const first = await render(false);
    await typeMessage("Fix the login form");
    await first.close();

    const second = await render(false);
    expect(messageBox().value).toBe("Fix the login form");
    await submit();
    expect(second.onSubmit.mock.calls[0]?.[0].prompt).toBe("Fix the login form");
    await second.close();

    await render(false);
    expect(messageBox().value).toBe("");
  });
});

describe("NewAgentDialog agent list", () => {
  it("picks an installed agent when the list arrives after the dialog opened", async () => {
    const { providers: _providers, ...waiting } = projectionFor(false);
    const { onSubmit, show } = await mount(waiting);
    expect(document.body.textContent).toContain("Looking for installed agents");
    expect(submitButton()?.disabled).toBe(true);

    await show({
      ...waiting,
      providers: [
        { provider: "codex", displayName: "Codex", status: "missing", reason: "Codex CLI was not found." },
        { provider: "droid", displayName: "Droid", status: "found", path: "droid" },
      ],
    });
    expect(picker("Agent").getAttribute("aria-label")).toBe("Agent: Droid");
    expect(submitButton()?.disabled).toBe(false);
    await submit();
    expect(onSubmit.mock.calls[0]?.[0].provider).toBe("droid");
  });
});
