import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { GitChangesCommand, RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";
import { GitProcess } from "../git/GitProcess.js";
import { editedMarkedFiles } from "../git/markedFiles.js";
import { repositoryTemplate } from "../testing/repositoryTemplate.js";
import {
  assertChangePath,
  GitChangesError,
  GitChangesService,
  parseStashList,
  pathBatches,
  runGitChangesCommand,
} from "./GitChangesService.js";
import { parseStatusZ } from "./gitStatus.js";
import { splitPatch } from "./hunkPatch.js";
import { type ProcessResult, type ProcessRunner, runProcess } from "./PullRequestService.js";

type Call = { args: string[]; input?: string | undefined };
const ok = (stdout = ""): ProcessResult => ({ code: 0, stdout, stderr: "" });
const SHA = "a".repeat(40);

function fakeRunner(handle: (args: string[]) => ProcessResult | undefined = () => undefined) {
  const calls: Call[] = [];
  const runner: ProcessRunner = async (_command, args, options) => {
    // Asked before any change to files; these folders are the top of their repository.
    if (args.includes("--show-prefix")) return ok("\n");
    calls.push({ args: [...args], input: options.input });
    return handle([...args]) ?? ok();
  };
  return { runner, calls };
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await runProcess("git", args, { cwd, timeoutMs: 30_000 });
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout;
}

/** Windows runners default to core.autocrlf, which would check files out with CRLF and break the LF fixtures. */
async function keepLf(cwd: string): Promise<void> {
  await git(cwd, "config", "core.autocrlf", "false");
  await git(cwd, "config", "core.eol", "lf");
}

const copyRepository = repositoryTemplate(async (cwd) => {
  await git(cwd, "init", "--quiet");
  await keepLf(cwd);
  await git(cwd, "config", "user.email", "zli-changes@example.invalid");
  await git(cwd, "config", "user.name", "ZLI Changes");
  await git(cwd, "config", "commit.gpgsign", "false");
  await writeFile(join(cwd, "list.txt"), numbered(), "utf8");
  await git(cwd, "add", "list.txt");
  await git(cwd, "commit", "--quiet", "-m", "base");
});

/** A repository with one committed file of twenty numbered lines. */
async function repository(): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "zli-changes-"));
  await copyRepository(cwd);
  return cwd;
}

function numbered(edit: Record<number, string> = {}): string {
  return Array.from({ length: 20 }, (_, index) => edit[index + 1] ?? `line ${index + 1}`)
    .join("\n")
    .concat("\n");
}

/** Line 2 and line 19 changed, far enough apart for two hunks. */
const TWO_EDITS = numbered({ 2: "line two", 19: "line nineteen" });

async function hunksOf(cwd: string, cached: boolean): Promise<string[]> {
  const patch = await git(cwd, "diff", "--no-color", ...(cached ? ["--cached"] : []), "--", "list.txt");
  return splitPatch(patch)?.hunks.map((hunk) => hunk.join("\n")) ?? [];
}

describe("assertChangePath", () => {
  it("accepts worktree paths and refuses ones that escape it or read as options", () => {
    expect(() => assertChangePath("src/app file.ts")).not.toThrow();
    for (const path of ["", "-rf", "../x", "a/../../x", "/etc/passwd", "C:/x", "a\\b", "a\0b"]) {
      expect(() => assertChangePath(path)).toThrow(GitChangesError);
    }
  });
});

