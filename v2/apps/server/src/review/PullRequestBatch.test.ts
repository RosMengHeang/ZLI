import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { type ProcessResult, type ProcessRunner, PullRequestService, runProcess } from "./PullRequestService.js";
import { StatusQueue } from "./StatusQueue.js";
import { branchesQuery, readBranches, repositoryKey } from "./statusBatch.js";

const ok = (stdout = ""): ProcessResult => ({ code: 0, stdout, stderr: "" });
const fail = (stderr: string, stdout = ""): ProcessResult => ({ code: 1, stdout, stderr });

type Node = Record<string, unknown> & { headRefName: string; state: string; isCrossRepository: boolean };

let number = 0;
function node(headRefName: string, extra: Record<string, unknown> = {}): Node {
  number += 1;
  return {
    url: `https://github.com/acme/app/pull/${number}`,
    number,
    state: "OPEN",
    isDraft: false,
    title: `Change ${number}`,
    body: "",
    author: { login: "ana", id: "U_1" },
    closedAt: null,
    baseRefName: "main",
    headRefName,
    isCrossRepository: false,
    reviewDecision: null,
    autoMergeRequest: null,
    statusCheckRollup: { nodes: [{ commit: { statusCheckRollup: null } }] },
    ...extra,
  };
}

const checkRun = (name: string, extra: Record<string, unknown> = {}) => ({
  __typename: "CheckRun",
  name,
  checkSuite: { workflowRun: { workflow: { name: "CI" } } },
  status: "COMPLETED",
  conclusion: "SUCCESS",
  startedAt: "2026-01-01T00:00:00Z",
  detailsUrl: `https://github.com/acme/app/actions/runs/1/job/${name}`,
  ...extra,
});
const rollup = (nodes: unknown[], hasNextPage = false) => ({
  nodes: [{ commit: { statusCheckRollup: { contexts: { nodes, pageInfo: { hasNextPage } } } } }],
});

/** What gh prints for one of GitHub's pull requests, written from its ExportData. */
function printed(entry: Node): ProcessResult {
  const actor = (value: unknown) => {
    const { id, login } = (value ?? {}) as { id?: string; login?: string };
    return id ? { id, login, is_bot: false, name: "" } : { is_bot: true, login: `app/${login ?? ""}` };
  };
  const contexts = (entry.statusCheckRollup as ReturnType<typeof rollup>).nodes[0]?.commit.statusCheckRollup?.contexts;
  const { isCrossRepository: _, ...rest } = entry;
  return ok(
    JSON.stringify({
      ...rest,
      reviewDecision: entry.reviewDecision ?? "",
      author: actor(entry.author),
      autoMergeRequest: entry.autoMergeRequest
        ? { ...entry.autoMergeRequest, enabledBy: actor((entry.autoMergeRequest as Node).enabledBy) }
        : null,
      statusCheckRollup: ((contexts?.nodes ?? []) as Record<string, unknown>[]).map((check) =>
        check.__typename === "CheckRun"
          ? { ...check, checkSuite: undefined, workflowName: "CI" }
          : { ...check, createdAt: undefined, startedAt: check.createdAt },
      ),
    }),
  );
}

type Gh = (args: readonly string[], input: string) => ProcessResult | Error | undefined;

/** Real Git, and a GitHub holding `pulls`, newest first, that both ways of asking read. */
function github(pulls: readonly Node[], override: Gh = () => undefined) {
  const calls: { command: string; args: readonly string[] }[] = [];
  const runner: ProcessRunner = async (command, args, options) => {
    calls.push({ command, args });
    if (command === "git") return runProcess(command, args, options);
    const overridden = override(args, options.input ?? "");
    if (overridden instanceof Error) throw overridden;
    if (overridden) return overridden;
    if (args[0] === "pr") {
      const branch = args[2] as string;
      const own = pulls.filter((entry) => entry.headRefName === branch && !entry.isCrossRepository);
      const found = own.find((entry) => entry.state === "OPEN") ?? (branch === "main" ? undefined : own[0]);
      return found ? printed(found) : fail(`no pull requests found for branch "${branch}"`);
    }
    if (args[0] === "api") {
      const repository: Record<string, unknown> = { defaultBranchRef: { name: "main" } };
      for (const [, alias = "", branch = ""] of (options.input ?? "").matchAll(
        /(b\d+): pullRequests\(headRefName: ("[^"]+")/gu,
      )) {
        repository[alias] = { nodes: pulls.filter((entry) => entry.headRefName === JSON.parse(branch)) };
      }
      return ok(JSON.stringify({ data: { repository } }));
    }
    return ok();
  };
  const count = (command: string, first: string) =>
    calls.filter((call) => call.command === command && call.args[0] === first).length;
  return { runner, calls, count };
}

const root = mkdtempSync(join(tmpdir(), "zli-pr-batch-"));
const repo = join(root, "repo");
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });
const folders: Record<string, string> = {};

