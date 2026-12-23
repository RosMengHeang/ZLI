import { mkdir, mkdtemp, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { CommandId, EnvironmentId, ProjectId, ThreadId, WorktreeId } from "@zli-v2/contracts";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { Database } from "../db/Database.js";
import { GitProcess } from "../git/GitProcess.js";
import { Engine } from "../orchestration/Engine.js";
import { parseNameStatus, TurnCheckpoints } from "./TurnCheckpoints.js";

const environment = {
  environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000a01"),
  label: "Checkpoint test",
  protocolVersion: 1 as const,
  capabilities: {},
};
const worktreeId = WorktreeId.parse("00000000-0000-4000-8000-000000000a02");
const threadId = ThreadId.parse("00000000-0000-4000-8000-000000000a03");

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function setup(options?: ConstructorParameters<typeof TurnCheckpoints>[2]) {
  const directory = await mkdtemp(join(tmpdir(), "zli-checkpoints-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const repo = join(directory, "repo");
  await mkdir(join(repo, "src"), { recursive: true });
  const git = new GitProcess();
  await git.run(["init"], { cwd: repo });
  for (const [key, value] of [
    ["user.email", "zli-checkpoints@example.invalid"],
    ["user.name", "ZLI Checkpoints"],
    ["core.autocrlf", "false"],
    ["commit.gpgsign", "false"],
  ]) {
    await git.run(["config", key as string, value as string], { cwd: repo });
  }
  await writeFile(join(repo, "README.md"), "base\n");
  await writeFile(join(repo, "src", "old.txt"), "old\n");
  await git.run(["add", "--all"], { cwd: repo });
  await git.run(["commit", "-m", "base"], { cwd: repo });

  const database = new Database({ path: ":memory:" });
  cleanup.push(() => database.close());
  const engine = new Engine({ database, environment });
  let sequence = 0;
  const dispatch = (command: Parameters<Engine["dispatchPromise"]>[0]["command"]) => {
    sequence += 1;
    return engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse(`20000000-0000-4000-8000-${String(sequence).padStart(12, "0")}`),
      command,
    });
  };
  await dispatch({ type: "project.register", path: repo });
  const project = (await engine.projection()).projects[0];
  if (!project) throw new Error("Expected the registered project.");
  await dispatch({
    type: "worktree.create",
    worktreeId,
    projectId: ProjectId.parse(project.projectId),
    path: repo,
    workspaceRoot: directory,
    branch: "main",
  });
  await dispatch({ type: "worktree.status", worktreeId, status: "ready" });
  await dispatch({ type: "thread.start", threadId, worktreeId, provider: "codex", cwd: repo });
  const checkpoints = new TurnCheckpoints(engine, git, options);
  cleanup.push(() => checkpoints.stop());
  return { repo, git, engine, dispatch, checkpoints };
}

describe("TurnCheckpoints", () => {
  it("records a turn's changes, shows a file's diff, and restores the files", async () => {
    const { repo, git, engine, dispatch, checkpoints } = await setup();
    // Staged work belongs to the person; snapshots and restores must leave the real index alone.
    await writeFile(join(repo, "staged.txt"), "staged\n");
    await git.run(["add", "staged.txt"], { cwd: repo });
    const stagedBefore = (await git.run(["diff", "--cached", "--name-only"], { cwd: repo })).stdout;

    const start = await checkpoints.capture(threadId);
    if (!start) throw new Error("Expected a starting snapshot.");
    await writeFile(join(repo, "README.md"), "changed\nmore\n");
    await mkdir(join(repo, "notes"));
    await writeFile(join(repo, "notes", "new.md"), "new\n");
    await rm(join(repo, "src", "old.txt"));
    await checkpoints.record(threadId, "turn-1", start);

    const [checkpoint] = (await engine.projection()).checkpoints ?? [];
    expect(checkpoint).toMatchObject({
      threadId,
      worktreeId,
      turnId: "turn-1",
      fileCount: 3,
      additions: 3,
      deletions: 2,
    });
    expect(checkpoint?.files.map((file) => [file.path, file.kind])).toEqual([
      ["README.md", "modified"],
      ["notes/new.md", "added"],
      ["src/old.txt", "deleted"],
    ]);
    if (!checkpoint) throw new Error("Expected a checkpoint.");

    const diff = await checkpoints.diff(checkpoint.checkpointId, "README.md");
    expect(diff.patch).toContain("-base");
    expect(diff.patch).toContain("+changed");
    await expect(checkpoints.diff(checkpoint.checkpointId, "staged.txt")).rejects.toThrow(
      "That file did not change in this turn.",
    );

    await dispatch({ type: "thread.status", threadId, status: "working" });
    await expect(checkpoints.restore(checkpoint.checkpointId)).rejects.toThrow("An agent is working");
    await dispatch({ type: "thread.status", threadId, status: "idle" });

    await writeFile(join(repo, "README.md"), "edited again by the person\n");
    expect(await checkpoints.restore(checkpoint.checkpointId)).toEqual({ changedFiles: 3 });
    expect(await readFile(join(repo, "README.md"), "utf8")).toBe("base\n");
    expect(await readFile(join(repo, "src", "old.txt"), "utf8")).toBe("old\n");
    await expect(stat(join(repo, "notes"))).rejects.toThrow();
    expect(await readFile(join(repo, "staged.txt"), "utf8")).toBe("staged\n");
    expect((await git.run(["diff", "--cached", "--name-only"], { cwd: repo })).stdout).toBe(stagedBefore);
    const messages = (await engine.projection()).messages ?? [];
    expect(messages.at(-1)).toMatchObject({ role: "system", text: expect.stringContaining("Restored 3 files") });
    const refs = await git.run(["for-each-ref", "--format=%(refname)", `refs/zli/checkpoints/${threadId}/`], {
      cwd: repo,
    });
    expect(refs.stdout.trim().split(/\r?\n/u)).toHaveLength(3);
  }, 20_000);

  it("restores the files of a chat whose steps left memory, and keeps those steps", async () => {
    const { repo, engine, dispatch, checkpoints } = await setup();
    const activity = {
      activityId: "s1",
      threadId,
      kind: "command" as const,
      title: "edit",
      status: "completed" as const,
    };
    await dispatch({ type: "thread.activity", activity });
    const start = await checkpoints.capture(threadId);
    if (!start) throw new Error("Expected a starting snapshot.");
    await writeFile(join(repo, "README.md"), "changed\n");
    await checkpoints.record(threadId, "turn-1", start);
    await dispatch({ type: "thread.status", threadId, status: "stopped" });
    const before = await engine.threadSteps([threadId]);
    expect(await engine.parkSteps(() => [threadId])).toBe(1);

    const [checkpoint] = (await engine.projection()).checkpoints ?? [];
    if (!checkpoint) throw new Error("Expected a checkpoint.");
    expect(await checkpoints.restore(checkpoint.checkpointId)).toEqual({ changedFiles: 1 });
    expect(await readFile(join(repo, "README.md"), "utf8")).toBe("base\n");
    expect((await engine.threadSteps([threadId])).activities).toEqual(before.activities);
    expect(before.activities).toHaveLength(1);
  });

  it("shows one file's diff across several turns", async () => {
    const { repo, engine, checkpoints } = await setup();
    const first = await checkpoints.capture(threadId);
    if (!first) throw new Error("Expected a starting snapshot.");
    await writeFile(join(repo, "README.md"), "first\n");
    await checkpoints.record(threadId, "turn-1", first);
    const second = await checkpoints.capture(threadId);
    if (!second) throw new Error("Expected a starting snapshot.");
    await writeFile(join(repo, "README.md"), "second\n");
    await checkpoints.record(threadId, "turn-2", second);

    const [one, two] = (await engine.projection()).checkpoints ?? [];
    if (!one || !two) throw new Error("Expected two checkpoints.");
    const diff = await checkpoints.diff(one.checkpointId, "README.md", two.checkpointId);
    expect(diff.patch).toContain("-base");
    expect(diff.patch).toContain("+second");
    expect(diff.patch).not.toContain("first");
  });

  it("copies a worktree's current files, or a turn's starting files, into a new worktree", async () => {
    const { repo, git, engine, dispatch, checkpoints } = await setup();
    const start = await checkpoints.capture(threadId);
    if (!start) throw new Error("Expected a starting snapshot.");
    await writeFile(join(repo, "README.md"), "turn one\n");
    await checkpoints.record(threadId, "turn-1", start);
    const [checkpoint] = (await engine.projection()).checkpoints ?? [];
    if (!checkpoint) throw new Error("Expected a checkpoint.");
    // Not committed: a run has to start from what the person sees, not from the branch.
    await writeFile(join(repo, "draft.txt"), "draft\n");
    await rm(join(repo, "src", "old.txt"));

    const runPath = join(repo, "..", "run1");
    await git.run(["worktree", "add", "-b", "main-run1", runPath], { cwd: repo });
    const project = (await engine.projection()).projects[0];
    if (!project) throw new Error("Expected the registered project.");
    const runWorktreeId = WorktreeId.parse("00000000-0000-4000-8000-000000000a04");
    await dispatch({
      type: "worktree.create",
      worktreeId: runWorktreeId,
      projectId: ProjectId.parse(project.projectId),
      path: runPath,
      workspaceRoot: join(repo, ".."),
      branch: "main-run1",
    });
    await expect(
      checkpoints.fork({ type: "checkpoint.fork", worktreeId: runWorktreeId, from: { kind: "worktree", worktreeId } }),
    ).rejects.toThrow("The new worktree is not ready.");
    await dispatch({ type: "worktree.status", worktreeId: runWorktreeId, status: "ready" });

    expect(
      await checkpoints.fork({
        type: "checkpoint.fork",
        worktreeId: runWorktreeId,
        from: { kind: "worktree", worktreeId },
      }),
    ).toEqual({ changedFiles: 3 });
    expect(await readFile(join(runPath, "README.md"), "utf8")).toBe("turn one\n");
    expect(await readFile(join(runPath, "draft.txt"), "utf8")).toBe("draft\n");
    await expect(stat(join(runPath, "src", "old.txt"))).rejects.toThrow();
    expect(await readFile(join(repo, "draft.txt"), "utf8")).toBe("draft\n");

    expect(
      await checkpoints.fork({
        type: "checkpoint.fork",
        worktreeId: runWorktreeId,
        from: { kind: "checkpoint", checkpointId: checkpoint.checkpointId },
      }),
    ).toEqual({ changedFiles: 3 });
    expect(await readFile(join(runPath, "README.md"), "utf8")).toBe("base\n");
    expect(await readFile(join(runPath, "src", "old.txt"), "utf8")).toBe("old\n");
    await expect(stat(join(runPath, "draft.txt"))).rejects.toThrow();
  }, 30_000);

  it("never copies files marked for git to ignore into a new worktree, which has no marks", async () => {
    const { repo, git, engine, dispatch, checkpoints } = await setup();
    const add = async (id: string, path: string) => {
      const created = WorktreeId.parse(id);
      const projectId = ProjectId.parse((await engine.projection()).projects[0]?.projectId);
      const workspaceRoot = join(repo, "..");
      await dispatch({ type: "worktree.create", worktreeId: created, projectId, path, workspaceRoot, branch: "x" });
      await dispatch({ type: "worktree.status", worktreeId: created, status: "ready" });
      return created;
    };
    // The source is a project folder below the top of its repository, the new worktree is not.
    const root = join(repo, "..", "source");
    await git.run(["worktree", "add", "-b", "source", root], { cwd: repo });
    const source = join(root, "src");
    await writeFile(join(source, "token.txt"), "committed\n");
    await git.run(["add", "--all"], { cwd: root });
    await git.run(["commit", "-m", "token"], { cwd: root });
    await git.run(["update-index", "--assume-unchanged", "src/token.txt"], { cwd: root });
    await git.run(["update-index", "--skip-worktree", "src/old.txt"], { cwd: root });
    await writeFile(join(source, "token.txt"), "secret\n");
    await writeFile(join(source, "old.txt"), "secret\n");
    await writeFile(join(source, "draft.txt"), "draft\n");
    const sourceId = await add("00000000-0000-4000-8000-000000000a07", source);
    const sourceThread = ThreadId.parse("00000000-0000-4000-8000-000000000a08");
    await dispatch({
      type: "thread.start",
      threadId: sourceThread,
      worktreeId: sourceId,
      provider: "codex",
      cwd: source,
    });
    const start = await checkpoints.capture(sourceThread);
    if (!start) throw new Error("Expected a starting snapshot.");
    await writeFile(join(source, "turn.txt"), "turn\n");
    await checkpoints.record(sourceThread, "turn-1", start);
    const [checkpoint] = (await engine.projection()).checkpoints ?? [];
    if (!checkpoint) throw new Error("Expected a checkpoint.");
    expect(checkpoint.markedPaths).toEqual(["src/old.txt", "src/token.txt"]);

    const forkInto = async (
      name: string,
      id: string,
      from: { kind: "worktree"; worktreeId: WorktreeId } | { kind: "checkpoint"; checkpointId: string },
    ) => {
      const path = join(repo, "..", name);
      await git.run(["worktree", "add", "-b", name, path, "source"], { cwd: repo });
      await checkpoints.fork({ type: "checkpoint.fork", worktreeId: await add(id, path), from });
      expect(await readFile(join(path, "src", "draft.txt"), "utf8")).toBe("draft\n");
      expect(await readFile(join(path, "src", "token.txt"), "utf8")).toBe("committed\n");
      expect(await readFile(join(path, "src", "old.txt"), "utf8")).toBe("old\n");
    };
    await forkInto("run1", "00000000-0000-4000-8000-000000000a09", { kind: "worktree", worktreeId: sourceId });
    await git.run(["worktree", "remove", "--force", root], { cwd: repo });
    const { checkpointId } = checkpoint;
    await forkInto("run2", "00000000-0000-4000-8000-000000000a0a", { kind: "checkpoint", checkpointId });

    const unlisted = "00000000-0000-4000-8000-000000000b02";
    const { markedPaths: _listed, recordedAt: _at, ...rest } = checkpoint;
    await dispatch({ type: "thread.checkpoint", checkpoint: { ...rest, checkpointId: unlisted } });
    await expect(
      forkInto("run3", "00000000-0000-4000-8000-000000000a0b", { kind: "checkpoint", checkpointId: unlisted }),
    ).rejects.toThrow("Too many files were marked");
  }, 30_000);

  it("restores and forks only the project's folder when it is below the top of its repository", async () => {
    const { repo, git, engine, dispatch, checkpoints } = await setup({
      limits: { maxFileBytes: 1024, maxFolderFiles: 3 },
    });
    const run = (cwd: string, ...args: string[]) => git.run(args, { cwd });
    const project = join(repo, "p");
    const write = async (path: string, text: string) => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text);
    };
    for (const path of ["a", "p/a", "gone/b"]) await write(join(project, path), "base\n");
    await run(repo, "add", "--all");
    await run(repo, "commit", "-m", "project");
    const add = async (id: string, path: string) => {
      const created = WorktreeId.parse(id);
      const projectId = ProjectId.parse((await engine.projection()).projects[0]?.projectId);
      const workspaceRoot = join(repo, "..");
      await dispatch({ type: "worktree.create", worktreeId: created, projectId, path, workspaceRoot, branch: "x" });
      await dispatch({ type: "worktree.status", worktreeId: created, status: "ready" });
      return created;
    };
    const projectId = await add("00000000-0000-4000-8000-000000000a10", project);
    const chat = ThreadId.parse("00000000-0000-4000-8000-000000000a11");
    await dispatch({ type: "thread.start", threadId: chat, worktreeId: projectId, provider: "codex", cwd: project });
    // p/p/new would be the wrong file to delete for p/new, and p/p/a the wrong one to write for p/a.
    await write(join(project, "p", "new"), "decoy\n");
    await write(join(project, "p", "a"), "decoy\n");
    await write(join(project, "huge.bin"), "x".repeat(2048));
    await write(join(project, "draft"), "draft\n");

    const start = await checkpoints.capture(chat);
    if (!start) throw new Error("Expected a starting snapshot.");
    await write(join(project, "a"), "agent\n");
    await write(join(project, "only", "new"), "agent\n");
    await write(join(project, "new"), "agent\n");
    await rm(join(project, "gone"), { recursive: true });
    await write(join(repo, "README.md"), "agent\n");
    await run(repo, "add", "README.md");
    await checkpoints.record(chat, "turn-1", start);
    const [checkpoint] = (await engine.projection()).checkpoints ?? [];
    if (!checkpoint) throw new Error("Expected a checkpoint.");
    expect(checkpoint.folder).toBe("p/");
    expect(checkpoint.files.map((file) => file.path)).toEqual(["README.md", "p/a", "p/gone/b", "p/new", "p/only/new"]);
    expect((await checkpoints.diff(checkpoint.checkpointId, "p/a")).patch).toContain("+agent");

    expect(await checkpoints.restore(checkpoint.checkpointId)).toEqual({ changedFiles: 4 });
    const restored = async (root: string) => {
      expect(await readFile(join(root, "a"), "utf8")).toBe("base\n");
      expect(await readFile(join(root, "gone", "b"), "utf8")).toBe("base\n");
      expect(await readFile(join(root, "p", "new"), "utf8")).toBe("decoy\n");
      expect(await readFile(join(root, "p", "a"), "utf8")).toBe("decoy\n");
      expect(await readFile(join(root, "draft"), "utf8")).toBe("draft\n");
      for (const path of ["new", "only"]) await expect(stat(join(root, path))).rejects.toThrow();
    };
    await restored(project);
    expect(await readFile(join(project, "huge.bin"), "utf8")).toHaveLength(2048);
    expect(await readFile(join(repo, "README.md"), "utf8")).toBe("agent\n");
    expect((await engine.projection()).messages?.at(-1)?.text).toBe(
      "Restored 4 files to how they were before an earlier turn. 1 file outside the project folder also changed in that turn and was left alone. The agent was not told.",
    );

    // Into the whole repository, and into the same folder of another worktree.
    const { checkpointId } = checkpoint;
    for (const [index, folder] of ["", "p"].entries()) {
      const top = join(repo, "..", `run${index}`);
      await run(repo, "worktree", "add", "-b", `run${index}`, top);
      await write(join(top, "p", "huge.bin"), "theirs");
      const worktreeId = await add(`00000000-0000-4000-8000-000000000a2${index}`, join(top, folder));
      for (const from of [
        { kind: "worktree", worktreeId: projectId },
        { kind: "checkpoint", checkpointId },
      ] as const) {
        await checkpoints.fork({ type: "checkpoint.fork", worktreeId, from });
        await restored(join(top, "p"));
        expect(await readFile(join(top, "p", "huge.bin"), "utf8")).toBe("theirs");
        expect(await readFile(join(top, "README.md"), "utf8")).toBe("base\n");
      }
    }
    // Nothing left in the project: its own folder stays.
    await rm(project, { recursive: true });
    await mkdir(project);
    const empty = await checkpoints.capture(chat);
    if (!empty) throw new Error("Expected a starting snapshot.");
    await write(join(project, "deep", "new"), "agent\n");
    await checkpoints.record(chat, "turn-2", empty);
    const last = (await engine.projection()).checkpoints?.at(-1);
    expect(await checkpoints.restore(last?.checkpointId ?? "")).toEqual({ changedFiles: 1 });
    expect((await stat(project)).isDirectory()).toBe(true);
    await expect(stat(join(project, "deep"))).rejects.toThrow();
  }, 60_000);

  it("refuses to restore a project whose repository became part of a larger one", async () => {
    const { repo, git, engine, dispatch, checkpoints } = await setup();
    const readme = join(repo, "README.md");
    const start = await checkpoints.capture(threadId);
    if (!start) throw new Error("Expected a starting snapshot.");
    await writeFile(readme, "agent\n");
    await checkpoints.record(threadId, "turn-1", start);
    const [checkpoint] = (await engine.projection()).checkpoints ?? [];
    if (!checkpoint) throw new Error("Expected a checkpoint.");
    expect(checkpoint.folder).toBe("");

    const top = join(repo, "..");
    await rename(join(repo, ".git"), join(top, ".git"));
    await git.run(["add", "--all"], { cwd: top });
    await git.run(["commit", "-m", "one repository"], { cwd: top });

    const { recordedAt: _at, ...rest } = checkpoint;
    const { folder: _folder, ...older } = rest;
    const variants = [
      // An inner folder with the project's own name looks like the project's new place.
      {
        ...older,
        checkpointId: "00000000-0000-4000-8000-000000000b11",
        files: checkpoint.files.map((file) => ({ ...file, path: `repo/${file.path}` })),
      },
      // Claims to know the folder, but its trees do not hold it.
      {
        ...rest,
        checkpointId: "00000000-0000-4000-8000-000000000b12",
        folder: "repo/",
        files: checkpoint.files.map((file) => ({ ...file, path: `repo/${file.path}` })),
      },
    ];
    for (const variant of variants) await dispatch({ type: "thread.checkpoint", checkpoint: variant });
    await expect(checkpoints.restore(checkpoint.checkpointId)).rejects.toThrow("has moved inside its repository");
    await expect(checkpoints.restore(variants[0]?.checkpointId ?? "")).rejects.toThrow("inside a larger");
    await expect(checkpoints.restore(variants[1]?.checkpointId ?? "")).rejects.toThrow("would delete them all");
    expect(await readFile(readme, "utf8")).toBe("agent\n");
    expect(await readFile(join(repo, "src", "old.txt"), "utf8")).toBe("old\n");

    // Turns after the move are saved and restored as usual.
    await checkpoints.capture(threadId);
    const again = await checkpoints.capture(threadId);
    if (!again) throw new Error("Expected a starting snapshot.");
    await writeFile(readme, "later\n");
    await checkpoints.record(threadId, "turn-2", again);
    const last = (await engine.projection()).checkpoints?.at(-1);
    expect(last?.folder).toBe("repo/");
    expect(await checkpoints.restore(last?.checkpointId ?? "")).toEqual({ changedFiles: 1 });
    expect(await readFile(readme, "utf8")).toBe("agent\n");
  }, 30_000);

  it("leaves a target alone that lies in a folder the source had too big to save", async () => {
    const { repo, git, engine, dispatch, checkpoints } = await setup({
      limits: { maxFileBytes: 1024, maxFolderFiles: 3 },
    });
    const top = join(repo, "..", "run");
    await git.run(["worktree", "add", "-b", "run", top], { cwd: repo });
    const target = join(top, "gen", "pkg");
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "a.txt"), "theirs\n");
    await git.run(["add", "--all"], { cwd: top });
    await git.run(["commit", "-m", "gen"], { cwd: top });
    await mkdir(join(repo, "gen"));
    for (const name of ["a", "b", "c", "d"]) await writeFile(join(repo, "gen", name), name);
    const targetId = WorktreeId.parse("00000000-0000-4000-8000-000000000a31");
    await dispatch({
      type: "worktree.create",
      worktreeId: targetId,
      projectId: ProjectId.parse((await engine.projection()).projects[0]?.projectId),
      path: target,
      workspaceRoot: top,
      branch: "run",
    });
    await dispatch({ type: "worktree.status", worktreeId: targetId, status: "ready" });
    const from = { kind: "worktree", worktreeId } as const;
    expect(await checkpoints.fork({ type: "checkpoint.fork", worktreeId: targetId, from })).toEqual({
      changedFiles: 0,
    });
    expect(await readFile(join(target, "a.txt"), "utf8")).toBe("theirs\n");
  }, 30_000);

  it("skips turns that changed nothing", async () => {
    const { engine, checkpoints } = await setup();
    const start = await checkpoints.capture(threadId);
    if (!start) throw new Error("Expected a starting snapshot.");
    await checkpoints.record(threadId, "turn-1", start);
    expect((await engine.projection()).checkpoints ?? []).toEqual([]);
  }, 20_000);

  it("leaves oversized untracked paths out of snapshots", async () => {
    const { repo, git, checkpoints } = await setup({ limits: { maxFileBytes: 1024, maxFolderFiles: 3 } });
    await writeFile(join(repo, "huge.bin"), "x".repeat(2048));
    await mkdir(join(repo, "target"));
    for (let index = 0; index < 4; index += 1) await writeFile(join(repo, "target", `f${index}.o`), "o\n");
    const start = await checkpoints.capture(threadId);
    if (!start) throw new Error("Expected a starting snapshot.");
    const paths = (await git.run(["ls-tree", "-r", "--name-only", start.tree], { cwd: repo })).stdout.split("\n");
    expect(paths).toContain("README.md");
    expect(paths).not.toContain("huge.bin");
    expect(paths.some((path) => path.startsWith("target/"))).toBe(false);
  }, 20_000);

  it("restore never deletes a skipped file that was staged after the turn began", async () => {
    const { repo, git, engine, checkpoints } = await setup({ limits: { maxFileBytes: 1024, maxFolderFiles: 3 } });
    await writeFile(join(repo, "huge.bin"), "x".repeat(2048));
    const start = await checkpoints.capture(threadId);
    if (!start) throw new Error("Expected a starting snapshot.");
    // Staged mid-turn: the real index now holds the file the snapshots leave out.
    await git.run(["add", "huge.bin"], { cwd: repo });
    await writeFile(join(repo, "README.md"), "changed\n");
    await checkpoints.record(threadId, "turn-1", start);
    const [checkpoint] = (await engine.projection()).checkpoints ?? [];
    if (!checkpoint) throw new Error("Expected a checkpoint.");
    expect(checkpoint.files.map((file) => file.path)).toEqual(["README.md"]);
    await checkpoints.restore(checkpoint.checkpointId);
    expect(await readFile(join(repo, "huge.bin"), "utf8")).toBe("x".repeat(2048));
    expect(await readFile(join(repo, "README.md"), "utf8")).toBe("base\n");
  }, 20_000);

  it("sweeps old temp objects on the first snapshot", async () => {
    const { repo, checkpoints } = await setup();
    const stale = join(repo, ".git", "objects", "tmp_objdir-bulk-fsync-stale");
    await mkdir(stale);
    await writeFile(join(stale, "x"), "x");
    const old = new Date(Date.now() - 11 * 60_000);
    await utimes(stale, old, old);
    await checkpoints.capture(threadId);
    await expect(stat(stale)).rejects.toThrow();
  }, 20_000);

  it("restore never touches a folder that grew past the limit", async () => {
    const { repo, engine, checkpoints } = await setup({ limits: { maxFileBytes: 1024, maxFolderFiles: 3 } });
    await mkdir(join(repo, "gen"));
    await writeFile(join(repo, "gen", "a.txt"), "a\n");
    await writeFile(join(repo, "gen", "b.txt"), "b\n");
    const start = await checkpoints.capture(threadId);
    if (!start) throw new Error("Expected a starting snapshot.");
    await writeFile(join(repo, "gen", "c.txt"), "c\n");
    await writeFile(join(repo, "gen", "d.txt"), "d\n");
    await writeFile(join(repo, "README.md"), "changed\n");
    await checkpoints.record(threadId, "turn-1", start);
    const [checkpoint] = (await engine.projection()).checkpoints ?? [];
    if (!checkpoint) throw new Error("Expected a checkpoint.");
    // The folder left the snapshot mid-turn; that is not the agent deleting it.
    expect(checkpoint.files.map((file) => file.path)).toEqual(["README.md"]);
    await checkpoints.restore(checkpoint.checkpointId);
    for (const name of ["a", "b", "c", "d"]) {
      expect(await readFile(join(repo, "gen", `${name}.txt`), "utf8")).toBe(`${name}\n`);
    }
    expect(await readFile(join(repo, "README.md"), "utf8")).toBe("base\n");
  }, 20_000);

  it("restore never deletes a folder that shrank under the limit", async () => {
    const { repo, engine, checkpoints } = await setup({ limits: { maxFileBytes: 1024, maxFolderFiles: 3 } });
    await mkdir(join(repo, "gen"));
    for (const name of ["a", "b", "c", "d"]) await writeFile(join(repo, "gen", `${name}.txt`), `${name}\n`);
    const start = await checkpoints.capture(threadId);
    if (!start) throw new Error("Expected a starting snapshot.");
    await rm(join(repo, "gen", "d.txt"));
    await writeFile(join(repo, "README.md"), "changed\n");
    await checkpoints.record(threadId, "turn-1", start);
    const [checkpoint] = (await engine.projection()).checkpoints ?? [];
    if (!checkpoint) throw new Error("Expected a checkpoint.");
    expect(checkpoint.files.map((file) => file.path)).toEqual(["README.md"]);
    await checkpoints.restore(checkpoint.checkpointId);
    for (const name of ["a", "b", "c"]) {
      expect(await readFile(join(repo, "gen", `${name}.txt`), "utf8")).toBe(`${name}\n`);
    }
    expect(await readFile(join(repo, "README.md"), "utf8")).toBe("base\n");
  }, 20_000);

  it("restore keeps a folder that shrank after the turn", async () => {
    const { repo, engine, checkpoints } = await setup({ limits: { maxFileBytes: 1024, maxFolderFiles: 3 } });
    await mkdir(join(repo, "gen"));
    for (const name of ["a", "b", "c", "d"]) await writeFile(join(repo, "gen", `${name}.txt`), `${name}\n`);
    const start = await checkpoints.capture(threadId);
    if (!start) throw new Error("Expected a starting snapshot.");
    await writeFile(join(repo, "README.md"), "changed\n");
    await checkpoints.record(threadId, "turn-1", start);
    const [checkpoint] = (await engine.projection()).checkpoints ?? [];
    if (!checkpoint) throw new Error("Expected a checkpoint.");
    await rm(join(repo, "gen", "d.txt"));
    await checkpoints.restore(checkpoint.checkpointId);
    for (const name of ["a", "b", "c"]) {
      expect(await readFile(join(repo, "gen", `${name}.txt`), "utf8")).toBe(`${name}\n`);
    }
  }, 20_000);
});

