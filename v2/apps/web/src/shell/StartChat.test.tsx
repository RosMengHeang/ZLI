// @vitest-environment jsdom

import { CommandId, EnvironmentId, ProjectId, type RuntimeProjection } from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import { GridEmptyState } from "./ShellStates.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const projection = {
  environment: {
    environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000001"),
    label: "Local",
    protocolVersion: 1,
    capabilities: {},
  },
  projects: [{ projectId: ProjectId.parse("00000000-0000-4000-8000-000000000010"), path: "C:/repo", name: "repo" }],
  worktrees: [],
  threads: [],
  terminals: [],
  browserTabs: [],
  attention: [],
  lastSequence: 1,
} as unknown as RuntimeProjection;

const bridge = {
  runtime: {
    getProjection: async () => projection,
    onProjection: () => () => undefined,
    dispatch: async () => ({
      commandId: CommandId.parse("00000000-0000-4000-8000-000000000099"),
      accepted: true,
      result: { accounts: [] },
    }),
  },
} as unknown as ZliBridge;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});

describe("the start screen's message box", () => {
  it("sends where a picked model runs, until its name is edited", async () => {
    const onStartChat = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <RuntimeProvider bridge={bridge}>
          <GridEmptyState
            projection={projection}
            project={undefined}
            closedCount={0}
            onOpenProject={() => undefined}
            onNewAgent={() => undefined}
            onStartChat={onStartChat}
          />
        </RuntimeProvider>,
      );
    });
    const box = document.querySelector<HTMLTextAreaElement>(".start-chat-input");
    if (!box) throw new Error("no message box");
    const replace = (text: string, start: number, end: number) =>
      act(async () => {
        box.setRangeText(text, start, end, "end");
        box.dispatchEvent(new Event("input", { bubbles: true }));
      });
    const send = () =>
      act(async () => {
        box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });

    const picked = "Ask @Claude Opus 5.6 · Droid · Work [droid/acct-work/opus] to check";
    await replace(picked, 0, 0);
    expect(box.value).not.toContain("Droid");
    await send();
    expect(onStartChat.mock.lastCall?.[0]).toBe(picked);

    await replace(picked, 0, 0);
    const at = box.value.indexOf("Opus");
    await replace("Sonnet", at, at + "Opus".length);
    expect(box.selectionStart).toBe(at + "Sonnet".length);
    await send();
    expect(onStartChat.mock.lastCall?.[0]).toBe("Ask @Claude Sonnet 5.6 to check");
  });
});
