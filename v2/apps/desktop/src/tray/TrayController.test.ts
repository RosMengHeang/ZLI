import type { RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it, vi } from "vitest";

import { TrayController, type TrayMenuItem } from "./TrayController.js";

const routine = (paused: boolean) => ({
  routineId: "r1",
  buddyId: "b1",
  projectId: "p1",
  goal: "Run tests",
  trigger: { kind: "schedule", cron: "0 9 * * 1-5" },
  paused,
  failuresInRow: 0,
  seen: [],
  createdAt: "2026-11-15T09:00:00.000Z",
});
const state = (paused: boolean) => ({ routines: [routine(paused)], tasks: [] }) as unknown as RuntimeProjection;

function setup() {
  let menu: readonly TrayMenuItem[] = [];
  const tray = {
    setToolTip: vi.fn(),
    setMenu: vi.fn((items: readonly TrayMenuItem[]) => {
      menu = items;
    }),
    onClick: vi.fn(),
    notify: vi.fn(),
    destroy: vi.fn(),
  };
  const host = {
    createTray: vi.fn(() => tray),
    showWindow: vi.fn(),
    hideWindow: vi.fn(),
    checkForUpdates: vi.fn(),
    quit: vi.fn(),
    command: vi.fn(async () => ({})),
  };
  return { controller: new TrayController(host), host, tray, menu: () => menu };
}

describe("TrayController", () => {
  it("hides to the tray on close even without buddy routines", () => {
    const { controller, host, tray, menu } = setup();
    controller.update(undefined);
    expect(controller.active).toBe(true);
    expect(tray.setToolTip).toHaveBeenLastCalledWith("ZLI");
    expect(menu().map((item) => ("label" in item ? item.label : "---"))).toEqual([
      "Open ZLI",
      "---",
      "Check for Updates…",
      "Quit ZLI",
    ]);

    expect(controller.hideOnClose()).toBe(true);
    expect(controller.hideOnClose()).toBe(true);
    expect(host.hideWindow).toHaveBeenCalledTimes(2);
    expect(tray.notify).toHaveBeenCalledOnce();

    controller.destroy();
    expect(tray.destroy).toHaveBeenCalledOnce();
    expect(controller.active).toBe(false);
    expect(controller.hideOnClose()).toBe(false);
  });

  it("shows buddy controls when routines exist and keeps the tray when paused", () => {
    const { controller, tray, menu } = setup();
    controller.update(state(false));
    expect(tray.setToolTip).toHaveBeenLastCalledWith("ZLI · buddies are on");
    expect(menu().some((item) => "label" in item && item.label === "Pause all buddies")).toBe(true);

    controller.update(state(true));
    expect(controller.active).toBe(true);
    expect(tray.destroy).not.toHaveBeenCalled();
    expect(tray.setToolTip).toHaveBeenLastCalledWith("ZLI");
  });

  it("replaces the menu only when it would read differently", () => {
    const { controller, tray } = setup();
    controller.update(state(false));
    controller.update(state(false));
    expect(tray.setMenu).toHaveBeenCalledOnce();
    controller.update(state(true));
    expect(tray.setMenu).toHaveBeenCalledTimes(2);
  });

  it("opens, checks for updates and quits from the tray menu", () => {
    const { controller, host, menu } = setup();
    controller.update(undefined);
    const open = menu().find((item) => "label" in item && item.label === "Open ZLI");
    if (!open || !("click" in open)) throw new Error("No open item");
    open.click?.();
    expect(host.showWindow).toHaveBeenCalledOnce();

    const check = menu().find((item) => "label" in item && item.label === "Check for Updates…");
    if (!check || !("click" in check)) throw new Error("No update item");
    check.click?.();
    expect(host.checkForUpdates).toHaveBeenCalledOnce();

    const quit = menu().find((item) => "label" in item && item.label === "Quit ZLI");
    if (!quit || !("click" in quit)) throw new Error("No quit item");
    quit.click?.();
    expect(host.quit).toHaveBeenCalledOnce();
  });
});