function commit(cwd: string, subject: string): void {
  git(cwd, "commit", "-q", "--allow-empty", "-m", subject);
}

function addWorktree(name: string, branch: string, subjects: readonly string[] = []): string {
  const path = join(root, name);
  git(repo, "worktree", "add", "-q", "--no-track", "-b", branch, path, "main");
  for (const subject of subjects) commit(path, subject);
  folders[name] = path;
  return path;
}

beforeAll(() => {
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  for (const [key, value] of [
    ["user.email", "t@example.com"],
    ["user.name", "T"],
    ["commit.gpgsign", "false"],
  ] as const) {
    git(repo, "config", key, value);
  }
  commit(repo, "base");
  git(repo, "remote", "add", "origin", "https://github.com/acme/app.git");
  git(repo, "remote", "add", "upstream", "git@github.com:other/app.git");
  git(repo, "update-ref", "refs/remotes/origin/main", "main");
  git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  folders.main = repo;
  addWorktree("open", "feat/open", ["one", "two, with ünïcode"]);
  addWorktree("merged", "feat/merged", ["one"]);
  addWorktree("reopened", "feat/reopened", ["one"]);
  addWorktree("fork", "patch-1", ["one"]);
  addWorktree("empty", "feat/empty");
  addWorktree("number", "123", ["one"]);
  const dirty = addWorktree("dirty", "feat/dirty", ["one"]);
  writeFileSync(join(dirty, "new.txt"), "x");
  const stacked = addWorktree("stacked", "feat/stacked", ["below"]);
  git(stacked, "checkout", "-q", "--no-track", "-b", "feat/stacked-top");
  commit(stacked, "above");
  const lines = addWorktree("lines", "feat/lines", ["left"]);
  git(lines, "checkout", "-q", "-b", "feat/right", "main");
  commit(lines, "right");
  git(lines, "checkout", "-q", "feat/lines");
  git(lines, "merge", "-q", "--no-ff", "-m", "join", "feat/right");
  const upstream = addWorktree("upstream", "feat/upstream", ["one", "two"]);
  git(repo, "update-ref", "refs/remotes/origin/feat/upstream", "feat/upstream~1");
  git(upstream, "branch", "-q", "--set-upstream-to=origin/feat/upstream");
  const gone = addWorktree("gone", "feat/gone", ["one"]);
  git(repo, "config", "branch.feat/gone.remote", "origin");
  git(repo, "config", "branch.feat/gone.merge", "refs/heads/feat/gone");
  commit(gone, "two");
  git(addWorktree("detached", "feat/detached", ["one"]), "checkout", "-q", "--detach");
}, 60_000);

afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

const PULLS = [
  node("patch-1", { isCrossRepository: true, title: "a stranger's branch of the same name" }),
  node("feat/open", {
    author: { login: "dependabot" },
    reviewDecision: "APPROVED",
    autoMergeRequest: { mergeMethod: "SQUASH", enabledBy: { login: "ana", id: "U_1" } },
    statusCheckRollup: rollup([
      checkRun("test", { startedAt: "2026-01-01T00:00:00Z", conclusion: "FAILURE" }),
      checkRun("test", { startedAt: "2026-01-02T00:00:00Z" }),
      checkRun("queued", { status: "QUEUED", conclusion: null, startedAt: null }),
      { __typename: "StatusContext", context: "preview", state: "PENDING", targetUrl: null, createdAt: "2026-01-01" },
    ]),
  }),
  node("feat/merged", { state: "MERGED", author: null }),
  node("feat/reopened", { state: "CLOSED" }),
  node("feat/reopened", { title: "older but open" }),
  node("feat/upstream", { state: "CLOSED" }),
  node("main", { state: "MERGED" }),
  node("feat/dirty", { statusCheckRollup: rollup([checkRun("one of many")], true) }),
];