/** Waits for a second to begin, so what follows shares it: git compares file times in whole seconds. */
const nextSecond = () => new Promise((resolve) => setTimeout(resolve, 1_010 - (Date.now() % 1_000)));

describe("edits git cannot see from a file's size and time", () => {
  /** Runs a turn that overwrites README.md, then restores it: the text from before the turn has to come back. */
  async function afterRestore({ repo, engine, checkpoints }: Awaited<ReturnType<typeof setup>>) {
    const start = await checkpoints.capture(threadId);
    if (!start) throw new Error("Expected a starting snapshot.");
    await writeFile(join(repo, "README.md"), "the agent's version\n");
    await checkpoints.record(threadId, "turn-1", start);
    const [checkpoint] = (await engine.projection()).checkpoints ?? [];
    if (!checkpoint) throw new Error("Expected a checkpoint.");
    await checkpoints.restore(checkpoint.checkpointId);
    return readFile(join(repo, "README.md"), "utf8");
  }

  it("keeps an edit made in the same second as a commit", async () => {
    const context = await setup();
    const readme = join(context.repo, "README.md");
    await nextSecond();
    await writeFile(readme, "one\n");
    await context.git.run(["commit", "-am", "one"], { cwd: context.repo });
    await writeFile(readme, "two\n");
    await nextSecond();
    expect(await afterRestore(context)).toBe("two\n");
  }, 20_000);

  it("keeps an edit made while a slow git add is still running", async () => {
    const context = await setup();
    const { repo, git } = context;
    // Git reads README.md, then this filter runs for z.txt: it edits README.md and holds the add into a later second.
    await git.run(["config", "filter.slow.clean", "echo two > README.md; sleep 2; cat"], { cwd: repo });
    await writeFile(join(repo, ".gitattributes"), "z.txt filter=slow\n");
    await writeFile(join(repo, "z.txt"), "z\n");
    await nextSecond();
    await writeFile(join(repo, "README.md"), "one\n");
    await git.run(["add", "--all"], { cwd: repo });
    await git.run(["config", "filter.slow.clean", "cat"], { cwd: repo });
    expect(await afterRestore(context)).toBe("two\n");
  }, 20_000);

  // Windows and exFAT drives have no change time git could store, so there this one edit stays hidden.
  it.skipIf(process.platform === "win32")(
    "keeps an edit that left the file's time as it was",
    async () => {
      const context = await setup();
      const { repo, git } = context;
      const readme = join(repo, "README.md");
      await git.run(["config", "core.trustctime", "false"], { cwd: repo });
      await writeFile(readme, "one\n");
      await utimes(readme, 1_000, 1_000);
      // Every file has a whole second as its time, as after unpacking an archive.
      await utimes(join(repo, "src", "old.txt"), 1_000, 1_000);
      await git.run(["commit", "-am", "one"], { cwd: repo });
      await writeFile(readme, "two\n");
      await utimes(readme, 1_000, 1_000);
      expect(await afterRestore(context)).toBe("two\n");
    },
    20_000,
  );

  it.each(["assume-unchanged", "skip-worktree"])(
    "keeps an edit to a file marked %s",
    async (flag) => {
      const context = await setup();
      const { repo, git } = context;
      await git.run(["update-index", `--${flag}`, "README.md"], { cwd: repo });
      await writeFile(join(repo, "README.md"), "the person's own settings\n");
      expect(await afterRestore(context)).toBe("the person's own settings\n");
      // The mark is the person's, and stays.
      const listed = await git.run(["ls-files", "-v", "README.md"], { cwd: repo });
      expect(listed.stdout.trim()).toBe(`${flag === "skip-worktree" ? "S" : "h"} README.md`);
    },
    20_000,
  );

  it("keeps an edit a file monitor did not report", async () => {
    const context = await setup();
    const { repo, git } = context;
    await writeFile(join(repo, "..", "monitor.sh"), "#!/bin/sh\nprintf 'token\\0'\n", { mode: 0o755 });
    await git.run(["config", "core.fsmonitor", "../monitor.sh"], { cwd: repo });
    await git.run(["status"], { cwd: repo });
    await git.run(["commit", "--allow-empty", "-m", "monitored"], { cwd: repo });
    await writeFile(join(repo, "README.md"), "not reported\n");
    expect(await afterRestore(context)).toBe("not reported\n");
  }, 20_000);

  it("keeps an edit to a file outside a sparse checkout", async () => {
    const context = await setup();
    const { repo, git } = context;
    await git.run(["sparse-checkout", "set", "--no-cone", "/README.md"], { cwd: repo });
    await mkdir(join(repo, "src"), { recursive: true });
    await writeFile(join(repo, "src", "old.txt"), "edited\n");
    const start = await context.checkpoints.capture(threadId);
    const saved = await git.run(["show", `${start?.tree}:src/old.txt`], { cwd: repo });
    expect(saved.stdout).toBe("edited\n");
  }, 20_000);

  it("keeps an edit on Windows, in a project below the top of its repository", async () => {
    const { repo, git, engine, dispatch, checkpoints } = await setup({ platform: "win32" });
    const project = join(repo, "src");
    const file = join(project, "old.txt");
    // Otherwise git marks every file it adds to the snapshot's own index as unchanged.
    await git.run(["config", "core.ignoreStat", "true"], { cwd: repo });
    // Both within one second long before the commit, so only the part git does not compare tells them apart.
    await git.run(["config", "core.trustctime", "false"], { cwd: repo });
    await writeFile(file, "one\n");
    await utimes(file, 1_000.1, 1_000.1);
    await git.run(["commit", "-am", "one"], { cwd: repo });
    await writeFile(file, "two\n");
    await utimes(file, 1_000.2, 1_000.2);
    const belowId = WorktreeId.parse("00000000-0000-4000-8000-000000000a05");
    const belowThread = ThreadId.parse("00000000-0000-4000-8000-000000000a06");
    await dispatch({
      type: "worktree.create",
      worktreeId: belowId,
      projectId: ProjectId.parse((await engine.projection()).projects[0]?.projectId),
      path: project,
      workspaceRoot: repo,
      branch: "main",
    });
    await dispatch({ type: "worktree.status", worktreeId: belowId, status: "ready" });
    await dispatch({
      type: "thread.start",
      threadId: belowThread,
      worktreeId: belowId,
      provider: "codex",
      cwd: project,
    });
    const start = await checkpoints.capture(belowThread);
    expect((await git.run(["show", `${start?.tree}:src/old.txt`], { cwd: repo })).stdout).toBe("two\n");
  }, 20_000);

  it("keeps every edit when git prints its index in another form", async () => {
    const context = await setup();
    const { repo, git } = context;
    const run = git.run.bind(git);
    git.run = async (args, options) => {
      const result = await run(args, options);
      return args.includes("--debug") ? { ...result, stdout: result.stdout.replaceAll("ctime:", "changed:") } : result;
    };
    const readme = join(repo, "README.md");
    await git.run(["config", "core.trustctime", "false"], { cwd: repo });
    await writeFile(readme, "one\n");
    await utimes(readme, 1_000, 1_000);
    await git.run(["commit", "-am", "one"], { cwd: repo });
    await writeFile(readme, "two\n");
    await utimes(readme, 1_000, 1_000);
    expect(await afterRestore(context)).toBe("two\n");
  }, 20_000);
});

