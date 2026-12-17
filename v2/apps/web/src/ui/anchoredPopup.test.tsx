// @vitest-environment jsdom

import { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";

import { useAnchoredPlacement, usePopupOver } from "./anchoredPopup.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const rect = (left: number, top: number, width: number, height: number) =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top }) as DOMRect;

function Popup({ open, at }: { open: boolean; at: DOMRect }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  useAnchoredPlacement(open, trigger, popup, { prefer: "above", align: "start", gap: 6, edge: 8 });
  return (
    <>
      <button
        type="button"
        ref={(node) => {
          trigger.current = node;
          if (node) node.getBoundingClientRect = () => at;
        }}
      />
      {open ? <div ref={popup} /> : null}
    </>
  );
}

function Surface({ box, onOver }: { box: DOMRect; onOver(over: boolean): void }) {
  const ref = useRef<HTMLDivElement>(null);
  const over = usePopupOver(ref);
  onOver(over);
  return (
    <div
      ref={(node) => {
        ref.current = node;
        if (node) node.getBoundingClientRect = () => box;
      }}
    />
  );
}

afterEach(() => document.body.replaceChildren());

describe("usePopupOver", () => {
  it("says a native view must step aside only while an open popup overlaps it", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    let over = false;
    const draw = (open: boolean, at: DOMRect) =>
      act(async () =>
        root.render(
          <>
            <Surface box={rect(600, 0, 400, 700)} onOver={(value) => (over = value)} />
            <Popup open={open} at={at} />
          </>,
        ),
      );
    await draw(false, rect(620, 500, 100, 28));
    expect(over).toBe(false);
    await draw(true, rect(620, 500, 100, 28));
    expect(over).toBe(true);
    await draw(false, rect(620, 500, 100, 28));
    expect(over).toBe(false);
    // A popup far from the surface leaves it showing.
    await draw(true, rect(40, 500, 100, 28));
    expect(over).toBe(false);
    await act(async () => root.unmount());
  });
});
