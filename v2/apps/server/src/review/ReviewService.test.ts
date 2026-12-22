import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorktreeId } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";
import { TeamGit } from "../buddies/teamGit.js";
import { GitProcess, GitProcessError } from "../git/GitProcess.js";
import { parseNumstat, ReviewService } from "./ReviewService.js";

const WORKTREE_ID = WorktreeId.parse("00000000-0000-4000-8000-000000000001");

async function createRepository(): Promise<{
  directory: string;
  repositoryPath: string;
  worktreePath: string;
  git: GitProcess;
}> {
  const directory = await mkdtemp(join(tmpdir(), "zli-review-real-"));
  const repositoryPath = join(directory, "repo");
  const worktreePath = join(directory, "feature-worktree");
  await mkdir(repositoryPath, { recursive: true });
  const git = new GitProcess();
  await git.run(["init"], { cwd: repositoryPath });
  await git.run(["config", "user.email", "zli-review@example.invalid"], { cwd: repositoryPath });
  await git.run(["config", "user.name", "ZLI Review"], { cwd: repositoryPath });
  await writeFile(join(repositoryPath, "README.md"), "base\n", "utf8");
  await git.run(["add", "README.md"], { cwd: repositoryPath });
  await git.run(["commit", "-m", "base"], { cwd: repositoryPath });
  await git.run(["branch", "-M", "main"], { cwd: repositoryPath });
  await git.run(["worktree", "add", "--no-track", "-b", "feature/ui", worktreePath, "main"], { cwd: repositoryPath });
  return { directory, repositoryPath, worktreePath, git };
}

