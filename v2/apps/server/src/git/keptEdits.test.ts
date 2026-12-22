import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WorktreeId } from "@zli-v2/contracts";
import { afterEach, describe, expect, it } from "vitest";

import { TeamGit } from "../buddies/teamGit.js";
import { ReviewService } from "../review/ReviewService.js";
import { GitProcess } from "./GitProcess.js";
import { keepingEdits, recoverKeptEdits } from "./keptEdits.js";

const git = new GitProcess();
const LINES = Array.from({ length: 12 }, (_, index) => `line ${index}\n`).join("");
const posix = process.platform !== "win32";
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** A person's checkout on main with settings.env marked, and a branch in its own worktree. */
async function setup(edit = `${LINES}secret\n`) {
  const root = await mkdtemp(join(tmpdir(), "zli-kept-"));
  roots.push(root);
  const repo = join(root, "repo");
  const branch = join(root, "branch");
  await mkdir(repo);
  const run = async (cwd: string, ...args: string[]) => (await git.run(args, { cwd })).stdout.trim();
  await run(repo, "init", "--quiet", "-b", "main");
  for (const [key, value] of [
    ["user.email", "zli-kept@example.invalid"],
    ["user.name", "ZLI Kept"],
    ["commit.gpgsign", "false"],
    ["core.autocrlf", "false"],
  ] as const) {
    await run(repo, "config", key, value);
  }
  for (const name of ["settings.env", "code.txt", "other.txt"]) await writeFile(join(repo, name), LINES);
  if (posix) await symlink("code.txt", join(repo, "link"));
  await run(repo, "add", "--all");
  await run(repo, "commit", "--quiet", "-m", "base");
  await run(repo, "worktree", "add", "--quiet", "-b", "work", branch);
  const mark = async () => {
    await run(repo, "update-index", "--assume-unchanged", "settings.env");
    if (edit) await writeFile(join(repo, "settings.env"), edit);
  };
  const commit = async (cwd: string) => {
    await run(cwd, "add", "--all");
    await run(cwd, "commit", "--quiet", "-m", "change");
  };
  const merge = () => new TeamGit(git).merge(repo, "work", "merge");
  const settings = () => readFile(join(repo, "settings.env"), "utf8");
  const tag = async () => (await run(repo, "ls-files", "-v", "settings.env")).charAt(0);
  const kept = () => readdir(join(repo, ".git", "zli-kept-edits"));
  return { repo, branch, run, mark, commit, merge, settings, tag, kept, edit };
}
type Setup = Awaited<ReturnType<typeof setup>>;

