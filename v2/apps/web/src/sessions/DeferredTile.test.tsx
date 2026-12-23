// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DeferredTile } from "./DeferredTile.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("opens the focused tile at once and the others one at a time", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const board = (ids: string[], active: string) =>
    ids.map((id) => (
      <DeferredTile
        key={id}
        sessionId={id}
        title={id}
        tall={false}
        corners={{ left: false, right: false }}
        now={id === active}
      >
        {() => <p>{id}</p>}
      </DeferredTile>
    ));
  const opened = () => [...container.querySelectorAll("p")].map((node) => node.textContent);
  const tick = () => act(async () => void vi.advanceTimersByTime(16));

  await act(async () => root.render(board(["a", "b", "c", "d"], "c")));
  expect(opened()).toEqual(["c"]);
  expect(container.querySelectorAll(".is-waiting")).toHaveLength(3);
  await tick();
  expect(opened()).toEqual(["a", "c"]);
  // Focus skips the line, and a tile that leaves the board gives up its place.
  await act(async () => root.render(board(["a", "c", "d"], "d")));
  expect(opened()).toEqual(["a", "c", "d"]);
  await act(async () => root.render(board(["a", "c", "d", "e"], "a")));
  await tick();
  expect(opened()).toEqual(["a", "c", "d", "e"]);
  await act(async () => root.unmount());
});
