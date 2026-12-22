import { describe, expect, it } from "vitest";

import { linuxTrayShown } from "./linuxTray.js";

const missing = async () => "(false,)\n";

describe("linuxTrayShown", () => {
  it("finds no tray on stock GNOME, on Wayland or X11", async () => {
    const env = { XDG_CURRENT_DESKTOP: "ubuntu:GNOME" };
    expect(await linuxTrayShown({ ...env, XDG_SESSION_TYPE: "wayland" }, missing)).toBe(false);
    expect(await linuxTrayShown({ ...env, XDG_SESSION_TYPE: "x11" }, missing)).toBe(false);
  });

  it("trusts a registered tray, the older X11 tray, and a desktop that cannot be asked", async () => {
    const wayland = { XDG_CURRENT_DESKTOP: "GNOME", XDG_SESSION_TYPE: "wayland" };
    expect(await linuxTrayShown(wayland, async () => "(true,)\n")).toBe(true);
    expect(await linuxTrayShown({ XDG_CURRENT_DESKTOP: "i3", XDG_SESSION_TYPE: "x11" }, missing)).toBe(true);
    expect(await linuxTrayShown(wayland, () => Promise.reject(new Error("spawn gdbus ENOENT")))).toBe(true);
  });
});
