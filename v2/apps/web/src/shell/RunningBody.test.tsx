// @vitest-environment jsdom

import { useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";

import { RunningBody } from "./OverviewCards.js";
import type { RunningEntry } from "./running.js";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it("survives a run of quick renders that each pass a new list, and forgets a stop once its entry ends", async () => {
  let version = 0;
  let status: RunningEntry["status"] = "running";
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
    const entries: RunningEntry[] = [{ id: "dev", icon: "terminal", name: "npm run dev", status, terminalId: "t1" }];
    return <RunningBody entries={entries} onOpenUrl={() => undefined} onStop={async () => undefined} />;
  }
  const element = document.createElement("div");
  document.body.append(element);
  const root = createRoot(element);
  const stop = () => element.querySelector<HTMLButtonElement>(".ov-stop");
  root.render(<View />);
  await wait(20);
  stop()?.click();
  await wait(20);
  const stopping = stop()?.outerHTML;

  // React throws error #185 once more than 50 renders in a row each leave another update waiting.
  for (let turn = 0; turn < 80; turn += 1) {
    publish();
    for (let step = 0; step < 4; step += 1) await Promise.resolve();
  }
  await wait(20);
  expect(stop()?.outerHTML).toBe(stopping);

  status = "exited";
  publish();
  await wait(20);
  expect(stop()).toBeNull();
  status = "running";
  publish();
  await wait(20);
  expect(stop()).not.toBeNull();
  expect(stop()?.outerHTML).not.toBe(stopping);
  root.unmount();
  element.remove();
});
