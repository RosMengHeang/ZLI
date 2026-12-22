// @vitest-environment jsdom
import type { RuntimeEventEnvelope, RuntimeProjection, ThreadProjection } from "@zli-v2/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider, useRuntimeSelector } from "../runtime/RuntimeProvider.js";
import { ChatSteps, chatStepThreads } from "./ChatSteps.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const id = (n: number) => `00000000-0000-4000-8000-0000000000c${n}`;
const thread = (n: number, extra: object = {}) =>
  ({
    threadId: id(n),
    worktreeId: id(9),
    provider: "codex",
    status: "stopped",
    ...extra,
  }) as unknown as ThreadProjection;
const step = (n: number) => ({
  activityId: `${id(1)}:${n}`,
  threadId: id(1),
  kind: "command",
  title: `step ${n}`,
  status: "completed",
});

let root: Root | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

/** Stands in for the chat: it lists the steps it has the first time it is on screen, then live. */
const firstShown: number[] = [];
function Chat() {
  const count = useRuntimeSelector((projection) => projection?.activities?.length ?? 0);
  if (firstShown.length === 0) firstShown.push(count);
  return <p>{count} steps</p>;
}

async function shows(container: HTMLElement, text: string) {
  for (let index = 0; index < 200 && container.textContent !== text; index += 1)
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  expect(container.textContent).toBe(text);
}

describe("ChatSteps", () => {
  it("opens a quiet chat only once its steps are there, with a notice while they load", async () => {
    const projection = {
      environment: { environmentId: id(0) },
      projects: [],
      worktrees: [],
      threads: [thread(1)],
      terminals: [],
      browserTabs: [],
      attention: [],
      activities: [],
      parkedThreads: [id(1)],
      lastSequence: 4,
    } as unknown as RuntimeProjection;
    const answers: Array<(response: unknown) => void> = [];
    const bridge = {
      app: {},
      runtime: {
        dispatch: () => new Promise((resolve) => answers.push(resolve)),
        getProjection: async () => projection,
        onProjection: () => () => undefined,
        onProjectionChange: (_listener: (change: { envelope: RuntimeEventEnvelope }) => void) => () => undefined,
      },
    } as unknown as ZliBridge;
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root?.render(
        <RuntimeProvider bridge={bridge}>
          <WhenLoaded>
            <ChatSteps thread={thread(1)} projection={projection}>
              <Chat />
            </ChatSteps>
          </WhenLoaded>
        </RuntimeProvider>,
      ),
    );
    await shows(container, "Loading this chat");

    answers.shift()?.({ accepted: true, result: { sequence: 4, activities: [step(1), step(2)] } });
    await shows(container, "2 steps");
    expect(firstShown).toEqual([2]);
  });

  it("covers the threads the chat went through, its guests, and its helpers", () => {
    const threads = [
      thread(1),
      thread(2, { continues: id(1) }),
      thread(3, { joins: id(2) }),
      thread(4, { startedBy: id(2) }),
      thread(5, { startedBy: id(4) }),
      thread(6),
    ];
    expect(chatStepThreads(threads[1] as ThreadProjection, { threads, terminals: [] })).toEqual(
      [1, 2, 3, 4, 5].map(id),
    );
  });
});

/** The app shows chats only after the first projection arrived. */
function WhenLoaded({ children }: { children: React.ReactNode }) {
  return useRuntimeSelector((projection) => projection !== undefined) ? children : null;
}
