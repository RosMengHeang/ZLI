// @vitest-environment jsdom

import type { DesktopWarning, DesktopWarningAnswer } from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import type { ZliBridge } from "../runtime/bridge.js";
import { DesktopWarnings } from "./DesktopWarnings.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

const quit: DesktopWarning = {
  requestId: "00000000-0000-4000-8000-000000000001",
  tone: "caution",
  title: "Quit ZLI?",
  message: "2 agents are still working.",
  confirmLabel: "Quit anyway",
};
const remove: DesktopWarning = {
  requestId: "00000000-0000-4000-8000-000000000002",
  tone: "danger",
  title: "Delete trial-vm on E2B?",
  message: "This permanently deletes the machine and its disk.",
  note: "E2B sandbox: sbx_123",
  confirmLabel: "Delete sandbox",
};

async function render(current?: DesktopWarning) {
  const shown: string[] = [];
  const answers: DesktopWarningAnswer[] = [];
  let listener: ((warning: DesktopWarning | undefined) => void) | undefined;
  const bridge = {
    warnings: {
      current: async () => current,
      shown: async (requestId: string) => void shown.push(requestId),
      answer: async (answer: DesktopWarningAnswer) => void answers.push(answer),
      onRequest: (next: (warning: DesktopWarning | undefined) => void) => {
        listener = next;
        return () => {
          listener = undefined;
        };
      },
    },
  } as unknown as ZliBridge;
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(<DesktopWarnings bridge={bridge} />));
  return { shown, answers, emit: (warning?: DesktopWarning) => act(async () => listener?.(warning)) };
}

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const press = (text: string) =>
  act(async () =>
    [...document.querySelectorAll<HTMLElement>("button")].find((button) => button.textContent === text)?.click(),
  );

describe("DesktopWarnings", () => {
  it("shows the question, says so, and sends a yes", async () => {
    const { shown, answers, emit } = await render();
    expect(dialog()).toBeNull();
    await emit(quit);
    expect(shown).toEqual([quit.requestId]);
    expect(dialog()?.className).toContain("is-caution");
    expect(document.activeElement?.textContent).toBe("Cancel");
    await press("Quit anyway");
    expect(answers).toEqual([{ requestId: quit.requestId, confirmed: true }]);
    expect(dialog()).toBeNull();
  });

  it("warns in red about a delete and names what goes", async () => {
    const { emit } = await render();
    await emit(remove);
    expect(dialog()?.className).toContain("is-danger");
    expect(dialog()?.querySelector("code")?.textContent).toBe("E2B sandbox: sbx_123");
  });

  it("takes Escape as a no", async () => {
    const { answers, emit } = await render();
    await emit(quit);
    await act(async () => {
      dialog()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(answers).toEqual([{ requestId: quit.requestId, confirmed: false }]);
  });

  it("picks up a question asked before the window loaded, and drops one that was settled elsewhere", async () => {
    const { shown, emit } = await render(quit);
    expect(shown).toEqual([quit.requestId]);
    expect(dialog()).not.toBeNull();
    await emit(undefined);
    expect(dialog()).toBeNull();
  });
});
