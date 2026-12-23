import { needsYou, type RuntimeProjection } from "@zli-v2/contracts";

import { CHECK_FOR_UPDATES } from "../app/appMenu.js";

export type TrayMenuItem = { label: string; enabled?: boolean; click?: () => void } | { type: "separator" };

export type TrayLike = {
  setToolTip(text: string): void;
  setMenu(items: readonly TrayMenuItem[]): void;
  onClick(listener: () => void): void;
  /** Shows a one-time note, where the platform has one. */
  notify?(title: string, body: string): void;
  destroy(): void;
};

export type TrayHost = {
  createTray(): TrayLike;
  showWindow(): void;
  hideWindow(): void;
  checkForUpdates(): void;
  quit(): void;
  command(command: Record<string, unknown>): Promise<unknown>;
};

/**
 * The tray icon that keeps ZLI running in the background when the window is closed.
 * Quit in its menu always stops everything.
 */
export class TrayController {
  private tray: TrayLike | undefined;
  private noted = false;
  private shown = "";

  constructor(private readonly host: TrayHost) {}

  get active(): boolean {
    return this.tray !== undefined;
  }

  update(projection: RuntimeProjection | undefined): void {
    if (!this.tray) {
      this.tray = this.host.createTray();
      this.tray.onClick(() => this.host.showWindow());
    }
    const waiting = needsYou(projection ?? {}).length;
    const routines = projection?.routines ?? [];
    const hasRoutines = routines.length > 0;
    const paused = projection?.buddySettings?.paused ?? false;
    const buddiesActive = !paused && routines.some((routine) => !routine.paused);
    // Called for every runtime event, many a second while a reply streams. Replacing the menu also closes it if open.
    const shown = `${waiting}:${hasRoutines}:${paused}:${buddiesActive}`;
    if (shown === this.shown) return;
    this.shown = shown;
    this.tray.setToolTip(
      waiting > 0
        ? `ZLI · ${waiting} need${waiting === 1 ? "s" : ""} you`
        : buddiesActive
          ? "ZLI · buddies are on"
          : "ZLI",
    );
    const items: TrayMenuItem[] = [{ label: "Open ZLI", click: () => this.host.showWindow() }];
    if (waiting > 0 || hasRoutines) {
      items.push({
        label: waiting > 0 ? `Needs you (${waiting})` : "Nothing needs you",
        enabled: waiting > 0,
        click: () => this.host.showWindow(),
      });
    }
    if (hasRoutines) {
      items.push(
        { type: "separator" },
        {
          label: paused ? "Resume buddies" : "Pause all buddies",
          click: () => void this.host.command({ type: paused ? "buddies.resume" : "buddies.pause" }),
        },
      );
    }
    items.push(
      { type: "separator" },
      { label: CHECK_FOR_UPDATES, click: () => this.host.checkForUpdates() },
      { label: "Quit ZLI", click: () => this.host.quit() },
    );
    this.tray.setMenu(items);
  }

  /** The window is closing. Returns true when it was hidden to the tray instead. */
  hideOnClose(): boolean {
    if (!this.tray) return false;
    this.host.hideWindow();
    if (!this.noted) {
      this.noted = true;
      this.tray.notify?.("ZLI is still running", "ZLI keeps running in the tray. Quit from the tray menu to stop it.");
    }
    return true;
  }

  destroy(): void {
    this.tray?.destroy();
    this.tray = undefined;
    this.shown = "";
  }
}
