// @vitest-environment jsdom

import type { ThreadMessageProjection } from "@zli-v2/contracts";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";

import { type OlderHistory, useOlderHistory } from "./olderHistory.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const threadId = "00000000-0000-4000-8000-000000000020";
const message = (id: string, text = "words") =>
  ({ messageId: id, threadId, role: "assistant", text }) as unknown as ThreadMessageProjection;

it("draws the chat once per streamed word, and still joins messages that leave the kept ones", async () => {
  let draws = 0;
  let history: OlderHistory | undefined;
  const dispatch = async () =>
    ({
      commandId: threadId,
      accepted: true,
      result: { messages: [message("old")], more: false, lost: false },
    }) as never;
  function Probe({ kept }: { kept: readonly ThreadMessageProjection[] }) {
    draws += 1;
    history = useOlderHistory(dispatch, threadId, kept);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const show = (kept: ThreadMessageProjection[]) => act(async () => root.render(createElement(Probe, { kept })));
  await show([message("a"), message("b", "o")]);
  await show([message("a"), message("b", "on")]);
  draws = 0;
  for (let word = 0; word < 5; word += 1) await show([message("a"), message("b", `on ${word}`)]);
  expect(draws).toBe(5);

  await act(async () => history?.loadOlder());
  await show([message("b", "done"), message("c")]);
  expect(history?.older.map((entry) => entry.messageId)).toEqual(["old", "a"]);
  await act(async () => root.unmount());
});
