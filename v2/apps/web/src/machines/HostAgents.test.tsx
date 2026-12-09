// @vitest-environment jsdom

import type { ProviderDiscovery } from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { AgentInstallContext } from "../agent/InstallAgent.js";
import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import { HostAgents } from "./HostAgents.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

async function render(providers: ProviderDiscovery[]) {
  const bridge = {
    runtime: {
      getProjection: async () => ({ providers }),
      onProjection: () => () => undefined,
    },
  } as unknown as ZliBridge;
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <RuntimeProvider bridge={bridge}>
        <AgentInstallContext.Provider value={async () => undefined}>
          <HostAgents label="devbox" />
        </AgentInstallContext.Provider>
      </RuntimeProvider>,
    );
  });
  return container;
}

function row(container: HTMLElement, name: string): HTMLElement {
  const found = [...container.querySelectorAll<HTMLElement>(".forge-row")].find((item) =>
    item.textContent?.includes(name),
  );
  if (!found) throw new Error(`No row for ${name}`);
  return found;
}

describe("HostAgents", () => {
  it("shows each agent's state on the host, with Install or Sign in where it helps", async () => {
    const container = await render([
      {
        provider: "claude-code",
        displayName: "Claude Code",
        status: "found",
        path: "/home/me/.local/bin/claude",
        login: { status: "signed-in", method: "subscription", email: "me@example.com", plan: "pro" },
      },
      {
        provider: "codex",
        displayName: "Codex",
        status: "found",
        path: "/usr/bin/codex",
        login: { status: "signed-out" },
      },
      { provider: "gemini", displayName: "Gemini", status: "missing", reason: "not found" },
    ]);
    expect(container.textContent).toContain("Agents on devbox");
    expect(row(container, "Claude Code").textContent).toContain("Signed in");
    expect(row(container, "Claude Code").textContent).toContain("me@example.com · Pro");
    expect(row(container, "Codex").textContent).toContain("Not signed in");
    expect(row(container, "Codex").querySelector("button")?.textContent).toBe("Sign in");
    expect(row(container, "Gemini").textContent).toContain("Not installed");
    expect(row(container, "Gemini").querySelector("button")?.textContent).toBe("Install");
  });
});
