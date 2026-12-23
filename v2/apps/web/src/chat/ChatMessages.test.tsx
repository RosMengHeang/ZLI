// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";

import { WorkingStatus } from "./ChatMessages.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

it("tells a screen reader when work starts and when the agent needs the person, not each step", async () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const heard = async (label: string, state: "working" | "command" | "waiting") => {
    await act(async () => root.render(<WorkingStatus label={label} live={false} state={state} />));
    return container.querySelector('[role="status"]')?.textContent;
  };
  expect(await heard("Working", "working")).toBe("Working");
  expect(await heard("Run the tests", "command")).toBe("Working");
  expect(await heard("Codex is waiting for you", "waiting")).toBe("Codex is waiting for you");
  await act(async () => root.unmount());
});
