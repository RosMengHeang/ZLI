// @vitest-environment jsdom

import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";

import { useExternalStore } from "./useExternalStore.js";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function createStore() {
  let value = 0;
  const listeners = new Set<() => void>();
  return {
    listeners,
    read: () => value,
    publish() {
      value += 1;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

it("survives long bursts from several stores while an effect sets state after every render", async () => {
  const [first, second, third] = [createStore(), createStore(), createStore()];
  const stores = [first, second, third];
  function View() {
    const total =
      useExternalStore(first.subscribe, first.read) +
      useExternalStore(second.subscribe, second.read) +
      useExternalStore(third.subscribe, third.read);
    const [seen, setSeen] = useState({ total: 0 });
    useEffect(() => setSeen({ total }), [total]);
    return (
      <p>
        {total} {seen.total}
      </p>
    );
  }
  const element = document.createElement("div");
  const root = createRoot(element);
  root.render(<View />);
  await wait(20);
  for (let turn = 0; turn < 300; turn += 1) {
    for (const store of stores) {
      store.publish();
      for (let step = 0; step < 4; step += 1) await Promise.resolve();
    }
    // Answers that arrive as messages of their own, not only ones that settle together.
    if (turn % 40 === 0) await wait(0);
  }
  await wait(50);
  expect(element.textContent).toBe("900 900");
  root.unmount();
  expect(stores.map((store) => store.listeners.size)).toEqual([0, 0, 0]);
});

it("renders a single update at once, and drops a waiting one when its component goes away", async () => {
  const store = createStore();
  let renders = 0;
  function View() {
    renders += 1;
    return <p>{useExternalStore(store.subscribe, store.read)}</p>;
  }
  const element = document.createElement("div");
  const root = createRoot(element);
  root.render(<View />);
  await wait(20);
  store.publish();
  for (let step = 0; step < 4; step += 1) await Promise.resolve();
  expect(element.textContent).toBe("1");

  for (let turn = 0; turn < 40; turn += 1) {
    store.publish();
    for (let step = 0; step < 4; step += 1) await Promise.resolve();
  }
  root.unmount();
  const before = renders;
  await wait(20);
  expect(renders).toBe(before);
});