describe("merging into a checkout with files marked assume-unchanged", () => {
  const change = (cwd: string, name: string) => writeFile(join(cwd, name), `changed\n${LINES}`);

  it.each<[string, (at: Setup) => Promise<void>]>([
    ["the branch changes the file", ({ branch }) => change(branch, "settings.env")],
    ["the branch renames it", ({ branch }) => rename(join(branch, "settings.env"), join(branch, "moved.env"))],
    ["the branch deletes it", ({ branch }) => rm(join(branch, "settings.env"))],
    [
      "this side renamed what the branch changes",
      async ({ repo, branch, run, commit }) => {
        await change(branch, "settings.env");
        await run(repo, "mv", "settings.env", "old.env");
        await run(repo, "mv", "other.txt", "settings.env");
        await commit(repo);
      },
    ],
    [
      "an unrelated change is staged",
      async ({ repo, branch, run }) => {
        await change(branch, "code.txt");
        await change(repo, "other.txt");
        await run(repo, "add", "other.txt");
        await change(repo, "code.txt");
      },
    ],
    [
      "an untracked folder is in the way",
      async ({ repo, branch }) => {
        await writeFile(join(branch, "new"), "new\n");
        await mkdir(join(repo, "new"));
        await writeFile(join(repo, "new", "mine"), "mine\n");
      },
    ],
    [
      "both sides changed another file",
      async ({ repo, branch, commit }) => {
        await writeFile(join(branch, "code.txt"), "theirs\n");
        await writeFile(join(repo, "code.txt"), "ours\n");
        await commit(repo);
      },
    ],
  ])(
    "keeps the local text and mark when git refuses because %s",
    async (_name, prepare) => {
      const at = await setup();
      await prepare(at);
      await at.commit(at.branch);
      await at.mark();
      if (posix) await chmod(join(at.repo, "settings.env"), 0o600);
      expect((await at.merge()).kind).not.toBe("merged");
      expect(await at.settings()).toBe(at.edit);
      expect(await at.tag()).toBe("h");
      if (posix) expect((await lstat(join(at.repo, "settings.env"))).mode & 0o777).toBe(0o600);
      expect(await at.kept()).toEqual([]);
    },
    30_000,
  );

  it.each<[string, string, (at: Setup) => Promise<void>, string]>([
    [
      "changes the file, which has no local edits",
      "",
      ({ branch }) => change(branch, "settings.env"),
      `changed\n${LINES}`,
    ],
    [
      "leaves the edited file alone",
      `${LINES}secret\n`,
      ({ branch }) => change(branch, "code.txt"),
      `${LINES}secret\n`,
    ],
    [
      "made the same change to it as this side",
      `${LINES}secret\n`,
      async ({ repo, branch, commit }) => {
        await change(branch, "settings.env");
        await change(repo, "settings.env");
        await commit(repo);
      },
      `${LINES}secret\n`,
    ],
  ])(
    "merges a branch that %s, and keeps the mark",
    async (_name, edit, prepare, expected) => {
      const at = await setup(edit);
      await prepare(at);
      await at.commit(at.branch);
      await at.mark();
      // Has git mark every file it writes, so nothing may count as edited just because it is marked.
      if (edit) await at.run(at.repo, "config", "core.ignoreStat", "true");
      expect(await at.merge()).toEqual({ kind: "merged" });
      expect(await at.settings()).toBe(expected);
      expect(await at.tag()).toBe("h");
    },
    30_000,
  );

  it.skipIf(!posix)(
    "puts back a link and a run bit, and stops before git deletes a folder in a file's place",
    async () => {
      const at = await setup();
      await change(at.branch, "code.txt");
      await at.commit(at.branch);
      await at.mark();
      await at.run(at.repo, "update-index", "--assume-unchanged", "link", "other.txt");
      await rm(join(at.repo, "link"));
      await symlink("nowhere", join(at.repo, "link"));
      await chmod(join(at.repo, "other.txt"), 0o755);
      await writeFile(join(at.repo, "code.txt"), "mine\n");
      const input = {
        worktreeId: WorktreeId.parse("00000000-0000-4000-8000-000000000001"),
        worktreePath: at.branch,
        repositoryPath: at.repo,
        branch: "work",
        baseRef: "main",
        targetRef: "main",
      };
      // Changes asks for a clean checkout first, so what git refuses there is hidden from it too.
      await at.run(at.repo, "update-index", "--assume-unchanged", "code.txt");
      await expect(new ReviewService(git).merge(input)).rejects.toThrow("would be overwritten");
      expect(await readFile(join(at.repo, "code.txt"), "utf8")).toBe("mine\n");
      expect(await readlink(join(at.repo, "link"))).toBe("nowhere");
      expect((await lstat(join(at.repo, "other.txt"))).mode & 0o111).toBe(0o111);

      await rm(join(at.repo, "settings.env"));
      await mkdir(join(at.repo, "settings.env"));
      await writeFile(join(at.repo, "settings.env", "mine"), "mine\n");
      expect(await at.merge()).toMatchObject({
        kind: "failed",
        message: expect.stringContaining("settings.env is marked"),
      });
      expect(await readFile(join(at.repo, "settings.env", "mine"), "utf8")).toBe("mine\n");
    },
    30_000,
  );

  it("keeps private copies on disk meanwhile, and puts them back after a crash", async () => {
    const at = await setup();
    await at.mark();
    const crash = async () => {
      let copied = "";
      await keepingEdits(git, at.repo, async () => {
        const [name = ""] = await at.kept();
        const from = join(at.repo, ".git", "zli-kept-edits", name);
        if (posix) {
          expect((await lstat(from)).mode & 0o777).toBe(0o700);
          for (const file of await readdir(from)) expect((await lstat(join(from, file))).mode & 0o777).toBe(0o600);
        }
        copied = join(at.repo, "..", "crashed");
        await cp(from, copied, { recursive: true });
      });
      await rename(copied, join(at.repo, ".git", "zli-kept-edits", "00000000-0000-4000-8000-000000000001"));
    };
    await crash();
    // As git left it when ZLI was closed.
    await writeFile(join(at.repo, "settings.env"), LINES);
    await recoverKeptEdits(git, at.repo);
    expect(await at.settings()).toBe(at.edit);
    expect(await at.kept()).toEqual([]);

    // Something newer stays, and the message says where the copy is.
    await crash();
    await writeFile(join(at.repo, "settings.env"), "newer\n");
    const failed = await recoverKeptEdits(git, at.repo).catch((error: Error) => error.message);
    expect(await at.settings()).toBe("newer\n");
    const [, copy = ""] = /settings\.env \((.+?)\)/u.exec(failed ?? "") ?? [];
    expect(await readFile(copy, "utf8")).toBe(at.edit);
    await recoverKeptEdits(git, at.repo);
    expect(await readFile(copy, "utf8")).toBe(at.edit);
  }, 30_000);
});
