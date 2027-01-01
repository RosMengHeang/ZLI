import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { type ProcessResult, type ProcessRunner, PullRequestService, runProcess } from "./PullRequestService.js";
import { repositoryKey } from "./repositoryKey.js";
import { StatusQueue } from "./StatusQueue.js";

const ok = (stdout = ""): ProcessResult => ({ code: 0, stdout, stderr: "" });
const fail = (stderr: string): ProcessResult => ({ code: 1, stdout: "", stderr });
const pull = (branch: string) =>
  ok(
    JSON.stringify({
      url: "https://github.com/acme/app/pull/7",
      number: 7,
      state: "OPEN",
      isDraft: false,
      headRefName: branch,
    }),
  );

type Gh = (args: readonly string[]) => ProcessResult | Promise<ProcessResult> | undefined;

/** Real Git, and a GitHub with a pull request for feat/open only. */
function github(override: Gh = () => undefined) {
  const calls: string[] = [];
  const runner: ProcessRunner = async (command, args, options) => {
    calls.push(`${command} ${args.slice(0, 2).join(" ")}`);
    if (command === "git") return runProcess(command, args, options);
    const overridden = await override(args);
    if (overridden) return overridden;
    if (args[0] !== "pr") return ok();
    return args[2] === "feat/open" ? pull("feat/open") : fail(`no pull requests found for branch "${args[2]}"`);
  };
  return { runner, count: (line: string) => calls.filter((call) => call.startsWith(line)).length };
}

// Git writes long folder names, and the temporary folder can be a short one (RUNNER~1).
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "zli-pr-burst-")));
const repo = join(root, "repo");
const other = join(root, "other");
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });
const commit = (cwd: string, subject: string) => git(cwd, "commit", "-q", "--allow-empty", "-m", subject);
const path = (name: string) => join(root, name);