describe("checkpoints of earlier versions", () => {
  it("leaves files the person marked alone, whose committed text those checkpoints hold", async () => {
    const { repo, git, engine, dispatch, checkpoints } = await setup();
    const tree = async () => (await git.run(["rev-parse", "HEAD^{tree}"], { cwd: repo })).stdout.trim();
    const startTree = await tree();
    await writeFile(join(repo, "src", "old.txt"), "the agent's version\n");
    await git.run(["commit", "-am", "turn"], { cwd: repo });
    const checkpointId = "00000000-0000-4000-8000-000000000b01";
    await dispatch({
      type: "thread.checkpoint",
      checkpoint: {
        checkpointId,
        threadId,
        worktreeId,
        turnId: "turn-1",
        startTree,
        endTree: await tree(),
        files: [{ path: "src/old.txt", kind: "modified", additions: 1, deletions: 1, binary: false }],
        fileCount: 1,
        additions: 1,
        deletions: 1,
      },
    });
    for (const flag of ["assume-unchanged", "skip-worktree"]) {
      await git.run(["update-index", `--${flag}`, "README.md"], { cwd: repo });
      await writeFile(join(repo, "README.md"), "the person's own settings\n");
      await writeFile(join(repo, "src", "old.txt"), "the agent's version\n");
      expect(await checkpoints.restore(checkpointId)).toEqual({ changedFiles: 1 });
      expect(await readFile(join(repo, "src", "old.txt"), "utf8")).toBe("old\n");
      expect(await readFile(join(repo, "README.md"), "utf8")).toBe("the person's own settings\n");
      await git.run(["update-index", `--no-${flag}`, "README.md"], { cwd: repo });
    }
    expect((await engine.projection()).checkpoints?.[0]?.includesMarkedFiles).toBeUndefined();
  }, 20_000);
});

