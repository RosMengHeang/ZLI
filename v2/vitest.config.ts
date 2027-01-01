import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";

import { slowestFirst, splitShards } from "./scripts/ci/shards.mjs";

// Windows CI runners start git several times slower than Linux or macOS, so the server tests that build
// real repositories can pass 5 seconds there. A timeout mid-git also leaves the folder locked (EBUSY).
const isWindows = process.platform === "win32";
const windowsWorkers = Math.min(8, Math.max(2, availableParallelism()));

/** Shares the files out by how long they take, and starts the slowest first. See scripts/ci/shards.mjs. */
class SlowestFirst extends BaseSequencer {
  private pick(specs: TestSpecification[], choose: (files: string[]) => string[]): TestSpecification[] {
    const byFile = new Map(
      specs.map((spec) => [relative(this.ctx.config.root, spec.moduleId).replaceAll("\\", "/"), spec]),
    );
    return choose([...byFile.keys()]).flatMap((file) => byFile.get(file) ?? []);
  }

  override async shard(specs: TestSpecification[]) {
    const { index, count } = this.ctx.config.shard ?? { index: 1, count: 1 };
    return this.pick(specs, (files) => splitShards("unit", files, count)[index - 1] ?? []);
  }

  override async sort(specs: TestSpecification[]) {
    return this.pick(specs, (files) => slowestFirst("unit", files));
  }
}

/**
 * The icon package's index loads all of its 6,000 icon files, about a second in every web test file, since each
 * file starts with no modules loaded. Tests load the icons ZLI uses from their own files instead. The app build
 * drops the rest by itself.
 */
function onlyUsedIcons(): Plugin {
  const icons = fileURLToPath(new URL("./apps/web/node_modules/@hugeicons/core-free-icons/dist/esm/", import.meta.url));
  return {
    name: "zli-only-used-icons",
    enforce: "pre",
    transform(code, id) {
      if (id.includes("node_modules") || !code.includes("@hugeicons/core-free-icons")) return;
      return code.replace(/import \{([^}]*)\} from "@hugeicons\/core-free-icons";/u, (_match, list: string) => {
        const names = list.split(",").flatMap((name) => name.trim() || []);
        // One line for one line, so errors in the file still point at the right place.
        return names
          .map((name) =>
            existsSync(`${icons}${name}.js`)
              ? `import ${name} from "@hugeicons/core-free-icons/${name}";`
              : `import { ${name} } from "@hugeicons/core-free-icons";`,
          )
          .join(" ")
          .concat("\n".repeat(list.split("\n").length - 1));
      });
    },
  };
}

export default defineConfig({
  plugins: [onlyUsedIcons()],
  test: {
    // Benchmarks measure and never fail, so they only run when asked for (ZLI_PERF=1 or ZLI_SOAK_MS).
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "tests/e2e/**",
      ...(process.env.ZLI_PERF || process.env.ZLI_SOAK_MS ? [] : ["**/*.perf.test.{ts,tsx}"]),
    ],
    sequence: { sequencer: SlowestFirst },
    // Vitest leaves one core free, which on a CI runner's three or four is a lot to leave idle.
    ...(process.env.CI ? { maxWorkers: availableParallelism() } : {}),
    ...(isWindows
      ? {
          maxWorkers: windowsWorkers,
          testTimeout: 30_000,
          hookTimeout: 30_000,
          // Threads start faster than processes there, but they share one process, and on Windows a child process
          // inherits every pipe that process has open at that moment (fixed in libuv 1.53, which Node 24 does not
          // have). When the relay test started workerd while another thread ran git, workerd kept git's output
          // open and the git test waited for its end until it timed out. So only the web app's tests use threads:
          // the boundaries check keeps node: modules out of them, so they cannot start a process.
          projects: [
            { extends: true, test: { name: "web", pool: "threads", include: ["apps/web/**/*.test.{ts,tsx}"] } },
            { extends: true, test: { name: "node", pool: "forks", exclude: ["apps/web/**"] } },
          ],
        }
      : {}),
  },
});
