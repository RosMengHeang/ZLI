import { readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { decide, readPackages } from "./changes.mjs";
import { appTests, splitShards } from "./shards.mjs";
import slowTests from "./slow-tests.json" with { type: "json" };

const v2 = fileURLToPath(new URL("../..", import.meta.url));
const packages = readPackages(v2);
const pullRequest = (files: string[], macLabel = false) => decide({ pullRequest: true, files, macLabel, packages });
const runners = (decision: { unit_matrix: string }) =>
  (JSON.parse(decision.unit_matrix) as { os: string }[]).map((runner) => runner.os);

describe("which jobs a pull request needs", () => {
  it("runs everything for the release gate", () => {
    const everything = decide({ pullRequest: false, files: [], macLabel: false, packages });

    expect(everything).toMatchObject({ run: true, build: true, mac: true, unit_paths: "" });
    expect(runners(everything)).toEqual(["ubuntu-24.04", "windows-latest", "windows-latest", "macos-latest"]);
  });

  it.each([
    "v2/pnpm-lock.yaml",
    "v2/vitest.config.ts",
    "v2/scripts/build.mjs",
    "v2/tests/e2e/quit.spec.ts",
    "v2/apps/web/package.json",
    "v2/apps/something-new/src/index.ts",
    "v2/something-new.txt",
    "package.json",
    ".github/workflows/v2-desktop.yml",
  ])("tests every package when %s changes beside a web file", (file) => {
    expect(pullRequest(["v2/apps/web/src/main.tsx", file])).toMatchObject({ run: true, build: true, unit_paths: "" });
  });

  it("tests a changed package, what depends on it, and the whole-repository tests", () => {
    const web = pullRequest(["v2/apps/web/src/main.tsx", "v2/README.md"]);
    expect(web).toMatchObject({ run: true, build: true, mac: false, unit_paths: "apps/web/ tests/ scripts/" });
    expect(runners(web)).toEqual(["ubuntu-24.04", "windows-latest"]);

    // The Codex provider is used only by the server.
    expect(pullRequest(["v2/packages/provider-codex/src/index.ts"]).unit_paths).toBe(
      "apps/server/ packages/provider-codex/ tests/ scripts/",
    );
    // Contracts reach every app, some of them through another package.
    for (const app of ["desktop", "mobile", "relay", "server", "web"])
      expect(pullRequest(["v2/packages/contracts/src/ids.ts"]).unit_paths).toContain(`apps/${app}/`);
  });

  it("skips the app build when nothing in the app changed", () => {
    expect(pullRequest(["v2/apps/server/src/main.test.ts"])).toMatchObject({ run: true, build: false });
    expect(pullRequest(["v2/apps/relay/src/worker.ts"])).toMatchObject({ run: true, build: false });
    expect(pullRequest(["v2/docs/guide.md", "v2/apps/mobile/src/App.tsx"])).toMatchObject({ run: false });
  });

  it("runs macOS for the label and for what the macOS app is made of", () => {
    expect(runners(pullRequest(["v2/apps/web/src/main.tsx"], true))).toContain("macos-latest");
    expect(runners(pullRequest(["v2/apps/desktop/electron-builder.yml"]))).toContain("macos-latest");
  });
});

describe("how CI splits its shards", () => {
  const specs = appTests(`${v2}/tests/e2e`);

  it.each([
    ["unit" as const, [...Object.keys(slowTests.unit), "apps/web/src/brandNew.test.tsx"], 2],
    ["e2e" as const, [...specs, "brand-new.spec.ts"], 2],
    ["e2e" as const, [...specs, "brand-new.spec.ts"], 3],
    ["e2e" as const, [...specs, "brand-new.spec.ts"], 4],
  ])("puts every %s file, new ones too, in exactly one shard", (kind, files, count) => {
    const shards = splitShards(kind, files, count);

    expect(shards).toHaveLength(count);
    expect(shards.flat().sort()).toEqual([...files].sort());
    // The order the files are found in differs between runners, and each one works out the split by itself.
    expect(splitShards(kind, [...files].reverse(), count)).toEqual(shards);
  });

  it("finds app tests in subfolders and under every name Playwright runs", async () => {
    const folder = await mkdtemp(join(tmpdir(), "zli-app-tests-"));
    try {
      await mkdir(join(folder, "sub"));
      for (const file of ["a.spec.ts", "sub/b.spec.ts", "c.test.ts", "d.spec.mts", "fixtures.ts"])
        await writeFile(join(folder, file), "");
      expect(appTests(folder).sort()).toEqual(["a.spec.ts", "c.test.ts", "d.spec.mts", "sub/b.spec.ts"]);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });

  it("lists only test files that exist", () => {
    const missing = [
      ...Object.keys(slowTests.e2e).filter((file) => !specs.includes(file)),
      ...Object.keys(slowTests.unit).filter(
        (file) => !readdirSync(`${v2}/${file.slice(0, file.lastIndexOf("/"))}`).includes(file.split("/").at(-1) ?? ""),
      ),
    ];

    expect(missing).toEqual([]);
  });
});
