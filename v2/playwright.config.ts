import { readdirSync } from "node:fs";
import { defineConfig } from "@playwright/test";

import { secondsOf, slowestFirst, splitShards } from "./scripts/ci/shards.mjs";

// The specs skip unless ZLI_RUN_E2E is 1, so other runners that collect test files never start Electron.
// Running Playwright itself means the Electron tests are wanted. Set ZLI_RUN_E2E=0 to skip them anyway.
process.env.ZLI_RUN_E2E ??= "1";

// CI sets ZLI_E2E_SHARD=1/3 to run one of three equal parts. Playwright's own --shard counts tests, not how long
// they take, and left one part a minute and a half longer than the other.
const [shard = 1, shards = 1] = (process.env.ZLI_E2E_SHARD || "1/1").split("/").map(Number);
const specs = splitShards(
  "e2e",
  readdirSync(new URL("./tests/e2e", import.meta.url)).filter((file) => file.endsWith(".spec.ts")),
  shards,
)[shard - 1];
if (!specs) throw new Error(`ZLI_E2E_SHARD=${process.env.ZLI_E2E_SHARD} is not a part such as 1/3.`);
const matching = (files: string[]) => files.map((file) => `**/${file}`);

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: true,
  globalSetup: "./tests/e2e/global-setup.ts",
  timeout: 90_000,
  expect: { timeout: 15_000 },
  // Each test launches its own app with its own database and profile, so two run at once. GitHub's macOS
  // runners have 3 cores: with two apps at a time there, the last specs of the 70-odd ran out of time waiting for
  // a window, so macOS CI runs one at a time.
  workers: process.env.CI && process.platform === "darwin" ? 1 : 2,
  // A shared CI runner sometimes stalls long enough that an app's first window or a shell's prompt misses its
  // wait. A test that fails is run once more there: one that passes then is reported as flaky in the log, while
  // a real failure still fails both times. Local runs never retry.
  retries: process.env.CI ? 1 : 0,
  reporter: [["list"]],
  // Projects start in this order, so the journeys of a minute or more never start last and run on alone.
  projects: [
    { name: "long", testMatch: matching(slowestFirst("e2e", specs).filter((file) => secondsOf("e2e", file) >= 30)) },
    { name: "journey", testMatch: matching(specs.filter((file) => secondsOf("e2e", file) < 30)) },
  ],
  use: {
    reducedMotion: "reduce",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
  },
});
