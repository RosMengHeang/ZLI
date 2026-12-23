import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { access, chmod, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";
import { TeamGit } from "../buddies/teamGit.js";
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
  // Windows runners default to autocrlf, which would check files out with CRLF.
  await execFileAsync("git", ["config", "core.autocrlf", "false"], { cwd: repoPath });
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

  it("carries marked files into a child with their marks, so its work never takes them along", async () => {
    const { repoPath, worktreesPath } = await createRepository();
    const run = async (cwd: string, ...args: string[]) => (await execFileAsync("git", args, { cwd })).stdout.trim();
    const files = { "assumed é.env": "h", "skipped.env": "S", "deleted.env": "h" };
    for (const name of Object.keys(files)) await writeFile(join(repoPath, name), "committed\n");
    await run(repoPath, "add", "--all");
    await run(repoPath, "commit", "-m", "settings");
    await run(repoPath, "update-index", "--assume-unchanged", "assumed é.env", "deleted.env");
    await run(repoPath, "update-index", "--skip-worktree", "skipped.env");
    await writeFile(join(repoPath, "assumed é.env"), "secret\n");
    await writeFile(join(repoPath, "skipped.env"), "secret\n");
    await rm(join(repoPath, "deleted.env"));
    // Added but never committed, so the child has no entry to mark.
    await writeFile(join(repoPath, "added.env"), "secret\n");
    await run(repoPath, "add", "added.env");
    await run(repoPath, "update-index", "--assume-unchanged", "added.env");

    const child = join(worktreesPath, "child");
    const git = new GitProcess();
    const { includeReport } = await new WorktreeService(git).create({
      repoPath,
      workspaceRoot: worktreesPath,
      worktreePath: child,
      jobId: "child",
      branch: "child",
      snapshotPath: repoPath,
    }).promise;
    expect(await readFile(join(child, "assumed é.env"), "utf8")).toBe("secret\n");
    expect(await readFile(join(child, "skipped.env"), "utf8")).toBe("secret\n");
    await expect(readFile(join(child, "deleted.env"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(includeReport?.skipped).toEqual([{ entry: "added.env", reason: "mark_not_set" }]);
    await expect(readFile(join(child, "added.env"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await run(child, "status", "--porcelain")).toBe("");

    // An app writes to its settings while the agent works.
    await writeFile(join(child, "assumed é.env"), "secret and more\n");
    await writeFile(join(child, "README.md"), "work\n");
    const team = new TeamGit(git);
    await team.commitLeftovers(child, "work");
    expect(await run(child, "show", "--name-only", "--format=", "HEAD")).toBe("README.md");
    await run(repoPath, "rm", "--cached", "--quiet", "added.env");
    expect(await team.merge(repoPath, "child", "merge")).toEqual({ kind: "merged" });
    expect(await readFile(join(repoPath, "README.md"), "utf8")).toBe("work\n");
    expect(await readFile(join(repoPath, "assumed é.env"), "utf8")).toBe("secret\n");
    expect(await readFile(join(repoPath, "skipped.env"), "utf8")).toBe("secret\n");
    const tags = await run(repoPath, "-c", "core.quotepath=off", "ls-files", "-v", ...Object.keys(files));
    expect(tags.split("\n").sort()).toEqual(
      Object.entries(files)
        .map(([name, tag]) => `${tag} ${name}`)
        .sort(),
    );
  }, 30_000);

  it("keeps a worktree with edits only it has in a marked file, unless forced", async () => {
    const { repoPath, worktreesPath } = await createRepository();
    const service = new WorktreeService(new GitProcess());
    for (const flag of ["assume-unchanged", "skip-worktree"]) {
      await execFileAsync("git", ["update-index", `--${flag}`, "README.md"], { cwd: repoPath });
      await writeFile(join(repoPath, "README.md"), "local\n");
      const worktreePath = join(worktreesPath, flag);
      const create = () =>
        service.create({
          repoPath,
          workspaceRoot: worktreesPath,
          worktreePath,
          jobId: flag,
          branch: flag,
          snapshotPath: repoPath,
        }).promise;
      const remove = (force: boolean) =>
        service.remove({
          repoPath,
          workspaceRoot: worktreesPath,
          worktreePath,
          branch: flag,
          deleteBranch: true,
          force,
        });
      // A child's untouched copy of the parent's file is no reason to keep it.
      await create();
      expect(await remove(false)).toEqual({ removed: true, branchDeleted: true });
      await create();
      await writeFile(join(worktreePath, "README.md"), "only here\n");
      await expect(remove(false)).rejects.toThrow("local changes in README.md");
      expect(await readFile(join(worktreePath, "README.md"), "utf8")).toBe("only here\n");
      expect(await remove(true)).toEqual({ removed: true, branchDeleted: true });
      await execFileAsync("git", ["update-index", `--no-${flag}`, "README.md"], { cwd: repoPath });
    }
  }, 30_000);

  it("creates a child whose sparse checkout leaves a marked file out", async () => {
    const { repoPath, worktreesPath } = await createRepository();
    const run = (...args: string[]) => execFileAsync("git", args, { cwd: repoPath });
    for (const folder of ["in", "out"]) {
      await mkdir(join(repoPath, folder));
      await writeFile(join(repoPath, folder, "a.env"), "base\n");
    }
    await run("add", "--all");
    await run("commit", "-m", "folders");
    await run("sparse-checkout", "set", "in");
    // Back on disk by hand, with local text, and marked.
    await mkdir(join(repoPath, "out"), { recursive: true });
    await writeFile(join(repoPath, "out", "a.env"), "secret\n");
    await run("update-index", "--no-skip-worktree", "out/a.env");
    await run("update-index", "--assume-unchanged", "out/a.env", "in/a.env");
    await writeFile(join(repoPath, "in", "a.env"), "secret\n");
    const child = join(worktreesPath, "child");
    const { includeReport } = await new WorktreeService(new GitProcess()).create({
      repoPath,
      workspaceRoot: worktreesPath,
      worktreePath: child,
      jobId: "child",
      branch: "child",
      snapshotPath: repoPath,
    }).promise;
    expect(await readFile(join(child, "in", "a.env"), "utf8")).toBe("secret\n");
    await expect(readFile(join(child, "out", "a.env"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(includeReport?.skipped).toEqual([]);
    expect((await execFileAsync("git", ["status", "--porcelain"], { cwd: child })).stdout).toBe("");
  }, 30_000);

  it("leaves a marked file as committed in a child where the mark cannot be set", async () => {
    const { repoPath, worktreesPath } = await createRepository();
    await execFileAsync("git", ["update-index", "--assume-unchanged", "README.md"], { cwd: repoPath });
    await writeFile(join(repoPath, "README.md"), "secret\n");
    const git = new GitProcess();
    const run: GitProcess["run"] = (args, options) =>
      args[0] === "update-index" ? Promise.reject(new Error("refused")) : git.run(args, options);
    const child = join(worktreesPath, "child");
    const { includeReport } = await new WorktreeService({ run }).create({
      repoPath,
      workspaceRoot: worktreesPath,
      worktreePath: child,
      jobId: "child",
      branch: "child",
      snapshotPath: repoPath,
    }).promise;
    expect((await readFile(join(child, "README.md"), "utf8")).trim()).toBe("initial");
    expect(includeReport?.skipped).toEqual([{ entry: "README.md", reason: "mark_not_set" }]);
  }, 30_000);

  it("carries same-size edits that git itself cannot tell from the committed file into a child", async () => {
    const { repoPath, worktreesPath } = await createRepository();
    const service = new WorktreeService(new GitProcess());
    const readme = join(repoPath, "README.md");
    const child = async (branch: string) => {
      const worktreePath = join(worktreesPath, branch);
      await service.create({
        repoPath,
        workspaceRoot: worktreesPath,
        worktreePath,
        jobId: branch,
        branch,
        snapshotPath: repoPath,
      }).promise;
      return (await readFile(join(worktreePath, "README.md"), "utf8")).trim();
    };
    // Within the second of a commit.
    await writeFile(readme, "aaaaaaa\n");
    await execFileAsync("git", ["commit", "-am", "second"], { cwd: repoPath });
    await writeFile(readme, "bbbbbbb\n");
    expect(await child("same-second")).toBe("bbbbbbb");
    // With the file's time put back, as archive tools do, where git does not look at the change time.
    await execFileAsync("git", ["config", "core.trustctime", "false"], { cwd: repoPath });
    await utimes(readme, 1_000, 1_000);
    await execFileAsync("git", ["commit", "-am", "third"], { cwd: repoPath });
    await writeFile(readme, "ccccccc\n");
    await utimes(readme, 1_000, 1_000);
    expect(await child("same-time")).toBe("ccccccc");
  }, 30_000);

  it("leaves files outside a sparse checkout as they are in a child", async () => {
    const { repoPath, worktreesPath } = await createRepository();
    for (const folder of ["in", "out"]) {
      await mkdir(join(repoPath, folder));
      await writeFile(join(repoPath, folder, "a.txt"), "base\n");
    }
    await execFileAsync("git", ["add", "."], { cwd: repoPath });
    await execFileAsync("git", ["commit", "-m", "folders"], { cwd: repoPath });
    await execFileAsync("git", ["sparse-checkout", "set", "in"], { cwd: repoPath });
    await writeFile(join(repoPath, "in", "a.txt"), "edited\n");
    const worktreePath = join(worktreesPath, "sparse");
    await new WorktreeService(new GitProcess()).create({
      repoPath,
      workspaceRoot: worktreesPath,
      worktreePath,
      jobId: "sparse",
      branch: "sparse",
      snapshotPath: repoPath,
    }).promise;
    const { stdout } = await execFileAsync("git", ["status", "--porcelain"], { cwd: worktreePath });
    expect(stdout).toBe(" M in/a.txt\n");
  }, 30_000);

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

  it("fetches once for agents started together, so each starts from the new remote commit", async () => {
    const { root, repoPath: upstream } = await createRepository();
    const local = join(root, "local");
    await execFileAsync("git", ["clone", upstream, local]);
    await writeFile(join(upstream, "README.md"), "newer\n");
    await execFileAsync("git", ["commit", "-am", "newer"], { cwd: upstream });
    const git = new GitProcess();
    const run = vi.spyOn(git, "run");
    const service = new WorktreeService(git);
    const workspaceRoot = join(root, "local-worktrees");
    const branches = ["one", "two", "three"];
    await Promise.all(
      branches.map(
        (branch) =>
          service.create({
            jobId: branch,
            repoPath: local,
            workspaceRoot,
            worktreePath: join(workspaceRoot, branch),
            branch,
            baseRef: "main",
            fromRemote: true,
          }).promise,
      ),
    );
    for (const branch of branches) {
      expect((await readFile(join(workspaceRoot, branch, "README.md"), "utf8")).trim()).toBe("newer");
    }
    expect(run.mock.calls.filter(([args]) => args[0] === "fetch")).toHaveLength(1);
  }, 30_000);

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

  it("waits for a process that is just leaving the folder, which Windows keeps locked until then", async () => {
    const { repoPath, worktreesPath } = await createRepository();
    const service = new WorktreeService(new GitProcess());
    const target = join(worktreesPath, "still-busy");
    await service.create({
      jobId: "job-busy",
      repoPath,
      workspaceRoot: worktreesPath,
      worktreePath: target,
      branch: "busy",
    }).promise;
    const child = spawn(process.execPath, ["-e", "console.log('in'); setTimeout(() => {}, 4000)"], { cwd: target });
    await once(child.stdout, "data");
    await expect(
      service.remove({
        repoPath,
        workspaceRoot: worktreesPath,
        worktreePath: target,
        branch: "busy",
        force: true,
        deleteBranch: true,
      }),
    ).resolves.toEqual({ removed: true, branchDeleted: true });
    await expect(access(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  // Root ignores folder permissions and Windows has none, so git deletes everything there and the test is trivial.
  it("clears the folder on Windows when git stopped part way through deleting it", async () => {
    const { repoPath, worktreesPath } = await createRepository();
    const target = join(worktreesPath, "held-open");
    await execFileAsync("git", ["worktree", "add", "-b", "held-open", target], { cwd: repoPath });
    const held = join(target, "held");
    await mkdir(held);
    await writeFile(join(held, "open.txt"), "open");
    const git = new GitProcess();
    const commands: string[] = [];
    const run: GitProcess["run"] = async (args, options) => {
      commands.push(args.join(" "));
      if (!args.includes("remove")) return git.run(args, options);
      // Git's own failure, as when another process holds the file; it lets go before ZLI tries.
      await chmod(held, 0o555);
      try {
        return await git.run(args, options);
      } finally {
        await chmod(held, 0o755).catch(() => undefined);
      }
    };
    const service = new WorktreeService({ run }, "win32");

    await expect(
      service.remove({ repoPath, workspaceRoot: worktreesPath, worktreePath: target, force: true }),
    ).resolves.toMatchObject({ removed: true });

    expect(commands[0]).toBe(`-c core.longpaths=true worktree remove --force ${target}`);
    await expect(readFile(join(held, "open.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("never deletes a dirty or locked worktree git refused to remove, whatever its path or lock reason says", async () => {
    const { repoPath, worktreesPath } = await createRepository();
    const target = join(worktreesPath, "failed to delete");
    const service = new WorktreeService(new GitProcess(), "win32");
    await execFileAsync("git", ["worktree", "add", "-b", "kept", target], { cwd: repoPath });
    await writeFile(join(target, "notes.txt"), "unsaved");
    const remove = (force: boolean) =>
      service.remove({ repoPath, workspaceRoot: worktreesPath, worktreePath: target, force });

    await expect(remove(false)).rejects.toThrow(/modified or untracked/u);
    const reason = `backup\nerror: failed to delete '${target}': Directory not empty`;
    await execFileAsync("git", ["worktree", "lock", "--reason", reason, target], { cwd: repoPath });
    await expect(remove(true)).rejects.toThrow(/locked/u);

    // The exact message alone is not enough while git still lists the worktree.
    const git = new GitProcess();
    const claims = new WorktreeService(
      {
        run: async (args, options) => {
          if (!args.includes("remove")) return git.run(args, options);
          throw new GitProcessError(
            "failed",
            255,
            args,
            "",
            `error: failed to delete '${target}': Permission denied\n`,
          );
        },
      },
      "win32",
    );
    await expect(
      claims.remove({ repoPath, workspaceRoot: worktreesPath, worktreePath: target, force: true }),
    ).rejects.toThrow("failed");
    await expect(readFile(join(target, "notes.txt"), "utf8")).resolves.toBe("unsaved");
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
