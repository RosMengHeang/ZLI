import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { entryCommand, IN_HOST_BUNDLE } from "./hostBundle.js";

describe("entryCommand", () => {
  it("starts a part from its own bundle file when not inside zli-host.js", () => {
    expect(IN_HOST_BUNDLE).toBe(false);
    const here = dirname(fileURLToPath(import.meta.url));
    expect(entryCommand("daemon", "daemon-entry.js")).toEqual({ path: resolve(here, "daemon-entry.js"), args: [] });
    expect(entryCommand("runtime", "server-entry.js")).toEqual({ path: resolve(here, "server-entry.js"), args: [] });
  });
});
