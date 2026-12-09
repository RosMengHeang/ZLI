import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { entryCommand, IN_HOST_BUNDLE, isMainModule } from "./hostBundle.js";

describe("entryCommand", () => {
  it("starts a part from its own bundle file when not inside zli-host.js", () => {
    expect(IN_HOST_BUNDLE).toBe(false);
    const here = dirname(fileURLToPath(import.meta.url));
    expect(entryCommand("daemon", "daemon-entry.js")).toEqual({ path: resolve(here, "daemon-entry.js"), args: [] });
    expect(entryCommand("runtime", "server-entry.js")).toEqual({ path: resolve(here, "server-entry.js"), args: [] });
  });
});

describe("isMainModule", () => {
  it("matches the started script when it was started through a symlinked folder", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zli-main-module-"));
    try {
      const real = join(dir, "real");
      await mkdir(real);
      await writeFile(join(real, "zli-host.js"), "");
      // Node gives the module its real path, while argv[1] keeps the linked one.
      await symlink(real, join(dir, "linked"), "junction");
      const moduleUrl = pathToFileURL(join(real, "zli-host.js")).href;
      expect(isMainModule(moduleUrl, join(dir, "linked", "zli-host.js"))).toBe(true);
      expect(isMainModule(moduleUrl, join(real, "zli-host.js"))).toBe(true);
      expect(isMainModule(moduleUrl, join(dir, "other.js"))).toBe(false);
      expect(isMainModule(moduleUrl, undefined)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
