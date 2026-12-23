// @vitest-environment jsdom
import type { RuntimeProjection, WorktreeProjection } from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider, useRuntimeSelector } from "../runtime/RuntimeProvider.js";
import { HandoffDialog, type HandoffRequest } from "./HandoffDialog.js";
import type { AgentSession } from "./sessions.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const id = (n: number) => `00000000-0000-4000-8000-0000000000d${n}`;
const worktree = { worktreeId: id(2), projectId: id(3), path: "/app", branch: "main", status: "ready" };
const thread = { threadId: id(1), worktreeId: id(2), provider: "codex", status: "stopped", capabilities: {} };
const projection = {
  environment: { environmentId: id(0) },
  projects: [],
  worktrees: [worktree],
  threads: [thread],
  terminals: [],
  browserTabs: [],
  attention: [],
  providers: [{ provider: "codex", displayName: "Codex", status: "found", path: "/bin/codex" }],
  messages: [{ messageId: "m1", threadId: id(1), role: "user", text: "Fix the login" }],
  activities: [],
  parkedThreads: [id(1)],
  lastSequence: 4,
} as unknown as RuntimeProjection;

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

/** The app opens the dialog only after the first projection arrived. */
function WhenLoaded({ children }: { children: React.ReactNode }) {
  return useRuntimeSelector((value) => value !== undefined) ? children : null;
}

describe("HandoffDialog", () => {
  it("hands a quiet chat over only once its steps are there", async () => {
    let answer: ((response: unknown) => void) | undefined;
    const bridge = {
      app: {},
      runtime: {
        dispatch: (request: { command: { type: string } }) =>
          new Promise((resolve) => {
            if (request.command.type === "thread.steps") answer = resolve;
            else resolve(undefined);
          }),
        getProjection: async () => projection,
        onProjection: () => () => undefined,
        onProjectionChange: () => () => undefined,
      },
    } as unknown as ZliBridge;
    const requests: HandoffRequest[] = [];
    const session = { sessionId: id(1), worktreeId: id(2), provider: "codex", mode: "chat", thread, threads: [thread] };
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root?.render(
        <RuntimeProvider bridge={bridge}>
          <WhenLoaded>
            <HandoffDialog
              projection={projection}
              session={session as unknown as AgentSession}
              worktree={worktree as unknown as WorktreeProjection}
              onClose={() => undefined}
              onSubmit={async (request) => {
                requests.push(request);
                return undefined;
              }}
            />
          </WhenLoaded>
        </RuntimeProvider>,
      ),
    );
    const until = async (check: () => boolean) => {
      for (let index = 0; index < 200 && !check(); index += 1)
        await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
      expect(check()).toBe(true);
    };
    const button = () =>
      [...document.querySelectorAll("button")].find((entry) => entry.textContent?.includes("Continue with"));
    await until(() => answer !== undefined);
    expect(button()?.disabled).toBe(true);
    await act(async () => {
      button()?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }));
    });
    expect(requests).toEqual([]);

    const activity = { activityId: "a1", threadId: id(1), kind: "command", title: "pnpm test", status: "failed" };
    answer?.({ accepted: true, result: { sequence: 4, activities: [activity] } });
    await until(() => button()?.disabled === false);
    await act(async () => button()?.click());
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(requests[0]?.message)).toContain("pnpm test");
  });
});
