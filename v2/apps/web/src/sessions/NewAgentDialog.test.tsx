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
  await act(async () => {
    for (const root of roots.splice(0)) root.unmount();
  });
  document.body.replaceChildren();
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
  const projection = projectionFor(git);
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
        initialWorktreeId={undefined}
        {...(dispatch ? { dispatch } : {})}
        onClose={() => undefined}
        onSubmit={onSubmit}
      />,
    );
  });
  const placements = [...document.querySelectorAll<HTMLInputElement>('input[name="agent-placement"]')];
  return { onSubmit, placements };
}

describe("NewAgentDialog workspace", () => {
  it("offers only the current checkout for a folder without Git", async () => {
    const { onSubmit, placements } = await render(false);

    expect(placements.map((input) => input.value)).toEqual(["checkout"]);
    expect(placements[0]?.checked).toBe(true);
    expect(document.body.textContent).toContain("This folder is not a Git repository");

    await act(async () => {
      document.querySelector("form")?.requestSubmit();
    });
    expect(onSubmit.mock.calls[0]?.[0].placement).toEqual({ kind: "checkout" });
  });

  it("starts in a new worktree for a Git repository", async () => {
    const { placements } = await render(undefined);

    expect(placements.map((input) => input.value)).toEqual(["new", "checkout"]);
    expect(placements.find((input) => input.checked)?.value).toBe("new");
  });
});

describe("NewAgentDialog permissions", () => {
  it("starts Grok Build in Read only when the default is Edit files, and says why", async () => {
    const projection: RuntimeProjection = {
      ...projectionFor(false),
      providers: [
        { provider: "cursor-agent", displayName: "Grok Build", status: "found", path: "Bundled SDK", bundled: true },
      ],
    };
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
          initialWorktreeId={undefined}
          onClose={() => undefined}
          onSubmit={onSubmit}
        />,
      );
    });
    expect(document.body.textContent).toContain("because Grok Build can't ask before it runs commands");
    await act(async () => {
      document.querySelector("form")?.requestSubmit();
    });
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ mode: "chat", permissionMode: "read-only" });
  });
});

describe("NewAgentDialog with a worktree made a moment ago", () => {
  const worktreeId = "00000000-0000-4000-8000-000000000020";

  async function openBeforeItArrives() {
    const before = projectionFor(true);
    const after = {
      ...before,
      worktrees: [
        { worktreeId, projectId, path: "D:/worktrees/design", branch: "design", status: "ready", kind: "worktree" },
      ],
    } as unknown as RuntimeProjection;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    const show = (projection: RuntimeProjection) =>
      act(async () => {
        root.render(
          <NewAgentDialog
            projection={projection}
            initialProject={projection.projects[0]}
            initialWorktreeId={worktreeId}
            onClose={() => undefined}
            onSubmit={async () => undefined}
          />,
        );
      });
    await show(before);
    return { arrive: () => show(after) };
  }

  const placement = (value: string) =>
    document.querySelector<HTMLInputElement>(`input[name="agent-placement"][value="${value}"]`);

  it("moves to the worktree when it arrives after the dialog opened", async () => {
    const { arrive } = await openBeforeItArrives();
    expect(placement("new")?.checked).toBe(true);

    await arrive();
    expect(placement("existing")?.checked).toBe(true);
  });

  it("keeps the place the person picked while it was on its way", async () => {
    const { arrive } = await openBeforeItArrives();
    await act(async () => placement("checkout")?.click());

    await arrive();
    expect(placement("checkout")?.checked).toBe(true);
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
    const { placements } = await render(undefined, dispatch);

    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]?.[0]).toMatchObject({ command: { type: "project.branch", projectId } });
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Start from"]')?.placeholder).toBe(
      "feature/login",
    );

    await act(async () => {
      placements.find((input) => input.value === "checkout")?.click();
    });
    expect(document.querySelector(".workspace-path .folder-branch")?.textContent).toBe("feature/login");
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
    const { placements } = await render(undefined, answers({ git: true, detachedAt: "abc1234" }));
    expect(status()?.textContent).toBe("Detachedabc1234");

    await act(async () => {
      placements.find((input) => input.value === "checkout")?.click();
    });
    expect(document.querySelector(".workspace-path .folder-branch")?.textContent).toBe("Detachedabc1234");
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
  const submitButton = () =>
    [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.type === "submit");

  it("sends a trimmed name and leaves it out when empty", async () => {
    const { onSubmit } = await render(false);
    await typeName("  Bob ");
    await act(async () => {
      document.querySelector("form")?.requestSubmit();
    });
    expect(onSubmit.mock.calls[0]?.[0].name).toBe("Bob");
  });

  it("blocks a name with a slash and says why", async () => {
    const { onSubmit } = await render(false);
    const input = await typeName("team/bob");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(document.querySelector('[role="alert"]')?.textContent).toMatch(/^Use letters, digits/u);
    expect(submitButton()?.disabled).toBe(true);
    await act(async () => {
      document.querySelector("form")?.requestSubmit();
    });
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
    const checked = () =>
      [...document.querySelectorAll<HTMLInputElement>('input[name="agent-placement"]')].find((input) => input.checked)
        ?.value;
    expect(checked()).toBe("existing");
    const projectButton = document.querySelector<HTMLButtonElement>('button[aria-label^="Project"]');
    await act(async () => projectButton?.click());
    const api = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((option) =>
      option.textContent?.includes("api"),
    );
    await act(async () => api?.click());
    expect(checked()).toBe("new");
    await act(async () => {
      document.querySelector("form")?.requestSubmit();
    });
    const request = onSubmit.mock.calls[0]?.[0];
    expect(request?.project.name).toBe("api");
    expect(request?.placement.kind).toBe("new");
  });
});