const input = (worktreePath: string) => ({ worktreePath, fallbackBase: "main" });

function together(service: PullRequestService, paths = Object.values(folders)) {
  return Promise.all(paths.map((path) => service.status(input(path))));
}

/** What each worktree gets when it is the only one asking. */
async function apart(runner: ProcessRunner, paths = Object.values(folders)) {
  const results = [];
  for (const path of paths) results.push(await new PullRequestService(runner).status(input(path)));
  return results;
}

describe("PullRequestService.status for many worktrees at once", () => {
  it("answers exactly what each worktree gets on its own, from few processes", async () => {
    const { runner, count, calls } = github(PULLS);
    const service = new PullRequestService(runner);
    const batched = await together(service);
    const used = calls.length;
    expect(count("gh", "api")).toBeGreaterThan(0);
    const alone = await apart(runner);
    expect(batched).toEqual(alone);
    const of = (name: string) => batched[Object.keys(folders).indexOf(name)];
    expect(of("fork")?.pullRequest).toBeUndefined();
    expect(of("reopened")?.pullRequest?.title).toBe("older but open");
    expect(of("merged")?.pullRequest?.state).toBe("MERGED");
    expect(of("main")?.pullRequest).toBeUndefined();
    expect(of("open")?.pullRequest?.checks).toHaveLength(3);
    expect(of("lines")?.commitsAhead).toBe(3);
    expect(of("stacked")?.defaults.body).toBe("- below\n- above");
    expect(of("upstream")?.upstream).toEqual({ name: "origin/feat/upstream", ahead: 1, behind: 0 });
    expect(of("detached")?.problem?.code).toBe("detached");
    expect(used).toBeLessThan(35);
  }, 60_000);

  it("does not let one worktree's failure reach the others", async () => {
    const { runner } = github(PULLS);
    const paths = [join(root, "deleted"), ...Object.values(folders)];
    const service = new PullRequestService(runner);
    const settled = await Promise.allSettled(paths.map((path) => service.status(input(path))));
    expect(settled.map((entry) => entry.status)).toEqual(["rejected", ...paths.slice(1).map(() => "fulfilled")]);
  }, 60_000);

  it("asks for a branch by itself when GitHub cannot answer for it in the batch", async () => {
    let query = "";
    const { runner, calls } = github(PULLS, (args, text) => {
      if (args[0] !== "api") return undefined;
      query = text;
      const aliases = [...text.matchAll(/(b\d+): pullRequests/gu)].map(([, alias = ""]) => alias);
      const nodes = Object.fromEntries(aliases.slice(1).map((alias) => [alias, { nodes: [] }]));
      return fail(
        "gh: Something went wrong",
        JSON.stringify({ data: { repository: nodes }, errors: [{ path: ["repository", aliases[0]] }] }),
      );
    });
    await together(new PullRequestService(runner));
    const failed = /b0: pullRequests\(headRefName: "([^"]+)"/u.exec(query)?.[1];
    const viewed = calls.filter((call) => call.args[0] === "pr").map((call) => call.args[2]);
    expect(viewed).toContain(failed);
    expect(viewed.length).toBeLessThan(5);
  }, 60_000);

  it("gives up on the batch, not the answers, when GitHub refuses the query", async () => {
    const { runner } = github(PULLS, (args) => (args[0] === "api" ? fail("gh: HTTP 502") : undefined));
    expect(await together(new PullRequestService(runner))).toEqual(await apart(runner));
  }, 60_000);

  it("reports a lost connection for every worktree without asking again for each", async () => {
    const offline = "error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com";
    const { runner, count } = github(PULLS, (args) =>
      args[0] === "api" || args[0] === "pr" ? fail(offline) : undefined,
    );
    const results = await together(new PullRequestService(runner));
    expect(count("gh", "pr") + count("gh", "api")).toBeLessThan(6);
    expect(results).toEqual(await apart(runner));
  }, 60_000);

  it("leaves remotes on more than one host, or behind an SSH alias, to gh pr view", async () => {
    const paths = [folders.open, folders.merged, folders.reopened] as string[];
    for (const url of ["git@work:acme/app.git", "https://github.example.com/acme/app.git"]) {
      git(repo, "remote", "set-url", "upstream", url);
      const { runner, count } = github(PULLS);
      await together(new PullRequestService(runner), paths);
      expect([count("gh", "api"), count("gh", "pr")]).toEqual([0, 3]);
    }
    git(repo, "remote", "set-url", "upstream", "git@github.com:other/app.git");
  }, 60_000);

  it("names the GitHub Enterprise host", async () => {
    git(repo, "remote", "remove", "upstream");
    git(repo, "remote", "set-url", "origin", "https://github.example.com/acme/app.git");
    const { runner, calls } = github(PULLS);
    const knownHosts = { github: async () => ["github.example.com"], gitlab: async () => [] };
    await together(new PullRequestService(runner, { knownHosts }));
    git(repo, "remote", "set-url", "origin", "https://github.com/acme/app.git");
    const hosts = calls.filter((call) => call.args[0] === "api").map((call) => call.args[3]);
    expect(new Set(hosts)).toEqual(new Set(["github.example.com"]));
  }, 60_000);

  it("reads the remotes and the pull request again for a request that comes after they were read", async () => {
    const pulls = [...PULLS];
    let created = false;
    const { runner } = github(pulls, (args) => {
      if (args[0] !== "pr" && args[0] !== "api") return undefined;
      if (!created) {
        created = true;
        // GitHub has answered; the branch gets its pull request before the answer is back.
        const before = fail("no pull requests found");
        pulls.push(node("feat/empty"));
        return before;
      }
      return undefined;
    });
    const service = new PullRequestService(runner);
    const path = folders.empty as string;
    const first = service.status(input(path));
    while (!created) await new Promise((resolve) => setTimeout(resolve, 1));
    expect((await service.status(input(path))).pullRequest?.headRefName).toBe("feat/empty");
    expect((await first).pullRequest).toBeUndefined();
  }, 60_000);
});

