// @vitest-environment jsdom

import type { RuntimeProjection } from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import { AgentsSection } from "./AgentsSection.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

async function render(jobs?: object) {
  const sent: unknown[] = [];
  const dispatch = vi.fn(async (request: { commandId: string; command: { type: string } }) => {
    if (request.command.type.startsWith("buddies.")) sent.push(request.command);
    return { commandId: request.commandId, accepted: true };
  });
  const bridge = {
    runtime: { getProjection: async () => undefined, onProjection: () => () => undefined, dispatch },
  } as unknown as ZliBridge;
  const projection = {
    buddies: [],
    buddySettings: { paused: false, quality: "balanced", ...(jobs ? { jobs } : {}) },
  } as unknown as RuntimeProjection;
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () =>
    root?.render(
      <RuntimeProvider bridge={bridge}>
        <AgentsSection projection={projection} />
      </RuntimeProvider>,
    ),
  );
  return { container, sent };
}
const named = (name: string) => document.querySelector<HTMLElement>(`[aria-label^="${name}"]`);
const press = (element: Element | null | undefined) =>
  act(async () => {
    element?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });

describe("how jobs run", () => {
  it("keeps the computer awake until the person turns that off", async () => {
    const { sent } = await render();
    const box = named("Keep the computer awake during jobs") as HTMLInputElement;
    expect(box.checked).toBe(true);
    await press(box);
    expect(sent).toEqual([{ type: "buddies.jobs.set", keepAwake: false }]);
  });

  it("saves the job budget, and takes it away with No limit", async () => {
    const { sent } = await render({ budgetUsd: 5, keepAwake: false });
    expect((named("Keep the computer awake during jobs") as HTMLInputElement).checked).toBe(false);
    const pick = async (label: string) => {
      await press(named("Job budget"));
      await press([...document.querySelectorAll('[role="option"]')].find((option) => option.textContent === label));
    };
    expect(named("Job budget")?.textContent).toContain("$5");
    await pick("$10");
    await pick("No limit");
    expect(sent).toEqual([
      { type: "buddies.jobs.set", budgetUsd: 10 },
      { type: "buddies.jobs.set", budgetUsd: 0 },
    ]);
  });
});
