// @vitest-environment jsdom

import type { Account, ListedProviderKind, PlanLimitReading, ProviderDiscovery } from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetAccountsStore } from "../accounts/accounts.js";
import { resetPlanLimitsStore } from "../limits/limits.js";
import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import { AccountsSection } from "./AccountsSection.js";
import { DEFAULT_SETTINGS, readAppSettings, updateAppSettings } from "./appSettings.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  resetAccountsStore();
  resetPlanLimitsStore();
  updateAppSettings(() => structuredClone(DEFAULT_SETTINGS));
});

const at = "2026-11-12T10:00:00.000Z";
const found = (provider: ProviderDiscovery["provider"], displayName: string, extra: object = {}) =>
  ({ provider, displayName, status: "found", path: `/bin/${provider}`, ...extra }) as ProviderDiscovery;

const PROVIDERS: ProviderDiscovery[] = [
  found("codex", "Codex", {
    login: { status: "signed-in", method: "subscription", email: "kim@example.com", plan: "plus" },
  }),
  found("claude-code", "Claude Code", { login: { status: "signed-out" } }),
  found("cursor-agent", "Cursor", {
    login: { status: "signed-in", method: "subscription", email: "kim@example.com" },
    problem: { kind: "no-plan", message: "Upgrade required to use this model", at },
  }),
  found("droid", "Droid", { login: { status: "signed-in", method: "api-key" } }),
  found("opencode", "OpenCode"),
  { provider: "gemini", displayName: "Gemini", status: "missing", reason: "Gemini CLI was not found." },
  { provider: "goose", displayName: "Goose", status: "missing", reason: "Goose CLI was not found." },
];

type Command = { type: string; clearProblem?: string };

async function render(
  answer: (command: Command) => unknown,
  props: {
    selected?: ListedProviderKind;
    onSelect?(provider: ListedProviderKind): void;
    onSignIn?(account: Account): Promise<string | undefined>;
  } = {},
  accounts: Account[] = [],
) {
  const commands: Command[] = [];
  const dispatch = vi.fn(async (request: { commandId: string; command: Command }) => {
    commands.push(request.command);
    if (request.command.type === "accounts.list") {
      return { commandId: request.commandId, accepted: true, result: { accounts } };
    }
    const result = await answer(request.command);
    return result instanceof Error
      ? { commandId: request.commandId, accepted: false, error: { code: "internal", message: result.message } }
      : { commandId: request.commandId, accepted: true, result };
  });
  const bridge = {
    runtime: { getProjection: async () => undefined, onProjection: () => () => undefined, dispatch },
  } as unknown as ZliBridge;
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <RuntimeProvider bridge={bridge}>
        <AccountsSection projection={undefined} {...props} />
      </RuntimeProvider>,
    );
  });
  return { container, commands };
}

/** The agent tabs on the left, by name and short status. */
function agentTabs(container: HTMLElement): { name: string; status: string; selected: boolean }[] {
  return [...container.querySelectorAll<HTMLElement>('[role="tablist"][aria-label="Agents"] [role="tab"]')].map(
    (tab) => ({
      name: tab.querySelector(".providers-tab-name")?.textContent ?? "",
      status: tab.querySelector(".providers-tab-status")?.textContent ?? "",
      selected: tab.getAttribute("aria-selected") === "true",
    }),
  );
}

function agentTab(container: HTMLElement, name: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
    (tab) => tab.querySelector(".providers-tab-name")?.textContent === name,
  );
}

/** The detail on the right, after picking the agent in the list. Only one agent's detail shows at a time. */
async function detailOf(container: HTMLElement, name: string): Promise<HTMLElement | null> {
  await act(async () => agentTab(container, name)?.click());
  return container.querySelector<HTMLElement>('[role="tabpanel"].providers-detail');
}

