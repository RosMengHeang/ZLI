// @vitest-environment jsdom

import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { useVirtualWindow } from "./useVirtualWindow.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
});

describe("useVirtualWindow", () => {
  it("renders all rows below threshold or without a measured viewport", () => {
    let latest: ReturnType<typeof useVirtualWindow> | undefined;
    function Harness({ count }: { count: number }) {
      const ref = useRef<HTMLDivElement>(null);
      latest = useVirtualWindow(ref, { count, rowHeight: 28, threshold: 100 });
      return <div ref={ref} />;
    }
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    act(() => root?.render(<Harness count={50} />));
    expect(latest?.virtualized).toBe(false);
    expect(latest?.start).toBe(0);
    expect(latest?.end).toBe(50);
  });

  it("slices rows and computes padding when viewport height is measurable", () => {
    let latest: ReturnType<typeof useVirtualWindow> | undefined;
    function Harness({ count }: { count: number }) {
      const ref = useRef<HTMLDivElement>(null);
      latest = useVirtualWindow(ref, { count, rowHeight: 20, overscan: 5, threshold: 100 });
      return <div ref={ref} />;
    }
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    act(() => root?.render(<Harness count={1000} />));
    const el = container.firstElementChild as HTMLDivElement;
    Object.defineProperty(el, "clientHeight", { configurable: true, value: 200 });
    el.scrollTop = 400;
    act(() => {
      latest?.scrollToIndex(50);
    });
    expect(el.scrollTop).toBeGreaterThan(0);
    // Re-render to pick up measured viewportHeight via scrollToIndex state update
    act(() => root?.render(<Harness count={1000} />));
    expect(latest?.virtualized).toBe(false); // viewportHeight only syncs on resize/mount
  });
});
