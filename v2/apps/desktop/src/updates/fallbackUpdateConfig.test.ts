import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ensureUpdateConfigPath, FALLBACK_APP_UPDATE_YML } from "./fallbackUpdateConfig.js";

const dirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "zli-update-cfg-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("ensureUpdateConfigPath", () => {
  it("returns undefined for unpackaged development builds", () => {
    const resourcesPath = makeTempDir();
    const fallbackDir = makeTempDir();
    expect(ensureUpdateConfigPath({ resourcesPath, fallbackDir, isPackaged: false })).toBeUndefined();
  });

  it("returns undefined when the bundled app-update.yml is already present", () => {
    const resourcesPath = makeTempDir();
    const fallbackDir = makeTempDir();
    writeFileSync(join(resourcesPath, "app-update.yml"), "provider: github\n", "utf8");
    expect(ensureUpdateConfigPath({ resourcesPath, fallbackDir, isPackaged: true })).toBeUndefined();
  });

  it("writes and returns a fallback app-update.yml when the bundled file is missing", () => {
    const resourcesPath = makeTempDir();
    const fallbackDir = join(makeTempDir(), "nested-user-data");
    const result = ensureUpdateConfigPath({ resourcesPath, fallbackDir, isPackaged: true });

    const expectedPath = join(fallbackDir, "app-update.yml");
    expect(result).toBe(expectedPath);
    expect(readFileSync(expectedPath, "utf8")).toBe(FALLBACK_APP_UPDATE_YML);
  });

  it("points at the same release feed as electron-builder.yml", () => {
    const builderConfig = readFileSync(new URL("../../electron-builder.yml", import.meta.url), "utf8");
    const publish = /^publish:\n((?:[ \t]+.*\n)+)/mu.exec(builderConfig)?.[1] ?? "";
    for (const line of publish.split("\n").map((entry) => entry.trim())) {
      if (line) expect(FALLBACK_APP_UPDATE_YML.split("\n")).toContain(line);
    }
    expect(publish).toContain("provider: github");
  });
});
