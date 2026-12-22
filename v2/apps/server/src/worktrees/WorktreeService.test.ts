import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";

import { GitProcess, GitProcessError } from "../git/GitProcess.js";
import { WorktreeService } from "./WorktreeService.js";

const execFileAsync = promisify(execFile);
const roots: string[] = [];

async function createRepository() {
  const root = await mkdtemp(join(tmpdir(), "zli-v2-worktree-"));
  roots.push(root);
  const repoPath = join(root, "repo");
  const worktreesPath = join(root, "worktrees");
  await mkdir(repoPath);
  await mkdir(worktreesPath);
  await execFileAsync("git", ["init", "-b", "main"], { cwd: repoPath });
  await execFileAsync("git", ["config", "user.email", "zli-tests@example.invalid"], { cwd: repoPath });
  await execFileAsync("git", ["config", "user.name", "ZLI Tests"], { cwd: repoPath });
  await writeFile(join(repoPath, "README.md"), "initial\n");
  await execFileAsync("git", ["add", "README.md"], { cwd: repoPath });
  await execFileAsync("git", ["commit", "-m", "initial"], { cwd: repoPath });
  return { root, repoPath, worktreesPath };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("worktree lifecycle", () => {
  it("isolates five children at the parent's pending snapshot without changing its index", async () => {
    const { repoPath, worktreesPath } = await createRepository();
    const service = new WorktreeService(new GitProcess());
    await writeFile(join(repoPath, "README.md"), "staged\n");
    await execFileAsync("git", ["add", "README.md"], { cwd: repoPath });
    await writeFile(join(repoPath, "README.md"), "pending\n");
    await writeFile(join(repoPath, "new.txt"), "new");
    await writeFile(join(repoPath, ".gitignore"), "ignored.txt\n");
    await writeFile(join(repoPath, "ignored.txt"), "private");
    const children = Array.from({ length: 5 }, (_, i) => `child-${i}`);
    await Promise.all(
      children.map(async (branch) => {
        const worktreePath = join(worktreesPath, branch);
        await service.create({
          repoPath,
          workspaceRoot: worktreesPath,
          worktreePath,
          jobId: branch,
          branch,
          snapshotPath: repoPath,
        }).promise;
        expect((await readFile(join(worktreePath, "README.md"), "utf8")).trim()).toBe("pending");
        expect(await readFile(join(worktreePath, "new.txt"), "utf8")).toBe("new");
        await expect(readFile(join(worktreePath, "ignored.txt"))).rejects.toMatchObject({ code: "ENOENT" });
        await writeFile(join(worktreePath, "README.md"), branch);
      }),
    );
    for (const branch of children)
      expect(await readFile(join(worktreesPath, branch, "README.md"), "utf8")).toBe(branch);
    expect(await readFile(join(repoPath, "README.md"), "utf8")).toBe("pending\n");
    expect((await execFileAsync("git", ["show", ":README.md"], { cwd: repoPath })).stdout.trim()).toBe("staged");
  }, 30000);

  it("copies a subfolder project's own files to the same folder, where its .gitignore covers them", async () => {
    const { root, repoPath, worktreesPath } = await createRepository();
    const run = async (cwd: string, ...args: string[]) => (await execFileAsync("git", args, { cwd })).stdout;
    const project = join(repoPath, "p");
    await mkdir(project);
    await writeFile(join(project, ".gitignore"), ".env\nlinked\n");
    await writeFile(join(project, ".worktreeinclude"), ".env\nlinked/.env\n");
    await run(repoPath, "add", "--all");
    await run(repoPath, "commit", "-m", "project");
    await mkdir(join(project, "linked"));
    for (const path of [".env", "linked/.env"]) await writeFile(join(project, path), "secret\n");
    // On the new branch that folder is a link out of the worktree. Windows needs special rights to make one.
    const links = process.platform !== "win32";
    const outside = join(root, "outside");
    await mkdir(outside);
    await run(repoPath, "branch", "linked");
    const other = join(root, "other");
    await run(repoPath, "worktree", "add", other, "linked");
    if (links) {
      await symlink(outside, join(other, "p", "linked"));
      await run(other, "add", "--force", "p/linked");
      await run(other, "commit", "-m", "link");
    }

    const target = join(worktreesPath, "child");
    const { includeReport } = await new WorktreeService(new GitProcess()).create({
      jobId: "child",
      repoPath: project,
      workspaceRoot: worktreesPath,
      worktreePath: target,
      branch: "child",
      baseRef: "linked",
    }).promise;
    expect(await readFile(join(target, "p", ".env"), "utf8")).toBe("secret\n");
    await expect(readFile(join(target, ".env"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await run(target, "status", "--porcelain")).toBe("");
    if (links) expect(includeReport?.skipped).toEqual([{ entry: "linked/.env", reason: "traversal" }]);
    await expect(readFile(join(outside, ".env"))).rejects.toMatchObject({ code: "ENOENT" });
  }, 30_000);

  it("creates a worktree through argument-safe git and reports lifecycle states", async () => {
    const { repoPath, worktreesPath } = await createRepository();
    const states: string[] = [];
    const service = new WorktreeService(new GitProcess());
    const target = join(worktreesPath, "feature-one");

    const job = service.create({
      jobId: "job-1",
      repoPath,
      workspaceRoot: worktreesPath,
      worktreePath: target,
      branch: "feature/one",
      baseRef: "main",
      onState: (state) => states.push(state),
    });
    const result = await job.promise;

    expect(result.status).toBe("ready");
    expect(states).toEqual(["queued", "creating", "ready"]);
    await expect(execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: target })).resolves.toMatchObject({
      stdout: "feature/one\n",
    });
  });

  it("starts from the freshly fetched remote branch when asked", async () => {
    const { root, repoPath: upstream } = await createRepository();
    const local = join(root, "local");
    await execFileAsync("git", ["clone", upstream, local]);
    await writeFile(join(upstream, "README.md"), "newer\n");
    await execFileAsync("git", ["commit", "-am", "newer"], { cwd: upstream });
    const states: string[] = [];
    const service = new WorktreeService(new GitProcess());
    const target = join(root, "local-worktrees", "fresh");
    await service.create({
      jobId: "job-remote",
      repoPath: local,
      workspaceRoot: join(root, "local-worktrees"),
      worktreePath: target,
      branch: "fresh",
      baseRef: "main",
      fromRemote: true,
      onState: (state) => states.push(state),
    }).promise;
    expect(states).toEqual(["queued", "fetching", "creating", "ready"]);
    expect((await readFile(join(target, "README.md"), "utf8")).trim()).toBe("newer");
  });

  it("keeps the local branch when there is no remote to fetch from", async () => {
    const { repoPath, worktreesPath } = await createRepository();
    const service = new WorktreeService(new GitProcess());
    const result = await service.create({
      jobId: "job-offline",
      repoPath,
      workspaceRoot: worktreesPath,
      worktreePath: join(worktreesPath, "offline"),
      branch: "offline",
      fromRemote: true,
    }).promise;
    expect(result.status).toBe("ready");
  });

  it("deduplicates concurrent creates for the same job id", async () => {
    const { repoPath, worktreesPath } = await createRepository();
    const service = new WorktreeService(new GitProcess());
    const input = {
      jobId: "job-duplicate",
      repoPath,
      workspaceRoot: worktreesPath,
      worktreePath: join(worktreesPath, "feature-duplicate"),
      branch: "feature/duplicate",
    };

    const first = service.create(input);
    const second = service.create(input);
    expect(second).toBe(first);
    await expect(first.promise).resolves.toMatchObject({ status: "ready" });
  });

  it("rejects traversal and unsafe refs before invoking git", async () => {
    const { repoPath, worktreesPath } = await createRepository();
    const service = new WorktreeService(new GitProcess());

    await expect(
      service.create({
        jobId: "job-traversal",
        repoPath,
        workspaceRoot: worktreesPath,
        worktreePath: join(worktreesPath, "..", "outside"),
        branch: "feature/safe",
      }).promise,
    ).rejects.toMatchObject({ code: "unsafe_worktree_path" });
    await expect(
      service.create({
        jobId: "job-ref",
        repoPath,
        workspaceRoot: worktreesPath,
        worktreePath: join(worktreesPath, "safe"),
        branch: "--upload-pack=evil",
      }).promise,
    ).rejects.toMatchObject({ code: "unsafe_git_ref" });
  });

  it("preserves a stale partial directory instead of deleting user files", async () => {
    const { repoPath, worktreesPath } = await createRepository();
    const target = join(worktreesPath, "partial");
    await mkdir(target);
    await writeFile(join(target, "keep.txt"), "user data");
    const service = new WorktreeService(new GitProcess());

    await expect(
      service.create({
        jobId: "job-partial",
        repoPath,
        workspaceRoot: worktreesPath,
        worktreePath: target,
        branch: "feature/partial",
      }).promise,
    ).rejects.toMatchObject({ code: "target_exists" });
    await expect(execFileAsync("git", ["status", "--short"], { cwd: repoPath })).resolves.toBeDefined();
  });

  it("removes only a registered worktree and preserves its branch by default", async () => {
    const { repoPath, worktreesPath } = await createRepository();
    const service = new WorktreeService(new GitProcess());
    const target = join(worktreesPath, "remove-me");
    await service.create({
      jobId: "job-remove-create",
      repoPath,
      workspaceRoot: worktreesPath,
      worktreePath: target,
      branch: "feature/preserve",
    }).promise;

    await service.remove({ repoPath, workspaceRoot: worktreesPath, worktreePath: target });

    await expect(
      execFileAsync("git", ["show-ref", "--verify", "refs/heads/feature/preserve"], { cwd: repoPath }),
    ).resolves.toBeDefined();
  });

  it("treats a worktree git never created as removed, and keeps unknown folders on disk", async () => {
    const { repoPath, worktreesPath } = await createRepository();
    const service = new WorktreeService(new GitProcess());
    const unknown = join(worktreesPath, "not-registered");
    await mkdir(unknown);
    await writeFile(join(unknown, "notes.txt"), "keep\n");

    await expect(
      service.remove({ repoPath, workspaceRoot: worktreesPath, worktreePath: join(worktreesPath, "never-created") }),
    ).resolves.toMatchObject({ removed: true });
    await expect(
      service.remove({ repoPath, workspaceRoot: worktreesPath, worktreePath: unknown, force: true }),
    ).resolves.toMatchObject({ removed: true });
    await expect(readFile(join(unknown, "notes.txt"), "utf8")).resolves.toBe("keep\n");
  });

  it("removes a worktree record of a folder that is not a Git repository without touching disk", async () => {
    const root = await mkdtemp(join(tmpdir(), "zli-v2-not-a-repo-"));
    roots.push(root);
    const project = join(root, "app");
    const workspaceRoot = join(root, "app-worktrees");
    await mkdir(project);
    const service = new WorktreeService(new GitProcess());

    await expect(
      service.remove({
        repoPath: project,
        workspaceRoot,
        worktreePath: join(workspaceRoot, "droid-u8ik"),
        branch: "droid-u8ik",
        deleteBranch: true,
      }),
    ).resolves.toEqual({ removed: true, branchDeleted: false });
  });

  it("cancels an in-flight Git operation and reports the cancelled terminal state", async () => {
    const { repoPath, worktreesPath } = await createRepository();
    const states: string[] = [];
    const run = vi.fn(async (_args: readonly string[], options: { signal?: AbortSignal }) => {
      await new Promise<void>((_resolve, reject) => {
        options.signal?.addEventListener("abort", () => reject(new DOMException("cancelled", "AbortError")), {
          once: true,
        });
        if (options.signal?.aborted) reject(new DOMException("cancelled", "AbortError"));
      });
      return { code: 0, stdout: "", stderr: "" };
    });
    const service = new WorktreeService({ run });
    const job = service.create({
      jobId: "job-cancel",
      repoPath,
      workspaceRoot: worktreesPath,
      worktreePath: join(worktreesPath, "cancelled"),
      branch: "feature/cancelled",
      onState: (state) => states.push(state),
    });

    await vi.waitFor(() => expect(run).toHaveBeenCalled());
    expect(service.cancel("job-cancel")).toBe(true);
    await expect(job.promise).rejects.toMatchObject({ code: "cancelled" });
    expect(states).toContain("cancelling");
    expect(states).toContain("cancelled");
  });

  it("surfaces a lock and a blocked checkout as distinct worktree errors", async () => {
    const { repoPath, worktreesPath } = await createRepository();
    const lock = new WorktreeService({
      run: async () => {
        throw new GitProcessError(
          "git worktree add exited with code 128.",
          128,
          ["worktree", "add"],
          "",
          "fatal: Unable to create '/repo/.git/index.lock': File exists.\n",
        );
      },
    });
    await expect(
      lock.create({
        jobId: "job-lock",
        repoPath,
        workspaceRoot: worktreesPath,
        worktreePath: join(worktreesPath, "locked"),
        branch: "feature/locked",
      }).promise,
    ).rejects.toMatchObject({
      code: "git_locked",
      message: expect.stringContaining("index.lock"),
    });

    const blocked = new WorktreeService({
      run: async () => {
        throw new GitProcessError(
          "git worktree add exited with code 128.",
          128,
          ["worktree", "add"],
          "",
          "fatal: 'feature/dirty' is already checked out at '/repo'\n",
        );
      },
    });
    await expect(
      blocked.create({
        jobId: "job-dirty",
        repoPath,
        workspaceRoot: worktreesPath,
        worktreePath: join(worktreesPath, "dirty"),
        branch: "feature/dirty",
      }).promise,
    ).rejects.toMatchObject({
      code: "git_checkout_blocked",
      message: expect.stringContaining("already checked out"),
    });
  });
});
