// @vitest-environment jsdom

import { type AgentSettings, CommandId, type ProviderDiscovery } from "@zli-v2/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import { ChatTitleSettings } from "./ChatTitleSettings.js";
import { SuggestPromptsSwitch } from "./SuggestPromptsSwitch.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
  document.body.innerHTML = "";
});

const providers: ProviderDiscovery[] = [
  {
    provider: "droid",
    displayName: "Droid",
    status: "found",
    path: "/droid",
    models: [{ id: "gpt-5.4-mini", label: "GPT-5.4 Mini" }],
  },
  { provider: "kimi", displayName: "Kimi Code", status: "found", path: "/kimi" },
  { provider: "codex", displayName: "Codex", status: "missing", reason: "Not found." },
];

async function open(saved: AgentSettings) {
  const store = { settings: saved };
  const bridge = {
    runtime: {
      dispatch: async (request: { commandId: string; command: { type: string; settings?: AgentSettings } }) => {
        if (request.command.type === "agentSettings.save" && request.command.settings)
          store.settings = request.command.settings;
        return { commandId: CommandId.parse(request.commandId), accepted: true as const, result: store.settings };
      },
      getProjection: async () => undefined,
      onProjection: () => () => undefined,
    },
  } as unknown as ZliBridge;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <RuntimeProvider bridge={bridge}>
        <SuggestPromptsSwitch />
        <ChatTitleSettings providers={providers} />
      </RuntimeProvider>,
    );
  });
  const trigger = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label^="${label}"]`);
  const options = async (label: string) => {
    await act(async () => trigger(label)?.click());
    return [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')];
  };
  const pick = async (label: string, option: string) => {
    const found = (await options(label)).find((entry) => entry.dataset.label === option);
    await act(async () => found?.click());
  };
  return { store, container, root, trigger, options, pick };
}

describe("ChatTitleSettings", () => {
  it("picks who writes titles and with which model", async () => {
    const { store, container, root, trigger, options, pick } = await open({ historyRetentionDays: 30 });
    expect(trigger("Chat titles")?.getAttribute("aria-label")).toBe("Chat titles: Same agent as the chat");
    expect(trigger("Title model")).toBeNull();
    expect((await options("Chat titles")).map((entry) => entry.dataset.label)).toEqual([
      "Same agent as the chat",
      "Droid",
      "Kimi Code",
      "Off",
    ]);
    await act(async () => trigger("Chat titles")?.click());

    await pick("Chat titles", "Droid");
    expect(store.settings).toEqual({ historyRetentionDays: 30, chatTitles: { mode: "agent", provider: "droid" } });
    expect(trigger("Title model")?.getAttribute("aria-label")).toBe("Title model: Smallest");

    await pick("Title model", "GPT-5.4 Mini");
    expect(store.settings.chatTitles).toEqual({ mode: "agent", provider: "droid", model: "gpt-5.4-mini" });

    await pick("Chat titles", "Off");
    expect(store.settings.chatTitles).toEqual({ mode: "off" });
    expect(container.textContent).toContain("named by the start of your first message");

    await pick("Chat titles", "Same agent as the chat");
    expect(store.settings).toEqual({ historyRetentionDays: 30 });
    await act(async () => root.unmount());
  });

  it("keeps a picked agent that is no longer installed", async () => {
    const { root, trigger } = await open({ chatTitles: { mode: "agent", provider: "codex" } });
    expect(trigger("Chat titles")?.getAttribute("aria-label")).toBe("Chat titles: Codex (not installed)");
    await act(async () => root.unmount());
  });

  it("does not undo a setting changed beside it on the same page", async () => {
    const { store, container, root, pick } = await open({});
    await act(async () => container.querySelector<HTMLElement>('[role="switch"]')?.click());
    await pick("Chat titles", "Off");
    expect(store.settings).toEqual({ suggestPrompts: false, chatTitles: { mode: "off" } });
    await act(async () => root.unmount());
  });
});
