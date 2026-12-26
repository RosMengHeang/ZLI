// @vitest-environment jsdom

import type { SandboxSetup, SandboxSetupRun, SandboxStatus } from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentInstallContext } from "../../agent/InstallAgent.js";
import type { MachineBridge, ZliBridge } from "../../runtime/bridge.js";
import { RuntimeProvider } from "../../runtime/RuntimeProvider.js";
import { SandboxSetupHost } from "./SandboxSetupDialog.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const ID = "3f0e7a52-6b1c-4a59-9a0d-0c8f0f7d1a11";
const PROJECT = { projectId: "p1", name: "hello", path: "/home/me/projects/hello" };
const agent = (status: string) => ({
  provider: "codex",
  displayName: "Codex",
  status: "found",
  path: "/usr/bin/codex",
  login: { status, method: "subscription" },
});
const saved: SandboxSetup = {
  repo: "octocat/hello",
  packages: ["jq"],
  commands: ["npm ci"],
  secretNames: ["KEY"],
  hasGitHubToken: true,
};

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

async function open(
  options: {
    provider?: string;
    setups?: SandboxSetup[];
    status?: Partial<SandboxStatus>;
    projects?: unknown[];
    agents?: unknown[];
    save?: (input: unknown) => Promise<SandboxSetup>;
    install?: () => Promise<string | undefined>;
  } = {},
) {
  let status = { machineId: ID, wanted: true, ...options.status } as SandboxStatus;
  let tell: (status: SandboxStatus) => void = () => undefined;
  const change = (patch: Partial<SandboxStatus>) => {
    status = { ...status, ...patch };
    act(() => tell(status));
  };
  const setup = {
    list: vi.fn(async () => options.setups ?? []),
    save: vi.fn(options.save ?? (async () => saved)),
    remove: vi.fn(async () => undefined),
    status: async () => status,
    onChange: (listener: typeof tell) => {
      tell = listener;
      return () => undefined;
    },
    want: vi.fn(async (_id: string, wanted: boolean) => change({ wanted })),
    apply: vi.fn(async () => status),
  };
  const machine = {
    current: () => ({ machineId: ID, kind: "ssh", label: "build-box", platform: "linux" }),
    view: async () => ({
      machines: [{ machineId: ID, kind: "ssh", cloud: { provider: options.provider ?? "instabox", remoteId: "b1" } }],
    }),
    onView: () => () => undefined,
    setup,
  } as unknown as MachineBridge;
  const bridge = {
    runtime: {
      getProjection: async () => ({ providers: options.agents ?? [], projects: options.projects ?? [] }),
      onProjection: () => () => undefined,
    },
    machine,
  } as unknown as ZliBridge;
  const onStartChat = vi.fn();
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <RuntimeProvider bridge={bridge}>
        <AgentInstallContext.Provider value={options.install ?? (async () => undefined)}>
          <SandboxSetupHost machine={machine} onStartChat={onStartChat} />
        </AgentInstallContext.Provider>
      </RuntimeProvider>,
    );
  });
  return { setup, change, onStartChat };
}