describe("GitChangesService with a fake runner", () => {
  it("stages and unstages with literal pathspecs after --", async () => {
    const { runner, calls } = fakeRunner();
    const service = new GitChangesService(runner);
    await service.stage("/repo", ["src/*.ts", ":(top)x"]);
    await service.stage("/repo");
    await service.unstage("/repo", ["a.ts"]);
    await service.unstage("/repo");
    expect(calls.map((call) => call.args).filter((args) => args.includes("--literal-pathspecs"))).toEqual([
      ["--literal-pathspecs", "add", "--all", "--", "src/*.ts", ":(top)x"],
      ["--literal-pathspecs", "add", "--all", "--", "."],
      ["--literal-pathspecs", "reset", "--quiet", "--", "a.ts"],
      ["--literal-pathspecs", "reset", "--quiet", "--", "."],
    ]);
  });

  it("refuses unsafe paths before running Git", async () => {
    const { runner, calls } = fakeRunner();
    const service = new GitChangesService(runner);
    await expect(service.stage("/repo", ["--all"])).rejects.toThrow("ZLI cannot change this path: --all");
    await expect(service.discard("/repo", "../outside")).rejects.toThrow(GitChangesError);
    expect(calls).toEqual([]);
  });

  it("deletes an untracked file and restores a renamed one under both names", async () => {
    const { runner, calls } = fakeRunner((args) =>
      args[0] === "status" ? ok("?? notes.txt\0R  new.ts\0old.ts\0 M kept.ts\0") : undefined,
    );
    const service = new GitChangesService(runner);
    await service.discard("/repo", "notes.txt");
    await service.discard("/repo", "new.ts");
    expect(calls.map((call) => call.args).filter((args) => args.includes("--literal-pathspecs"))).toEqual([
      ["--literal-pathspecs", "clean", "--force", "-d", "--", "notes.txt"],
      ["--literal-pathspecs", "restore", "--source=HEAD", "--staged", "--worktree", "--", "new.ts", "old.ts"],
    ]);
  });

  it("says when a file has nothing to discard or is in conflict", async () => {
    const { runner } = fakeRunner((args) => (args[0] === "status" ? ok("UU merge.ts\0") : undefined));
    const service = new GitChangesService(runner);
    await expect(service.discard("/repo", "other.ts")).rejects.toThrow(
      "other.ts has no uncommitted changes to discard.",
    );
    await expect(service.discard("/repo", "merge.ts")).rejects.toThrow("merge.ts has a merge conflict");
  });

  it("refuses a hunk that no longer matches the diff", async () => {
    const patch = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\n";
    const { runner, calls } = fakeRunner((args) => (args.includes("diff") ? ok(patch) : undefined));
    const service = new GitChangesService(runner);
    await expect(
      service.hunk("/repo", { path: "a.ts", action: "stage", index: 0, hunk: "@@ -1 +1 @@\n-old\n+newer" }),
    ).rejects.toThrow("The diff of a.ts changed since it was shown.");
    await service.hunk("/repo", { path: "a.ts", action: "unstage", index: 0, hunk: "@@ -1 +1 @@\n-old\n+new" });
    expect(calls[1]?.args).toContain("--cached");
    expect(calls.at(-1)).toEqual({
      args: ["apply", "--cached", "--reverse", "--whitespace=nowarn", "-"],
      input: patch,
    });
  });

  it("reports a Git failure that is not a missing repository instead of hiding it", async () => {
    const { runner } = fakeRunner(() => ({ code: 128, stdout: "", stderr: "fatal: detected dubious ownership" }));
    await expect(new GitChangesService(runner).checkedOutBranch("/repo")).rejects.toThrow(/dubious ownership/u);
  });

  it("checks the stash commit before dropping it, since indexes shift", async () => {
    const { runner, calls } = fakeRunner((args) => (args[0] === "rev-parse" ? ok(`${"b".repeat(40)}\n`) : undefined));
    const service = new GitChangesService(runner);
    await expect(service.stashAction("/repo", { action: "drop", index: 0, commit: SHA })).rejects.toThrow(
      "The stash list changed since it was shown.",
    );
    expect(calls.map((call) => call.args[0])).toEqual(["rev-parse"]);
  });
});

