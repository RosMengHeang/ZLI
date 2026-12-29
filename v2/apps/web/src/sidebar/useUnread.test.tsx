// @vitest-environment jsdom

import { useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import type { AgentSession } from "../sessions/sessions.js";
import { useUnread } from "./unread.js";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => window.localStorage.clear());

describe("useUnread", () => {
  it("survives a run of quick renders that each pass a new list of the same sessions", async () => {
    let version = 0;
    let status: AgentSession["status"] = "working";
    const listeners = new Set<() => void>();
    const publish = () => {
      version += 1;
      for (const listener of listeners) listener();
    };
    const subscribe = (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
    function View() {
      useSyncExternalStore(subscribe, () => version);
      const { unread } = useUnread([{ sessionId: "one", status }], undefined, true);
      return <p>{[...unread].join(" ")}</p>;
    }
    const element = document.createElement("div");
    const root = createRoot(element);
    root.render(<View />);
    await wait(20);

    // React throws error #185 once more than 50 renders in a row each leave another update waiting.
    for (let turn = 0; turn < 80; turn += 1) {
      publish();
      for (let step = 0; step < 4; step += 1) await Promise.resolve();
    }
    expect(element.textContent).toBe("");

    status = "ready";
    publish();
    await wait(20);
    expect(element.textContent).toBe("one");
    status = "working";
    publish();
    await wait(20);
    // The turn's message comes just after it starts.
    publish();
    await wait(20);
    expect(element.textContent).toBe("");
    root.unmount();
  });
});