describe("ReviewService", () => {
  it("builds bounded file projections from Git status and numstat", async () => {
    const calls: string[][] = [];
    const service = new ReviewService({
      run: async (args) => {
        calls.push([...args]);
        if (args[0] === "rev-parse") return { code: 0, stdout: "feature/ui\n", stderr: "" };
        if (args[0] === "status")
          return { code: 0, stdout: " M src/App.tsx\0?? notes.txt\0UU src/conflict.ts\0", stderr: "" };
        if (args[0] === "merge-base") return { code: 0, stdout: "abc123\n", stderr: "" };
        // logo.png was committed since the base; touched.png only has a new time.
        if (args.includes("--cached")) return { code: 0, stdout: "assets/logo.png\0src/App.tsx\0", stderr: "" };
        return {
          code: 0,
          stdout: "2\t1\tsrc/App.tsx\0-\t-\tassets/logo.png\0-\t-\ttouched.png\0",
          stderr: "",
        };
      },
    });
    const review = await service.refresh({
      worktreeId: WorktreeId.parse("00000000-0000-4000-8000-000000000001"),
      worktreePath: "C:/repo/worktree",
      repositoryPath: "C:/repo",
      branch: "feature/ui",
      baseRef: "main",
    });
    expect(review.state).toBe("conflicted");
    expect(review.files).toEqual([
      {
        path: "assets/logo.png",
        kind: "modified",
        staged: false,
        unstaged: false,
        additions: 0,
        deletions: 0,
        binary: true,
      },
      {
        path: "notes.txt",
        kind: "untracked",
        staged: false,
        unstaged: true,
        additions: 0,
        deletions: 0,
        binary: false,
      },
      {
        path: "src/App.tsx",
        kind: "modified",
        staged: false,
        unstaged: true,
        additions: 2,
        deletions: 1,
        binary: false,
      },
      {
        path: "src/conflict.ts",
        kind: "modified",
        staged: false,
        unstaged: true,
        additions: 0,
        deletions: 0,
        binary: false,
      },
    ]);
    expect(review.conflictFiles).toEqual(["src/conflict.ts"]);
    expect(calls[1]).toEqual(["status", "--porcelain=v1", "-z"]);
    expect(calls.slice(2, 3)).toEqual([
      ["-c", "diff.autoRefreshIndex=false", "diff", "--numstat", "--find-renames", "-z", "--merge-base", "main"],
    ]);
  });

  it("shows a file taken out of the index but kept on disk as a staged deletion", async () => {
    const service = new ReviewService({
      run: async (args) => ({ code: 0, stdout: args[0] === "status" ? "D  a.ts\0?? a.ts\0" : "", stderr: "" }),
    });
    const input = {
      worktreeId: WORKTREE_ID,
      worktreePath: "/repo",
      repositoryPath: "/repo",
      branch: "x",
      baseRef: "main",
    };
    expect((await service.refresh(input)).files).toMatchObject([{ path: "a.ts", kind: "deleted", staged: true }]);
  });

  it("finds a merge conflict listed after thousands of other files", async () => {
    const status = `${Array.from({ length: 9_000 }, (_, index) => `M  src/a-long-folder-name/file-${index}.ts\0`).join("")}UU z.ts\0`;
    const git = new GitProcess({
      execute: async (args) => {
        if (args[0] === "merge") return { code: 1, stdout: "", stderr: "" };
        if (args[0] === "status") return { code: 0, stdout: args.includes("-z") ? status : "", stderr: "" };
        return { code: 0, stdout: "main\n", stderr: "" };
      },
    });
    const review = await new ReviewService(git).merge({
      worktreeId: WORKTREE_ID,
      worktreePath: "/worktree",
      repositoryPath: "/repo",
      branch: "feature/ui",
      baseRef: "main",
      targetRef: "main",
    });
    expect(review).toMatchObject({ state: "conflicted", conflictFiles: ["z.ts"] });
  });

  it("finds the merge base itself when git is too old for diff --merge-base", async () => {
    const calls: string[] = [];
    const service = new ReviewService({
      run: async (args) => {
        calls.push(args.join(" "));
        if (args.includes("--merge-base")) throw new GitProcessError("failed", 129, args, "", "error: invalid option");
        const stdout = args[0] === "merge-base" ? "abc123\n" : args.includes("diff") ? "2\t1\ta.ts\0" : "";
        return { code: 0, stdout, stderr: "" };
      },
    });
    const review = await service.refresh({
      worktreeId: WORKTREE_ID,
      worktreePath: "/repo",
      repositoryPath: "/repo",
      branch: "feature/ui",
      baseRef: "main",
    });
    expect(calls).toContain("-c diff.autoRefreshIndex=false diff --numstat --find-renames -z abc123");
    expect(review.files).toMatchObject([{ path: "a.ts", additions: 2, deletions: 1 }]);
  });

  it("parses numstat -z records, including renames and binary files", () => {
    expect(parseNumstat("3\t1\tsrc/a b.ts\x000\t0\t\x00old/name.ts\x00new/name.ts\x00-\t-\tlogo.png\x00")).toEqual([
      { path: "src/a b.ts", additions: 3, deletions: 1, binary: false },
      { path: "new/name.ts", oldPath: "old/name.ts", additions: 0, deletions: 0, binary: false },
      { path: "logo.png", additions: 0, deletions: 0, binary: true },
    ]);
  });

  // A real repository needs about a dozen git processes, which can exceed the default timeout on Windows runners.
  it("counts added and removed lines of uncommitted, committed, and untracked changes", async () => {
    const fixture = await createRepository();
    try {
      await writeFile(join(fixture.worktreePath, "README.md"), "changed\nsecond\n", "utf8");
      await writeFile(join(fixture.worktreePath, "committed.txt"), "one\ntwo\nthree\n", "utf8");
      await fixture.git.run(["add", "committed.txt"], { cwd: fixture.worktreePath });
      await fixture.git.run(["commit", "-m", "committed"], { cwd: fixture.worktreePath });
      await writeFile(join(fixture.worktreePath, "committed.txt"), "one\nthree\n", "utf8");
      await writeFile(join(fixture.worktreePath, "untracked.txt"), "a\nb\nno newline", "utf8");

      const review = await new ReviewService(fixture.git).refresh({
        worktreeId: WORKTREE_ID,
        worktreePath: fixture.worktreePath,
        repositoryPath: fixture.repositoryPath,
        branch: "feature/ui",
        baseRef: "main",
      });
      expect(review.files).toEqual([
        expect.objectContaining({ path: "README.md", staged: false, unstaged: true, additions: 2, deletions: 1 }),
        expect.objectContaining({ path: "committed.txt", staged: false, unstaged: true, additions: 2, deletions: 0 }),
        expect.objectContaining({ path: "untracked.txt", kind: "untracked", unstaged: true, additions: 3 }),
      ]);
    } finally {
      await rm(fixture.directory, { recursive: true, force: true });
    }
  }, 30_000);

  it("loads a bounded on-demand patch for a reviewed file", async () => {
    const service = new ReviewService({
      run: async (args) => {
        if (args[0] === "rev-parse") return { code: 0, stdout: "feature/ui\n", stderr: "" };
        if (args[0] === "status") return { code: 0, stdout: " M src/App.tsx\0", stderr: "" };
        if (args[0] === "merge-base") return { code: 0, stdout: "abc123\n", stderr: "" };
        if (args[1] === "--numstat") return { code: 0, stdout: "2\t1\tsrc/App.tsx\0", stderr: "" };
        return { code: 0, stdout: "@@ -1,1 +1,2 @@\n-old\n+new\n", stderr: "" };
      },
    });

    const review = await service.diff({
      worktreeId: WORKTREE_ID,
      worktreePath: "C:/repo/worktree",
      repositoryPath: "C:/repo",
      branch: "feature/ui",
      baseRef: "main",
      path: "src/App.tsx",
    });
    expect(review.diff).toMatchObject({
      path: "src/App.tsx",
      patch: "@@ -1,1 +1,2 @@\n-old\n+new\n",
      truncated: false,
      binary: false,
    });
  });

  it("rejects review paths that escape the worktree", async () => {
    const service = new ReviewService({ run: async () => ({ code: 0, stdout: "", stderr: "" }) });
    await expect(
      service.diff({
        worktreeId: WORKTREE_ID,
        worktreePath: "C:/repo/worktree",
        repositoryPath: "C:/repo",
        branch: "feature/ui",
        baseRef: "main",
        path: "../secrets.txt",
      }),
    ).rejects.toThrow("Unsafe review path");
  });

  it("loads the content of an untracked text file on demand", async () => {
    const fixture = await createRepository();
    try {
      await writeFile(join(fixture.worktreePath, "new-file.txt"), "new file content\n", "utf8");
      const review = await new ReviewService(fixture.git).diff({
        worktreeId: WORKTREE_ID,
        worktreePath: fixture.worktreePath,
        repositoryPath: fixture.repositoryPath,
        branch: "feature/ui",
        baseRef: "main",
        path: "new-file.txt",
      });
      expect(review.diff?.patch).toContain("new file content");
    } finally {
      await rm(fixture.directory, { recursive: true, force: true });
    }
  });

  it("does not read an untracked symlink target outside the worktree", async () => {
    const fixture = await createRepository();
    try {
      const privateFile = join(fixture.directory, "private.txt");
      await writeFile(privateFile, "outside worktree secret\n", "utf8");
      await symlink(privateFile, join(fixture.worktreePath, "linked-secret.txt"), "file");

      const review = await new ReviewService(fixture.git).diff({
        worktreeId: WORKTREE_ID,
        worktreePath: fixture.worktreePath,
        repositoryPath: fixture.repositoryPath,
        branch: "feature/ui",
        baseRef: "main",
        path: "linked-secret.txt",
      });

      expect(review.diff?.patch).not.toContain("outside worktree secret");
    } finally {
      await rm(fixture.directory, { recursive: true, force: true });
    }
  });

  it("stages all files when nothing is staged and commits with an argument-safe message", async () => {
    const calls: string[][] = [];
    const service = new ReviewService({
      run: async (args) => {
        calls.push([...args]);
        if (args[0] === "rev-parse") return { code: 0, stdout: "main\n", stderr: "" };
        if (args[0] === "merge-base") return { code: 0, stdout: "abc123\n", stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    await service.commit({
      worktreeId: WorktreeId.parse("00000000-0000-4000-8000-000000000001"),
      worktreePath: "C:/repo/worktree",
      repositoryPath: "C:/repo",
      branch: "main",
      baseRef: "main",
      message: "ship review",
    });
    expect(calls.slice(0, 3)).toEqual([
      ["diff", "--cached", "--name-only", "-z"],
      ["add", "--all", "--", "."],
      ["commit", "-m", "ship review"],
    ]);
  });

  it("merges the worktree branch into a clean checked-out target", async () => {
    const calls: Array<{ args: string[]; cwd: string }> = [];
    const service = new ReviewService({
      run: async (args, options) => {
        calls.push({ args: [...args], cwd: options.cwd });
        if (args[0] === "status") return { code: 0, stdout: "", stderr: "" };
        if (args[0] === "rev-parse") return { code: 0, stdout: "main\n", stderr: "" };
        if (args[0] === "merge-base") return { code: 0, stdout: "abc123\n", stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    await service.merge({
      worktreeId: WorktreeId.parse("00000000-0000-4000-8000-000000000001"),
      worktreePath: "C:/repo/worktree",
      repositoryPath: "C:/repo",
      branch: "feature/ui",
      baseRef: "main",
      targetRef: "main",
    });
    expect(calls.filter((call) => call.args[0] !== "ls-files").slice(0, 3)).toEqual([
      { args: ["status", "--porcelain=v1"], cwd: "C:/repo" },
      { args: ["rev-parse", "--abbrev-ref", "HEAD"], cwd: "C:/repo" },
      { args: ["merge", "--no-edit", "--no-ff", "--", "feature/ui"], cwd: "C:/repo" },
    ]);
  });

  it("aborts a target checkout merge instead of touching the worktree", async () => {
    const calls: Array<{ args: string[]; cwd: string }> = [];
    const service = new ReviewService({
      run: async (args, options) => {
        calls.push({ args: [...args], cwd: options.cwd });
        if (args[0] === "rev-parse") return { code: 0, stdout: "feature/ui\n", stderr: "" };
        if (args[0] === "merge-base") return { code: 0, stdout: "abc123\n", stderr: "" };
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    await service.abortMerge({
      worktreeId: WorktreeId.parse("00000000-0000-4000-8000-000000000001"),
      worktreePath: "C:/repo/worktree",
      repositoryPath: "C:/repo",
      branch: "feature/ui",
      baseRef: "main",
    });
    expect(calls[0]).toEqual({ args: ["merge", "--abort"], cwd: "C:/repo" });
  });

  it("merges a real feature worktree into the checked-out target", async () => {
    const fixture = await createRepository();
    try {
      await writeFile(join(fixture.worktreePath, "change.txt"), "feature change\n", "utf8");
      const service = new ReviewService(fixture.git);
      await service.commit({
        worktreeId: WORKTREE_ID,
        worktreePath: fixture.worktreePath,
        repositoryPath: fixture.repositoryPath,
        branch: "feature/ui",
        baseRef: "main",
        message: "feature change",
      });
      await service.merge({
        worktreeId: WORKTREE_ID,
        worktreePath: fixture.worktreePath,
        repositoryPath: fixture.repositoryPath,
        branch: "feature/ui",
        baseRef: "main",
        targetRef: "main",
      });
      await expect(
        fixture.git.run(["show", "main:change.txt"], { cwd: fixture.repositoryPath }),
      ).resolves.toMatchObject({ stdout: "feature change\n" });
    } finally {
      await rm(fixture.directory, { recursive: true, force: true });
    }
  });

  it("commits uncommitted worktree changes before merging when given a message", async () => {
    const fixture = await createRepository();
    try {
      await writeFile(join(fixture.worktreePath, "loose.txt"), "not committed yet\n", "utf8");
      await new ReviewService(fixture.git).merge({
        worktreeId: WORKTREE_ID,
        worktreePath: fixture.worktreePath,
        repositoryPath: fixture.repositoryPath,
        branch: "feature/ui",
        baseRef: "main",
        targetRef: "main",
        commitMessage: "Work from Fox",
      });
      await expect(fixture.git.run(["show", "main:loose.txt"], { cwd: fixture.repositoryPath })).resolves.toMatchObject(
        { stdout: "not committed yet\n" },
      );
    } finally {
      await rm(fixture.directory, { recursive: true, force: true });
    }
  });

  it("refuses a branch that changes a file marked assume-unchanged, and keeps the person's version of it", async () => {
    const fixture = await createRepository();
    try {
      const run = (cwd: string, ...args: string[]) => fixture.git.run(args, { cwd });
      const readme = join(fixture.repositoryPath, "README.md");
      await run(fixture.repositoryPath, "update-index", "--assume-unchanged", "README.md");
      await writeFile(readme, "local settings\n", "utf8");
      await writeFile(join(fixture.worktreePath, "README.md"), "from the branch\n", "utf8");
      await run(fixture.worktreePath, "commit", "-am", "change");
      const merge = () =>
        new ReviewService(fixture.git).merge({
          worktreeId: WORKTREE_ID,
          worktreePath: fixture.worktreePath,
          repositoryPath: fixture.repositoryPath,
          branch: "feature/ui",
          baseRef: "main",
          targetRef: "main",
        });
      await expect(merge()).rejects.toThrow("your local version of README.md");
      const team = new TeamGit(fixture.git);
      expect(await team.merge(fixture.repositoryPath, "feature/ui", "m")).toMatchObject({ kind: "failed" });
      expect(await readFile(readme, "utf8")).toBe("local settings\n");

      // Git refuses for another file here, and would take the marked one down with it.
      await run(fixture.worktreePath, "checkout", "main", "--", "README.md");
      await writeFile(join(fixture.worktreePath, "notes"), "from the branch\n", "utf8");
      await run(fixture.worktreePath, "add", "--all");
      await run(fixture.worktreePath, "commit", "-m", "notes");
      await mkdir(join(fixture.repositoryPath, "notes"));
      await writeFile(join(fixture.repositoryPath, "notes", "mine.txt"), "mine\n", "utf8");
      expect(await team.merge(fixture.repositoryPath, "feature/ui", "m")).toMatchObject({
        kind: "failed",
        message: expect.stringContaining("Local changes to notes"),
      });
      expect(await readFile(readme, "utf8")).toBe("local settings\n");
    } finally {
      await rm(fixture.directory, { recursive: true, force: true });
    }
  }, 30_000);

  it("refuses a dirty target without changing the feature worktree", async () => {
    const fixture = await createRepository();
    try {
      await writeFile(join(fixture.worktreePath, "change.txt"), "feature change\n", "utf8");
      const service = new ReviewService(fixture.git);
      await service.commit({
        worktreeId: WORKTREE_ID,
        worktreePath: fixture.worktreePath,
        repositoryPath: fixture.repositoryPath,
        branch: "feature/ui",
        baseRef: "main",
        message: "feature change",
      });
      await writeFile(join(fixture.repositoryPath, "dirty.txt"), "do not touch\n", "utf8");
      await expect(
        service.merge({
          worktreeId: WORKTREE_ID,
          worktreePath: fixture.worktreePath,
          repositoryPath: fixture.repositoryPath,
          branch: "feature/ui",
          baseRef: "main",
          targetRef: "main",
        }),
      ).rejects.toThrow("Target repository has uncommitted changes");
      await expect(fixture.git.run(["status", "--porcelain=v1"], { cwd: fixture.worktreePath })).resolves.toMatchObject(
        { stdout: "" },
      );
    } finally {
      await rm(fixture.directory, { recursive: true, force: true });
    }
  });

  it("leaves a real conflict in the target and aborts it there", async () => {
    const fixture = await createRepository();
    try {
      await writeFile(join(fixture.repositoryPath, "conflict.txt"), "base\n", "utf8");
      await fixture.git.run(["add", "conflict.txt"], { cwd: fixture.repositoryPath });
      await fixture.git.run(["commit", "-m", "add conflict file"], { cwd: fixture.repositoryPath });
      await fixture.git.run(["reset", "--hard", "main"], { cwd: fixture.worktreePath });
      await writeFile(join(fixture.worktreePath, "conflict.txt"), "feature\n", "utf8");
      const service = new ReviewService(fixture.git);
      await service.commit({
        worktreeId: WORKTREE_ID,
        worktreePath: fixture.worktreePath,
        repositoryPath: fixture.repositoryPath,
        branch: "feature/ui",
        baseRef: "main",
        message: "feature conflict",
      });
      await writeFile(join(fixture.repositoryPath, "conflict.txt"), "main\n", "utf8");
      await fixture.git.run(["add", "conflict.txt"], { cwd: fixture.repositoryPath });
      await fixture.git.run(["commit", "-m", "main conflict"], { cwd: fixture.repositoryPath });

      const conflicted = await service.merge({
        worktreeId: WORKTREE_ID,
        worktreePath: fixture.worktreePath,
        repositoryPath: fixture.repositoryPath,
        branch: "feature/ui",
        baseRef: "main",
        targetRef: "main",
      });
      expect(conflicted.state).toBe("conflicted");
      expect(conflicted.conflictFiles).toContain("conflict.txt");
      await expect(fixture.git.run(["status", "--porcelain=v1"], { cwd: fixture.worktreePath })).resolves.toMatchObject(
        { stdout: "" },
      );
      // Abort looks for the folder the merge stopped in: the target, not the feature worktree.
      expect(await service.mergeInProgress(fixture.repositoryPath)).toBe(true);
      expect(await service.mergeInProgress(fixture.worktreePath)).toBe(false);
      await expect(
        service.abortMerge({
          worktreeId: WORKTREE_ID,
          worktreePath: fixture.worktreePath,
          repositoryPath: fixture.repositoryPath,
          branch: "feature/ui",
          baseRef: "main",
        }),
      ).resolves.toBeDefined();
      await expect(
        fixture.git.run(["status", "--porcelain=v1"], { cwd: fixture.repositoryPath }),
      ).resolves.toMatchObject({ stdout: "" });
      expect(await service.mergeInProgress(fixture.repositoryPath)).toBe(false);
    } finally {
      await rm(fixture.directory, { recursive: true, force: true });
    }
  });

  it("keeps binary and rename metadata while mixing staged and unstaged changes", async () => {
    const fixture = await createRepository();
    try {
      await writeFile(join(fixture.repositoryPath, "old-name.txt"), "rename me\n", "utf8");
      await fixture.git.run(["add", "old-name.txt"], { cwd: fixture.repositoryPath });
      await fixture.git.run(["commit", "-m", "add rename source"], { cwd: fixture.repositoryPath });
      await fixture.git.run(["merge", "main"], { cwd: fixture.worktreePath });
      await fixture.git.run(["mv", "old-name.txt", "new-name.txt"], { cwd: fixture.worktreePath });
      await writeFile(join(fixture.worktreePath, "logo.bin"), Buffer.from([0, 1, 2, 255]));
      await fixture.git.run(["add", "--all"], { cwd: fixture.worktreePath });
      await fixture.git.run(["commit", "-m", "rename and binary"], { cwd: fixture.worktreePath });
      await writeFile(join(fixture.worktreePath, "staged.txt"), "staged\n", "utf8");
      await fixture.git.run(["add", "staged.txt"], { cwd: fixture.worktreePath });
      await writeFile(join(fixture.worktreePath, "README.md"), "unstaged\n", "utf8");

      const review = await new ReviewService(fixture.git).refresh({
        worktreeId: WORKTREE_ID,
        worktreePath: fixture.worktreePath,
        repositoryPath: fixture.repositoryPath,
        branch: "feature/ui",
        baseRef: "main",
      });
      expect(review.files).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: "new-name.txt", oldPath: "old-name.txt", kind: "renamed" }),
          expect.objectContaining({ path: "logo.bin", binary: true }),
          expect.objectContaining({ path: "staged.txt", staged: true, unstaged: false }),
          expect.objectContaining({ path: "README.md", staged: false, unstaged: true }),
        ]),
      );
    } finally {
      await rm(fixture.directory, { recursive: true, force: true });
    }
  });

  it("rejects an invalid commit message without changing the worktree", async () => {
    const fixture = await createRepository();
    try {
      await writeFile(join(fixture.worktreePath, "pending.txt"), "pending\n", "utf8");
      const service = new ReviewService(fixture.git);
      await expect(
        service.commit({
          worktreeId: WORKTREE_ID,
          worktreePath: fixture.worktreePath,
          repositoryPath: fixture.repositoryPath,
          branch: "feature/ui",
          baseRef: "main",
          message: "   ",
        }),
      ).rejects.toThrow("Commit message must contain visible text");
      await expect(fixture.git.run(["status", "--porcelain=v1"], { cwd: fixture.worktreePath })).resolves.toMatchObject(
        { stdout: "?? pending.txt\n" },
      );
    } finally {
      await rm(fixture.directory, { recursive: true, force: true });
    }
  });

  it("preserves changes when a real pre-commit hook rejects the commit", async () => {
    const fixture = await createRepository();
    try {
      const hooksPath = join(fixture.directory, "hooks");
      await mkdir(hooksPath, { recursive: true });
      await writeFile(
        join(hooksPath, "pre-commit"),
        "#!/bin/sh\nprintf '%s\\n' 'blocked by test hook' >&2\nexit 1\n",
        "utf8",
      );
      await chmod(join(hooksPath, "pre-commit"), 0o755);
      await fixture.git.run(["config", "core.hooksPath", hooksPath], { cwd: fixture.repositoryPath });
      await writeFile(join(fixture.worktreePath, "hooked.txt"), "keep me\n", "utf8");

      await expect(
        new ReviewService(fixture.git).commit({
          worktreeId: WORKTREE_ID,
          worktreePath: fixture.worktreePath,
          repositoryPath: fixture.repositoryPath,
          branch: "feature/ui",
          baseRef: "main",
          message: "blocked commit",
        }),
      ).rejects.toThrow();
      await expect(fixture.git.run(["status", "--porcelain=v1"], { cwd: fixture.worktreePath })).resolves.toMatchObject(
        { stdout: "A  hooked.txt\n" },
      );
    } finally {
      await rm(fixture.directory, { recursive: true, force: true });
    }
  });

  it("refreshes a detached worktree base without inventing a branch", async () => {
    const fixture = await createRepository();
    try {
      await fixture.git.run(["checkout", "--detach", "main"], { cwd: fixture.worktreePath });
      await writeFile(join(fixture.worktreePath, "detached.txt"), "detached\n", "utf8");
      const review = await new ReviewService(fixture.git).refresh({
        worktreeId: WORKTREE_ID,
        worktreePath: fixture.worktreePath,
        repositoryPath: fixture.repositoryPath,
        branch: "feature/ui",
        baseRef: "main",
      });
      expect(review.branch).toBe("HEAD");
      expect(review.files).toEqual([expect.objectContaining({ path: "detached.txt", kind: "untracked" })]);
    } finally {
      await rm(fixture.directory, { recursive: true, force: true });
    }
  });
  it("commits only the staged changes when something is staged", async () => {
    const fixture = await createRepository();
    try {
      await writeFile(join(fixture.worktreePath, "README.md"), "staged edit\n", "utf8");
      await fixture.git.run(["add", "README.md"], { cwd: fixture.worktreePath });
      await writeFile(join(fixture.worktreePath, "README.md"), "staged edit\nunstaged edit\n", "utf8");
      await writeFile(join(fixture.worktreePath, "left out.txt"), "not staged\n", "utf8");
      await new ReviewService(fixture.git).commit({
        worktreeId: WORKTREE_ID,
        worktreePath: fixture.worktreePath,
        repositoryPath: fixture.repositoryPath,
        branch: "feature/ui",
        baseRef: "main",
        message: "staged only",
      });
      await expect(fixture.git.run(["show", "HEAD:README.md"], { cwd: fixture.worktreePath })).resolves.toMatchObject({
        stdout: "staged edit\n",
      });
      await expect(fixture.git.run(["status", "--porcelain=v1"], { cwd: fixture.worktreePath })).resolves.toMatchObject(
        { stdout: ' M README.md\n?? "left out.txt"\n' },
      );
    } finally {
      await rm(fixture.directory, { recursive: true, force: true });
    }
  });

  it("lists names with spaces once and splits a partly staged diff into staged and unstaged halves", async () => {
    const fixture = await createRepository();
    try {
      await writeFile(join(fixture.worktreePath, "README.md"), "base\nstaged line\n", "utf8");
      await fixture.git.run(["add", "README.md"], { cwd: fixture.worktreePath });
      await writeFile(join(fixture.worktreePath, "README.md"), "base\nstaged line\nunstaged line\n", "utf8");
      await writeFile(join(fixture.worktreePath, "with space.txt"), "x\n", "utf8");
      const input = {
        worktreeId: WORKTREE_ID,
        worktreePath: fixture.worktreePath,
        repositoryPath: fixture.repositoryPath,
        branch: "feature/ui",
        baseRef: "main",
      };
      const service = new ReviewService(fixture.git);
      const review = await service.diff({ ...input, path: "README.md" });
      expect(review.files.map((file) => [file.path, file.staged, file.unstaged])).toEqual([
        ["README.md", true, true],
        ["with space.txt", false, true],
      ]);
      expect(review.diff?.patch).toContain("+staged line\n+unstaged line");
      expect(review.diff?.stagedPatch).toContain("+staged line");
      expect(review.diff?.stagedPatch).not.toContain("unstaged line");
      expect(review.diff?.unstagedPatch).toContain("+unstaged line");
      expect(review.diff?.unstagedPatch).not.toContain("+staged line");
      expect((await service.diff({ ...input, path: "with space.txt" })).diff?.stagedPatch).toBeUndefined();
    } finally {
      await rm(fixture.directory, { recursive: true, force: true });
    }
  });
});
