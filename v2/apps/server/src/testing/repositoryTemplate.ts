import { cp, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

/**
 * Builds a folder once per test file and copies it for each test. Starting git takes most of the time in tests that
 * use real repositories, above all on Windows, and one copy replaces the five to ten runs that set one up.
 * Git stores worktree links as absolute paths, so add worktrees in the copy, not in `build`.
 */
export function repositoryTemplate(build: (folder: string) => Promise<void>): (target: string) => Promise<void> {
  let root: string | undefined;
  let built: Promise<string> | undefined;
  afterAll(async () => {
    await built?.catch(() => undefined);
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return async (target) => {
    built ??= (async () => {
      root = await realpath(await mkdtemp(join(tmpdir(), "zli-template-")));
      await build(root);
      return root;
    })();
    await cp(await built, target, { recursive: true });
  };
}