describe("repositoryKey", () => {
  it("is the same for a repository's worktrees unless one has its own settings", async () => {
    const [main, open, merged] = await Promise.all(
      [repo, folders.open as string, folders.merged as string].map(repositoryKey),
    );
    expect(open).toBe(main);
    expect(merged).toBe(main);
    const own = join(repo, ".git", "worktrees", "merged", "config.worktree");
    writeFileSync(own, "");
    expect(await repositoryKey(folders.merged as string)).toBe(folders.merged);
    rmSync(own);
    expect(await repositoryKey(join(root, "nowhere"))).toBe(join(root, "nowhere"));
  });
});

describe("readBranches", () => {
  it("answers nothing from output it cannot trust", () => {
    const branches = ["a", "b"];
    const nothing = [undefined, undefined];
    expect(readBranches("", branches)).toEqual(nothing);
    expect(readBranches('{"data":null}', branches)).toEqual(nothing);
    expect(readBranches('{"data":{"repository":null}}', branches)).toEqual(nothing);
    const nodes = { data: { repository: { b0: { nodes: [] }, b1: { nodes: [] } } } };
    expect(readBranches(JSON.stringify({ ...nodes, errors: [{ message: "?" }] }), branches)).toEqual(nothing);
  });

  it("quotes branch names in the query", () => {
    expect(branchesQuery(['odd"name'])).toContain('headRefName: "odd\\"name"');
  });
});

describe("StatusQueue", () => {
  it("runs a few at a time, keeps going past slow ones, and never joins work that started", async () => {
    const queue = new StatusQueue();
    let running = 0;
    let most = 0;
    const work = async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
    };
    await Promise.all(Array.from({ length: 20 }, () => queue.run(work)));
    expect(most).toBe(4);

    for (let hung = 0; hung < 4; hung += 1) void queue.run(() => new Promise(() => undefined));
    await queue.run(work);

    let reads = 0;
    const read = async () => {
      reads += 1;
      return reads;
    };
    expect(await Promise.all([1, 2, 3].map(() => queue.share("same", read)))).toEqual([1, 2, 2]);
    await expect(queue.run(() => Promise.reject(new Error("no")))).rejects.toThrow("no");
  });
});