describe("AccountsSection", () => {
  it("starts and cancels browser sign-in on the bundled Grok Build row", async () => {
    const providers = [found("cursor-agent", "Grok Build", { bundled: true, login: { status: "signed-out" } })];
    const { container, commands } = await render((command) =>
      command.type === "accounts.signIn"
        ? { signIn: { state: "waiting", accountId: "grok-build-usual", opensBrowser: false } }
        : { providers },
    );
    const button = (label: string) =>
      [...container.querySelectorAll("button")].find((item) => item.textContent === label);
    expect(agentTabs(container)).toEqual([{ name: "Grok Build", status: "Not signed in", selected: true }]);
    await act(async () => button("Sign in")?.click());
    expect(commands).toContainEqual({ type: "accounts.signIn", accountId: "grok-build-usual" });
    await act(async () => button("Cancel")?.click());
    expect(commands).toContainEqual({ type: "accounts.signInCancel", accountId: "grok-build-usual" });
  });

  it("lists installed agents only, ready ones first, and offers Add agent for uninstalled and ACP agents", async () => {
    const { container, commands } = await render(() => ({ providers: PROVIDERS }));
    expect(commands.filter((command) => command.type === "providers.discover")).toHaveLength(1);
    expect(agentTabs(container)).toEqual([
      { name: "Codex", status: "Signed in · Plus", selected: true },
      { name: "Droid", status: "API key", selected: false },
      { name: "OpenCode", status: "Sign-in unknown", selected: false },
      { name: "Claude Code", status: "Not signed in", selected: false },
      { name: "Cursor", status: "No active plan", selected: false },
    ]);
    // Uninstalled agents are hidden behind the + Add agent button instead of cluttering the list.
    expect(container.querySelector(".providers-add-btn")?.textContent).toContain("Add agent");
    // Only the open agent's detail is on the page, labelled by its tab.
    const panel = container.querySelector('[role="tabpanel"].providers-detail');
    expect(panel?.getAttribute("aria-labelledby")).toBe(agentTab(container, "Codex")?.id);
    expect(panel?.querySelector(".providers-head-name")?.textContent).toBe("Codex");
    expect(panel?.querySelector(".providers-head-where")?.textContent).toBe("/bin/codex");
    expect(container.querySelectorAll('[aria-label$=" accounts"]')).toHaveLength(1);
  });

  it("says what each agent is signed in as, in its own detail, and shows uninstalled CLIs in Add agent", async () => {
    const { container } = await render(() => ({ providers: PROVIDERS }));
    // The usual login's block: its state on a pill, how it signs in, and the email and plan in the line under it.
    const usual = async (name: string) => {
      const row = (await detailOf(container, name))?.querySelector(".account-row.accounts-usual");
      return {
        name: row?.querySelector(".account-row-name")?.textContent,
        kind: row?.querySelector(".account-row-kind")?.textContent,
        status: row?.querySelector(".account-row-status")?.textContent,
        detail: row?.querySelector(".account-row-detail")?.textContent,
      };
    };
    const signIn = { name: "Your sign-in", kind: undefined };
    expect(await usual("Codex")).toEqual({ ...signIn, status: "Signed in", detail: "kim@example.com · Plus" });
    expect(await usual("Claude Code")).toEqual({ ...signIn, status: "Not signed in", detail: undefined });
    expect(await usual("Cursor")).toEqual({ ...signIn, status: "No active plan", detail: "kim@example.com" });
    expect(await usual("Droid")).toEqual({
      name: "Your sign-in",
      kind: "API key",
      status: "Signed in",
      detail: undefined,
    });
    expect(await usual("OpenCode")).toEqual({ ...signIn, status: "Sign-in unknown", detail: undefined });
    // The long explanation sits behind the info mark, read aloud in place.
    const opencodeInfo = (await detailOf(container, "OpenCode"))?.querySelector<HTMLElement>(".account-row-info");
    expect(opencodeInfo?.dataset.tooltip).toContain("keeps its sign-in where ZLI cannot read it");
    expect(opencodeInfo?.textContent).toBe(opencodeInfo?.dataset.tooltip);

    // The signed-out agent says what to run and offers to copy it; a subscription needs no action.
    const claude = await detailOf(container, "Claude Code");
    expect(claude?.textContent).toContain("Run claude in a terminal to sign in");
    expect(claude?.querySelector('[aria-label="Copy the sign-in command for Claude Code"]')).not.toBeNull();
    // Claude's own setting sits with Claude Code.
    expect(claude?.textContent).toContain("Summarize older context at");
    expect((await detailOf(container, "Codex"))?.querySelector('[aria-label^="Check again"]')).toBeNull();
    // The failed run is quoted in the agent's own words.
    expect((await detailOf(container, "Cursor"))?.textContent).toContain("“Upgrade required to use this model”");
    expect((await detailOf(container, "Droid"))?.textContent).toContain("does not read or show the key");

    // Uninstalled agents live inside the + Add agent dialog under Built-in CLIs.
    await act(async () => container.querySelector<HTMLButtonElement>(".providers-add-btn")?.click());
    const builtInTab = [...document.querySelectorAll<HTMLButtonElement>('[role="radio"], button')].find(
      (btn) => btn.textContent?.trim() === "Built-in CLIs",
    );
    await act(async () => builtInTab?.click());
    expect(document.body.textContent).toContain("Gemini");
    expect(document.body.textContent).toContain("npm install -g @google/gemini-cli");
    expect(document.body.textContent).toContain("Goose");
  });

  it("moves through the list with the arrow keys, Home, and End", async () => {
    const { container } = await render(() => ({ providers: PROVIDERS }));
    const press = async (key: string) => {
      await act(async () => {
        document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      });
    };
    const selected = () => agentTabs(container).find((tab) => tab.selected)?.name;
    agentTab(container, "Codex")?.focus();
    await press("ArrowDown");
    expect(selected()).toBe("Droid");
    // Focus follows, and only the selected tab is in the tab order.
    expect(document.activeElement).toBe(agentTab(container, "Droid"));
    expect(agentTab(container, "Droid")?.tabIndex).toBe(0);
    expect(agentTab(container, "Codex")?.tabIndex).toBe(-1);
    expect(container.querySelector(".providers-head-name")?.textContent).toBe("Droid");
    await press("ArrowUp");
    await press("ArrowUp");
    expect(selected()).toBe("Cursor");
    await press("Home");
    expect(selected()).toBe("Codex");
    await press("End");
    expect(selected()).toBe("Cursor");
    await press("ArrowDown");
    expect(selected()).toBe("Codex");
  });

  it("opens on the agent it is given, and tells the owner when another is picked", async () => {
    const onSelect = vi.fn();
    const { container } = await render(() => ({ providers: PROVIDERS }), { selected: "cursor-agent", onSelect });
    expect(agentTabs(container).find((tab) => tab.selected)?.name).toBe("Cursor");
    await act(async () => agentTab(container, "OpenCode")?.click());
    expect(onSelect).toHaveBeenCalledWith("opencode");
  });

  it("clears the recorded failure when the person tries an agent with no plan again", async () => {
    const { container, commands } = await render(() => ({ providers: PROVIDERS }));
    const cursor = await detailOf(container, "Cursor");
    const retry = cursor?.querySelector<HTMLButtonElement>('[aria-label="Try again with Cursor"]');
    await act(async () => retry?.click());
    expect(commands.at(-1)).toEqual({ type: "providers.discover", clearProblem: "cursor-agent" });
  });

  it("re-checks on request", async () => {
    const { container, commands } = await render(() => ({ providers: PROVIDERS }));
    const recheck = [...container.querySelectorAll("button")].find((button) => button.textContent === "Re-check");
    await act(async () => recheck?.click());
    expect(commands.filter((command) => command.type === "providers.discover")).toHaveLength(2);
  });

  it("says when the check failed and lets the person try again", async () => {
    let fail = true;
    const { container } = await render(() =>
      fail ? new Error("ZLI could not look for agents. Try again.") : { providers: PROVIDERS },
    );
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("ZLI could not look for agents");
    expect(agentTabs(container)).toEqual([]);
    fail = false;
    const retry = [...container.querySelectorAll("button")].find((button) => button.textContent === "Try again");
    await act(async () => retry?.click());
    expect(agentTab(container, "Codex")).toBeDefined();
  });

  it("shows that it is checking until the runtime answers", async () => {
    const { container } = await render(() => new Promise(() => undefined));
    expect(container.textContent).toContain("Checking each agent's sign-in");
  });
  it("switches an agent off for ZLI and back on, and the list shows it off", async () => {
    const { container } = await render(() => ({ providers: PROVIDERS }));
    const toggle = () =>
      container.querySelector<HTMLInputElement>('input[role="switch"][aria-label="Use Codex in ZLI"]');
    expect(toggle()?.checked).toBe(true);
    await act(async () => toggle()?.click());
    expect(readAppSettings().agentsOff).toEqual(["codex"]);
    expect(toggle()?.checked).toBe(false);
    expect(agentTabs(container)[0]).toEqual({ name: "Codex", status: "Off", selected: true });
    expect(agentTab(container, "Codex")?.classList.contains("is-off")).toBe(true);
    expect(container.querySelector(".providers-head")?.textContent).toContain("Off in ZLI");
    await act(async () => toggle()?.click());
    expect(readAppSettings().agentsOff).toEqual([]);
    expect(agentTabs(container)[0]?.status).toBe("Signed in · Plus");
  });

  it("shows each login as a compact block with its limits, a switch, and its actions in a menu", async () => {
    const readings: PlanLimitReading[] = [
      {
        provider: "codex",
        accountId: "work",
        state: "ok",
        plan: "pro",
        windows: [
          { durationMinutes: 300, usedPercent: 34, resetsAt: new Date(Date.now() + 47 * 60_000).toISOString() },
          { durationMinutes: 10080, usedPercent: 12 },
        ],
      },
    ];
    const account: Account = { id: "work", provider: "codex", label: "Work key", kind: "api-key", keyHint: "…9876" };
    const { container } = await render(
      (command) => (command.type === "limits.read" ? { readings } : { providers: PROVIDERS }),
      {},
      [account],
    );
    const region = container.querySelector('[aria-label="Codex accounts"]');
    const rows = [...(region?.querySelectorAll<HTMLElement>(".account-row") ?? [])];
    expect(rows.map((row) => row.querySelector(".account-row-name")?.textContent)).toEqual([
      "Your sign-in",
      "Work key",
    ]);
    const work = rows[1] as HTMLElement;
    expect(work.querySelector(".account-row-avatar")?.textContent).toBe("WK");
    expect(work.querySelector(".account-row-kind")?.textContent).toBe("API key");
    expect(work.querySelector(".account-row-status")?.textContent).toBe("Key saved");
    expect(work.querySelector(".account-row-detail")?.textContent).toBe("•••• 9876 · Pro");
    // Its plan limits sit on its own block now; the separate Plan limits group is gone.
    const limits = [...work.querySelectorAll(".account-limit")].map((limit) => ({
      label: limit.querySelector(".account-limit-label")?.textContent,
      percent: limit.querySelector(".account-limit-percent")?.textContent,
      ticks: limit.querySelector(".zli-ticks") !== null,
    }));
    expect(limits).toEqual([
      { label: "5h", percent: "34%", ticks: true },
      { label: "Week", percent: "12%", ticks: true },
    ]);
    expect(work.querySelector(".account-limit-reset")?.textContent).toMatch(/^Resets in /u);
    expect(container.querySelector('[aria-label="Codex plan limits"]')).toBeNull();
    // The usual login is the default while no saved account is.
    expect(rows[0]?.querySelector(".account-row-default")?.textContent).toBe("Default");
    expect(work.querySelector(".account-row-default")).toBeNull();

    // The actions keep their names, in the "…" menu.
    await act(async () => work.querySelector<HTMLButtonElement>('[aria-label="More for Work key"]')?.click());
    const items = [...document.querySelectorAll('[role="menu"] [role="menuitem"]')].map((item) =>
      item.getAttribute("aria-label"),
    );
    expect(items).toEqual(["Edit Work key", "Use Work key for Codex by default", "Delete Work key"]);
    await act(async () =>
      document.querySelector<HTMLButtonElement>('[role="menuitem"][aria-label="Delete Work key"]')?.click(),
    );
    expect(work.querySelector(".account-row-ask")?.textContent).toBe("Delete Work key?");

    // Add account is one slim row at the bottom, opening the same form.
    const add = region?.querySelector<HTMLButtonElement>('[aria-label="Add Codex account"]');
    expect(add?.textContent).toBe("Add accountSign in, or paste an API key");
    await act(async () => add?.click());
    expect(region?.querySelector('form[aria-label="New Codex account"]')).not.toBeNull();
    expect(region?.querySelector('[aria-label="Add Codex account"]')).toBeNull();
  });

  it("switches a login off: it reads Off and new chats start on the next login still on", async () => {
    const accounts: Account[] = [
      { id: "work", provider: "codex", label: "Work", kind: "sign-in", status: "signed-in", default: true },
    ];
    const { container } = await render(() => ({ providers: PROVIDERS }), {}, accounts);
    const rowOf = (name: string) =>
      [...container.querySelectorAll<HTMLElement>(".account-row")].find(
        (row) => row.querySelector(".account-row-name")?.textContent === name,
      );
    const switchOf = (name: string) => rowOf(name)?.querySelector<HTMLInputElement>('input[role="switch"]');
    expect(rowOf("Work")?.querySelector(".account-row-default")).not.toBeNull();
    expect(switchOf("Work")?.getAttribute("aria-label")).toBe("Use Work for new chats");
    expect(switchOf("Work")?.dataset.tooltip).toBe("Use this account");
    await act(async () => switchOf("Work")?.click());
    expect(readAppSettings().accountsOff).toEqual(["codex:work"]);
    expect(rowOf("Work")?.classList.contains("is-off")).toBe(true);
    expect(rowOf("Work")?.querySelector(".account-row-status")?.textContent).toBe("Off");
    // The default is off, so the usual login is the one new chats get.
    expect(rowOf("Work")?.querySelector(".account-row-default")).toBeNull();
    expect(rowOf("Your sign-in")?.querySelector(".account-row-default")).not.toBeNull();
    // With every login off the agent is off too, though its own switch is still on.
    await act(async () => switchOf("Your sign-in")?.click());
    expect(readAppSettings().accountsOff).toEqual(["codex:work", "codex:usual"]);
    expect(agentTabs(container).find((tab) => tab.name === "Codex")?.status).toBe("Off");
    await act(async () => switchOf("Work")?.click());
    expect(readAppSettings().accountsOff).toEqual(["codex:usual"]);
    expect(agentTabs(container).find((tab) => tab.name === "Codex")?.status).toBe("Signed in · Plus");
  });

  it("starts the browser sign-in as soon as a new Droid sign-in account is added", async () => {
    const added: Account = { id: "second", provider: "droid", label: "Second", kind: "sign-in", status: "not-checked" };
    const onSignIn = vi.fn(async () => undefined);
    const { container, commands } = await render(
      (command) => {
        if (command.type === "accounts.save") return { accounts: [added] };
        if (command.type === "accounts.signIn") {
          return { signIn: { accountId: "second", state: "waiting", opensBrowser: true } };
        }
        return { providers: PROVIDERS, accounts: [added] };
      },
      { onSignIn },
    );
    const region = await detailOf(container, "Droid");
    await act(async () => region?.querySelector<HTMLButtonElement>('[aria-label="Add Droid account"]')?.click());
    const form = region?.querySelector<HTMLFormElement>('form[aria-label="New Droid account"]');
    expect(form?.textContent).toContain("Adding it opens the agent's sign-in page in your browser.");
    const label = form?.querySelector<HTMLInputElement>("input");
    if (!label) throw new Error("no name field");
    await act(async () => typeInto(label, "Second"));
    const submit = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(submit?.textContent).toBe("Add and sign in");
    await act(async () => submit?.click());
    await act(async () => undefined);
    expect(commands.find((command) => command.type === "accounts.save")).toMatchObject({
      account: { provider: "droid", label: "Second", kind: "sign-in", shareSetup: true },
    });
    // Droid signs in in the background, so no terminal opens.
    expect(commands.find((command) => command.type === "accounts.signIn")).toMatchObject({ accountId: "second" });
    expect(onSignIn).not.toHaveBeenCalled();
  });

  it("watches for the login a terminal sign-in writes, then refreshes", async () => {
    try {
      const account: Account = {
        id: "g",
        provider: "gemini",
        label: "Gem",
        kind: "sign-in",
        status: "not-checked",
      };
      const listed = [account];
      const onSignIn = vi.fn(async () => undefined);
      const { container, commands } = await render(
        () => ({ providers: PROVIDERS, accounts: listed }),
        { onSignIn },
        listed,
      );
      const region = await detailOf(container, "Gemini");
      const row = [...(region?.querySelectorAll<HTMLElement>(".account-row") ?? [])].find(
        (entry) => entry.querySelector(".account-row-name")?.textContent === "Gem",
      );
      const menu = row?.querySelector<HTMLButtonElement>('button[aria-label="More for Gem"]');
      await act(async () => menu?.click());
      const item = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((entry) =>
        entry.textContent?.includes("Sign in"),
      );
      // Fake timers start before the click, so the watcher's own interval is the one advanced below.
      vi.useFakeTimers({ shouldAdvanceTime: true });
      await act(async () => item?.click());
      expect(onSignIn).toHaveBeenCalledWith(account);
      const listsBefore = commands.filter((command) => command.type === "accounts.list").length;
      listed.splice(0, 1, { ...account, status: "signed-in" });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2_500);
      });
      expect(commands.filter((command) => command.type === "accounts.list").length).toBeGreaterThan(listsBefore);
      // The login showing in the folder refreshes the plan readings too.
      expect(commands.some((command) => command.type === "limits.read")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
  it("displays dynamic ACP agents with configuration details, allows adding a custom ACP agent, and supports removing it", async () => {
    const savedAcp: import("@zli-v2/contracts").SavedAcpAgent = {
      id: "acp:my-agent",
      name: "My ACP Agent",
      source: "custom",
      command: "my-acp-cli",
      args: ["--stdio"],
      description: "Custom test agent",
      addedAt: at,
    };
    const dynamicDiscovery: ProviderDiscovery = {
      provider: "acp:my-agent",
      displayName: "My ACP Agent",
      status: "found",
      path: "my-acp-cli --stdio",
      acpSource: "custom",
      description: "Custom test agent",
      chatOnly: true,
    };
    const registryAgent: import("@zli-v2/contracts").AcpRegistryAgent = {
      id: "remote-acp",
      name: "Remote ACP",
      version: "1.0.0",
      description: "An official registry ACP agent",
      distribution: { npx: { package: "remote-acp" } },
    };

    const { container, commands } = await render((command) => {
      if (command.type === "acp.agents.list") return { agents: [savedAcp] };
      if (command.type === "acp.registry.list") return { agents: [registryAgent], fromCache: false };
      if (command.type === "acp.agents.saveCustom") {
        return { agent: savedAcp, providers: [...PROVIDERS, dynamicDiscovery] };
      }
      if (command.type === "acp.agents.remove") return { removed: true, providers: PROVIDERS };
      return { providers: [...PROVIDERS, dynamicDiscovery] };
    });

    // Dynamic ACP agent appears in the left list and renders its ACP Configuration detail view.
    const detail = await detailOf(container, "My ACP Agent");
    expect(detail?.textContent).toContain("ACP Configuration");
    expect(detail?.textContent).toContain("Custom test agent");
    expect(detail?.textContent).toContain("my-acp-cli --stdio");

    // Clicking Remove sends acp.agents.remove.
    const removeBtn = [...(detail?.querySelectorAll("button") ?? [])].find((btn) =>
      btn.textContent?.includes("Remove"),
    );
    await act(async () => removeBtn?.click());
    expect(commands).toContainEqual({ type: "acp.agents.remove", id: "acp:my-agent" });

    // Open + Add agent dialog, verify ACP Registry loads, and switch to Custom ACP to submit a new agent.
    await act(async () => container.querySelector<HTMLButtonElement>(".providers-add-btn")?.click());
    expect(document.body.textContent).toContain("Remote ACP");

    const customTab = [...document.querySelectorAll<HTMLButtonElement>('[role="radio"], button')].find(
      (btn) => btn.textContent?.trim() === "Custom ACP",
    );
    await act(async () => customTab?.click());

    const form = document.querySelector<HTMLFormElement>("form.add-agent-form");
    const inputs = [...(form?.querySelectorAll<HTMLInputElement>("input") ?? [])];
    expect(inputs.length).toBeGreaterThanOrEqual(3);
    await act(async () => {
      typeInto(inputs[0] as HTMLInputElement, "Local Agent");
      typeInto(inputs[1] as HTMLInputElement, "local-acp");
      typeInto(inputs[2] as HTMLInputElement, "--acp");
    });
    const submit = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
    await act(async () => submit?.click());
    expect(commands).toContainEqual(
      expect.objectContaining({
        type: "acp.agents.saveCustom",
        agent: expect.objectContaining({
          name: "Local Agent",
          command: "local-acp",
          args: ["--acp"],
        }),
      }),
    );
    // Dialog closes cleanly after saving a custom ACP agent.
    expect(document.querySelector("form.add-agent-form")).toBeNull();
  });
});

function typeInto(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}
