import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { copyIntoWorktree, copyTree } from "./WorktreeCopy.js";
import { readZliConfig, setupCommandsHash } from "./zliConfig.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function folders() {
  const root = await mkdtemp(join(tmpdir(), "zli-copy-"));
  roots.push(root);
  const repoPath = join(root, "repo");
  const worktreePath = join(root, "worktree");
  await mkdir(repoPath);
  await mkdir(worktreePath);
  return { root, repoPath, worktreePath };
}

describe("setup command hash", () => {
  it("is stable for the same list and changes with order or content", () => {
    expect(setupCommandsHash(["pnpm install"])).toBe(setupCommandsHash(["pnpm install"]));
    expect(setupCommandsHash(["a", "b"])).not.toBe(setupCommandsHash(["b", "a"]));
    expect(setupCommandsHash(["a b"])).not.toBe(setupCommandsHash(["a", "b"]));
  });
});

describe("readZliConfig", () => {
  it("reports a missing, valid, and invalid file", async () => {
    const { repoPath } = await folders();
    await expect(readZliConfig(repoPath)).resolves.toEqual({ status: "missing" });

    await writeFile(join(repoPath, "zli.json"), JSON.stringify({ version: 1, worktree: { setup: ["make"] } }));
    await expect(readZliConfig(repoPath)).resolves.toEqual({
      status: "valid",
      config: { version: 1, worktree: { setup: ["make"] } },
      commandsHash: setupCommandsHash(["make"]),
    });

    await writeFile(join(repoPath, "zli.json"), "{");
    const invalid = await readZliConfig(repoPath);
    expect(invalid.status).toBe("invalid");
  });
});

describe("copyIntoWorktree", () => {
  it("keeps a project's place in its repository, and never follows a link there", async () => {
    const { root, repoPath, worktreePath } = await folders();
    await writeFile(join(repoPath, ".env"), "KEY=main\n");
    const copy = (folder: string) => copyIntoWorktree({ repoPath, worktreePath, folder, patterns: [".env"] });
    expect((await copy("p/")).copied).toEqual([".env"]);
    await expect(readFile(join(worktreePath, "p", ".env"), "utf8")).resolves.toBe("KEY=main\n");
    await expect(readFile(join(worktreePath, ".env"))).rejects.toThrow();
    const outside = join(root, "outside");
    await mkdir(outside);
    await symlink(outside, join(worktreePath, "linked"), "junction");
    expect((await copy("linked/")).copied).toEqual([]);
    await expect(readFile(join(outside, ".env"))).rejects.toThrow();

    // The chosen branch can hold a file where the project's folder would be.
    await writeFile(join(worktreePath, "taken"), "");
    expect((await copy("taken/")).skipped).toEqual([
      { entry: ".env", reason: "Its folder is a file in the worktree." },
    ]);
  });

  it("copies literal paths and glob matches without overwriting", async () => {
    const { repoPath, worktreePath } = await folders();
    await writeFile(join(repoPath, ".env"), "KEY=main\n");
    await mkdir(join(repoPath, "config"));
    await writeFile(join(repoPath, "config", "a.local.json"), "{}");
    await writeFile(join(repoPath, "config", "b.local.json"), "{}");
    await writeFile(join(repoPath, "config", "shared.json"), "{}");
    await writeFile(join(repoPath, "kept.txt"), "main\n");
    await writeFile(join(worktreePath, "kept.txt"), "worktree\n");

    const report = await copyIntoWorktree({
      repoPath,
      worktreePath,
      patterns: [".env", "config/*.local.json", "kept.txt", "missing.txt", "nothing/*.txt"],
    });

    expect(report.copied).toEqual([".env", "config/a.local.json", "config/b.local.json"]);
    expect(report.skipped).toEqual([
      { entry: "kept.txt", reason: "It already exists in the worktree." },
      { entry: "missing.txt", reason: "It does not exist in the main checkout." },
      { entry: "nothing/*.txt", reason: "Nothing matches it." },
    ]);
    await expect(readFile(join(worktreePath, ".env"), "utf8")).resolves.toBe("KEY=main\n");
    await expect(readFile(join(worktreePath, "kept.txt"), "utf8")).resolves.toBe("worktree\n");
  });

  it("never follows symlinks out of the repository or the worktree", async () => {
    const { root, repoPath, worktreePath } = await folders();
    const outside = join(root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "secret.txt"), "secret\n");
    await symlink(join(outside, "secret.txt"), join(repoPath, "link.txt"));
    await symlink(outside, join(repoPath, "linked"));
    await mkdir(join(repoPath, "data"));
    await writeFile(join(repoPath, "data", "file.txt"), "data\n");
    await symlink(outside, join(worktreePath, "data"));

    const report = await copyIntoWorktree({
      repoPath,
      worktreePath,
      patterns: ["link.txt", "linked/secret.txt", "data/file.txt", "../outside/secret.txt"],
    });

    expect(report.copied).toEqual([]);
    expect(report.skipped.map((entry) => entry.entry)).toEqual([
      "link.txt",
      "linked/secret.txt",
      "data/file.txt",
      "../outside/secret.txt",
    ]);
    await expect(readFile(join(outside, "file.txt"), "utf8")).rejects.toThrow();
  });

  it("skips symlinks inside a copied folder and keeps globs out of node_modules", async () => {
    const { root, repoPath, worktreePath } = await folders();
    await writeFile(join(root, "outside.txt"), "outside\n");
    await mkdir(join(repoPath, "secrets"));
    await writeFile(join(repoPath, "secrets", "key.pem"), "key\n");
    await symlink(join(root, "outside.txt"), join(repoPath, "secrets", "escape.txt"));
    await mkdir(join(repoPath, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(repoPath, "node_modules", "pkg", ".env"), "vendored\n");
    await mkdir(join(repoPath, "apps", "web"), { recursive: true });
    await writeFile(join(repoPath, "apps", "web", ".env"), "web\n");

    const report = await copyIntoWorktree({ repoPath, worktreePath, patterns: ["secrets", "**/.env"] });

    expect(report.copied).toEqual(["secrets", "apps/web/.env"]);
    await expect(readFile(join(worktreePath, "secrets", "key.pem"), "utf8")).resolves.toBe("key\n");
    await expect(readFile(join(worktreePath, "secrets", "escape.txt"), "utf8")).rejects.toThrow();
  });
});

