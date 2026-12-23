// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

import { pageBounds, RunPreviews } from "./RunPreviews.js";
import type { RunView } from "./runView.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe("pageBounds", () => {
  const place = { left: 40.4, top: 205.5, right: 716.6, bottom: 803.5 };

  it("fills the place, inside its border, for a page that is wider", () => {
    expect(pageBounds(place, 1_280)).toEqual({ x: 41, y: 206, width: 675, height: 597 });
  });

  it("centers a narrower page at its own width", () => {
    expect(pageBounds(place, 390)).toEqual({ x: 183, y: 206, width: 390, height: 597 });
  });
});

describe("RunPreviews", () => {
  it("shows what a stopped preview command printed", async () => {
    const dispatch = vi.fn(async () => ({
      protocolVersion: 1,
      accepted: true,
      result: {
        terminalId: "00000000-0000-4000-8000-000000000001",
        text: "Cannot find module 'vite'\n",
        truncated: false,
      },
    }));
    const run = {
      index: 1,
      sessionId: "s1",
      name: "Codex",
      state: "done",
      worktree: { worktreeId: "00000000-0000-4000-8000-000000000101", status: "ready" },
    } as unknown as RunView;
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () =>
      root.render(
        <RunPreviews
          bridge={undefined}
          runs={[run]}
          previews={[{ kind: "failed", message: "The preview command stopped." }]}
          terminals={new Map([[1, "00000000-0000-4000-8000-000000000001"]])}
          dispatch={dispatch as never}
          errors={new Map()}
          starting={new Set()}
          hideAgents={false}
          onStart={vi.fn()}
          onOpen={vi.fn()}
          onKeep={vi.fn()}
        />,
      ),
    );
    expect(container.querySelector("pre")?.textContent).toBe("Cannot find module 'vite'");
    expect(container.textContent).toContain("Try again");
    act(() => root.unmount());
  });
});
