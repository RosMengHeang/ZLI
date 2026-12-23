// @vitest-environment jsdom
import type { RuntimeProjection } from "@zli-v2/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import type { ZliBridge } from "../runtime/bridge.js";
import { RuntimeProvider } from "../runtime/RuntimeProvider.js";
import { resetPullRequestStoreForTests, usePullRequestTriggers } from "./pullRequestStore.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => resetPullRequestStoreForTests());

it("leaves pull requests linked before the window opened to the poll, and checks a new one at once", async () => {
  const link = (id: number) => ({
    messageId: `m${id}`,
    threadId: "t1",
    role: "assistant",
    text: `Opened https://github.com/acme/app/pull/${id}`,
  });
  const at = (sequence: number, messages: unknown[]) =>
    ({
      projects: [],
      worktrees: [],
      threads: [{ threadId: "t1", worktreeId: "11111111-1111-4111-8111-111111111111" }],
      messages,
      lastSequence: sequence,
    }) as unknown as RuntimeProjection;
  let publish: (next: RuntimeProjection) => void = () => undefined;
  const bridge = {
    runtime: {
      getProjection: async () => at(1, [link(1)]),
      onProjection: (listener: typeof publish) => {
        publish = listener;
        return () => undefined;
      },
    },
  } as unknown as ZliBridge;
  const dispatch = vi.fn(async () => undefined);
  function Probe() {
    usePullRequestTriggers(dispatch);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <RuntimeProvider bridge={bridge}>
        <Probe />
      </RuntimeProvider>,
    ),
  );
  expect(dispatch).not.toHaveBeenCalled();
  await act(async () => publish(at(2, [link(1), link(2)])));
  expect(dispatch).toHaveBeenCalledTimes(1);
  await act(async () => root.unmount());
});
