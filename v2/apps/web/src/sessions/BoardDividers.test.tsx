// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BoardDividers } from "./BoardDividers.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
let grid: HTMLElement;
const onResize = vi.fn();

beforeEach(async () => {
  Object.assign(HTMLElement.prototype, { setPointerCapture: () => undefined });
  grid = document.createElement("div");
  grid.style.gridTemplateColumns = "400px 400px";
  document.body.append(grid);
  root = createRoot(grid);
  await act(async () =>
    root.render(<BoardDividers columns={2} rows={1} tall={0} scrolls={false} sizes={undefined} onResize={onResize} />),
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  onResize.mockReset();
});

const line = () => grid.querySelector('[role="separator"]') as HTMLElement;

function pointer(target: EventTarget, type: string, clientX: number, buttons = 1) {
  // jsdom has no PointerEvent.
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, buttons, clientX });
  target.dispatchEvent(Object.assign(event, { pointerId: 1 }));
}

describe("dragging the line between two chats", () => {
  it("saves the size when the line loses the pointer in the middle of the drag", () => {
    pointer(line(), "pointerdown", 400);
    pointer(line(), "pointermove", 420);
    pointer(line(), "lostpointercapture", 420);
    pointer(document.body, "pointermove", 440);
    pointer(document.body, "pointerup", 450, 0);
    expect(onResize.mock.calls).toEqual([[{ columns: [450, 350] }]]);
    expect(line().classList.contains("is-dragging")).toBe(false);
    pointer(document.body, "pointermove", 500);
    expect(grid.style.gridTemplateColumns).toContain("450fr");
  });

  it("ends at the last size drawn when the button was let go out of sight", () => {
    pointer(line(), "pointerdown", 400);
    pointer(line(), "pointermove", 440);
    pointer(document.body, "pointermove", 700, 0);
    expect(onResize.mock.calls).toEqual([[{ columns: [440, 360] }]]);
  });

  it("changes nothing on a click or a canceled drag", () => {
    pointer(line(), "pointerdown", 400);
    pointer(line(), "pointerup", 400, 0);
    pointer(line(), "pointerdown", 400);
    pointer(line(), "pointermove", 440);
    pointer(line(), "pointercancel", 440, 0);
    expect(onResize).not.toHaveBeenCalled();
    expect(grid.style.gridTemplateColumns).toBe("400px 400px");
  });
});
