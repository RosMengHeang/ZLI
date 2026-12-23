// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TooltipLayer } from "./Tooltip.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  vi.useRealTimers();
  document.body.replaceChildren();
});

/** Hovers a 34px button at (20, `top`) and returns the tooltip, which jsdom measures as 0 by 0. */
function hover(top: number, side?: "top", align?: "end") {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root?.render(<TooltipLayer />));
  const button = document.createElement("button");
  button.dataset.tooltip = "New chat";
  if (side) button.dataset.tooltipSide = side;
  if (align) button.dataset.tooltipAlign = align;
  button.getBoundingClientRect = () => new DOMRect(20, top, 34, 34);
  document.body.append(button);
  act(() => {
    button.dispatchEvent(new Event("pointerover", { bubbles: true }));
    vi.advanceTimersByTime(1000);
  });
  return document.querySelector<HTMLElement>('[role="tooltip"]')?.style;
}

describe("TooltipLayer", () => {
  it("opens below by default", () => {
    expect(hover(100)?.top).toBe("140px");
  });

  it("opens above when asked, so it stays off what sits below", () => {
    expect(hover(100, "top")?.top).toBe("94px");
  });

  it("drops below when there is no room above", () => {
    expect(hover(10, "top")?.top).toBe("50px");
  });

  it("centers on the button by default", () => {
    expect(hover(100)?.left).toBe("37px");
  });

  it("ends at the button's right edge when end-aligned, so it stays inside the pane", () => {
    expect(hover(100, "top", "end")?.left).toBe("54px");
  });

  it("opens above when the desktop browser page sits right under the button", () => {
    const page = document.createElement("div");
    page.dataset.nativeView = "";
    page.getBoundingClientRect = () => new DOMRect(0, 140, 600, 400);
    document.body.append(page);
    expect(hover(100)?.top).toBe("94px");
  });

  it("still opens below over a browser panel whose page is hidden", () => {
    const page = document.createElement("div");
    page.getBoundingClientRect = () => new DOMRect(0, 140, 600, 400);
    document.body.append(page);
    expect(hover(100)?.top).toBe("140px");
  });
});
