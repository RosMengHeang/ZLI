import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

// Windows CI runners start git several times slower than Linux or macOS, so the server tests that build
// real repositories can pass 5 seconds there. A timeout mid-git also leaves the folder locked (EBUSY).
// Using threads with a bounded worker count also avoids Windows fork-spawn and NTFS/Defender contention.
const isWindows = process.platform === "win32";
const windowsWorkers = Math.min(8, Math.max(2, availableParallelism()));

export default defineConfig({
  test: {
    exclude: ["**/node_modules/**", "**/dist/**", "tests/e2e/**"],
    ...(isWindows
      ? {
          pool: "threads",
          maxWorkers: windowsWorkers,
          testTimeout: 30_000,
          hookTimeout: 30_000,
        }
      : {}),
  },
});
