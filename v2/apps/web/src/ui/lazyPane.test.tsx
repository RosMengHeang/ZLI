// @vitest-environment jsdom

import { act, Suspense, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi, onTestFinished } from "vitest";

import { ErrorBoundary } from "./ErrorBoundary.js";
import { lazyPane } from "./lazyPane.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
});

function Counter({ name }: { name: string }) {
  const [count, setCount] = useState(0);
  return (
    <button type="button" onClick={() => setCount(count + 1)}>
      {name} {count}
    </button>
  );
}

async function show(pane: ReturnType<typeof lazyPane<{ name: string }>>) {
  const host = document.createElement("div");
  root = createRoot(host);
  const Pane = pane;
  const render = (name: string) =>
    act(async () =>
      root?.render(
        <ErrorBoundary label="Pane">
          <Suspense fallback="Loading">
            <Pane name={name} />
          </Suspense>
        </ErrorBoundary>,
      ),
    );
  await render("first");
  return { host, render };
}

describe("lazyPane", () => {
  it("shows the pane as soon as its code is here, with no fallback, and keeps its state on later renders", async () => {
    let arrive: (component: typeof Counter) => void = () => undefined;
    const { host, render } = await show(lazyPane(() => new Promise<typeof Counter>((resolve) => (arrive = resolve))));
    expect(host.textContent).toBe("");
    await act(async () => arrive(Counter));
    expect(host.textContent).toBe("first 0");
    await act(async () => host.querySelector("button")?.click());
    await render("second");
    expect(host.textContent).toBe("second 1");
  });

  it("keeps the pane's place while its code loads", async () => {
    let arrive: (component: typeof Counter) => void = () => undefined;
    const { host } = await show(
      lazyPane(
        () => new Promise<typeof Counter>((resolve) => (arrive = resolve)),
        ({ name }) => <i>{name}</i>,
      ),
    );
    expect(host.innerHTML).toBe("<i>first</i>");
    await act(async () => arrive(Counter));
    expect(host.textContent).toBe("first 0");
  });

  it("renders at once when the code was preloaded", async () => {
    const pane = lazyPane(async () => Counter);
    await pane.preload();
    const host = document.createElement("div");
    root = createRoot(host);
    const Pane = pane;
    act(() => root?.render(<Pane name="ready" />));
    expect(host.textContent).toBe("ready 0");
  });

  it("falls back to the boundary when loading is slow, and hands a failed load to the error boundary", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const slow = await show(lazyPane(() => new Promise<typeof Counter>(() => undefined)));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
    expect(slow.host.textContent).toBe("Loading");
    act(() => root?.unmount());

    const failed = await show(lazyPane<{ name: string }>(() => Promise.reject(new Error("Gone"))));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(failed.host.textContent).toContain("Gone");
  });
});
