// @vitest-environment jsdom

import type { SandboxConnections, SandboxPlan, SandboxStart, WorktreeId } from "@zli-v2/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { NewSandboxDialog } from "./NewSandboxDialog.js";
import { type CloudApi, isReady, type SandboxApi, signsInThere } from "./newSandbox.js";
import { SandboxStarts } from "./SandboxStarts.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const TREE = "00000000-0000-4000-8000-0000000000b1" as WorktreeId;
const none: SandboxConnections = { signIns: [], keepCopies: true, copies: [] };
const plan: SandboxPlan = {
  repo: "octo/shop",
  suggestion: {
    packages: [],
    commands: ["npm ci"],
    secrets: [{ name: "PAYMENT_KEY", inEnvFile: true }],
    reasons: [{ file: "package-lock.json", means: "Installs with npm" }],
    ownSetup: false,
  },
};
const startOf = (patch: Partial<SandboxStart> = {}) =>
  ({
    startId: "00000000-0000-4000-8000-0000000000a1",
    title: "Fix the login",
    provider: "instabox",
    agent: "codex",
    step: "create",
    state: "running",
    ...patch,
  }) as SandboxStart;

let root: Root;
beforeEach(() => {
  localStorage.clear();
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
});

function fakes(connections = none, starts: SandboxStart[] = []) {
  let tell: (starts: SandboxStart[]) => void = () => undefined;
  const sandbox = {
    connections: vi.fn(async () => connections),
    plan: vi.fn(async () => plan),
    setProvider: vi.fn(async (provider: string) => ({ ...connections, provider })),
    saveSignIn: vi.fn(async () => connections),
    removeSignIn: vi.fn(async () => none),
    saveGitHub: vi.fn(async () => connections),
    savePlan: vi.fn(async () => plan),
    list: vi.fn(async () => starts),
    onChange: (listener: typeof tell) => {
      tell = listener;
      return () => undefined;
    },
    open: vi.fn(async () => undefined),
    cancel: vi.fn(async () => undefined),
    retry: vi.fn(async () => undefined),
    dismiss: vi.fn(async () => undefined),
    text: vi.fn(async () => "Fix the login"),
  };
  const cloud = {
    status: vi.fn(async (provider: string) => ({ provider, configured: false })),
    saveKey: vi.fn(async (provider: string) => ({ provider, configured: true })),
  };
  return {
    sandbox,
    cloud,
    api: sandbox as unknown as SandboxApi,
    cloudApi: cloud as unknown as CloudApi,
    change: (next: SandboxStart[]) => act(async () => tell(next)),
  };
}
const show = (node: ReactNode) => act(async () => root.render(node));
const press = (name: string) =>
  act(async () => {
    const found = [...document.querySelectorAll<HTMLElement>("button, label")].find(
      (entry) => entry.textContent?.trim() === name || entry.getAttribute("aria-label") === name,
    );
    if (!found) throw new Error(`No "${name}" in ${document.body.textContent}`);
    found.click();
  });
