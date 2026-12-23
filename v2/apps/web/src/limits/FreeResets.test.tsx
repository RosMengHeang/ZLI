// @vitest-environment jsdom

import type { PlanLimitReading, RpcResponse } from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import { ClaudeResetContext, FreeResets } from "./FreeResets.js";
import { detailWindows, resetPlanLimitsStore, usePlanLimits } from "./limits.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  resetPlanLimitsStore();
});

const reading = (over: Partial<PlanLimitReading> = {}): PlanLimitReading => ({
  provider: "codex",
  accountId: "usual",
  state: "ok",
  windows: [{ durationMinutes: 300, usedPercent: 96 }],
  checkedAt: new Date().toISOString(),
  ...over,
});

/** A login's row in miniature: its resets, and its limits as the store has them. */
function Login() {
  const limits = usePlanLimits();
  const first = limits.status === "ready" ? limits.readings[0] : undefined;
  return (
    <>
      <FreeResets reading={first} name="Codex" now={Date.now()} />
      {first ? <p>{detailWindows(first).map((window) => `${window.usedPercent}% used`)}</p> : null}
    </>
  );
}

type Reply = { accepted: true; result: unknown } | { accepted: false; error: unknown };

async function render(
  first: PlanLimitReading,
  answer: () => Reply = () => ({ accepted: true, result: {} }),
  openClaude?: (accountId: string) => Promise<string | undefined>,
) {
  const spent: unknown[] = [];
  const openExternal = vi.fn(async () => undefined);
  const dispatch = async (request: { commandId: string; command: { type: string } }) => {
    if (request.command.type === "limits.useReset") spent.push(request.command);
    const reply: Reply =
      request.command.type === "limits.useReset"
        ? answer()
        : {
            accepted: true,
            result: request.command.type === "limits.read" ? { readings: [first] } : { accounts: [], defaults: {} },
          };
    return { commandId: request.commandId, ...reply } as RpcResponse;
  };
  const bridge = {
    app: { openExternal },
    runtime: { getProjection: async () => undefined, onProjection: () => () => undefined, dispatch },
  } as unknown as ZliBridge;
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <RuntimeProvider bridge={bridge}>
        <ClaudeResetContext.Provider value={openClaude}>
          <Login />
        </ClaudeResetContext.Provider>
      </RuntimeProvider>,
    );
  });
  return { spent, openExternal };
}

const button = (label: string) =>
  [...document.querySelectorAll("button")].find((item) => item.textContent === label) as HTMLButtonElement | undefined;
const click = (label: string) => act(async () => button(label)?.click());

describe("free resets", () => {
  it("shows the count, asks first, then shows the emptied limits", async () => {
    const { spent } = await render(reading({ freeResets: { available: 2 } }), () => ({
      accepted: true,
      result: {
        outcome: "reset",
        reading: reading({ windows: [{ durationMinutes: 300, usedPercent: 0 }], freeResets: { available: 1 } }),
      },
    }));
    await click("2 resets");
    expect(document.body.textContent).toContain("5h 96%");
    expect(spent).toEqual([]);
    await click("Use reset");
    expect(spent).toEqual([{ type: "limits.useReset", provider: "codex", accountId: "usual" }]);
    expect(document.body.textContent).toContain("Reset used.");
    expect(document.body.textContent).toContain("1 reset");
    expect(document.body.textContent).toContain("0% used");
  });

  it("spends nothing when cancelled and says why a reset failed", async () => {
    const { spent } = await render(reading({ freeResets: { available: 1 } }), () => ({
      accepted: false,
      error: { code: "internal", message: "The reset was not confirmed.", retryable: true },
    }));
    await click("1 reset");
    await click("Cancel");
    expect(spent).toEqual([]);
    await click("1 reset");
    await click("Use reset");
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("The reset was not confirmed.");
    expect(button("1 reset")).toBeDefined();
  });

  it("says when there are none, with nothing to press", async () => {
    await render(reading({ freeResets: { available: 0 } }));
    expect(document.body.textContent).toContain("No free resets");
    expect(document.querySelector("button")).toBeNull();
  });

  it("shows nothing when the count is unknown", async () => {
    await render(reading());
    expect(document.body.textContent).not.toMatch(/free reset/iu);
  });

  it("suggests keeping a reset while most of the plan is unused", async () => {
    await render(reading({ freeResets: { available: 1 }, windows: [{ durationMinutes: 300, usedPercent: 20 }] }));
    await click("1 reset");
    expect(document.body.textContent).toContain("keep this reset for later");
    expect(document.body.textContent).toContain("This is your last one.");
  });

  it("asks, then opens Claude Code on the login's own reset", async () => {
    const openClaude = vi.fn(async () => "Open a project first.");
    await render(reading({ provider: "claude-code" }), undefined, openClaude);
    const ticket = () =>
      act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Free resets for Codex"]')?.click());
    await ticket();
    await click("Cancel");
    expect(openClaude).not.toHaveBeenCalled();
    await ticket();
    await click("Run /limit-reset");
    expect(openClaude).toHaveBeenCalledWith("usual");
    expect(document.querySelector('[role="alert"]')?.textContent).toBe("Open a project first.");
  });

  it("links to where Claude's resets are listed", async () => {
    const { openExternal } = await render(reading({ provider: "claude-code" }));
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Free resets for Codex"]')?.click());
    await click("See your resets on claude.ai");
    expect(openExternal).toHaveBeenCalledWith("https://claude.ai/settings/usage");
  });
});