describe("copyTree", () => {
  const options = { recursive: true, errorOnExist: true, force: false } as const;

  it("copies a large nested folder whole, empty folders and file modes included", async () => {
    const root = await mkdtemp(join(tmpdir(), "zli-copy-tree-"));
    roots.push(root);
    const source = join(root, "from");
    for (let index = 0; index < 60; index += 1) {
      await mkdir(join(source, `p${index % 7}`, "lib", `${index % 3}`), { recursive: true });
      await writeFile(join(source, `p${index % 7}`, "lib", `${index % 3}`, `f${index}.js`), `file ${index}`);
    }
    await mkdir(join(source, "empty"));
    await writeFile(join(source, "tool.sh"), "#!/bin/sh\n");
    if (process.platform !== "win32") {
      await chmod(join(source, "tool.sh"), 0o755);
      await chmod(join(source, "p1"), 0o555);
    }
    await copyTree(source, join(root, "to"), options);
    const listing = async (at: string) => {
      const entries = await readdir(at, { recursive: true, withFileTypes: true });
      const lines = entries.map(async (entry) => {
        const path = join(entry.parentPath, entry.name);
        const text = entry.isFile() ? await readFile(path, "utf8") : "folder";
        return `${relative(at, path)} ${(await stat(path)).mode} ${text}`;
      });
      return (await Promise.all(lines)).sort();
    };
    expect(await listing(join(root, "to"))).toEqual(await listing(source));
    if (process.platform !== "win32") for (const at of ["from", "to"]) await chmod(join(root, at, "p1"), 0o755);
  });

  it("stops at the first failure, and has nothing still copying when it reports it", async () => {
    const root = await mkdtemp(join(tmpdir(), "zli-copy-fail-"));
    roots.push(root);
    const source = join(root, "from");
    await mkdir(source);
    for (let index = 0; index < 200; index += 1) await writeFile(join(source, `f${index}`), "x");
    await symlink(source, join(source, "link"), "junction");
    const target = join(root, "to");
    const refuse = { ...options, filter: () => Promise.reject(new Error("refused")) };
    await expect(copyTree(source, target, refuse)).rejects.toThrow("refused");
    const left = (await readdir(target)).length;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await readdir(target)).length).toBe(left);
    await expect(copyTree(source, target, options)).rejects.toThrow(/EEXIST/u);
  });
});