describe("a snapshot that takes too long", () => {
  it("does not hold up the message for long or again, and says once that the turn has no restore", async () => {
    const { git, engine, checkpoints } = await setup({ captureLimitMs: 300 });
    // The limit runs out only once `git add` has started, however slow the Git commands before it are.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const run = git.run.bind(git);
    let adds = 0;
    git.run = (args, options) => {
      if (!args.includes("add")) return run(args, options);
      adds += 1;
      return new Promise((_resolve, reject) => {
        options.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        vi.advanceTimersByTime(300);
      });
    };
    expect(await checkpoints.capture(threadId)).toBeUndefined();
    expect(await checkpoints.capture(threadId)).toBeUndefined();
    expect(adds).toBe(1);
    const notes = ((await engine.projection()).messages ?? []).filter((message) => message.role === "system");
    expect(notes.map((message) => message.text)).toEqual([
      "This turn can't be restored: ZLI could not save the files in time.",
    ]);
  }, 20_000);
});

describe("parseNameStatus", () => {
  it("reads plain entries and renames", () => {
    expect(parseNameStatus("M\0a.ts\0R087\0old.ts\0new.ts\0D\0gone.ts\0")).toEqual([
      { status: "M", path: "a.ts" },
      { status: "R", path: "new.ts", oldPath: "old.ts" },
      { status: "D", path: "gone.ts" },
    ]);
  });
});