describe("NewAgentDialog with agents and logins switched off", () => {
  const accounts: Account[] = [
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

  afterEach(() => {
    updateAppSettings(() => structuredClone(DEFAULT_SETTINGS));
  });

  async function open() {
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
  const agents = () =>
    [...document.querySelectorAll<HTMLInputElement>('input[name="agent-provider"]')].map((input) => input.value);
  const accountButton = () => document.querySelector<HTMLButtonElement>('button[aria-label^="Account:"]');

  it("leaves an agent switched off out of the choices, and brings it back when it is on again", async () => {
    updateAppSettings((current) => ({ ...current, agentsOff: ["droid"] }));
    await open();
    expect(agents()).toEqual(["codex"]);
    await act(async () => {
      updateAppSettings((current) => ({ ...current, agentsOff: [] }));
    });
    expect(agents()).toEqual(["codex", "droid"]);
  });

  it("counts an agent with every login off as off", async () => {
    updateAppSettings((current) => ({ ...current, accountsOff: ["codex:usual", "codex:work", "codex:home"] }));
    await open();
    expect(agents()).toEqual(["droid"]);
  });

  it("does not offer a login switched off, and starts on the next one on when the default is off", async () => {
    updateAppSettings((current) => ({ ...current, accountsOff: ["codex:work"] }));
    const { onSubmit } = await open();
    await act(async () => {
      document.querySelector<HTMLInputElement>('input[name="agent-provider"][value="codex"]')?.click();
    });
    expect(accountButton()?.getAttribute("aria-label")).toBe("Account: Usual login");
    await act(async () => accountButton()?.click());
    expect([...document.querySelectorAll('[role="option"]')].map((option) => option.textContent)).toEqual([
      "Usual login",
      "Home",
    ]);
    await act(async () => accountButton()?.click());
    await act(async () => {
      document.querySelector("form")?.requestSubmit();
    });
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ provider: "codex", accountId: "usual" });
  });

  it("starts on the first saved login still on when the usual login is off too", async () => {
    updateAppSettings((current) => ({ ...current, accountsOff: ["codex:work", "codex:usual"] }));
    const { onSubmit } = await open();
    await act(async () => {
      document.querySelector<HTMLInputElement>('input[name="agent-provider"][value="codex"]')?.click();
    });
    // One login left needs no picker.
    expect(accountButton()).toBeNull();
    await act(async () => {
      document.querySelector("form")?.requestSubmit();
    });
    expect(onSubmit.mock.calls[0]?.[0]).toMatchObject({ provider: "codex", accountId: "home" });
  });
});