const text = () => document.body.textContent ?? "";
const button = (name: string) => {
  const found = [...document.querySelectorAll("button")].find((item) =>
    [item.textContent?.trim(), item.getAttribute("aria-label")].includes(name),
  );
  if (!found) throw new Error(`No button ${name} in ${text()}`);
  return found;
};
const click = (name: string) => act(async () => button(name).click());
function field(label: string): HTMLInputElement {
  const found = [...document.querySelectorAll<HTMLInputElement>("input, textarea")].find(
    (item) =>
      item.getAttribute("aria-label") === label ||
      item.closest("label")?.querySelector(".field-label")?.textContent === label,
  );
  if (!found) throw new Error(`No field ${label}`);
  return found;
}
const type = (label: string, value: string) =>
  act(async () => {
    const input = field(label);
    const kind = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
    Object.getOwnPropertyDescriptor(kind.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

const run = (patch: Partial<SandboxSetupRun>): SandboxSetupRun => ({
  repo: "octocat/hello",
  steps: ["github", "project", "commands"],
  step: "project",
  state: "running",
  ...patch,
});

describe("SandboxSetupHost", () => {
  it("shows nothing until setup is asked for, and says it was closed", async () => {
    const { setup, change } = await open({ status: { wanted: false } });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    change({ wanted: true });
    expect(document.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe("Set up build-box");
    await click("Close");
    expect(setup.want).toHaveBeenCalledWith(ID, false);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("saves and runs a setup, then shows its steps", async () => {
    const { setup, change } = await open();
    await click("Set up project");
    expect(text()).toContain("Write the repository as owner/name");
    expect(setup.save).not.toHaveBeenCalled();
    await type("GitHub repository", "https://github.com/octocat/hello");
    await type("GitHub token", "github_pat_x");
    await click("Set up project");
    expect(setup.save).toHaveBeenCalledWith({
      repo: "octocat/hello",
      packages: [],
      commands: [],
      secrets: [],
      githubToken: "github_pat_x",
    });
    expect(setup.apply).toHaveBeenCalledWith(ID, "octocat/hello", {});
    change({ run: run({}) });
    expect(document.querySelector('[aria-current="step"]')?.textContent).toContain("Get the project");
    expect(text()).toContain("Setup keeps going");
  });

  it("shows a refused token beside the form and keeps what was typed", async () => {
    await open({
      save: async () => {
        throw new Error("This token cannot see octocat/hello.");
      },
    });
    await type("GitHub repository", "octocat/hello");
    await click("Set up project");
    expect(text()).toContain("This token cannot see octocat/hello.");
    expect(field("GitHub repository").value).toBe("octocat/hello");
    expect(button("Set up project").disabled).toBe(false);
  });

  it("brings back a saved setup without showing its secrets, and offers Try again after a failure", async () => {
    await open({
      setups: [saved],
      status: { repo: "octocat/hello", run: run({ state: "failed", step: "commands", message: "npm ci: exit 1" }) },
    });
    expect(text()).toContain("Run your commands did not work");
    expect(text()).toContain("npm ci: exit 1");
    expect(field("GitHub repository").value).toBe("octocat/hello");
    expect(field("GitHub token").placeholder).toBe("Saved");
    expect(field("Value of KEY").value).toBe("");
    expect(button("Try again").type).toBe("submit");
  });

  it("is ready only with a project and a signed-in agent, and starts a chat there", async () => {
    const waiting = await open({ projects: [PROJECT], agents: [agent("signed-out")], status: { repo: saved.repo } });
    expect(button("Start a chat").disabled).toBe(true);
    expect(text()).toContain("sign in to one agent");
    expect(waiting.onStartChat).not.toHaveBeenCalled();
    act(() => root?.unmount());
    document.body.replaceChildren();

    const { onStartChat } = await open({
      projects: [PROJECT],
      agents: [agent("signed-in")],
      status: { repo: saved.repo },
    });
    expect(text()).toContain("Ready. Codex can work here.");
    await click("Start a chat");
    expect(onStartChat).toHaveBeenCalledWith("octocat/hello");
  });

  it("steps aside while an agent signs in, with a way back", async () => {
    await open({ projects: [PROJECT], agents: [agent("signed-out")] });
    await click("Sign in");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await click("Continue setup");
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it("does not offer a website limit where the service has none, and says why", async () => {
    await open({ provider: "freestyle" });
    await click("Packages, commands, secrets, and websites");
    expect(button("Only these").getAttribute("aria-disabled")).toBe("true");
    expect(text()).toContain("This service cannot limit websites.");
  });

  it("runs a limited setup without its limit only once the person agrees, and keeps the limit saved", async () => {
    const limited = { ...saved, websites: ["docs.example.com"] };
    const { setup } = await open({
      provider: "freestyle",
      setups: [limited],
      status: { repo: saved.repo },
      save: async () => limited,
    });
    expect(text()).toContain("this service cannot");
    await click("Set up project");
    expect(text()).toContain("Agree to run without the limit");
    expect(setup.save).not.toHaveBeenCalled();
    await act(async () => document.querySelector<HTMLInputElement>('input[type="checkbox"]')?.click());
    await click("Set up project");
    expect(setup.save).toHaveBeenCalledWith(expect.objectContaining({ websites: ["docs.example.com"] }));
    expect(setup.apply).toHaveBeenCalledWith(ID, "octocat/hello", { anyWebsite: true });
  });

  it("says when the service will not keep the machine awake", async () => {
    await open({ status: { awake: { held: false, problem: "Your plan ends runs after 1 hour." } } });
    expect(text()).toContain("could not keep this machine awake: Your plan ends runs after 1 hour.");
  });
});