describe("status and stash parsing", () => {
  it("reads -z status records, including renames", () => {
    expect(parseStatusZ("R  new name.ts\0old.ts\0?? dir/\0 D gone.ts\0")).toEqual([
      { xy: "R ", path: "new name.ts", oldPath: "old.ts" },
      { xy: "??", path: "dir/" },
      { xy: " D", path: "gone.ts" },
    ]);
  });

  it("reads named and automatic stashes", () => {
    const sep = "\x1f";
    expect(
      parseStashList(
        [
          `stash@{0}${sep}${SHA}${sep}On feature/ui: try the layout${sep}2025-01-02T03:04:05+00:00`,
          `stash@{1}${sep}${"c".repeat(40)}${sep}WIP on main: 1a2b3c4 Add the button${sep}`,
          `stash@{2}${sep}${"d".repeat(40)}${sep}WIP on (no branch): 1a2b3c4 Detached${sep}`,
          "garbage",
        ].join("\n"),
      ),
    ).toEqual([
      {
        index: 0,
        commit: SHA,
        branch: "feature/ui",
        message: "try the layout",
        createdAt: "2025-01-02T03:04:05+00:00",
      },
      { index: 1, commit: "c".repeat(40), branch: "main", message: "Work in progress: Add the button" },
      { index: 2, commit: "d".repeat(40), message: "Work in progress: Detached" },
    ]);
  });
});