function repository(cwd: string, branch: string, origin: string): void {
  mkdirSync(cwd);
  git(cwd, "init", "-q", "-b", branch);
  git(cwd, "config", "user.email", "t@example.com");
  git(cwd, "config", "user.name", "T");
  git(cwd, "config", "commit.gpgsign", "false");
  commit(cwd, "base");
  git(cwd, "remote", "add", "origin", origin);
  git(cwd, "update-ref", `refs/remotes/origin/${branch}`, branch);
  git(cwd, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`);
}

beforeAll(() => {
  repository(repo, "main", "https://github.com/acme/app.git");
  repository(other, "trunk", "https://forge.example.com/acme/other.git");
  for (const name of ["open", "upstream", "dirty", "detached"]) {
    git(repo, "worktree", "add", "-q", "--no-track", "-b", `feat/${name}`, path(name), "main");
    commit(path(name), `work on ${name}`);
  }
  git(repo, "update-ref", "refs/remotes/origin/feat/upstream", "main");
  git(path("upstream"), "branch", "-q", "--set-upstream-to=origin/feat/upstream");
  writeFileSync(join(path("dirty"), "new.txt"), "x");
  git(path("detached"), "checkout", "-q", "--detach");
}, 60_000);

afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

const everywhere = () => [repo, other, ...["open", "upstream", "dirty", "detached"].map(path)];
const input = (worktreePath: string) => ({ worktreePath, fallbackBase: "main" });
const knownHosts = { github: async () => [], gitlab: async () => [] };
const serviceOf = (runner: ProcessRunner) => new PullRequestService(runner, { knownHosts });

describe("PullRequestService.status for many worktrees at once", () => {
  it("answers what each worktree gets on its own, reading a repository's remotes once for those waiting", async () => {
    const { runner, count } = github();
    const service = serviceOf(runner);
    // Only those waiting at the same moment share a read, so how many do varies. With nothing shared there is one each.
    const asked = [...everywhere(), ...everywhere()];
    const together = await Promise.all(asked.map((cwd) => service.status(input(cwd))));
    expect(count("git remote")).toBeLessThan(asked.length);
    expect(count("git symbolic-ref")).toBeLessThan(asked.length);
    const alone = [];
    for (const cwd of everywhere()) alone.push(await serviceOf(runner).status(input(cwd)));
    expect(together).toEqual([...alone, ...alone]);

    const [main, trunk, open, upstream, dirty, detached] = together;
    expect(main?.commitsAhead).toBe(0);
    expect(trunk).toMatchObject({ branch: "trunk", defaults: { base: "trunk" }, problem: { code: "unknown_forge" } });
    expect(open).toMatchObject({ commitsAhead: 1, pullRequest: { number: 7 } });
    expect(upstream?.upstream).toEqual({ name: "origin/feat/upstream", ahead: 1, behind: 0 });
    expect(dirty?.uncommittedFiles).toBe(1);
    expect(detached?.problem?.code).toBe("detached");
  }, 60_000);

  it("does not let a worktree whose folder is gone fail the others", async () => {
    const service = serviceOf(github().runner);
    const paths = [path("deleted"), path("open"), other];
    const settled = await Promise.allSettled(paths.map((cwd) => service.status(input(cwd))));
    expect(settled.map((entry) => entry.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
  }, 60_000);

  it("answers the others while GitHub hangs for one", async () => {
    let answer: (result: ProcessResult) => void = () => undefined;
    const hung = new Promise<ProcessResult>((resolve) => {
      answer = resolve;
    });
    const service = serviceOf(github((args) => (args[2] === "feat/dirty" ? hung : undefined)).runner);
    const waiting = service.status(input(path("dirty")));
    await Promise.all([service.status(input(path("open"))), service.status(input(path("upstream")))]);
    answer(pull("feat/dirty"));
    expect((await waiting).pullRequest?.headRefName).toBe("feat/dirty");
  }, 60_000);

  it("asks a signed-out GitHub CLI once for all of them, and again for the next lookup", async () => {
    const { runner, count } = github((args) => (args[0] === "auth" ? fail("not logged in") : undefined));
    const service = serviceOf(runner);
    const paths = ["open", "upstream", "dirty"].map(path);
    const results = await Promise.all(paths.map((cwd) => service.status(input(cwd))));
    expect(results.every((result) => result.problem?.code === "gh_unauthenticated")).toBe(true);
    expect(count("gh auth")).toBe(1);
    await service.status(input(path("open")));
    expect(count("gh auth")).toBe(2);
    expect(count("gh pr")).toBe(0);
  }, 60_000);

  it("shows an origin added while an earlier lookup was still running", async () => {
    git(other, "remote", "remove", "origin");
    const { runner } = github();
    let added = false;
    const service = serviceOf(async (command, args, options) => {
      const result = await runner(command, args, options);
      if (args[0] === "remote" && !added) {
        added = true;
        git(other, "remote", "add", "origin", "https://github.com/acme/other.git");
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return result;
    });
    const first = service.status(input(other));
    while (!added) await new Promise((resolve) => setTimeout(resolve, 1));
    expect((await service.status(input(other))).problem).toBeUndefined();
    expect((await first).problem?.code).toBe("no_origin");
  }, 60_000);
});

describe("repositoryKey", () => {
  it("is the same for a repository's worktrees unless one has its own settings", async () => {
    const [main, open, dirty] = await Promise.all([repo, path("open"), path("dirty")].map(repositoryKey));
    expect(open).toBe(main);
    expect(dirty).toBe(main);
    expect(await repositoryKey(other)).not.toBe(main);
    writeFileSync(join(repo, ".git", "worktrees", "dirty", "config.worktree"), "");
    expect(await repositoryKey(path("dirty"))).toBe(path("dirty"));
    expect(await repositoryKey(path("nowhere"))).toBe(path("nowhere"));
  });
});

describe("StatusQueue", () => {
  it("starts one thing per turn of the event loop, in order", async () => {
    const queue = new StatusQueue();
    const turns: number[] = [];
    let turn = 0;
    const tick = () => {
      turn += 1;
      if (turn < 20) setImmediate(tick);
    };
    setImmediate(tick);
    const order: number[] = [];
    await Promise.all(
      [1, 2, 3, 4].map((id) =>
        queue.run(async () => {
          order.push(id);
          turns.push(turn);
        }),
      ),
    );
    expect(order).toEqual([1, 2, 3, 4]);
    expect(new Set(turns).size).toBe(4);
  });

  it("keeps starting past work that never ends or fails", async () => {
    const queue = new StatusQueue();
    void queue.run(() => new Promise(() => undefined));
    await expect(queue.run(() => Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(await queue.run(async () => "next")).toBe("next");
  });

  it("shares work only until it starts, and not a failure after that", async () => {
    const queue = new StatusQueue();
    let reads = 0;
    const read = async () => {
      reads += 1;
      if (reads === 2) throw new Error("second");
      return reads;
    };
    const answers = await Promise.allSettled([1, 2, 3].map(() => queue.share("same", read)));
    expect(answers.map((answer) => answer.status)).toEqual(["fulfilled", "rejected", "rejected"]);
    expect(await queue.share("same", read)).toBe(3);
  });
});
