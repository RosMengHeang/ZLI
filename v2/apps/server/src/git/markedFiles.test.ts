import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WorktreeId } from "@zli-v2/contracts";
import { afterEach, describe, expect, it } from "vitest";

import { TeamGit } from "../buddies/teamGit.js";
import { ReviewService } from "../review/ReviewService.js";
import { GitProcess, GitProcessError } from "./GitProcess.js";
import { hidingEdits } from "./markedFiles.js";

const git = new GitProcess();
const LINES = Array.from({ length: 12 }, (_, index) => `line ${index}\n`).join("");
const LOCAL = `${LINES}secret\n`;
const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const run = async (cwd: string, ...args: string[]) => (await git.run(args, { cwd })).stdout.trim();
const change = async (cwd: string, name: string) =>
  writeFile(join(cwd, name), `changed\n${await readFile(join(cwd, name), "utf8")}`);
const commit = async (cwd: string) => {
  await run(cwd, "add", "--all");
  await run(cwd, "commit", "--quiet", "-m", "change");
};

/** A person's checkout on main, and a branch "work" in its own worktree. */
async function setup() {
  const root = await mkdtemp(join(tmpdir(), "zli-marked-"));
  roots.push(root);
  const repo = join(root, "repo");
  const branch = join(root, "branch");
  await mkdir(repo);
  await run(repo, "init", "--quiet", "-b", "main");
  await run(repo, "config", "user.email", "zli-marked@example.invalid");
  await run(repo, "config", "user.name", "ZLI Marked");
  await run(repo, "config", "commit.gpgsign", "false");
  await run(repo, "config", "core.autocrlf", "false");
  await writeFile(join(repo, "settings.env"), LINES);
  // Nothing alike, or git would take one for a renamed other.
  for (const name of ["code.txt", "other.txt"]) await writeFile(join(repo, name), LINES.replaceAll("line", name));
  await commit(repo);
  await run(repo, "worktree", "add", "--quiet", "-b", "work", branch);
  const settings = () => readFile(join(repo, "settings.env"), "utf8");
  return {
    repo,
    branch,
    settings,
    mark: async (text = LOCAL) => {
      await run(repo, "update-index", "--assume-unchanged", "settings.env");
      await writeFile(join(repo, "settings.env"), text);
    },
    merge: (using: GitProcess = git) => new TeamGit(using, { lockRetryMs: 1 }).merge(repo, "work", "merge"),
    tag: async () => (await run(repo, "ls-files", "-v", "settings.env")).charAt(0),
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;

describe("merging into a checkout with local edits marked assume-unchanged", () => {
  const refused: [string, (at: Setup) => Promise<void>, string][] = [
    ["the branch changes the file", ({ branch }) => change(branch, "settings.env"), "settings.env"],
    [
      "the branch renames the file",
      ({ branch }) => rename(join(branch, "settings.env"), join(branch, "moved.env")),
      "settings.env",
    ],
    ["the branch deletes the file", ({ branch }) => rm(join(branch, "settings.env")), "settings.env"],
    [
      "the branch deletes the file and this side changed it",
      async ({ repo, branch }) => {
        await rm(join(branch, "settings.env"));
        await change(repo, "settings.env");
        await commit(repo);
      },
      "conflicts in settings.env",
    ],
    [
      "the branch has a folder in the file's place and this side changed it",
      async ({ repo, branch }) => {
        await rm(join(branch, "settings.env"));
        await mkdir(join(branch, "settings.env"));
        await writeFile(join(branch, "settings.env", "a"), "a\n");
        await change(repo, "settings.env");
        await commit(repo);
      },
      "conflicts in settings.env",
    ],
    [
      "this side renamed what the branch changes",
      async ({ repo, branch }) => {
        await run(repo, "mv", "settings.env", "old.env");
        await commit(repo);
        await run(branch, "reset", "--quiet", "--hard", "main");
        await run(repo, "mv", "old.env", "settings.env");
        await commit(repo);
        await change(branch, "old.env");
      },
      "settings.env",
    ],
    [
      "an unrelated change is staged",
      async ({ repo, branch }) => {
        await change(branch, "code.txt");
        await change(repo, "other.txt");
        await run(repo, "add", "other.txt");
      },
      "other.txt",
    ],
    [
      "an untracked folder is in the way",
      async ({ repo, branch }) => {
        await writeFile(join(branch, "new"), "new\n");
        await mkdir(join(repo, "new"));
        await writeFile(join(repo, "new", "mine"), "mine\n");
      },
      "new",
    ],
    [
      "both sides changed another file",
      async ({ repo, branch }) => {
        await writeFile(join(branch, "code.txt"), "theirs\n");
        await writeFile(join(repo, "code.txt"), "ours\n");
        await commit(repo);
      },
      "code.txt",
    ],
  ];
  it.each(refused)(
    "keeps them, and says why, when %s",
    async (_name, prepare, named) => {
      const at = await setup();
      await prepare(at);
      if (await run(at.branch, "status", "--porcelain")) await commit(at.branch);
      await at.mark();
      const outcome = await at.merge();
      expect(outcome.kind).not.toBe("merged");
      expect(JSON.stringify(outcome)).toContain(named);
      expect([await at.settings(), await at.tag()]).toEqual([LOCAL, "h"]);
    },
    30_000,
  );

  it.each<[string, string, (at: Setup) => Promise<void>, string]>([
    [
      "changes the file, which has no local edits",
      LINES,
      ({ branch }) => change(branch, "settings.env"),
      `changed\n${LINES}`,
    ],
    ["leaves the file alone", LOCAL, ({ branch }) => change(branch, "code.txt"), LOCAL],
    [
      "made the same change to it as this side",
      LOCAL,
      async ({ repo, branch }) => {
        await change(branch, "settings.env");
        await change(repo, "settings.env");
        await commit(repo);
      },
      LOCAL,
    ],
  ])(
    "merges a branch that %s, and keeps the mark",
    async (_name, text, prepare, expected) => {
      const at = await setup();
      await prepare(at);
      await commit(at.branch);
      await at.mark(text);
      // Has git mark every file it writes, so nothing may count as edited just because it is marked.
      if (text === LOCAL) await run(at.repo, "config", "core.ignoreStat", "true");
      expect(await at.merge()).toEqual({ kind: "merged" });
      expect([await at.settings(), await at.tag()]).toEqual([expected, "h"]);
    },
    30_000,
  );

  it("keeps them hidden and whole wherever ZLI is stopped", async () => {
    const at = await setup();
    await change(at.branch, "settings.env");
    await commit(at.branch);
    let steps = 0;
    for (let stop = 1; stop === 1 || steps >= stop; stop += 1) {
      await at.mark();
      await run(at.repo, "update-index", "--no-skip-worktree", "settings.env");
      steps = 0;
      const stopping = new GitProcess();
      const real = stopping.run.bind(stopping);
      stopping.run = (args, options) => {
        steps += 1;
        return steps > stop ? Promise.reject(new Error("stopped")) : real(args, options);
      };
      await at.merge(stopping);
      expect([stop, await at.settings()]).toEqual([stop, LOCAL]);
      expect(["h", "s"]).toContain(await at.tag());
      // And the next one goes as it would have.
      expect(await at.merge()).toMatchObject({ message: expect.stringContaining("settings.env") });
      expect(await at.settings()).toBe(LOCAL);
    }
    expect(steps).toBeGreaterThan(5);
  }, 60_000);

  it("keeps them through two merges at once and a lock another git holds", async () => {
    const at = await setup();
    await change(at.branch, "settings.env");
    await commit(at.branch);
    await at.mark();
    const input = {
      worktreeId: WorktreeId.parse("00000000-0000-4000-8000-000000000001"),
      worktreePath: at.branch,
      repositoryPath: at.repo,
      branch: "work",
      baseRef: "main",
      targetRef: "main",
    };
    // Changes and a team each have their own.
    const review = new ReviewService(git).merge(input).catch((error: Error) => error.message);
    for (const outcome of await Promise.all([at.merge(), review, at.merge()])) {
      expect(JSON.stringify(outcome)).toContain("settings.env");
    }
    expect([await at.settings(), await at.tag()]).toEqual([LOCAL, "h"]);
    // The one that ends first must not take the other's mark away while its git still runs.
    let during = "";
    const slow = async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
      during = await at.tag();
    };
    await Promise.all([hidingEdits(git, at.repo, slow), hidingEdits(git, at.repo, async () => undefined)]);
    expect(during).toBe("s");
    await writeFile(join(at.repo, ".git", "index.lock"), "");
    expect(await at.merge()).toMatchObject({ kind: "failed" });
    await rm(join(at.repo, ".git", "index.lock"));
    expect([await at.settings(), await at.tag()]).toEqual([LOCAL, "h"]);
  }, 60_000);

  it("refuses in a sparse checkout, where git takes the extra mark off by itself", async () => {
    const at = await setup();
    await change(at.branch, "code.txt");
    await commit(at.branch);
    await run(at.repo, "sparse-checkout", "set", "--no-cone", "/*", "!/other.txt");
    await at.mark();
    expect(await at.merge()).toMatchObject({ message: expect.stringContaining("settings.env here") });
    expect([await at.settings(), await at.tag()]).toEqual([LOCAL, "h"]);
    await writeFile(join(at.repo, "settings.env"), LINES);
    expect(await at.merge()).toEqual({ kind: "merged" });
  }, 30_000);

  it("refuses with a git too old to say what would conflict", async () => {
    const at = await setup();
    await change(at.branch, "code.txt");
    await commit(at.branch);
    await at.mark();
    const old = new GitProcess();
    const real = old.run.bind(old);
    old.run = (args, options) =>
      args[0] === "merge-tree"
        ? Promise.reject(new GitProcessError("failed", 129, args, "", "usage: git merge-tree"))
        : real(args, options);
    expect(await at.merge(old)).toMatchObject({ message: expect.stringContaining("needs Git 2.38") });
    expect([await at.settings(), await at.tag()]).toEqual([LOCAL, "h"]);
  }, 30_000);
});
