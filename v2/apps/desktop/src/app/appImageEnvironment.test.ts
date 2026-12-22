import { describe, expect, it } from "vitest";

import { leaveAppImage } from "./appImageEnvironment.js";

describe("leaveAppImage", () => {
  it("takes the mounted image out of what child processes inherit and keeps the person's own entries", () => {
    const mount = "/tmp/.mount_ZLIabc";
    const env: Record<string, string | undefined> = {
      APPIMAGE: "/home/me/ZLI.AppImage",
      APPDIR: mount,
      PATH: `${mount}:${mount}/usr/sbin:/usr/bin:/home/me/bin`,
      LD_LIBRARY_PATH: `${mount}/usr/lib`,
      XDG_DATA_DIRS: `${mount}/usr/share/:/usr/share/`,
    };
    leaveAppImage(env);
    expect(env).toEqual({
      APPIMAGE: "/home/me/ZLI.AppImage",
      APPDIR: mount,
      PATH: "/usr/bin:/home/me/bin",
      XDG_DATA_DIRS: "/usr/share/",
    });
  });

  it("leaves an installed build's environment alone", () => {
    const env = { APPDIR: "/usr", PATH: "/usr/bin", LD_LIBRARY_PATH: "/usr/lib" };
    leaveAppImage(env);
    expect(env).toEqual({ APPDIR: "/usr", PATH: "/usr/bin", LD_LIBRARY_PATH: "/usr/lib" });
  });
});
