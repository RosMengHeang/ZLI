import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TrayHide } from "./TrayHide.js";

describe("TrayHide", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const setup = (destroyed = false) => {
    const calls: string[] = [];
    const window = { hide: () => calls.push("hide window"), isDestroyed: () => destroyed };
    return { calls, trayHide: new TrayHide(window, (shown) => calls.push(shown ? "show pages" : "hide pages")) };
  };

  it("takes the page off screen before the window goes", () => {
    const { calls, trayHide } = setup();
    trayHide.start();
    trayHide.start();
    expect(calls).toEqual(["hide pages", "hide pages"]);
    vi.runAllTimers();
    expect(calls).toEqual(["hide pages", "hide pages", "hide window"]);
    trayHide.cancel();
    expect(calls.at(-1)).toBe("show pages");
  });

  it("stays when it is opened again right after it was closed", () => {
    const { calls, trayHide } = setup();
    trayHide.start();
    trayHide.cancel();
    vi.runAllTimers();
    expect(calls).toEqual(["hide pages", "show pages"]);
  });

  it("leaves a destroyed window alone", () => {
    const { calls, trayHide } = setup(true);
    trayHide.start();
    vi.runAllTimers();
    expect(calls).toEqual(["hide pages"]);
  });
});
