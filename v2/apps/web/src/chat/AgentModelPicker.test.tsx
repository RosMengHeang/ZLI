// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_SETTINGS, updateAppSettings } from "../settings/appSettings.js";
import { AgentModelPicker } from "./AgentModelPicker.js";
import type { AgentChoice } from "./agentModels.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
  document.body.replaceChildren();
  updateAppSettings((current) => ({ ...current, pinnedAgents: [], pinnedModels: [] }));
});

const OTHERS: AgentChoice[] = [
  { provider: "claude-code", name: "Claude Code", models: [{ id: "opus", label: "Opus" }], plan: "Max" },
  {
    provider: "cursor-agent",
    name: "Cursor",
    models: [{ id: "auto", label: "Auto" }],
    plan: undefined,
    unavailable: "Not signed in",
  },
  { provider: "gemini", name: "Gemini", models: undefined, plan: undefined, unavailable: "Not installed" },
];

function open(onAgentChange = vi.fn(), others: AgentChoice[] = OTHERS) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() =>
    root.render(
      <AgentModelPicker
        provider="codex"
        agentName="Codex"
        models={[{ id: "gpt-5", label: "GPT-5" }]}
        model={undefined}
        others={others}
        locked={false}
        tooltip="Pick"
        onModelChange={() => undefined}
        onAgentChange={onAgentChange}
      />,
    ),
  );
  act(() => host.querySelector<HTMLButtonElement>(".composer-model")?.click());
  return onAgentChange;
}

const agentRow = (name: string) =>
  [...document.querySelectorAll<HTMLElement>(".agent-model-agent")].find((row) => row.dataset.label === name);

