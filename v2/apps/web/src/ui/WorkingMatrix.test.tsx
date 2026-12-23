// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { MatrixState } from "./WorkingMatrix.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let reduced = false;

/** The module reads the motion setting once, when it loads, so each test loads it fresh. */
async function mount(state: MatrixState) {
  vi.resetModules();
  const { WorkingMatrix } = await import("./WorkingMatrix.js");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const show = (next: MatrixState) => act(async () => root.render(<WorkingMatrix state={next} />));
  await show(state);
  const mark = container.querySelector(".working-matrix") as HTMLElement;
  return { mark, show, unmount: () => act(async () => root.unmount()) };
}

const strip = (mark: HTMLElement) => mark.querySelector("b")?.style.transform;

/** The lit cells as four rows, read back from where the dots were put. */
function drawn(mark: HTMLElement): string {
  const cells = new Array<string>(16).fill(".");
  for (const dot of mark.querySelectorAll("i")) {
    const [x, y] = [...dot.style.transform.matchAll(/\* (\d)/gu)].map((match) => Number(match[1]));
    if (Number(dot.style.opacity) > 0) cells[(y ?? 0) * 4 + (x ?? 0)] = "#";
  }
  return [0, 4, 8, 12].map((at) => cells.slice(at, at + 4).join("")).join(" ");
}

beforeEach(() => {
  vi.useFakeTimers();
  reduced = false;
  vi.stubGlobal("matchMedia", () => ({ matches: reduced, addEventListener: () => {} }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe("WorkingMatrix", () => {
  it("never lights more cells than it has dots", async () => {
    const { patterns } = await import("./WorkingMatrix.js");
    for (const { frames } of Object.values(patterns)) for (const frame of frames) expect(frame.length).toBeLessThan(9);
  });

  it("loops while the agent works, travels to the next state, and stops the clock once it has settled", async () => {
    const { mark, show, unmount } = await mount("thinking");
    const before = strip(mark);
    vi.advanceTimersByTime(1_000);
    expect(strip(mark)).not.toBe(before);
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(vi.getTimerCount()).toBe(0);
    hidden.mockRestore();
    document.dispatchEvent(new Event("visibilitychange"));
    expect(vi.getTimerCount()).toBe(1);
    await show("done");
    expect(mark.hasAttribute("data-moving")).toBe(true);
    vi.advanceTimersByTime(400);
    expect(mark.hasAttribute("data-moving")).toBe(false);
    expect(drawn(mark)).toBe("...# #.## ###. .#..");
    expect(vi.getTimerCount()).toBe(0);
    await unmount();
  });

  it("holds a working pattern through steps too short to see", async () => {
    const { mark, show, unmount } = await mount("reading");
    await show("command");
    await show("writing");
    expect(mark.hasAttribute("data-moving")).toBe(false);
    vi.advanceTimersByTime(700);
    expect(mark.hasAttribute("data-moving")).toBe(true);
    await unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shows each state's still shape with reduced motion, and never starts the clock", async () => {
    reduced = true;
    const { mark, show } = await mount("command");
    expect(drawn(mark)).toBe("#... .#.. #... ..##");
    await show("waiting");
    expect(drawn(mark)).toBe(".##. .##. .... .##.");
    expect(vi.getTimerCount()).toBe(0);
  });
});