// Each case runs a handful of real git processes, which can exceed the default timeout on slow runners.
describe("GitChangesService with real Git", { timeout: 30_000 }, () => {
  it("stages, unstages, and discards single hunks", async () => {
    const cwd = await repository();
    try {
      await writeFile(join(cwd, "list.txt"), TWO_EDITS, "utf8");
      const service = new GitChangesService();
      const unstaged = await hunksOf(cwd, false);
      expect(unstaged).toHaveLength(2);

      await service.hunk(cwd, { path: "list.txt", action: "stage", index: 1, hunk: unstaged[1] ?? "" });
      const staged = await hunksOf(cwd, true);
      expect(staged).toHaveLength(1);
      expect(staged[0]).toContain("+line nineteen");
      expect(await hunksOf(cwd, false)).toEqual([expect.stringContaining("+line two")]);

      await service.hunk(cwd, { path: "list.txt", action: "unstage", index: 0, hunk: staged[0] ?? "" });
      expect(await hunksOf(cwd, true)).toEqual([]);

      const again = await hunksOf(cwd, false);
      await service.hunk(cwd, { path: "list.txt", action: "discard", index: 0, hunk: again[0] ?? "" });
      expect(await readFile(join(cwd, "list.txt"), "utf8")).toBe(numbered({ 19: "line nineteen" }));
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("stages a hunk at the end of a file without a final newline", async () => {
    const cwd = await repository();
    try {
      await writeFile(join(cwd, "list.txt"), numbered({ 20: "last" }).replace(/\n$/u, ""), "utf8");
      const service = new GitChangesService();
      const [hunk] = await hunksOf(cwd, false);
      expect(hunk).toContain("\\ No newline at end of file");
      await service.hunk(cwd, { path: "list.txt", action: "stage", index: 0, hunk: hunk ?? "" });
      expect(await git(cwd, "status", "--porcelain=v1")).toBe("M  list.txt\n");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("stages, unstages, and discards whole files, untracked ones included", async () => {
    const cwd = await repository();
    try {
      const service = new GitChangesService();
      await writeFile(join(cwd, "list.txt"), TWO_EDITS, "utf8");
      await writeFile(join(cwd, "new file.txt"), "fresh\n", "utf8");
      await service.stage(cwd, ["new file.txt"]);
      expect(await git(cwd, "status", "--porcelain=v1")).toBe(' M list.txt\nA  "new file.txt"\n');
      await service.stage(cwd);
      expect(await git(cwd, "status", "--porcelain=v1")).toBe('M  list.txt\nA  "new file.txt"\n');
      await service.unstage(cwd, ["list.txt"]);
      expect(await git(cwd, "status", "--porcelain=v1")).toBe(' M list.txt\nA  "new file.txt"\n');
      await service.unstage(cwd);
      expect(await git(cwd, "status", "--porcelain=v1")).toBe(' M list.txt\n?? "new file.txt"\n');

      await service.discard(cwd, "new file.txt");
      await service.discard(cwd, "list.txt");
      expect(await git(cwd, "status", "--porcelain=v1")).toBe("");
      expect(await readFile(join(cwd, "list.txt"), "utf8")).toBe(numbered());
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("reads the checked-out branch and its commit, an unborn one, a detached HEAD, and a folder without Git", async () => {
    const service = new GitChangesService();
    const repo = await repository();
    const unborn = await mkdtemp(join(tmpdir(), "zli-branch-unborn-"));
    const plain = await mkdtemp(join(tmpdir(), "zli-branch-plain-"));
    try {
      await git(repo, "checkout", "--quiet", "-b", "feature/branch-chip");
      const short = (await git(repo, "rev-parse", "--short", "HEAD")).trim();
      expect(await service.checkedOutBranch(repo)).toEqual({ git: true, branch: "feature/branch-chip", commit: short });
      await git(repo, "checkout", "--quiet", "--detach");
      expect(await service.checkedOutBranch(repo)).toEqual({ git: true, detachedAt: short, commit: short });

      await git(unborn, "init", "--quiet", "--initial-branch=trunk");
      expect(await service.checkedOutBranch(unborn)).toEqual({ git: true, branch: "trunk" });

      expect(await service.checkedOutBranch(plain)).toEqual({ git: false });
    } finally {
      await Promise.all([repo, unborn, plain].map((cwd) => rm(cwd, { recursive: true, force: true })));
    }
  });

  it("unstages before the first commit", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "zli-changes-unborn-"));
    try {
      await git(cwd, "init", "--quiet");
      await keepLf(cwd);
      await writeFile(join(cwd, "a.txt"), "a\n", "utf8");
      const service = new GitChangesService();
      await service.stage(cwd);
      expect(await git(cwd, "status", "--porcelain=v1")).toBe("A  a.txt\n");
      await service.unstage(cwd);
      expect(await git(cwd, "status", "--porcelain=v1")).toBe("?? a.txt\n");
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("stashes with untracked files, then applies, pops, and drops", async () => {
    const cwd = await repository();
    try {
      const service = new GitChangesService();
      expect(await service.stash(cwd)).toEqual({ stashes: [], created: false });

      await writeFile(join(cwd, "list.txt"), TWO_EDITS, "utf8");
      await writeFile(join(cwd, "scratch.txt"), "scratch\n", "utf8");
      const stashed = await service.stash(cwd, "  try\nthis  ");
      expect(stashed.created).toBe(true);
      expect(stashed.stashes).toEqual([expect.objectContaining({ index: 0, message: "try this" })]);
      expect(await git(cwd, "status", "--porcelain=v1")).toBe("");

      const first = stashed.stashes[0];
      if (!first) throw new Error("expected a stash");
      const applied = await service.stashAction(cwd, { action: "apply", index: 0, commit: first.commit });
      expect(applied.stashes).toHaveLength(1);
      expect(await git(cwd, "status", "--porcelain=v1")).toBe(" M list.txt\n?? scratch.txt\n");

      await git(cwd, "checkout", "--", "list.txt");
      await rm(join(cwd, "scratch.txt"));
      const popped = await service.stashAction(cwd, { action: "pop", index: 0, commit: first.commit });
      expect(popped.stashes).toEqual([]);
      expect(await readFile(join(cwd, "scratch.txt"), "utf8")).toBe("scratch\n");

      const second = (await service.stash(cwd)).stashes[0];
      if (!second) throw new Error("expected a stash");
      expect(second.message).toMatch(/^Work in progress: /u);
      expect(await service.stashAction(cwd, { action: "drop", index: 0, commit: second.commit })).toEqual({
        stashes: [],
      });
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it("reports conflicts when a stash does not apply cleanly and keeps a popped stash", async () => {
    const cwd = await repository();
    try {
      const service = new GitChangesService();
      await writeFile(join(cwd, "list.txt"), numbered({ 2: "from the stash" }), "utf8");
      const [stash] = (await service.stash(cwd)).stashes;
      if (!stash) throw new Error("expected a stash");
      await writeFile(join(cwd, "list.txt"), numbered({ 2: "committed meanwhile" }), "utf8");
      await git(cwd, "commit", "--quiet", "-am", "meanwhile");

      const result = await service.stashAction(cwd, { action: "pop", index: 0, commit: stash.commit });
      expect(result.conflicted).toBe(true);
      expect(result.stashes).toHaveLength(1);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

describe("copying files from another worktree", () => {
  async function folders(): Promise<{ from: string; to: string }> {
    const from = await mkdtemp(join(tmpdir(), "zli-copy-from-"));
    const to = await mkdtemp(join(tmpdir(), "zli-copy-to-"));
    return { from, to };
  }

  it("writes changed and new files, deletes ones missing there, and skips paths absent on both sides", async () => {
    const { from, to } = await folders();
    await writeFile(join(from, "a.txt"), "from a\n");
    await mkdir(join(from, "src", "deep"), { recursive: true });
    await writeFile(join(from, "src", "deep", "new.ts"), "new\n");
    await writeFile(join(to, "a.txt"), "to a\n");
    await writeFile(join(to, "gone.txt"), "old\n");
    await writeFile(join(to, "untouched.txt"), "keep\n");

    const result = await new GitChangesService().copyFrom(from, to, [
      "a.txt",
      "src/deep/new.ts",
      "gone.txt",
      "nowhere.txt",
    ]);

    expect(result).toEqual({ copied: 2, deleted: 1 });
    expect(await readFile(join(to, "a.txt"), "utf8")).toBe("from a\n");
    expect(await readFile(join(to, "src", "deep", "new.ts"), "utf8")).toBe("new\n");
    await expect(readFile(join(to, "gone.txt"), "utf8")).rejects.toThrow();
    expect(await readFile(join(to, "untouched.txt"), "utf8")).toBe("keep\n");
    await Promise.all([rm(from, { recursive: true, force: true }), rm(to, { recursive: true, force: true })]);
  });

  it("refuses unsafe paths and folders before writing anything", async () => {
    const { from, to } = await folders();
    await mkdir(join(from, "dir"));
    await writeFile(join(from, "ok.txt"), "ok\n");
    const service = new GitChangesService();
    await expect(service.copyFrom(from, to, ["../escape.txt"])).rejects.toThrow(GitChangesError);
    await expect(service.copyFrom(from, to, ["ok.txt", "dir"])).rejects.toThrow("is a folder or a link");
    await expect(readFile(join(to, "ok.txt"), "utf8")).rejects.toThrow();
    await Promise.all([rm(from, { recursive: true, force: true }), rm(to, { recursive: true, force: true })]);
  });

  it("refuses a path under a linked folder, so nothing outside the worktree is written or deleted", async () => {
    const { from, to } = await folders();
    const outside = await mkdtemp(join(tmpdir(), "zli-outside-"));
    await writeFile(join(outside, "settings.json"), "outside\n");
    await mkdir(join(from, ".claude"));
    await writeFile(join(from, ".claude", "settings.json"), "from\n");
    // A junction on Windows needs no extra rights; elsewhere it is an ordinary directory link.
    await symlink(outside, join(to, ".claude"), "junction");
    await expect(new GitChangesService().copyFrom(from, to, [".claude/settings.json"])).rejects.toThrow(
      "is a folder or a link",
    );
    expect(await readFile(join(outside, "settings.json"), "utf8")).toBe("outside\n");
    await Promise.all([from, to, outside].map((folder) => rm(folder, { recursive: true, force: true })));
  });

  it("only copies between ready worktrees of the same project", async () => {
    const { from, to } = await folders();
    await writeFile(join(from, "a.txt"), "a\n");
    const worktree = (worktreeId: string, path: string, projectId = "p1", status = "ready") =>
      ({ worktreeId, projectId, path, status }) as unknown as RuntimeProjection["worktrees"][number];
    const projection = (worktrees: RuntimeProjection["worktrees"]) =>
      ({ worktrees, projects: [{ projectId: "p1" }, { projectId: "p2" }] }) as unknown as RuntimeProjection;
    const service = new GitChangesService();
    const command = (fromWorktreeId: string) =>
      ({
        type: "review.git.copyFrom",
        worktreeId: "to",
        fromWorktreeId,
        paths: ["a.txt"],
      }) as unknown as GitChangesCommand;
    await expect(
      runGitChangesCommand(service, projection([worktree("to", to), worktree("from", from, "p2")]), command("from")),
    ).rejects.toThrow("same project");
    await expect(
      runGitChangesCommand(
        service,
        projection([worktree("to", to), worktree("from", from, "p1", "creating")]),
        command("from"),
      ),
    ).rejects.toThrow("not ready");
    await expect(runGitChangesCommand(service, projection([worktree("to", to)]), command("from"))).rejects.toThrow(
      "removed",
    );
    expect(
      await runGitChangesCommand(service, projection([worktree("to", to), worktree("from", from)]), command("from")),
    ).toEqual({ copied: 1, deleted: 0 });
    await Promise.all([rm(from, { recursive: true, force: true }), rm(to, { recursive: true, force: true })]);
  });
});

describe("pathBatches", () => {
  it("keeps every command line short enough for Windows, in order and complete", () => {
    const paths = Array.from(
      { length: 500 },
      (_, index) => `packages/some-package/src/${"folder/".repeat(10)}${index}.ts`,
    );
    const batches = pathBatches(paths);
    expect(batches.flat()).toEqual(paths);
    expect(Math.max(...batches.map((batch) => batch.join('" "').length))).toBeLessThan(30_000);
    expect(pathBatches(["a.ts", "b.ts"])).toEqual([["a.ts", "b.ts"]]);
  });
});

describe("runProcess", () => {
  it("keeps characters whole when they span two chunks of output", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "zli-changes-output-"));
    try {
      const text = "é文".repeat(60_000);
      await writeFile(join(cwd, "empty.txt"), "", "utf8");
      await writeFile(join(cwd, "text.txt"), text, "utf8");
      const shown = await runProcess("git", ["diff", "--no-index", "--text", "--", "empty.txt", "text.txt"], {
        cwd,
        timeoutMs: 30_000,
        maxOutputBytes: 1 << 20,
      });
      expect(shown.stdout.includes(text)).toBe(true);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

describe("files marked assume-unchanged", () => {
  it("stay as they are when everything else is stashed and brought back", async () => {
    const cwd = await repository();
    try {
      const service = new GitChangesService();
      const read = () => readFile(join(cwd, "list.txt"), "utf8");
      const tag = async () => (await git(cwd, "ls-files", "-v", "list.txt")).charAt(0);
      await writeFile(join(cwd, "notes.txt"), "notes\n", "utf8");
      await git(cwd, "update-index", "--assume-unchanged", "list.txt");
      await writeFile(join(cwd, "list.txt"), TWO_EDITS, "utf8");
      const { stashes, created } = await service.stash(cwd);
      expect(created).toBe(true);
      await expect(readFile(join(cwd, "notes.txt"))).rejects.toThrow();
      expect([await read(), await tag()]).toEqual([TWO_EDITS, "h"]);
      // Nor does the stash hold what is hidden.
      expect(await git(cwd, "show", "stash@{0}:list.txt")).toBe(numbered());
      await service.stashAction(cwd, { action: "pop", index: 0, commit: stashes[0]?.commit ?? "" });
      expect(await readFile(join(cwd, "notes.txt"), "utf8")).toBe("notes\n");
      expect([await read(), await tag()]).toEqual([TWO_EDITS, "h"]);

      await git(cwd, "update-index", "--no-assume-unchanged", "list.txt");
      await writeFile(join(cwd, "list.txt"), numbered({ 2: "staged" }), "utf8");
      await git(cwd, "add", "list.txt");
      await git(cwd, "update-index", "--assume-unchanged", "list.txt");
      await writeFile(join(cwd, "list.txt"), TWO_EDITS, "utf8");
      await expect(service.stash(cwd)).rejects.toThrow("list.txt has a staged change");
      expect(await git(cwd, "stash", "list")).toBe("");
      expect(await read()).toBe(TWO_EDITS);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }, 30_000);

  it("refuses to bring back a stash that deleted a file whose local version it would lose", async () => {
    const cwd = await repository();
    const name = "renamed.txt";
    try {
      const service = new GitChangesService();
      await rm(join(cwd, "list.txt"));
      const commit = (await service.stash(cwd)).stashes[0]?.commit ?? "";
      await git(cwd, "mv", "list.txt", name);
      await writeFile(join(cwd, name), numbered({ 2: "newer" }), "utf8");
      await git(cwd, "commit", "-qam", "newer");
      await git(cwd, "update-index", "--skip-worktree", name);
      await writeFile(join(cwd, name), TWO_EDITS, "utf8");
      for (const action of ["apply", "pop"] as const) {
        await expect(service.stashAction(cwd, { action, index: 0, commit })).rejects.toThrow(`deletes ${name}`);
      }
      expect(await readFile(join(cwd, name), "utf8")).toBe(TWO_EDITS);
      expect((await service.stashAction(cwd, { action: "drop", index: 0, commit })).stashes).toEqual([]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }, 30_000);

  it.each(["assume-unchanged", "skip-worktree"])(
    "keeps a file marked %s hidden when its staged half is unstaged, and its local text from a discard",
    async (flag) => {
      const cwd = await repository();
      try {
        const service = new GitChangesService();
        const tag = async (name = "list.txt") => (await git(cwd, "ls-files", "-v", name)).charAt(0);
        const stageHalf = async () => {
          await git(cwd, "update-index", `--no-${flag}`, "list.txt");
          await writeFile(join(cwd, "list.txt"), numbered({ 2: "staged" }), "utf8");
          await git(cwd, "add", "list.txt");
          await git(cwd, "update-index", `--${flag}`, "list.txt");
          await writeFile(join(cwd, "list.txt"), TWO_EDITS, "utf8");
        };
        const letter = flag === "skip-worktree" ? "S" : "h";
        await stageHalf();
        await expect(service.discard(cwd, "list.txt")).rejects.toThrow("leaves your local version alone");
        const [hunk = ""] = await hunksOf(cwd, true);
        await expect(service.hunk(cwd, { path: "list.txt", action: "unstage", index: 0, hunk })).rejects.toThrow(
          "Unstage the whole file",
        );
        await service.unstage(cwd);
        expect(await tag()).toBe(letter);
        // "Commit all" stages everything first.
        await writeFile(join(cwd, "work.txt"), "work\n", "utf8");
        await service.stage(cwd);
        expect(await git(cwd, "diff", "--cached", "--name-only")).toBe("work.txt\n");

        // Never committed, so unstaging would leave nothing to hold the mark.
        await writeFile(join(cwd, "new.env"), "secret\n", "utf8");
        await git(cwd, "add", "new.env");
        await git(cwd, "update-index", `--${flag}`, "new.env");
        await expect(service.unstage(cwd)).rejects.toThrow("new.env is marked");
        expect(await tag("new.env")).toBe(letter);
        expect(await readFile(join(cwd, "list.txt"), "utf8")).toBe(TWO_EDITS);
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
    30_000,
  );

  it("are never copied over, or out of, while they have local edits", async () => {
    const [from, to] = await Promise.all([repository(), repository()]);
    try {
      const service = new GitChangesService();
      const write = (root: string, text: string) => writeFile(join(root, "list.txt"), text, "utf8");
      const read = () => readFile(join(to, "list.txt"), "utf8");
      await write(from, numbered({ 2: "work" }));
      await git(to, "update-index", "--skip-worktree", "list.txt");
      await write(to, "local\n");
      await expect(service.copyFrom(from, to, ["list.txt"])).rejects.toThrow("list.txt has local edits");
      expect(await read()).toBe("local\n");
      await write(to, numbered());
      expect(await service.copyFrom(from, to, ["list.txt"])).toEqual({ copied: 1, deleted: 0 });
      await git(from, "update-index", "--assume-unchanged", "list.txt");
      await expect(service.copyFrom(from, to, ["list.txt"])).rejects.toThrow("list.txt has local edits");
    } finally {
      for (const root of [from, to]) await rm(root, { recursive: true, force: true });
    }
  }, 30_000);

  it.skipIf(process.platform === "win32")(
    "count as edited by a link's own target or a folder in their place, never by what a link leads to",
    async () => {
      const cwd = await repository();
      try {
        const edited = async () => [...(await editedMarkedFiles(new GitProcess(), cwd)).keys()];
        await symlink("missing.txt", join(cwd, "dangling"));
        await symlink("list.txt", join(cwd, "link"));
        await writeFile(join(cwd, '"b\\\n".txt'), "text\n", "utf8");
        await git(cwd, "add", "--all");
        await git(cwd, "update-index", "--assume-unchanged", "dangling", "link", "list.txt", '"b\\\n".txt');
        expect(await edited()).toEqual([]);
        await rm(join(cwd, "link"));
        await symlink("elsewhere", join(cwd, "link"));
        await rm(join(cwd, "list.txt"));
        await mkdir(join(cwd, "list.txt"));
        expect(await edited()).toEqual(["link", "list.txt"]);
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
    30_000,
  );
});

describe("a project below the top of its repository", () => {
  it("changes the file Changes lists, never one of the same name further down, and none outside the project", async () => {
    const top = await repository();
    const other = await repository();
    try {
      const write = async (root: string, path: string, text: string) => {
        await mkdir(join(root, path, ".."), { recursive: true });
        await writeFile(join(root, path), text, "utf8");
      };
      const read = (root: string, path: string) => readFile(join(root, path), "utf8");
      await write(top, "p/a", "base\n");
      await write(top, "p/p/a", "base\n");
      await git(top, "add", "--all");
      await git(top, "commit", "--quiet", "-m", "project");
      const reset = async () => {
        for (const path of ["p/a", "p/p/a"]) await write(top, path, "edited\n");
        for (const path of ["p/new", "p/p/new"]) await write(top, path, "new\n");
      };
      const cwd = join(top, "p");
      await git(top, "config", "diff.relative", "true");
      const service = new GitChangesService();
      await reset();

      await service.stage(cwd, ["p/a"]);
      expect(await git(top, "diff", "--cached", "--name-only")).toBe("p/a\n");
      await service.unstage(cwd, ["p/a"]);
      expect(await git(top, "diff", "--cached", "--name-only")).toBe("");
      const [hunk = ""] = splitPatch(await git(top, "diff", "--", "p/a"))?.hunks.map((lines) => lines.join("\n")) ?? [];
      await service.hunk(cwd, { path: "p/a", action: "discard", index: 0, hunk });
      expect([await read(top, "p/a"), await read(top, "p/p/a")]).toEqual(["base\n", "edited\n"]);

      await reset();
      await service.discard(cwd, "p/new");
      await service.discard(cwd, "p/a");
      await expect(read(top, "p/new")).rejects.toThrow();
      expect(await read(top, "p/a")).toBe("base\n");
      expect([await read(top, "p/p/new"), await read(top, "p/p/a")]).toEqual(["new\n", "edited\n"]);

      await reset();
      await write(other, "p/a", "copied\n");
      expect(await service.copyFrom(other, cwd, ["p/a", "p/new"])).toEqual({ copied: 1, deleted: 1 });
      expect(await read(top, "p/a")).toBe("copied\n");
      expect([await read(top, "p/p/new"), await read(top, "p/p/a")]).toEqual(["new\n", "edited\n"]);

      await write(top, "list.txt", "edited\n");
      for (const act of [
        () => service.stage(cwd, ["list.txt"]),
        () => service.discard(cwd, "list.txt"),
        () => service.copyFrom(other, cwd, ["list.txt"]),
      ]) {
        await expect(act()).rejects.toThrow("outside this project's folder");
      }
      expect(await read(top, "list.txt")).toBe("edited\n");

      // Files marked for git to ignore: one outside the project is not its business, one inside keeps its edits.
      await git(top, "reset", "--quiet", "--hard");
      for (const path of ["top.env", "p/own.env"]) {
        await write(top, path, "secret\n");
        await git(top, "add", path);
        await git(top, "update-index", "--assume-unchanged", path);
        if (path === "top.env") await service.unstage(cwd);
        else await expect(service.unstage(cwd)).rejects.toThrow("p/own.env is marked");
      }
      await git(top, "update-index", "--assume-unchanged", "p/a");
      await write(top, "p/a", "local\n");
      await expect(service.copyFrom(other, cwd, ["p/a"])).rejects.toThrow("p/a has local edits");
      expect(await read(top, "p/a")).toBe("local\n");
    } finally {
      for (const root of [top, other]) await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});