const type = (label: string, value: string) =>
  act(async () => {
    const field = [...document.querySelectorAll("label")].find((entry) => entry.textContent?.includes(label));
    const input = field?.querySelector("input") ?? document.querySelector<HTMLInputElement>(`#${field?.htmlFor}`);
    if (!input) throw new Error(`No field "${label}"`);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

describe("New sandbox settings", () => {
  const open = async (made = fakes()) => {
    const onSaved = vi.fn();
    await show(
      <NewSandboxDialog
        sandbox={made.api}
        cloud={made.cloudApi}
        target={{ folder: TREE, projectName: "shop", provider: "codex", agentName: "Codex" }}
        onSaved={onSaved}
        onClose={vi.fn()}
      />,
    );
    return { ...made, onSaved };
  };

  it("names what is missing, then saves the key, the sign-in, and the setup it found", async () => {
    const { sandbox, cloud, onSaved } = await open();
    expect(document.body.textContent).toContain("Installs with npm");
    await press("Save");
    expect(document.body.textContent).toContain("Paste your InstaBox API key to go on.");
    await type("InstaBox API key", "ibk_1");
    await press("Save");
    expect(document.body.textContent).toContain("Paste a sign-in, or choose to sign in on each sandbox.");
    expect(cloud.saveKey).not.toHaveBeenCalled();
    await type("Codex sign-in", "sk-1");
    await press("Save");
    expect(cloud.saveKey).toHaveBeenCalledWith("instabox", "ibk_1");
    expect(sandbox.saveSignIn).toHaveBeenCalledWith({ agent: "codex", secret: "sk-1" });
    // The value in .env is sent only when the person ticks it.
    expect(sandbox.savePlan).toHaveBeenCalledWith({
      worktreeId: TREE,
      setup: { packages: [], commands: ["npm ci"], secrets: [] },
    });
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it("saves no sign-in when the person signs in on each sandbox", async () => {
    const { sandbox, onSaved } = await open();
    await type("InstaBox API key", "ibk_1");
    await press("I'll sign in on each sandbox myself");
    await press("Save");
    expect(sandbox.saveSignIn).not.toHaveBeenCalled();
    expect(signsInThere("codex")).toBe(true);
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it("stays open with the reason when the service refuses the key", async () => {
    const made = fakes();
    made.cloud.saveKey.mockRejectedValueOnce(new Error("InstaBox rejected the API key."));
    const { onSaved, sandbox } = await open(made);
    await type("InstaBox API key", "ibk_bad");
    await type("Codex sign-in", "sk-1");
    await press("Save");
    expect(document.body.textContent).toContain("InstaBox rejected the API key.");
    expect(sandbox.saveSignIn).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
  });
});

describe("isReady", () => {
  it("needs a working key, a sign-in for this agent, and an agreed setup", () => {
    const ready = {
      connections: { ...none, provider: "instabox" as const, signIns: [{ agent: "codex" as const, hint: "x" }] },
      status: { provider: "instabox", configured: true } as never,
      plan: { ...plan, setup: { packages: [], commands: [], secretNames: [], worked: false } },
    };
    expect(isReady(ready, "codex")).toBe(true);
    expect(isReady(ready, "claude-code")).toBe(false);
    expect(isReady({ ...ready, plan }, "codex")).toBe(false);
    expect(isReady({ ...ready, status: undefined }, "codex")).toBe(false);
  });
});

describe("Sandbox start card", () => {
  it("shows one line while it works and opens the chat when the person stayed", async () => {
    const made = fakes(none, [startOf()]);
    await show(<SandboxStarts sandbox={made.api} place="new" />);
    expect(document.body.textContent).toContain("1 of 6. Making the sandbox");
    await press("Stop");
    expect(made.sandbox.cancel).toHaveBeenCalledOnce();
    await made.change([startOf({ step: "tools", message: "Installing the agent." })]);
    expect(document.body.textContent).toContain("2 of 6. Installing the agent.");
    expect(document.body.textContent).not.toContain("Checking the agent");
    await made.change([startOf({ step: "chat", state: "done" })]);
    expect(made.sandbox.open).toHaveBeenCalledOnce();
  });

  it("only offers the chat when the person went elsewhere", async () => {
    const made = fakes(none, [startOf()]);
    await show(<SandboxStarts sandbox={made.api} place="new" />);
    await show(<SandboxStarts sandbox={made.api} place="another chat" />);
    await made.change([startOf({ step: "chat", state: "done" })]);
    expect(made.sandbox.open).not.toHaveBeenCalled();
    await press("Open the chat");
    expect(made.sandbox.open).toHaveBeenCalledOnce();
  });

  it("says why it stopped and offers to go on without the setup", async () => {
    const failed = startOf({ step: "setup", state: "failed", message: "Command 1 failed: npm ci", canSkip: true });
    const made = fakes(none, [failed]);
    await show(<SandboxStarts sandbox={made.api} place="new" />);
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Command 1 failed: npm ci");
    await press("Start without setup");
    expect(made.sandbox.retry).toHaveBeenCalledWith(failed.startId, { skipSetup: true });
  });
});
