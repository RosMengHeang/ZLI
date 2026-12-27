// @vitest-environment jsdom

import type { ThreadMessageProjection } from "@zli-v2/contracts";
import { useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";

import { type OlderHistory, useOlderHistory } from "./olderHistory.js";

const threadId = "00000000-0000-4000-8000-000000000001";
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const message = (messageId: string, text = messageId): ThreadMessageProjection =>
  ({ messageId, threadId, role: "assistant", text }) as ThreadMessageProjection;

it("survives quick streaming after older messages were read, and keeps messages the cap drops", async () => {
  let kept = [message("m2"), message("m3")];
  const listeners = new Set<() => void>();
  const publish = (next: ThreadMessageProjection[]) => {
    kept = next;
    for (const listener of listeners) listener();
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const dispatch = async () =>
    ({ accepted: true, result: { messages: [message("m1")], more: false, lost: false } }) as never;
  let history: OlderHistory | undefined;
  function View() {
    history = useOlderHistory(
      dispatch,
      threadId,
      useSyncExternalStore(subscribe, () => kept),
    );
    return null;
  }
  const shown = () => history?.older.map((entry) => entry.messageId);
  const root = createRoot(document.createElement("div"));
  root.render(<View />);
  await wait(20);
  await history?.loadOlder();
  await wait(20);
  expect(shown()).toEqual(["m1"]);

  // React throws error #185 once more than 50 renders in a row each leave another update waiting.
  for (let turn = 0; turn < 80; turn += 1) {
    publish([message("m2"), message("m3", `word ${turn}`)]);
    for (let step = 0; step < 4; step += 1) await Promise.resolve();
  }
  await wait(20);
  expect(shown()).toEqual(["m1"]);

  publish([message("m3"), message("m4")]);
  await wait(20);
  expect(shown()).toEqual(["m1", "m2"]);
  root.unmount();
});