describe("AgentModelPicker", () => {
  it("offers only the agents that can run", () => {
    open();
    expect(agentRow("Codex")).toBeDefined();
    expect(agentRow("Claude Code")?.textContent).toContain("Max");
    expect(agentRow("Cursor")).toBeUndefined();
    expect(agentRow("Gemini")).toBeUndefined();
  });

  it("leaves out an agent it cannot confirm can run, but keeps a saved account of its own", () => {
    open(vi.fn(), [
      { provider: "claude-code", name: "Claude Code", models: undefined, plan: "Max" },
      // No plan on its sign-in, but its CLI listed models for the account, so it runs.
      { provider: "grok", name: "Grok", models: [{ id: "grok-4.7", label: "grok-4.7" }], plan: undefined },
      // Signed in, but no plan, key, or models: its login never finished setting the account up.
      { provider: "kimi", name: "Kimi Code", models: undefined, plan: undefined },
      // A login ZLI cannot read at all.
      { provider: "qwen", name: "Qwen", models: undefined, plan: undefined },
      { provider: "gemini", name: "Gemini", models: undefined, plan: undefined, accountId: "work", account: "Work" },
    ]);
    const names = [...document.querySelectorAll<HTMLElement>(".agent-model-agent")].map((row) => row.dataset.label);
    expect(names).toEqual(["Codex", "Claude Code", "Grok", "Gemini Work"]);
  });

  it("still switches to an agent that can run", () => {
    const onAgentChange = open();
    act(() => agentRow("Claude Code")?.focus());
    const opus = [...document.querySelectorAll<HTMLButtonElement>('.agent-model-models [role="option"]')].find(
      (option) => option.dataset.label === "Opus",
    );
    act(() => opus?.click());
    expect(onAgentChange).toHaveBeenCalledWith("claude-code", "opus", undefined);
  });

  it("lists each account of an agent with its tag, and picks the account with the model", () => {
    const work = { provider: "claude-code", name: "Claude Code", models: [{ id: "opus", label: "Opus" }], plan: "Max" };
    const onAgentChange = open(vi.fn(), [
      { ...work, accountId: "usual", account: "Usual login", tag: "U" } as AgentChoice,
      { ...work, accountId: "acc-work", account: "Work", tag: "W" } as AgentChoice,
    ]);
    const row = agentRow("Claude Code Work");
    expect(row?.querySelector(".agent-model-tag")?.textContent).toBe("W");
    expect(row?.dataset.tooltip).toBe("Claude Code · Work · Max");
    act(() => row?.focus());
    const opus = [...document.querySelectorAll<HTMLButtonElement>('.agent-model-models [role="option"]')].find(
      (option) => option.dataset.label === "Opus",
    );
    act(() => opus?.click());
    expect(onAgentChange).toHaveBeenCalledWith("claude-code", "opus", "acc-work");
  });

  it("leaves the chat's own agent where the list has it, and moves it only when pinned", () => {
    const claude = OTHERS[0] as AgentChoice;
    const codex: AgentChoice = { provider: "codex", name: "Codex", models: undefined, plan: undefined, current: true };
    open(vi.fn(), [claude, codex, { ...claude, provider: "grok", name: "Grok" }]);
    const names = () =>
      [...document.querySelectorAll<HTMLElement>(".agent-model-agent")].map((row) => row.dataset.label);
    expect(names()).toEqual(["Claude Code", "Codex", "Grok"]);
    expect(agentRow("Codex")?.getAttribute("aria-selected")).toBe("true");
    act(() => updateAppSettings((current) => ({ ...current, pinnedAgents: ["codex:"] })));
    expect(names()).toEqual(["Codex", "Claude Code", "Grok"]);
  });

  it("keeps the clicked account when the pointer crosses another, and shows one hovered only once it rests", () => {
    vi.useFakeTimers();
    try {
      const base = { provider: "droid", name: "Droid", models: [{ id: "opus", label: "Opus" }], plan: "Max" };
      const onAgentChange = open(vi.fn(), [
        { ...base, accountId: "acc-bb", account: "bb", tag: "BB" } as AgentChoice,
        { ...base, accountId: "acc-ma", account: "ma", tag: "MA" } as AgentChoice,
      ]);
      const over = (name: string, type: string) =>
        act(() => agentRow(name)?.dispatchEvent(new MouseEvent(type, { bubbles: true })));
      const wait = (ms: number) => act(() => vi.advanceTimersByTime(ms));
      const shown = () => document.querySelector(".agent-model-head-name")?.textContent;

      over("Droid bb", "pointermove");
      wait(30);
      over("Droid bb", "pointerout");
      wait(500);
      expect(shown()).toContain("Codex");

      over("Droid bb", "pointermove");
      wait(500);
      expect(shown()).toContain("bb");

      act(() => agentRow("Droid ma")?.click());
      over("Droid bb", "pointermove");
      wait(500);
      expect(shown()).toContain("ma");
      act(() => document.querySelector<HTMLElement>('.agent-model-models [data-label="Opus"]')?.click());
      expect(onAgentChange).toHaveBeenCalledWith("droid", "opus", "acc-ma");
    } finally {
      vi.useRealTimers();
    }
  });

  it("pins an agent to the front and a model to the top of its list", () => {
    const others: AgentChoice[] = [
      { provider: "claude-code", name: "Claude Code", models: [{ id: "opus", label: "Opus" }], plan: "Max" },
      {
        provider: "grok",
        name: "Grok",
        models: [
          { id: "fast", label: "Fast" },
          { id: "heavy", label: "Heavy" },
        ],
        plan: "SuperGrok",
      },
    ];
    open(vi.fn(), others);
    const order = () =>
      [...document.querySelectorAll<HTMLElement>(".agent-model-agent")].map((row) => row.dataset.label);
    expect(order()).toEqual(["Codex", "Claude Code", "Grok"]);

    act(() => agentRow("Grok")?.focus());
    act(() => document.querySelector<HTMLButtonElement>(".agent-model-head .agent-model-pin")?.click());
    expect(order()).toEqual(["Grok", "Codex", "Claude Code"]);
    expect(agentRow("Grok")?.querySelector(".agent-model-pinned")).not.toBeNull();

    // Right-click pins too, as many as you like, in the order pinned.
    act(() => {
      agentRow("Claude Code")?.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 }),
      );
    });
    const pinItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (item) => item.textContent === "Pin to the front",
    );
    act(() => pinItem?.click());
    expect(order()).toEqual(["Grok", "Claude Code", "Codex"]);
    expect(document.querySelector(".agent-model-menu")).not.toBeNull();

    act(() => agentRow("Grok")?.focus());
    const models = () =>
      [...document.querySelectorAll<HTMLElement>('.agent-model-models [role="option"]')].map(
        (row) => row.dataset.label,
      );
    const heavy = [...document.querySelectorAll<HTMLElement>('.agent-model-models [role="option"]')].find(
      (row) => row.dataset.label === "Heavy",
    );
    act(() => heavy?.querySelector<HTMLElement>(".agent-model-pin")?.click());
    expect(models().slice(0, 2)).toEqual(["Heavy", expect.any(String)]);
    expect(DEFAULT_SETTINGS.pinnedModels).toEqual([]);
  });

  it("filters the browsed agent's models by the search box", () => {
    open();
    act(() => agentRow("Claude Code")?.focus());
    const search = document.querySelector<HTMLInputElement>('input[aria-label="Search models"]');
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    act(() => {
      setter?.call(search, "zzz");
      search?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(document.querySelectorAll('.agent-model-models [role="option"]')).toHaveLength(0);
    expect(document.querySelector(".agent-model-empty")?.textContent).toContain("zzz");
    act(() => {
      setter?.call(search, "op");
      search?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const rows = [...document.querySelectorAll<HTMLElement>('.agent-model-models [role="option"]')];
    expect(rows.map((row) => row.dataset.label)).toEqual(["Opus"]);
  });

  it("picks the thinking level beside the models, sending the default as no level", () => {
    const onChange = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    act(() =>
      createRoot(host).render(
        <AgentModelPicker
          provider="codex"
          agentName="Codex"
          models={[{ id: "gpt-5", label: "GPT-5" }]}
          model="gpt-5"
          others={[]}
          locked={false}
          tooltip="Pick"
          onModelChange={() => undefined}
          onAgentChange={() => undefined}
          thinking={{
            noun: "Reasoning",
            levels: ["low", "medium", "high"],
            defaultLevel: "medium",
            value: "high",
            onChange,
          }}
        />,
      ),
    );
    const trigger = host.querySelector<HTMLButtonElement>(".composer-model");
    expect(trigger?.getAttribute("aria-label")).toBe("Model: GPT-5, Reasoning: High");
    act(() => trigger?.click());
    const level = (name: string) =>
      [...document.querySelectorAll<HTMLButtonElement>('.agent-model-levels [role="option"]')].find(
        (row) => row.dataset.label === name,
      );
    expect(level("High")?.getAttribute("aria-selected")).toBe("true");
    act(() => level("Low")?.click());
    expect(onChange).toHaveBeenLastCalledWith("low");
    act(() => level("Medium")?.click());
    expect(onChange).toHaveBeenLastCalledWith(undefined);
    // Picking a level leaves the menu open, so a model can be picked next.
    expect(document.querySelector(".agent-model-menu")).not.toBeNull();
  });

  it("keeps the chosen model when Enter is pressed with nothing typed, and sends typed letters to the search", () => {
    const onModelChange = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    act(() =>
      createRoot(host).render(
        <AgentModelPicker
          provider="codex"
          agentName="Codex"
          models={[
            { id: "gpt-5", label: "GPT-5" },
            { id: "gpt-5-mini", label: "GPT-5 mini" },
          ]}
          model="gpt-5-mini"
          others={OTHERS}
          locked={false}
          tooltip="Pick"
          onModelChange={onModelChange}
          onAgentChange={() => undefined}
        />,
      ),
    );
    act(() => host.querySelector<HTMLButtonElement>(".composer-model")?.click());
    const search = document.querySelector<HTMLInputElement>('input[aria-label="Search models"]');
    const row = document.querySelector<HTMLElement>('.agent-model-models [role="option"]');
    act(() => row?.focus());
    act(() => {
      row?.dispatchEvent(new KeyboardEvent("keydown", { key: "m", bubbles: true }));
    });
    expect(search?.value).toBe("m");
    expect(document.activeElement).toBe(search);
    act(() => {
      search?.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true }));
    });
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    act(() => {
      setter?.call(search, "");
      search?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => {
      search?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onModelChange).not.toHaveBeenCalled();
    expect(document.querySelector(".agent-model-menu")).toBeNull();
  });

  it("still opens to the thinking levels when the session keeps its model", () => {
    const onChange = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    act(() =>
      createRoot(host).render(
        <AgentModelPicker
          provider="droid"
          agentName="Droid"
          models={[{ id: "m", label: "M" }]}
          model="m"
          others={OTHERS}
          locked
          tooltip="Pick"
          onModelChange={() => undefined}
          onAgentChange={() => undefined}
          thinking={{ noun: "Reasoning", levels: ["low", "high"], defaultLevel: "low", value: undefined, onChange }}
        />,
      ),
    );
    act(() => host.querySelector<HTMLButtonElement>(".composer-model")?.click());
    expect(document.querySelector(".agent-model-models")).toBeNull();
    expect(document.querySelector(".agent-model-agents")).toBeNull();
    const high = [...document.querySelectorAll<HTMLButtonElement>('.agent-model-levels [role="option"]')].find(
      (row) => row.dataset.label === "High",
    );
    act(() => high?.click());
    expect(onChange).toHaveBeenCalledWith("high");
  });
});
