import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { GitProcess } from "../git/GitProcess.js";
import { applyWorktreeInclude } from "./WorktreeInclude.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe(".worktreeinclude", () => {
  it("copies only literal existing ignored paths and reports every skip reason", async () => {
    const root = await mkdtemp(join(tmpdir(), "zli-include-"));
    roots.push(root);
    const repoPath = join(root, "repo");
    const worktreePath = join(root, "worktree");
    await mkdir(repoPath);
    await mkdir(worktreePath);
    await writeFile(
      join(repoPath, ".worktreeinclude"),
      ["ignored.env", "tracked.txt", "missing.txt", "config/*.json", "../outside.txt", "!negated.txt"].join("\n"),
    );
    await writeFile(join(repoPath, "ignored.env"), "secret=local\n");
    await writeFile(join(repoPath, "tracked.txt"), "tracked\n");

    const git = {
      run: async (args: readonly string[]) => {
        const entry = args.at(-1);
        if (args[0] === "ls-files") {
          if (entry === "tracked.txt") return { code: 0, stdout: "", stderr: "" };
          throw new Error("not tracked");
        }
        if (entry === "ignored.env") return { code: 0, stdout: "", stderr: "" };
        throw new Error("not ignored");
      },
    } as Pick<GitProcess, "run">;

    const report = await applyWorktreeInclude({ repoPath, worktreePath, git });

    await expect(readFile(join(worktreePath, "ignored.env"), "utf8")).resolves.toBe("secret=local\n");
    expect(report.copied).toEqual(["ignored.env"]);
    expect(report.skipped).toEqual([
      { entry: "tracked.txt", reason: "tracked" },
      { entry: "missing.txt", reason: "missing" },
      { entry: "config/*.json", reason: "glob" },
      { entry: "../outside.txt", reason: "traversal" },
      { entry: "!negated.txt", reason: "negation" },
    ]);
  });

  it("does not overwrite an existing target", async () => {
    const root = await mkdtemp(join(tmpdir(), "zli-include-target-"));
    roots.push(root);
    const repoPath = join(root, "repo");
    const worktreePath = join(root, "worktree");
    await mkdir(repoPath);
    await mkdir(worktreePath);
    await writeFile(join(repoPath, ".worktreeinclude"), "ignored.env\n");
    await writeFile(join(repoPath, "ignored.env"), "source\n");
    await writeFile(join(worktreePath, "ignored.env"), "user\n");
    const git = {
      run: async (args: readonly string[]) => {
        if (args[0] === "ls-files") throw new Error("not tracked");
        return { code: 0, stdout: "", stderr: "" };
      },
    } as Pick<GitProcess, "run">;

    const report = await applyWorktreeInclude({ repoPath, worktreePath, git });

    expect(report.skipped).toEqual([{ entry: "ignored.env", reason: "target_exists" }]);
    await expect(readFile(join(worktreePath, "ignored.env"), "utf8")).resolves.toBe("user\n");
  });

  it("copies links on Windows as junctions that stay inside the worktree, so removing it cannot empty the project", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "zli-include-links-")));
    roots.push(root);
    const repoPath = join(root, "repo");
    const worktreePath = join(root, "worktree");
    const store = join(repoPath, "node_modules", ".pnpm", "dep");
    await mkdir(store, { recursive: true });
    await mkdir(worktreePath);
    await writeFile(join(store, "index.js"), "dep\n");
    await symlink(store, join(repoPath, "node_modules", "dep"), "junction");
    await writeFile(join(repoPath, ".worktreeinclude"), "node_modules\nlinked\n");
    // The new branch has a link out of the worktree where the project has a folder.
    const outside = join(root, "outside");
    await mkdir(join(repoPath, "packages", "lib"), { recursive: true });
    await mkdir(join(outside, "lib"), { recursive: true });
    await symlink(outside, join(worktreePath, "packages"), "junction");
    await symlink(join(repoPath, "packages", "lib"), join(repoPath, "node_modules", "lib"), "junction");
    await symlink(join(repoPath, "packages", "lib"), join(repoPath, "linked"), "junction");
    const git = {
      run: async (args: readonly string[]) => {
        if (args[0] === "ls-files") throw new Error("not tracked");
        return { code: 0, stdout: "", stderr: "" };
      },
    } as Pick<GitProcess, "run">;

    const report = await applyWorktreeInclude({ repoPath, worktreePath, git, platform: "win32" });

    expect(report.copied).toEqual(["node_modules"]);
    const link = join(worktreePath, "node_modules", "dep");
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    await expect(readFile(join(link, "index.js"), "utf8")).resolves.toBe("dep\n");
    await expect(realpath(link)).resolves.toBe(join(worktreePath, "node_modules", ".pnpm", "dep"));
    expect(report.skipped).toEqual([
      { entry: "node_modules/lib", reason: "traversal" },
      { entry: "linked", reason: "traversal" },
    ]);
    await expect(lstat(join(worktreePath, "node_modules", "lib"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("points a subfolder project's junctions into the same folder of the worktree", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "zli-include-folder-links-")));
    roots.push(root);
    const repoPath = join(root, "repo", "packages", "app");
    const worktreePath = join(root, "worktree");
    const store = join(repoPath, "node_modules", ".pnpm", "dep");
    await mkdir(store, { recursive: true });
    await mkdir(worktreePath);
    await writeFile(join(store, "index.js"), "dep\n");
    await symlink(store, join(repoPath, "node_modules", "dep"), "junction");
    await writeFile(join(repoPath, ".worktreeinclude"), "node_modules\n");
    const git = {
      run: async (args: readonly string[]) => {
        if (args[0] === "ls-files") throw new Error("not tracked");
        return { code: 0, stdout: "", stderr: "" };
      },
    } as Pick<GitProcess, "run">;

    const report = await applyWorktreeInclude({
      repoPath,
      worktreePath,
      folder: "packages/app/",
      git,
      platform: "win32",
    });

    expect(report).toEqual({ copied: ["node_modules"], skipped: [] });
    const modules = join(worktreePath, "packages", "app", "node_modules");
    await expect(realpath(join(modules, "dep"))).resolves.toBe(join(modules, ".pnpm", "dep"));
  });
});
