// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { updateAppSettings } from "../settings/appSettings.js";
import { BuddyAvatar } from "./BuddyAvatar.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

/** Everything it watches is in view, reported a moment later as a browser does. */
const watched = new Set<Element>();
class Observer {
  constructor(private readonly report: (changes: { target: Element; isIntersecting: boolean }[]) => void) {}
  observe(target: Element) {
    watched.add(target);
    setTimeout(() => this.report([{ target, isIntersecting: true }]), 0);
  }
  unobserve(target: Element) {
    watched.delete(target);
  }
}

const PAGE = [..."abcdefghijk"];

let reduced = false;
let hidden = false;
const reducedListeners = new Set<() => void>();
let root: Root;
let host: HTMLElement;

function setReduced(next: boolean) {
  reduced = next;
  act(() => {
    for (const listener of reducedListeners) listener();
  });
}
function setHidden(next: boolean) {
  hidden = next;
  document.dispatchEvent(new Event("visibilitychange"));
}
function animate(on: boolean) {
  act(() => updateAppSettings((current) => ({ ...current, animateTeammates: on })));
  // jsdom reports the saved setting from a timer of its own.
  vi.advanceTimersByTime(0);
}
const show = (large: number) =>
  act(() =>
    root.render(PAGE.slice(0, large).map((id) => <BuddyAvatar key={id} buddy="sky" size={64} mood="working" />)),
  );
const play = () => vi.advanceTimersByTime(500);
const drawnInFull = () => host.querySelectorAll('[data-live=""] > canvas').length;
const movedLightly = () => host.querySelectorAll('[data-live="light"]').length;

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "performance"],
  });
  vi.stubGlobal("IntersectionObserver", Observer);
  vi.stubGlobal("matchMedia", () => ({
    matches: reduced,
    addEventListener: (_: string, listener: () => void) => reducedListeners.add(listener),
    removeEventListener: (_: string, listener: () => void) => reducedListeners.delete(listener),
  }));
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  // A canvas that takes every call and draws nothing.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement) {
    return new Proxy({ canvas: this } as object, {
      get: (target, key) => (key === "canvas" ? this : (Reflect.get(target, key) ?? (() => undefined))),
    }) as never;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  reduced = false;
  hidden = false;
  animate(true);
  Reflect.deleteProperty(document, "hidden");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("buddy stage", () => {
  it("runs nothing in a hidden window, with motion off, or once the buddies are gone", () => {
    show(2);
    play();
    expect(drawnInFull()).toBe(2);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    setHidden(true);
    expect(vi.getTimerCount()).toBe(0);
    // A buddy that leaves meanwhile does not start the clock again.
    show(1);
    expect(vi.getTimerCount()).toBe(0);
    setHidden(false);
    show(2);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    const stopped = () => {
      expect(vi.getTimerCount()).toBe(0);
      expect(watched.size).toBe(0);
      expect(host.querySelectorAll("canvas, [data-live]")).toHaveLength(0);
    };
    animate(false);
    stopped();
    animate(true);
    play();
    expect(drawnInFull()).toBe(2);

    setReduced(true);
    stopped();
    setReduced(false);
    play();
    expect(drawnInFull()).toBe(2);

    show(0);
    stopped();
  });

  it("draws a whole buddy page in full, and comes back to that when a crowd leaves", () => {
    // The list's primary, the page's header, an empty chat, the look editor and its six bodies.
    show(10);
    play();
    expect(drawnInFull()).toBe(10);
    show(11);
    play();
    expect(drawnInFull()).toBe(0);
    expect(movedLightly()).toBe(11);
    show(10);
    play();
    expect(drawnInFull()).toBe(10);
  });
});
