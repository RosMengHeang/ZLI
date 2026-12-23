import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CommandId, EnvironmentId, type RuntimeCommand } from "@zli-v2/contracts";
import { afterEach, describe, expect, it } from "vitest";

import { Database } from "../db/Database.js";
import { GitProcess } from "../git/GitProcess.js";
import { Engine } from "../orchestration/Engine.js";
import { ReviewReactor } from "./ReviewReactor.js";
import { ReviewService } from "./ReviewService.js";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

const MAIN = "00000000-0000-4000-8000-00000000a001";
const FEATURE = "00000000-0000-4000-8000-00000000a002";
const BUILDER = "00000000-0000-4000-8000-00000000a003";

/** A project whose main, feature and builder branches each changed the same line, each in a worktree of its own. */
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "zli-abort-merge-"));
  const git = new GitProcess();
  const service = new ReviewService(git);
  const database = new Database({ path: ":memory:" });
  const engine = new Engine({
    database,
    environment: {
      environmentId: EnvironmentId.parse("00000000-0000-4000-8000-000000000001"),
      label: "Reviews",
      protocolVersion: 1,
      capabilities: {},
    },
  });
  const reactor = new ReviewReactor(engine, service);
  cleanup.push(
    () => rm(directory, { recursive: true, force: true }),
    () => database.close(),
    () => reactor.stop(),
  );
  const paths = {
    main: join(directory, "repo"),
    feature: join(directory, "feature"),
    builder: join(directory, "builder"),
  };
  const run = (cwd: string, ...args: string[]) => git.run(args, { cwd });
  const change = async (cwd: string, text: string) => {
    await writeFile(join(cwd, "a.txt"), `${text}\n`, "utf8");
    await run(cwd, "add", "a.txt");
    await run(cwd, "commit", "-m", text);
  };
  await mkdir(paths.main);
  await run(paths.main, "init", "-b", "main");
  await run(paths.main, "config", "user.email", "zli-review@example.invalid");
  await run(paths.main, "config", "user.name", "ZLI Review");
  await change(paths.main, "base");
  await run(paths.main, "worktree", "add", "-b", "feature", paths.feature);
  await run(paths.main, "worktree", "add", "-b", "builder", paths.builder);
  for (const [branch, path] of Object.entries(paths)) await change(path, branch);

  let sent = 0;
  const send = async (command: Record<string, unknown>) => {
    sent += 1;
    const receipt = await engine.dispatchPromise({
      protocolVersion: 1,
      commandId: CommandId.parse(`00000000-0000-4000-8000-0000000000${String(sent + 10)}`),
      command: command as RuntimeCommand,
    });
    await reactor.waitForIdle();
    return receipt;
  };
  const projectId = (await send({ type: "project.register", path: paths.main })).result?.projectId;
  for (const [worktreeId, branch, path] of [
    [MAIN, "main", paths.main],
    [FEATURE, "feature", paths.feature],
    [BUILDER, "builder", paths.builder],
  ]) {
    const kind = worktreeId === MAIN ? { kind: "checkout" } : {};
    await send({ type: "worktree.import", worktreeId, projectId, path, branch, ...kind });
    await send({ type: "review.refresh", worktreeId, baseRef: "main" });
  }
  const merging = async () => ({
    main: await service.mergeInProgress(paths.main),
    builder: await service.mergeInProgress(paths.builder),
  });
  /** A merge someone runs in the builder's worktree themselves, which stops on the conflict. */
  const mergeInBuilder = () => run(paths.builder, "merge", "main").catch(() => undefined);
  const error = async (worktreeId: string) =>
    (await engine.projection()).reviews?.find((review) => review.worktreeId === worktreeId)?.errorMessage;
  return { paths, run, change, send, merging, mergeInBuilder, error };
}

describe("ReviewReactor abort", () => {
  it("aborts the merge of the worktree it names and leaves the project's other merges alone", async () => {
    const { send, merging, mergeInBuilder, error } = await setup();
    await mergeInBuilder();
    expect(await merging()).toEqual({ main: false, builder: true });

    await send({ type: "review.abortMerge", worktreeId: FEATURE });
    expect(await merging()).toEqual({ main: false, builder: true });
    expect(await error(FEATURE)).toBe("No merge of feature is under way.");

    // ZLI merges a worktree's branch where the target branch is checked out, so its abort goes there too.
    await send({ type: "review.merge", worktreeId: FEATURE, targetRef: "main" });
    expect(await merging()).toEqual({ main: true, builder: true });
    await send({ type: "review.abortMerge", worktreeId: FEATURE });
    expect(await merging()).toEqual({ main: false, builder: true });

    await send({ type: "review.abortMerge", worktreeId: BUILDER });
    expect(await merging()).toEqual({ main: false, builder: false });
  });

  it("still aborts once the source branch has moved on, but not a pull of the same branch", async () => {
    const { paths, run, change, send, merging } = await setup();
    await send({ type: "review.merge", worktreeId: FEATURE, targetRef: "main" });
    await change(paths.feature, "work goes on");
    await send({ type: "review.abortMerge", worktreeId: FEATURE });
    expect(await merging()).toEqual({ main: false, builder: false });

    // Git calls this one "Merge branch 'feature' of <repository>": someone's own pull, not ZLI's merge.
    await run(paths.main, "pull", "--no-rebase", paths.main, "feature").catch(() => undefined);
    expect(await merging()).toEqual({ main: true, builder: false });
    await send({ type: "review.abortMerge", worktreeId: FEATURE });
    expect(await merging()).toEqual({ main: true, builder: false });
  });

  it("does not take a merge in the target for its own because it once merged there", async () => {
    const { send, merging, mergeInBuilder } = await setup();
    await send({ type: "review.merge", worktreeId: FEATURE, targetRef: "builder" });
    await send({ type: "review.abortMerge", worktreeId: FEATURE });
    expect(await merging()).toEqual({ main: false, builder: false });
    await mergeInBuilder();
    await send({ type: "review.abortMerge", worktreeId: FEATURE });
    expect(await merging()).toEqual({ main: false, builder: true });
  });
});
