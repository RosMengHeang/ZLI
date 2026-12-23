import { describe, expect, it } from "vitest";

import { linuxTrayShown } from "./linuxTray.js";

const missing = async () => "(false,)\n";

describe("linuxTrayShown", () => {
  it("finds no tray on stock GNOME, on Wayland or X11", async () => {
    const env = { XDG_CURRENT_DESKTOP: "ubuntu:GNOME" };
    expect(await linuxTrayShown({ ...env, DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" }, missing)).toBe(false);
    expect(await linuxTrayShown({ ...env, DISPLAY: ":0" }, missing)).toBe(false);
  });

  it("trusts a registered tray, the older X11 tray, and a desktop that cannot be asked", async () => {
    const wayland = { XDG_CURRENT_DESKTOP: "GNOME", WAYLAND_DISPLAY: "wayland-0" };
    expect(await linuxTrayShown(wayland, async () => "(true,)\n")).toBe(true);
    expect(await linuxTrayShown({ DISPLAY: ":0", XDG_SESSION_TYPE: "tty" }, missing)).toBe(true);
    expect(await linuxTrayShown(wayland, () => Promise.reject(new Error("spawn gdbus ENOENT")))).toBe(true);
  });
});
