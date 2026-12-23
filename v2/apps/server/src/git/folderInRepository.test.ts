import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it } from "vitest";

import { folderInRepository } from "./folderInRepository.js";
import { GitProcess } from "./GitProcess.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

it("tells where a folder sits in its repository, whatever it is called", async () => {
  const root = await mkdtemp(join(tmpdir(), "zli-folder-"));
  roots.push(root);
  const git = new GitProcess();
  const name = process.platform === "win32" ? "é x" : "é\nx ";
  // An empty .git is not a repository, and git looks past it.
  await mkdir(join(root, name, ".git"), { recursive: true });
  expect(await folderInRepository(git, join(root, name))).toBe("");
  await git.run(["init", "--quiet"], { cwd: root });
  expect(await folderInRepository(git, root)).toBe("");
  expect(await folderInRepository(git, join(root, name))).toBe(`${name}/`);
});
