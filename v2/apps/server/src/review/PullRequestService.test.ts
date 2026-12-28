import { describe, expect, it } from "vitest";
import { type ForgeDriver, GITHUB_CAPABILITIES } from "../forges/ForgeDriver.js";
import { GitLabDriver } from "../forges/GitLabDriver.js";

import {
  actionsJob,
  failedLogExcerpt,
  formatBody,
  hunkTail,
  type ProcessResult,
  type ProcessRunner,
  PullRequestError,
  PullRequestService,
  parsePullRequestLink,
  parseReviewComments,
  redactSecrets,
  summarizeChecks,
} from "./PullRequestService.js";

type Call = { command: Parameters<ProcessRunner>[0]; args: string[]; cwd: string };
type Handler = (call: Call) => ProcessResult | Error | undefined;

const ok = (stdout = ""): ProcessResult => ({ code: 0, stdout, stderr: "" });
const fail = (stderr: string, code = 1): ProcessResult => ({ code, stdout: "", stderr });
const INPUT = { worktreePath: "/repo/feature", fallbackBase: "main" };
const PR_JSON = JSON.stringify({
  number: 12,
  url: "https://github.com/acme/app/pull/12",
  state: "OPEN",
  isDraft: true,
});

/** One command answers for the branch, its upstream, and the uncommitted files. */
const STATUS = "git status --porcelain=v1 --branch --ahead-behind -z";

/** A happy repository: branch feature/pr, clean, origin with main as default, two commits ahead, gh signed in. */
function fakeRunner(overrides: Handler = () => undefined): { runner: ProcessRunner; calls: Call[] } {
  const calls: Call[] = [];
  const runner: ProcessRunner = async (command, args, options) => {
    const call = { command, args: [...args], cwd: options.cwd };
    calls.push(call);
    const override = overrides(call);
    if (override instanceof Error) throw override;
    if (override) return override;
    const line = `${command} ${args.join(" ")}`;
    if (line === "git rev-parse --abbrev-ref HEAD") return ok("feature/pr\n");
    if (line === "git status --porcelain=v1") return ok("");
    if (line === STATUS) return ok("## feature/pr\0");
    if (line === "git remote -v") return ok("origin\t/srv/acme/app.git (fetch)\norigin\t/srv/acme/app.git (push)\n");
    if (line === "git remote get-url origin") return ok("https://user:secret@example.com/acme/app.git\n");
    if (line.startsWith("git symbolic-ref")) return ok("origin/main\n");
    if (line.startsWith("git log --reverse")) return ok("Add the button\nWire the dialog\n");
    if (line.startsWith("git push")) return ok();
    if (line === "gh --version") return ok("gh version 2.60.0\n");
    if (line === "gh auth status") return ok();
    if (line.startsWith("gh pr view")) return fail('no pull requests found for branch "feature/pr"');
    if (line.startsWith("gh pr create")) return ok("https://github.com/acme/app/pull/12\n");
    return fail(`unexpected: ${line}`, 2);
  };
  return { runner, calls };
}

function missing(): Error {
  return Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" });
}

describe("PullRequestService.lookup", () => {
  it("reads each linked pull request and leaves out one GitHub cannot read", async () => {
    const { runner, calls } = fakeRunner(({ command, args }) => {
      if (command === "git" && args[0] === "remote") return ok("origin\thttps://github.com/acme/app.git (fetch)\n");
      if (command !== "gh" || args[0] !== "pr") return undefined;
      return args[2] === "https://github.com/acme/app/pull/12"
        ? ok(PR_JSON)
        : fail("could not resolve to a PullRequest");
    });
    const result = await new PullRequestService(runner).lookup(INPUT, [
      "https://github.com/acme/app/pull/12",
      "https://github.com/acme/app/pull/404",
    ]);
    expect(result.pullRequests.map((pullRequest) => pullRequest.number)).toEqual([12]);
    // A gh that cannot read them together gets each link as its own argument, from the worktree.
    expect(calls.filter((call) => call.args[0] === "pr").map((call) => call.args.slice(0, 3))).toEqual([
      ["pr", "view", "https://github.com/acme/app/pull/12"],
      ["pr", "view", "https://github.com/acme/app/pull/404"],
    ]);
  });
});

describe("PullRequestService.lookup across repositories", () => {
  const own = "https://github.com/acme/app/pull/12";
  const other = "https://github.com/other/tool/pull/7";
  const remote = (url: string) => ok(`origin\t${url} (fetch)\norigin\t${url} (push)\n`);
  const views = (calls: Call[]) => calls.filter((call) => call.args[0] === "pr").map((call) => call.args[2]);

  it("names a pull request of another project without reading it", async () => {
    const { runner, calls } = fakeRunner(({ command, args }) => {
      if (command === "git" && args[0] === "remote") return remote("git@github.com:Acme/app.git");
      if (command === "gh" && args[0] === "repo") return ok(JSON.stringify({ url: "https://github.com/acme/app" }));
      return command === "gh" && args[0] === "pr" ? ok(PR_JSON) : undefined;
    });
    const result = await new PullRequestService(runner).lookup(INPUT, [other, own]);
    expect(result.pullRequests.map((pullRequest) => pullRequest.url)).toEqual([own]);
    expect(result.elsewhere).toEqual([other]);
    expect(views(calls)).toEqual([own]);
  });

  it("reads one in the repository this one was forked from", async () => {
    const { runner } = fakeRunner(({ command, args }) => {
      if (command === "git" && args[0] === "remote") return remote("https://github.com/me/app.git");
      if (command === "gh" && args[0] === "repo") {
        return ok(
          JSON.stringify({ url: "https://github.com/me/app", parent: { name: "app", owner: { login: "acme" } } }),
        );
      }
      return command === "gh" && args[0] === "pr" ? ok(PR_JSON) : undefined;
    });
    const result = await new PullRequestService(runner).lookup(INPUT, [own]);
    expect(result.pullRequests).toHaveLength(1);
  });

  it("does not call a repository another project's when gh cannot tell", async () => {
    const { runner, calls } = fakeRunner(({ command, args }) =>
      command === "gh" && args[0] === "repo" ? fail("error connecting to api.github.com") : undefined,
    );
    const result = await new PullRequestService(runner).lookup(INPUT, [own]);
    expect(result).toEqual({ pullRequests: [], elsewhere: [] });
    expect(views(calls)).toEqual([]);
  });
});

describe("PullRequestService.list", () => {
  const listed = [
    { ...JSON.parse(PR_JSON), title: "Add login", isCrossRepository: false, author: { login: "octo", is_bot: false } },
    {
      number: 15,
      url: "https://github.com/acme/app/pull/15",
      state: "MERGED",
      isDraft: false,
      isCrossRepository: true,
      statusCheckRollup: [{ __typename: "CheckRun", name: "verify", status: "COMPLETED", conclusion: "SUCCESS" }],
    },
    { number: "broken" },
  ];

  it("lists the repository's pull requests with gh, keeping forks marked and dropping what it cannot read", async () => {
    const { runner, calls } = fakeRunner(({ command, args }) =>
      command === "gh" && args[1] === "list" ? ok(JSON.stringify(listed)) : undefined,
    );
    const result = await new PullRequestService(runner).list(INPUT, "all", "login");
    expect(result.problem).toBeUndefined();
    expect(result.forge?.kind).toBe("github");
    expect(result.pullRequests.map(({ number, fromFork }) => [number, fromFork])).toEqual([
      [12, false],
      [15, true],
    ]);
    expect(result.pullRequests[1]?.checks).toEqual([{ name: "verify", state: "passed" }]);
    const list = calls.find((call) => call.command === "gh" && call.args[1] === "list");
    expect(list?.args.slice(0, 6)).toEqual(["pr", "list", "--state", "all", "--limit", "50"]);
    expect(list?.args.slice(-2)).toEqual(["--search", "login"]);
  });

  it("keeps merged ones out of Closed, since gh counts them as closed", async () => {
    const { runner } = fakeRunner(({ command, args }) =>
      command === "gh" && args[1] === "list"
        ? ok(JSON.stringify([{ ...listed[1] }, { ...JSON.parse(PR_JSON), number: 3, state: "CLOSED" }]))
        : undefined,
    );
    const result = await new PullRequestService(runner).list(INPUT, "closed");
    expect(result.pullRequests.map((entry) => entry.number)).toEqual([3]);
  });

  it("answers with the problem instead of failing when gh is signed out or fails", async () => {
    const signedOut = fakeRunner(({ command, args }) =>
      command === "gh" && args[0] === "auth" ? fail("You are not logged into any GitHub hosts.") : undefined,
    );
    const out = await new PullRequestService(signedOut.runner).list(INPUT, "open");
    expect(out).toMatchObject({ pullRequests: [], problem: { code: "gh_unauthenticated" } });

    const broken = fakeRunner(({ command, args }) =>
      command === "gh" && args[1] === "list" ? fail("HTTP 502: Bad Gateway") : undefined,
    );
    const failed = await new PullRequestService(broken.runner).list(INPUT, "open");
    expect(failed.problem?.code).toBe("gh_failed");
    expect(failed.problem?.message).toContain("502");
  });
});

describe("PullRequestService.pullRequestBranch", () => {
  const HEAD = "a".repeat(40);
  /** A repository where #21's head is HEAD, origin's branch is at `onOrigin`, and `locals` are local branches. */
  function repo(options: { onOrigin?: string; locals?: Record<string, string> } = {}) {
    return fakeRunner(({ command, args }) => {
      if (command !== "git") return undefined;
      const line = args.join(" ");
      if (line.startsWith("fetch --no-tags origin refs/pull/21/head")) return ok();
      if (line === "rev-parse --verify FETCH_HEAD^{commit}") return ok(`${HEAD}\n`);
      if (line.startsWith("fetch --no-tags origin +refs/heads/")) {
        return options.onOrigin ? ok() : fail("fatal: couldn't find remote ref");
      }
      if (line.startsWith("rev-parse --verify --quiet refs/remotes/origin/")) {
        return options.onOrigin ? ok(`${options.onOrigin}\n`) : fail("", 1);
      }
      const local = /^rev-parse --verify --quiet refs\/heads\/(.+)$/u.exec(line)?.[1];
      if (local) return local in (options.locals ?? {}) ? ok("x\n") : fail("", 1);
      const path = /^for-each-ref --format=%\(worktreepath\) refs\/heads\/(.+)$/u.exec(line)?.[1];
      if (path) return ok(`${options.locals?.[path] ?? ""}\n`);
      if (args[0] === "branch") return ok();
      return undefined;
    });
  }
  const gitLines = (calls: Call[]) =>
    calls.filter((call) => call.command === "git" && call.args[0] === "branch").map((call) => call.args.join(" "));

  it("tracks origin's branch when it is the pull request's head", async () => {
    const { runner, calls } = repo({ onOrigin: HEAD });
    const result = await new PullRequestService(runner).pullRequestBranch(INPUT, 21, "fix/vat");
    expect(result).toEqual({ branch: "fix/vat" });
    expect(gitLines(calls)).toEqual(["branch --track fix/vat origin/fix/vat"]);
  });

  it("makes pr-<number> at the head for a fork, or when origin's branch is elsewhere", async () => {
    const fork = repo();
    expect(await new PullRequestService(fork.runner).pullRequestBranch(INPUT, 21)).toEqual({ branch: "pr-21" });
    expect(gitLines(fork.calls)).toEqual([`branch --force pr-21 ${HEAD}`]);

    // A fork's branch named main must not be confused with origin's main.
    const moved = repo({ onOrigin: "b".repeat(40) });
    expect(await new PullRequestService(moved.runner).pullRequestBranch(INPUT, 21, "main")).toEqual({
      branch: "pr-21",
    });
    expect(gitLines(moved.calls)).toEqual([`branch --force pr-21 ${HEAD}`]);
  });

  it("leaves a branch that is checked out alone and says where, in Windows form on Windows", async () => {
    const { runner, calls } = repo({ locals: { "pr-21": "C:/app-worktrees/pr-21" } });
    expect(await new PullRequestService(runner).pullRequestBranch(INPUT, 21)).toEqual({
      branch: "pr-21",
      worktreePath: "C:\\app-worktrees\\pr-21",
    });
    expect(gitLines(calls)).toEqual([]);
  });

  it("says when origin does not have the pull request", async () => {
    const { runner } = fakeRunner(({ command, args }) =>
      command === "git" && args[0] === "fetch" ? fail("fatal: couldn't find remote ref refs/pull/99/head") : undefined,
    );
    await expect(new PullRequestService(runner).pullRequestBranch(INPUT, 99)).rejects.toThrow(
      /could not fetch #99 from origin/u,
    );
  });
});

describe("PullRequestService.status", () => {
  it("offers defaults from the commits since the origin default branch", async () => {
    const { runner } = fakeRunner();
    const status = await new PullRequestService(runner).status(INPUT);
    expect(status).toEqual({
      branch: "feature/pr",
      forge: { kind: "github", label: "GitHub", requestNoun: "pull request", capabilities: GITHUB_CAPABILITIES },
      uncommittedFiles: 0,
      commitsAhead: 2,
      defaults: { title: "Wire the dialog", body: "- Add the button\n- Wire the dialog", base: "main" },
    });
  });

  it("reports how the branch stands against its upstream", async () => {
    const { runner, calls } = fakeRunner(({ args }) =>
      args[0] === "status" ? ok("## feature/\u3000pr...origin/feature/pr [ahead 1, behind 3]\0") : undefined,
    );
    const status = await new PullRequestService(runner).status(INPUT);
    // Git allows the ideographic space in a branch name, only not the ASCII one.
    expect(status.branch).toBe("feature/\u3000pr");
    expect(status.upstream).toEqual({ name: "origin/feature/pr", ahead: 1, behind: 3 });
    // Every worktree is polled, and starting a process is slow on Windows, so the count is part of the contract.
    expect(calls.filter((call) => call.command === "git")).toHaveLength(4);
  });

  it("reports an existing pull request for the branch", async () => {
    const { runner, calls } = fakeRunner(({ command, args }) =>
      command === "gh" && args[0] === "pr" ? ok(PR_JSON) : undefined,
    );
    const status = await new PullRequestService(runner).status(INPUT);
    expect(status.pullRequest).toEqual({
      number: 12,
      url: "https://github.com/acme/app/pull/12",
      state: "OPEN",
      isDraft: true,
    });
    expect(calls.at(-1)?.args).toEqual([
      "pr",
      "view",
      "feature/pr",
      "--json",
      "url,state,isDraft,number,title,body,author,createdAt,updatedAt,closedAt,baseRefName,headRefName,additions,deletions,changedFiles,statusCheckRollup,reviewDecision,autoMergeRequest",
    ]);
  });

  it("reports checks and the review decision of the pull request", async () => {
    const view = JSON.stringify({
      ...JSON.parse(PR_JSON),
      reviewDecision: "CHANGES_REQUESTED",
      statusCheckRollup: [
        {
          __typename: "CheckRun",
          name: "test",
          workflowName: "CI",
          status: "COMPLETED",
          conclusion: "FAILURE",
          detailsUrl: "https://github.com/acme/app/actions/runs/5/job/9",
        },
        { __typename: "StatusContext", context: "deploy/preview", state: "PENDING", targetUrl: "https://ci.example/1" },
      ],
    });
    const { runner } = fakeRunner(({ command, args }) => (command === "gh" && args[0] === "pr" ? ok(view) : undefined));
    const status = await new PullRequestService(runner).status(INPUT);
    expect(status.pullRequest?.reviewDecision).toBe("CHANGES_REQUESTED");
    expect(status.pullRequest?.checks).toEqual([
      { name: "test", workflow: "CI", state: "failed", url: "https://github.com/acme/app/actions/runs/5/job/9" },
      { name: "deploy/preview", state: "pending", url: "https://ci.example/1" },
    ]);
  });

  it("reports whether auto-merge is on", async () => {
    const view = JSON.stringify({
      ...JSON.parse(PR_JSON),
      autoMergeRequest: { mergeMethod: "SQUASH", enabledBy: { login: "ana" }, enabledAt: "2026-01-01T00:00:00Z" },
    });
    const { runner } = fakeRunner(({ command, args }) => (command === "gh" && args[0] === "pr" ? ok(view) : undefined));
    expect((await new PullRequestService(runner).status(INPUT)).pullRequest?.autoMerge).toEqual({
      method: "squash",
      enabledBy: "ana",
    });
    const off = JSON.stringify({ ...JSON.parse(PR_JSON), autoMergeRequest: null });
    const plain = fakeRunner(({ command, args }) => (command === "gh" && args[0] === "pr" ? ok(off) : undefined));
    expect((await new PullRequestService(plain.runner).status(INPUT)).pullRequest).not.toHaveProperty("autoMerge");
  });

  it("asks GitHub CLI whether it is signed in only once in a while", async () => {
    const { runner, calls } = fakeRunner();
    const service = new PullRequestService(runner);
    await service.status(INPUT);
    await service.status(INPUT);
    expect(calls.filter((call) => call.args.join(" ") === "auth status")).toHaveLength(1);
  });

  it("uses the requested base and falls back to the local branch when origin lacks it", async () => {
    const { runner } = fakeRunner(({ args }) =>
      args.includes("refs/remotes/origin/release..HEAD") ? fail("fatal: bad revision", 128) : undefined,
    );
    const status = await new PullRequestService(runner).status(INPUT, "release");
    expect(status.defaults.base).toBe("release");
    expect(status.commitsAhead).toBe(2);
  });

  it("explains that gh is missing", async () => {
    const { runner } = fakeRunner(({ command }) => (command === "gh" ? missing() : undefined));
    const status = await new PullRequestService(runner).status(INPUT);
    expect(status.problem?.code).toBe("gh_missing");
    expect(status.problem?.message).toContain("https://cli.github.com");
    expect(status.defaults.title).toBe("Wire the dialog");
  });

  it("explains that gh is not signed in", async () => {
    const { runner } = fakeRunner(({ args }) =>
      args.join(" ") === "auth status" ? fail("You are not logged into any GitHub hosts.") : undefined,
    );
    expect((await new PullRequestService(runner).status(INPUT)).problem).toMatchObject({ code: "gh_unauthenticated" });
  });

  it("explains a missing origin without printing remote URLs", async () => {
    const { runner } = fakeRunner(({ args }) =>
      args.join(" ") === "remote -v" ? ok("backup\thttps://user:secret@example.com/app.git (fetch)\n") : undefined,
    );
    const status = await new PullRequestService(runner).status(INPUT);
    expect(status.problem?.code).toBe("no_origin");
    expect(JSON.stringify(status)).not.toContain("secret");
  });

  it("explains a detached worktree", async () => {
    const { runner } = fakeRunner(({ args }) => {
      if (args[0] === "status") return ok("## HEAD (no branch)\0");
      return args.join(" ") === "rev-parse --abbrev-ref HEAD" ? ok("HEAD\n") : undefined;
    });
    const status = await new PullRequestService(runner).status(INPUT);
    expect(status).toMatchObject({ branch: "HEAD", problem: { code: "detached" } });
  });

  it("counts uncommitted files", async () => {
    const { runner } = fakeRunner(({ args }) =>
      args[0] === "status" ? ok("## feature/pr\0 M src/app.ts\0?? notes.md\0") : undefined,
    );
    expect((await new PullRequestService(runner).status(INPUT)).uncommittedFiles).toBe(2);
  });
});

describe("PullRequestService.push", () => {
  it("pushes the branch to origin with upstream tracking", async () => {
    const { runner, calls } = fakeRunner();
    await expect(new PullRequestService(runner).push(INPUT)).resolves.toEqual({
      branch: "feature/pr",
      remote: "origin",
    });
    expect(calls.at(-1)).toEqual({
      command: "git",
      args: ["push", "-u", "origin", "feature/pr"],
      cwd: "/repo/feature",
    });
  });

  it("refuses to push with uncommitted changes", async () => {
    const { runner, calls } = fakeRunner(({ args }) => (args[0] === "status" ? ok(" M src/app.ts\n") : undefined));
    await expect(new PullRequestService(runner).push(INPUT)).rejects.toThrow(
      "1 file has uncommitted changes. Commit them first",
    );
    expect(calls.some((call) => call.args[0] === "push")).toBe(false);
  });

  it("explains a rejected push", async () => {
    const { runner } = fakeRunner(({ args }) =>
      args[0] === "push"
        ? fail(" ! [rejected]        feature/pr -> feature/pr (fetch first)\nerror: failed to push some refs")
        : undefined,
    );
    await expect(new PullRequestService(runner).push(INPUT)).rejects.toThrow("origin rejected the push of feature/pr");
  });

  it("does not leak credentials from a failed push", async () => {
    const { runner } = fakeRunner(({ args }) =>
      args[0] === "push"
        ? fail(
            "fatal: unable to access 'https://x-access-token:ghs_abcdefghijklmnop@github.com/acme/app.git/': timeout",
          )
        : undefined,
    );
    const error = await new PullRequestService(runner).push(INPUT).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(PullRequestError);
    expect((error as Error).message).not.toContain("ghs_abcdefghijklmnop");
    expect((error as Error).message).toContain("Pushing feature/pr to origin failed.");
  });

  it("explains a missing origin", async () => {
    const { runner } = fakeRunner(({ args }) => (args[0] === "remote" ? fail("error: No such remote", 2) : undefined));
    await expect(new PullRequestService(runner).push(INPUT)).rejects.toThrow("no origin remote");
  });
});

describe("PullRequestService.create", () => {
  const request = { title: "Wire the dialog", body: "- Add the button", base: "main", draft: true };

  it("creates a draft pull request with arguments, not a shell line", async () => {
    let created = false;
    const { runner, calls } = fakeRunner(({ args }) => {
      if (args[0] === "pr" && args[1] === "create") created = true;
      if (args[0] === "pr" && args[1] === "view" && created) return ok(PR_JSON);
      return undefined;
    });
    const result = await new PullRequestService(runner).create(INPUT, request);
    expect(result.pullRequest.number).toBe(12);
    const create = calls.find((call) => call.args[1] === "create");
    expect(create?.args).toEqual([
      "pr",
      "create",
      "--head",
      "feature/pr",
      "--base",
      "main",
      "--title",
      "Wire the dialog",
      "--body",
      "- Add the button",
      "--draft",
    ]);
  });

  it("leaves out --draft for a ready pull request and reads the number from the link", async () => {
    const { runner, calls } = fakeRunner();
    const result = await new PullRequestService(runner).create(INPUT, { ...request, draft: false });
    expect(calls.find((call) => call.args[1] === "create")?.args).not.toContain("--draft");
    expect(result.pullRequest).toEqual({
      number: 12,
      url: "https://github.com/acme/app/pull/12",
      state: "OPEN",
      isDraft: false,
    });
  });

  it("returns the pull request that already exists for the branch", async () => {
    const { runner } = fakeRunner(({ args }) => {
      if (args[1] === "create")
        return fail(
          'a pull request for branch "feature/pr" into branch "main" already exists:\nhttps://github.com/acme/app/pull/12',
        );
      if (args[1] === "view") return ok(PR_JSON);
      return undefined;
    });
    await expect(new PullRequestService(runner).create(INPUT, request)).resolves.toMatchObject({
      pullRequest: { number: 12 },
    });
  });

  it("explains that gh is missing", async () => {
    const { runner } = fakeRunner(({ command }) => (command === "gh" ? missing() : undefined));
    await expect(new PullRequestService(runner).create(INPUT, request)).rejects.toThrow("is not installed");
  });

  it("rejects an unsafe base branch before running anything", async () => {
    const { runner, calls } = fakeRunner();
    await expect(new PullRequestService(runner).create(INPUT, { ...request, base: "--upload-pack=x" })).rejects.toThrow(
      "Unsafe Git ref",
    );
    expect(calls).toHaveLength(0);
  });
});

describe("PullRequestService.checkLog", () => {
  const url = "https://github.com/acme/app/actions/runs/5/job/9";
  const remotes = (args: readonly string[], ...urls: string[]) =>
    args.join(" ") === "remote -v"
      ? ok((urls.length ? urls : ["https://github.com/acme/app.git"]).map((at, i) => `r${i}\t${at} (fetch)`).join("\n"))
      : undefined;

  it("reads logs only from the project's own repository, its other remotes, and the one it was forked from", async () => {
    /** What gh says the checkout is, when the remotes alone do not name the check's repository. */
    const read = async (at: string, urls: string[], repo?: Record<string, unknown>) => {
      const { runner, calls } = fakeRunner(
        ({ args }) =>
          remotes(args, ...urls) ??
          (args[0] === "run" ? ok("log") : undefined) ??
          (args[0] === "repo" ? (repo ? ok(JSON.stringify(repo)) : fail("no repository")) : undefined),
      );
      const outcome = await new PullRequestService(runner).checkLog(INPUT, at).then(
        () => "read",
        (error: Error) => error.message,
      );
      const reads = calls.filter((call) => call.args[0] === "run").length;
      expect(reads, "gh reads a log only when it is allowed").toBe(outcome === "read" ? 1 : 0);
      return outcome;
    };
    const job = (repo: string) => `https://${repo}/actions/runs/5/job/9`;
    const own = ["https://user:token@github.com/Acme/App.git"];
    const repo = { url: "https://github.com/acme/app", parent: null };

    expect(await read(job("github.com/secret/payroll"), own, repo)).toContain("another repository");
    expect(await read(job("github.com/secret/payroll"), own)).toContain("another repository");
    // The same name on another host is another repository.
    expect(await read(job("ghe.example.com/acme/app"), own, repo)).toContain("another repository");

    expect(await read(job("github.com/acme/app"), own)).toBe("read");
    expect(await read(job("github.com/acme/app"), ["ssh://git@ssh.github.com:443/acme/app.git"])).toBe("read");
    expect(await read(job("github.com/up/app"), ["git@github.com:me/app.git", "git@github.com:up/app"])).toBe("read");
    // A fork with no upstream remote, a renamed repository, and an SSH alias only gh can place.
    const fork = {
      url: "https://github.com/me/app",
      parent: { name: "app", owner: { login: "up" } },
    };
    expect(await read(job("github.com/up/app"), ["git@github.com:me/app.git"], fork)).toBe("read");
    expect(await read(job("github.com/acme/app"), ["https://github.com/acme/old-name"], repo)).toBe("read");
    expect(await read(job("github.com/acme/app"), ["git@work-account:acme/app.git"], repo)).toBe("read");
  });

  it("reads the failed part of a GitHub Actions job log", async () => {
    const log = [
      "test\tUNKNOWN STEP\t\uFEFF2026-01-01T00:00:00.0000000Z Current runner version: '2.338.0'",
      "test\tUNKNOWN STEP\t2026-01-01T00:00:01.0000000Z ##[group]Run pnpm test",
      "test\tUNKNOWN STEP\t2026-01-01T00:00:01.1000000Z pnpm test",
      "test\tUNKNOWN STEP\t2026-01-01T00:00:01.2000000Z ##[endgroup]",
      "test\tUNKNOWN STEP\t2026-01-01T00:00:02.0000000Z \u001b[31mFAIL\u001b[0m src/app.test.ts > adds",
      "test\tUNKNOWN STEP\t2026-01-01T00:00:03.0000000Z ##[error]Process completed with exit code 1.",
      "test\tUNKNOWN STEP\t2026-01-01T00:00:04.0000000Z Post job cleanup.",
    ].join("\n");
    const { runner, calls } = fakeRunner(({ args }) => remotes(args) ?? (args[0] === "run" ? ok(log) : undefined));
    const result = await new PullRequestService(runner).checkLog(INPUT, url);
    expect(result).toEqual({
      excerpt: "Run pnpm test\npnpm test\nFAIL src/app.test.ts > adds\nerror: Process completed with exit code 1.",
      truncated: false,
    });
    expect(calls.at(-1)?.args).toEqual([
      "run",
      "view",
      // With its host: gh takes a bare acme/app from GH_HOST or the Enterprise server it is signed in to.
      "--repo",
      "github.com/acme/app",
      "--job",
      "9",
      "--log-failed",
    ]);
  });

  it("explains that only GitHub Actions logs can be read", async () => {
    const { runner, calls } = fakeRunner();
    await expect(new PullRequestService(runner).checkLog(INPUT, "https://ci.example/1")).rejects.toThrow(
      "only for GitHub Actions checks",
    );
    expect(calls).toHaveLength(0);
  });

  it("explains a check that is still running", async () => {
    const { runner } = fakeRunner(
      ({ args }) =>
        remotes(args) ??
        (args[0] === "run"
          ? fail("job 9 is still in progress; logs will be available when it is complete")
          : undefined),
    );
    await expect(new PullRequestService(runner).checkLog(INPUT, url)).rejects.toThrow("still running");
  });
});

describe("PullRequestService.comments", () => {
  const graphql = JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            nodes: [
              {
                id: "T1",
                isResolved: false,
                isOutdated: false,
                path: "src/app.ts",
                line: 14,
                startLine: 12,
                comments: {
                  nodes: [
                    {
                      author: { login: "ana" },
                      body: "Handle the empty list.",
                      url: "https://github.com/acme/app/pull/12#discussion_r1",
                      diffHunk: "@@ -10,3 +10,5 @@\n const a = 1;\n+const b = 2;",
                    },
                    { author: null, body: "  Agreed.  " },
                  ],
                },
              },
              {
                id: "T2",
                isResolved: true,
                path: "src/done.ts",
                line: 3,
                comments: { nodes: [{ author: { login: "ana" }, body: "Fixed already." }] },
              },
              {
                id: "T3",
                isResolved: false,
                isOutdated: true,
                path: "src/old.ts",
                line: null,
                originalLine: 7,
                comments: { nodes: [{ author: { login: "bo" }, body: "Rename this." }] },
              },
            ],
          },
          reviews: {
            nodes: [
              { id: "R1", author: { login: "ana" }, state: "CHANGES_REQUESTED", body: "Needs tests." },
              { id: "R2", author: { login: "bo" }, state: "APPROVED", body: "" },
              { id: "R3", author: { login: "bo" }, state: "DISMISSED", body: "Old." },
            ],
          },
        },
      },
    },
  });

  it("reads unresolved threads and written reviews through the GraphQL API", async () => {
    const { runner, calls } = fakeRunner(({ args }) => {
      if (args.join(" ") === "pr view feature/pr --json number,url") return ok(PR_JSON);
      if (args[0] === "api") return ok(graphql);
      return undefined;
    });
    const result = await new PullRequestService(runner).comments(INPUT);
    expect(result).toEqual({
      number: 12,
      url: "https://github.com/acme/app/pull/12",
      threads: [
        {
          id: "T1",
          path: "src/app.ts",
          line: 14,
          startLine: 12,
          outdated: false,
          diffHunk: "@@ -10,3 +10,5 @@\n const a = 1;\n+const b = 2;",
          comments: [
            {
              author: "ana",
              body: "Handle the empty list.",
              url: "https://github.com/acme/app/pull/12#discussion_r1",
            },
            { author: "ghost", body: "Agreed." },
          ],
        },
        {
          id: "T3",
          path: "src/old.ts",
          line: 7,
          outdated: true,
          comments: [{ author: "bo", body: "Rename this." }],
        },
      ],
      reviews: [{ id: "R1", author: "ana", state: "CHANGES_REQUESTED", body: "Needs tests." }],
    });
    const api = calls.find((call) => call.args[0] === "api");
    expect(api?.args.slice(0, 5)).toEqual(["api", "graphql", "--hostname", "github.com", "-f"]);
    expect(api?.args.slice(6)).toEqual(["-f", "owner=acme", "-f", "name=app", "-F", "number=12"]);
  });

  it("passes the host of a GitHub Enterprise pull request", async () => {
    const { runner, calls } = fakeRunner(({ args }) => {
      if (args[0] === "pr") return ok(JSON.stringify({ number: 4, url: "https://ghe.example.com/acme/app/pull/4" }));
      if (args[0] === "api") return ok(graphql);
      return undefined;
    });
    await new PullRequestService(runner).comments(INPUT);
    expect(calls.find((call) => call.args[0] === "api")?.args.slice(0, 4)).toEqual([
      "api",
      "graphql",
      "--hostname",
      "ghe.example.com",
    ]);
  });

  it("explains a branch without a pull request", async () => {
    const { runner } = fakeRunner();
    await expect(new PullRequestService(runner).comments(INPUT)).rejects.toThrow("no pull request yet");
  });

  it("explains a failed API call", async () => {
    const { runner } = fakeRunner(({ args }) => {
      if (args[0] === "pr") return ok(PR_JSON);
      if (args[0] === "api") return fail("HTTP 502: Bad Gateway");
      return undefined;
    });
    await expect(new PullRequestService(runner).comments(INPUT)).rejects.toThrow(PullRequestError);
  });
});

describe("PullRequestService.merge", () => {
  const OPEN = JSON.stringify({ ...JSON.parse(PR_JSON), isDraft: false });
  const MERGED = JSON.stringify({ ...JSON.parse(PR_JSON), isDraft: false, state: "MERGED" });

  function mergeRunner(overrides: Handler = () => undefined) {
    let merged = false;
    return fakeRunner((call) => {
      const override = overrides(call);
      if (override) return override;
      const line = `${call.command} ${call.args.join(" ")}`;
      if (line.startsWith("gh pr view")) return ok(merged ? MERGED : OPEN);
      if (line.startsWith("gh pr merge")) {
        merged = true;
        return ok();
      }
      return undefined;
    });
  }

  it("squash merges the pull request and removes the branch from origin", async () => {
    const { runner, calls } = mergeRunner();
    const result = await new PullRequestService(runner).merge(INPUT, { method: "squash", deleteBranch: true });
    expect(result).toEqual({
      pullRequest: { number: 12, url: "https://github.com/acme/app/pull/12", state: "MERGED", isDraft: false },
      branchDeleted: true,
    });
    const lines = calls.map((call) => `${call.command} ${call.args.join(" ")}`);
    expect(lines).toContain("gh pr merge 12 --squash");
    expect(lines).toContain("git push origin --delete feature/pr");
    expect(lines.some((line) => line.includes("--delete-branch"))).toBe(false);
  });

  it("keeps the branch when asked and passes the chosen method", async () => {
    const { runner, calls } = mergeRunner();
    const result = await new PullRequestService(runner).merge(INPUT, { method: "rebase", deleteBranch: false });
    expect(result.branchDeleted).toBe(false);
    const lines = calls.map((call) => `${call.command} ${call.args.join(" ")}`);
    expect(lines).toContain("gh pr merge 12 --rebase");
    expect(lines.some((line) => line.startsWith("git push"))).toBe(false);
  });

  it("counts a branch origin already removed as deleted", async () => {
    const { runner } = mergeRunner(({ args }) =>
      args.includes("--delete") ? fail("error: unable to delete 'feature/pr': remote ref does not exist") : undefined,
    );
    const result = await new PullRequestService(runner).merge(INPUT, { method: "merge", deleteBranch: true });
    expect(result.branchDeleted).toBe(true);
  });

  it("refuses drafts and explains what blocked a merge", async () => {
    const draft = new PullRequestService(
      fakeRunner(({ args }) => (args[1] === "view" ? ok(PR_JSON) : undefined)).runner,
    );
    await expect(draft.merge(INPUT, { method: "squash", deleteBranch: false })).rejects.toThrow(/is a draft/u);

    const { runner } = mergeRunner(({ args }) =>
      args[1] === "merge"
        ? fail("X Pull request acme/app#12 is not mergeable: the base branch policy prohibits the merge.")
        : undefined,
    );
    await expect(
      new PullRequestService(runner).merge(INPUT, { method: "squash", deleteBranch: false }),
    ).rejects.toThrow(/has conflicts|blocked merging/u);
  });
});

describe("PullRequestService branches, fetch, and pull", () => {
  const REFS = [
    "refs/heads/feature/pr\0origin/feature/pr\0ahead 2, behind 1\0/repo/feature\0*\0",
    "refs/heads/main\0origin/main\0\0/repo/main\0 \0",
    "refs/heads/old\0origin/old\0gone\0\0 \0",
    "refs/remotes/origin/HEAD\0\0\0\0 \0refs/remotes/origin/main",
    "refs/remotes/origin/main",
    "refs/remotes/origin/release/1.0",
    "refs/remotes/origin/-bad",
  ].join("\n");

  function branchRunner(overrides: Handler = () => undefined) {
    return fakeRunner((call) => {
      const override = overrides(call);
      if (override) return override;
      if (call.args[0] === "for-each-ref") return ok(`${REFS}\n`);
      if (call.args[0] === "fetch") return ok();
      return undefined;
    });
  }

  it("lists local and origin branches with the current and default ones", async () => {
    const { runner } = branchRunner();
    await expect(new PullRequestService(runner).branches(INPUT)).resolves.toEqual({
      current: "feature/pr",
      defaultBranch: "main",
      local: ["feature/pr", "main", "old"],
      remote: ["main", "release/1.0"],
      details: {
        "feature/pr": { upstream: { name: "origin/feature/pr", ahead: 2, behind: 1 } },
        main: { upstream: { name: "origin/main", ahead: 0, behind: 0 }, worktreePath: "/repo/main" },
        old: { upstream: { name: "origin/old", ahead: 0, behind: 0, gone: true } },
      },
    });
  });

  it("reads branches from refs that carry no upstream fields", async () => {
    const { runner } = branchRunner(({ args }) =>
      args[0] === "for-each-ref" ? ok("refs/heads/main\nrefs/remotes/origin/main\n") : undefined,
    );
    await expect(new PullRequestService(runner).branches(INPUT)).resolves.toEqual({
      current: "feature/pr",
      local: ["main"],
      remote: ["main"],
    });
  });

  it("fetches with prune before listing", async () => {
    const { runner, calls } = branchRunner();
    const result = await new PullRequestService(runner).fetch(INPUT);
    expect(result.remote).toEqual(["main", "release/1.0"]);
    expect(calls.map((call) => call.args.join(" "))).toContain("fetch --prune origin");
  });

  it("reports refused credentials on fetch without echoing the remote", async () => {
    const { runner } = branchRunner(({ args }) =>
      args[0] === "fetch"
        ? fail("fatal: Authentication failed for 'https://user:secret@example.com/acme/app.git/'")
        : undefined,
    );
    const error = await new PullRequestService(runner).fetch(INPUT).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(PullRequestError);
    expect(String(error)).toMatch(/refused the credentials/u);
    expect(String(error)).not.toContain("secret");
  });

  it("fast-forwards the branch and counts the new commits", async () => {
    const { runner, calls } = fakeRunner(({ args }) => {
      if (args.join(" ") === "rev-parse --verify --quiet HEAD") return ok("abc123\n");
      if (args[0] === "pull") return ok("Fast-forward\n");
      if (args[0] === "rev-list") return ok("3\n");
      return undefined;
    });
    await expect(new PullRequestService(runner).pull(INPUT)).resolves.toEqual({ branch: "feature/pr", commits: 3 });
    expect(calls.map((call) => call.args.join(" "))).toContain("pull --ff-only origin feature/pr");
  });

  it("explains a diverged branch and a branch origin does not have", async () => {
    const diverged = fakeRunner(({ args }) =>
      args[0] === "pull" ? fail("fatal: Not possible to fast-forward, aborting.") : undefined,
    ).runner;
    await expect(new PullRequestService(diverged).pull(INPUT)).rejects.toThrow(/both have commits/u);
    const unpushed = fakeRunner(({ args }) =>
      args[0] === "pull" ? fail("fatal: couldn't find remote ref feature/pr") : undefined,
    ).runner;
    await expect(new PullRequestService(unpushed).pull(INPUT)).rejects.toThrow(/Push it first/u);
  });
});

describe("PullRequestService reviews and comments", () => {
  const OPEN = JSON.stringify({ ...JSON.parse(PR_JSON), isDraft: false });

  function reviewRunner(overrides: Handler = () => undefined) {
    return fakeRunner((call) => {
      const override = overrides(call);
      if (override) return override;
      const line = `${call.command} ${call.args.join(" ")}`;
      if (line.startsWith("gh pr view")) return ok(OPEN);
      if (line.startsWith("gh pr review") || line.startsWith("gh pr comment") || line.startsWith("gh pr merge")) {
        return ok();
      }
      return undefined;
    });
  }

  it("approves with an optional body and passes the body as one argument", async () => {
    const { runner, calls } = reviewRunner();
    const service = new PullRequestService(runner);
    const result = await service.review(INPUT, { event: "APPROVE", body: "  " });
    expect(result.pullRequest.number).toBe(12);
    expect(calls.find((call) => call.args[1] === "review")?.args).toEqual(["pr", "review", "12", "--approve"]);

    await service.review(INPUT, { event: "REQUEST_CHANGES", body: "Handle the empty list; $(rm -rf /)" });
    expect(calls.filter((call) => call.args[1] === "review").at(-1)?.args).toEqual([
      "pr",
      "review",
      "12",
      "--request-changes",
      "--body",
      "Handle the empty list; $(rm -rf /)",
    ]);
    await service.review(INPUT, { event: "COMMENT", body: "Looks close." });
    expect(
      calls
        .filter((call) => call.args[1] === "review")
        .at(-1)
        ?.args.slice(3),
    ).toEqual(["--comment", "--body", "Looks close."]);
  });

  it("asks for a body before requesting changes or commenting", async () => {
    const { runner, calls } = reviewRunner();
    const service = new PullRequestService(runner);
    await expect(service.review(INPUT, { event: "REQUEST_CHANGES", body: " " })).rejects.toThrow(/what should change/u);
    await expect(service.review(INPUT, { event: "COMMENT", body: "" })).rejects.toThrow(/Write the comment/u);
    expect(calls).toHaveLength(0);
  });

  it("explains that GitHub refuses reviews of your own pull request", async () => {
    const own = (message: string) =>
      reviewRunner(({ args }) =>
        args[1] === "review" ? fail(`failed to create review: GraphQL: ${message}`) : undefined,
      ).runner;
    await expect(
      new PullRequestService(own("Review Can not approve your own pull request (addPullRequestReview)")).review(INPUT, {
        event: "APPROVE",
        body: "",
      }),
    ).rejects.toThrow("GitHub does not let you approve your own pull request.");
    await expect(
      new PullRequestService(own("Review Can not request changes on your own pull request")).review(INPUT, {
        event: "REQUEST_CHANGES",
        body: "Fix it",
      }),
    ).rejects.toThrow("GitHub does not let you request changes on your own pull request.");
    const other = reviewRunner(({ args }) =>
      args[1] === "review" ? fail("HTTP 502 token: ghp_abcdefghijk") : undefined,
    );
    const error = (await new PullRequestService(other.runner)
      .review(INPUT, { event: "APPROVE", body: "" })
      .catch((cause: unknown) => cause)) as Error;
    expect(error.message).toContain("GitHub CLI could not approve #12.");
    expect(error.message).not.toContain("ghp_abcdefghijk");
  });

  it("refuses to review a merged pull request", async () => {
    const merged = JSON.stringify({ ...JSON.parse(OPEN), state: "MERGED" });
    const { runner, calls } = reviewRunner(({ args }) => (args[1] === "view" ? ok(merged) : undefined));
    await expect(new PullRequestService(runner).review(INPUT, { event: "APPROVE", body: "" })).rejects.toThrow(
      "already merged",
    );
    expect(calls.some((call) => call.args[1] === "review")).toBe(false);
  });

  it("comments on the pull request conversation", async () => {
    const { runner, calls } = reviewRunner();
    await new PullRequestService(runner).comment(INPUT, " Thanks, merging after CI. ");
    expect(calls.find((call) => call.args[1] === "comment")?.args).toEqual([
      "pr",
      "comment",
      "12",
      "--body",
      "Thanks, merging after CI.",
    ]);
    await expect(new PullRequestService(runner).comment(INPUT, "   ")).rejects.toThrow("Write the comment first.");
  });

  it("replies to a thread through a GraphQL mutation with the body as a variable", async () => {
    const answer = JSON.stringify({
      data: {
        addPullRequestReviewThreadReply: {
          comment: {
            id: "PRRC_2",
            author: { login: "me" },
            body: "Done in the next commit.",
            url: "https://github.com/acme/app/pull/12#discussion_r2",
            createdAt: "2026-01-02T00:00:00Z",
          },
        },
      },
    });
    const { runner, calls } = reviewRunner(({ args }) => (args[0] === "api" ? ok(answer) : undefined));
    const result = await new PullRequestService(runner).reply(INPUT, {
      threadId: "PRRT_kwDOAbc",
      body: "Done in the next commit.",
    });
    expect(result).toEqual({
      threadId: "PRRT_kwDOAbc",
      comment: {
        id: "PRRC_2",
        author: "me",
        body: "Done in the next commit.",
        url: "https://github.com/acme/app/pull/12#discussion_r2",
        createdAt: "2026-01-02T00:00:00Z",
      },
    });
    const api = calls.find((call) => call.args[0] === "api");
    expect(api?.args.slice(0, 5)).toEqual(["api", "graphql", "--hostname", "github.com", "-f"]);
    expect(api?.args[5]).toContain("addPullRequestReviewThreadReply");
    expect(api?.args.slice(6)).toEqual(["-f", "threadId=PRRT_kwDOAbc", "-f", "body=Done in the next commit."]);
  });

  it("rejects thread ids GitHub would not issue before running anything", async () => {
    const { runner, calls } = reviewRunner();
    await expect(
      new PullRequestService(runner).resolve(INPUT, { threadId: "T1 } mutation {", resolved: true }),
    ).rejects.toThrow("not one GitHub uses");
    expect(calls).toHaveLength(0);
  });

  it("resolves and reopens threads", async () => {
    const { runner, calls } = reviewRunner(({ args }) => {
      if (args[0] !== "api") return undefined;
      const resolving = (args[5] ?? "").includes(" resolveReviewThread");
      const name = resolving ? "resolveReviewThread" : "unresolveReviewThread";
      return ok(JSON.stringify({ data: { [name]: { thread: { id: "PRRT_1", isResolved: resolving } } } }));
    });
    const service = new PullRequestService(runner);
    await expect(service.resolve(INPUT, { threadId: "PRRT_1", resolved: true })).resolves.toEqual({
      threadId: "PRRT_1",
      resolved: true,
    });
    await expect(service.resolve(INPUT, { threadId: "PRRT_1", resolved: false })).resolves.toEqual({
      threadId: "PRRT_1",
      resolved: false,
    });
    const api = calls.filter((call) => call.args[0] === "api");
    expect(api[0]?.args[5]).toContain("resolveReviewThread(input: { threadId: $threadId })");
    expect(api[1]?.args[5]).toContain("unresolveReviewThread");
    expect(api[1]?.args.slice(6)).toEqual(["-f", "threadId=PRRT_1"]);
  });

  it("explains a missing thread and a thread the account may not change", async () => {
    const missingThread = reviewRunner(({ args }) =>
      args[0] === "api" ? fail("GraphQL: Could not resolve to a node with the global id of 'PRRT_x'") : undefined,
    ).runner;
    await expect(
      new PullRequestService(missingThread).resolve(INPUT, { threadId: "PRRT_x", resolved: true }),
    ).rejects.toThrow("could not find this review thread");
    const forbidden = reviewRunner(({ args }) =>
      args[0] === "api" ? fail("GraphQL: Resource not accessible by integration") : undefined,
    ).runner;
    await expect(new PullRequestService(forbidden).reply(INPUT, { threadId: "PRRT_x", body: "ok" })).rejects.toThrow(
      "not allowed to change this thread",
    );
  });

  it("turns auto-merge on with the method and off again", async () => {
    let auto: unknown = null;
    const { runner, calls } = reviewRunner(({ args }) => {
      if (args[1] === "view") return ok(JSON.stringify({ ...JSON.parse(OPEN), autoMergeRequest: auto }));
      if (args[1] === "merge") {
        auto = args.includes("--disable-auto") ? null : { mergeMethod: "REBASE" };
        return ok();
      }
      return undefined;
    });
    const service = new PullRequestService(runner);
    const on = await service.autoMerge(INPUT, { enabled: true, method: "rebase" });
    expect(on.pullRequest.autoMerge).toEqual({ method: "rebase" });
    const off = await service.autoMerge(INPUT, { enabled: false });
    expect(off.pullRequest).not.toHaveProperty("autoMerge");
    const merges = calls.filter((call) => call.args[1] === "merge").map((call) => call.args.join(" "));
    expect(merges).toEqual(["pr merge 12 --auto --rebase", "pr merge 12 --disable-auto"]);
    await expect(service.autoMerge(INPUT, { enabled: true })).rejects.toThrow("Choose a merge method");
  });

  it("explains a repository without auto-merge and a pull request that can merge now", async () => {
    const notAllowed = reviewRunner(({ args }) =>
      args[1] === "merge"
        ? fail("GraphQL: Auto merge is not allowed for this repository (enablePullRequestAutoMerge)")
        : undefined,
    ).runner;
    await expect(
      new PullRequestService(notAllowed).autoMerge(INPUT, { enabled: true, method: "squash" }),
    ).rejects.toThrow("Auto-merge is turned off for this repository.");
    const clean = reviewRunner(({ args }) =>
      args[1] === "merge" ? fail("GraphQL: Pull request Pull request is in clean status") : undefined,
    ).runner;
    await expect(new PullRequestService(clean).autoMerge(INPUT, { enabled: true, method: "squash" })).rejects.toThrow(
      "can be merged now",
    );
  });
});

describe("review comment helpers", () => {
  it("reads only https pull request links with safe names", () => {
    expect(parsePullRequestLink(PR_JSON)).toEqual({
      host: "github.com",
      owner: "acme",
      repo: "app",
      number: 12,
      url: "https://github.com/acme/app/pull/12",
    });
    expect(parsePullRequestLink(JSON.stringify({ number: 1, url: "http://github.com/a/b/pull/1" }))).toBeUndefined();
    expect(parsePullRequestLink(JSON.stringify({ number: 1, url: "https://github.com/-a/b/pull/1" }))).toBeUndefined();
    expect(parsePullRequestLink("not json")).toBeUndefined();
  });

  it("keeps comment ids and what the viewer may do with a thread", () => {
    const parsed = parseReviewComments(
      JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [
                  {
                    id: "PRRT_1",
                    isResolved: false,
                    path: "a.ts",
                    line: 2,
                    viewerCanReply: true,
                    viewerCanResolve: false,
                    viewerCanUnresolve: "yes",
                    comments: { nodes: [{ id: "PRRC_1", author: { login: "ana" }, body: "Why?" }] },
                  },
                ],
              },
              reviews: { nodes: [] },
            },
          },
        },
      }),
    );
    expect(parsed?.threads).toEqual([
      {
        id: "PRRT_1",
        path: "a.ts",
        line: 2,
        outdated: false,
        comments: [{ id: "PRRC_1", author: "ana", body: "Why?" }],
        viewerCanReply: true,
        viewerCanResolve: false,
      },
    ]);
  });

  it("rejects an answer without a pull request", () => {
    expect(parseReviewComments(JSON.stringify({ data: { repository: null } }))).toBeUndefined();
    expect(parseReviewComments("{")).toBeUndefined();
  });

  it("keeps the end of a long hunk", () => {
    const hunk = ["@@ -1,20 +1,20 @@", ...Array.from({ length: 20 }, (_, index) => ` line ${index}`)].join("\n");
    const tail = hunkTail(hunk).split("\n");
    expect(tail).toHaveLength(12);
    expect(tail[0]).toBe(" line 8");
    expect(tail.at(-1)).toBe(" line 19");
    expect(hunkTail("@@ -1 +1 @@\n+one\n")).toBe("@@ -1 +1 @@\n+one");
  });
});
describe("helpers", () => {
  it("keeps the latest run of a check reported twice and lists failures first", () => {
    const checks = summarizeChecks([
      { name: "build", workflowName: "CI", conclusion: "SUCCESS", startedAt: "2026-01-01T00:00:00Z" },
      { name: "build", workflowName: "CI", conclusion: "FAILURE", startedAt: "2026-01-01T00:05:00Z" },
      { name: "lint", workflowName: "CI", conclusion: "SKIPPED" },
      { name: "e2e", workflowName: "CI", status: "IN_PROGRESS", conclusion: "" },
      { context: "", state: "SUCCESS" },
      { name: "docs", conclusion: "SUCCESS", detailsUrl: "javascript:alert(1)" },
    ]);
    expect(checks).toEqual([
      { name: "build", workflow: "CI", state: "failed" },
      { name: "e2e", workflow: "CI", state: "pending" },
      { name: "docs", state: "passed" },
      { name: "lint", workflow: "CI", state: "skipped" },
    ]);
    expect(summarizeChecks(undefined)).toBeUndefined();
  });

  it("reads only GitHub Actions job links", () => {
    expect(actionsJob("https://github.com/acme/app/actions/runs/5/job/9")).toEqual({
      repo: "github.com/acme/app",
      jobId: "9",
    });
    expect(actionsJob("https://ghe.example.com/acme/app/actions/runs/5/job/9")).toEqual({
      repo: "ghe.example.com/acme/app",
      jobId: "9",
    });
    expect(actionsJob("https://github.com/-x/app/actions/runs/5/job/9")).toBeUndefined();
    expect(actionsJob("https://user:pw@github.com/acme/app/actions/runs/5/job/9")).toBeUndefined();
    expect(actionsJob("http://github.com/acme/app/actions/runs/5/job/9")).toBeUndefined();
    expect(actionsJob("https://github.com/acme/app/pull/3")).toBeUndefined();
  });

  it("keeps the end of a long failed step and the end of a job without an error marker", () => {
    const long = ["##[group]Run make", ...Array.from({ length: 200 }, (_, index) => `line ${index}`), "##[error]boom"];
    const result = failedLogExcerpt(long.join("\n"));
    expect(result.truncated).toBe(true);
    expect(result.excerpt.split("\n")).toHaveLength(150);
    expect(result.excerpt.endsWith("line 199\nerror: boom")).toBe(true);
    expect(failedLogExcerpt("one\ntwo\nPost job cleanup.\nthree")).toEqual({ excerpt: "one\ntwo", truncated: false });
  });

  it("formats commit subjects as a list and caps it", () => {
    expect(formatBody(["One", "Two"])).toBe("- One\n- Two");
    const many = Array.from({ length: 52 }, (_, index) => `Commit ${index}`);
    expect(formatBody(many).split("\n").at(-1)).toBe("- and 2 more commits");
  });

  it("redacts tokens and URL credentials", () => {
    const redacted = redactSecrets(
      "https://me:hunter2@github.com/x token: ghp_0123456789abcdef github_pat_11ABCDEFG0123456789 Authorization: Bearer abc",
    );
    expect(redacted).not.toMatch(/hunter2|ghp_0123|github_pat_11|abc/u);
    expect(redactSecrets("Bearer xyz and password=pw")).toBe("Bearer [redacted] and password=[redacted]");
  });
});

describe("PullRequestService on other forges", () => {
  const remote = (url: string) => (call: Call) =>
    call.command === "git" && call.args.join(" ") === "remote -v"
      ? ok(`origin\t${url} (fetch)\norigin\t${url} (push)\n`)
      : undefined;
  const noHosts = { github: async () => [], gitlab: async () => [], gitea: async () => [] };
  const MR = {
    number: 7,
    url: "https://gitlab.com/acme/app/-/merge_requests/7",
    state: "OPEN" as const,
    isDraft: false,
  };

  function fakeDriver(over: Partial<ForgeDriver> = {}) {
    const seen: string[] = [];
    const driver: ForgeDriver = {
      info: new GitLabDriver(async () => ok()).info,
      problem: async () => undefined,
      view: async () => MR,
      list: async () => [MR],
      create: async (_cwd, request) => {
        seen.push(`create ${request.branch}->${request.base} ${request.title}`);
        return MR;
      },
      merge: async (_cwd, number, method) => {
        seen.push(`merge ${number} ${method}`);
      },
      comment: async (_cwd, number, body) => {
        seen.push(`comment ${number} ${body}`);
      },
      ...over,
    };
    return { driver, seen };
  }

  it("reads a GitLab merge request through the GitLab driver and never runs gh", async () => {
    const { runner, calls } = fakeRunner(remote("git@gitlab.com:acme/app.git"));
    const { driver } = fakeDriver();
    const status = await new PullRequestService(runner, { knownHosts: noHosts, drivers: { gitlab: driver } }).status(
      INPUT,
    );
    expect(status.forge).toMatchObject({
      kind: "gitlab",
      label: "GitLab",
      requestNoun: "merge request",
      host: "gitlab.com",
    });
    expect(status.pullRequest).toEqual(MR);
    expect(calls.some((call) => call.command === "gh")).toBe(false);
  });

  it("creates, merges and comments through the driver", async () => {
    const { runner, calls } = fakeRunner(remote("https://gitlab.com/acme/app.git"));
    const { driver, seen } = fakeDriver();
    const service = new PullRequestService(runner, { knownHosts: noHosts, drivers: { gitlab: driver } });
    await service.create(INPUT, { title: "Add login", body: "", base: "main", draft: false });
    const merged = await service.merge(INPUT, { method: "squash", deleteBranch: true });
    await service.comment(INPUT, "Thanks");
    expect(seen).toEqual(["create feature/pr->main Add login", "merge 7 squash", "comment 7 Thanks"]);
    expect(merged.branchDeleted).toBe(true);
    expect(calls.some((call) => call.args.join(" ") === "push origin --delete feature/pr")).toBe(true);
  });

  it("shows the driver's problem, such as a missing glab, instead of a GitHub error", async () => {
    const { runner } = fakeRunner(remote("https://gitlab.com/acme/app.git"));
    const { driver } = fakeDriver({
      problem: async () => ({ code: "cli_missing", message: "GitLab needs glab, which is not installed." }),
    });
    const status = await new PullRequestService(runner, { knownHosts: noHosts, drivers: { gitlab: driver } }).status(
      INPUT,
    );
    expect(status.problem).toEqual({ code: "cli_missing", message: "GitLab needs glab, which is not installed." });
    expect(status.forge?.kind).toBe("gitlab");
  });

  it("says plainly when no forge CLI knows the host", async () => {
    const { runner, calls } = fakeRunner(remote("https://git.company.internal/acme/app.git"));
    const status = await new PullRequestService(runner, { knownHosts: noHosts }).status(INPUT);
    expect(status.problem?.code).toBe("unknown_forge");
    expect(status.problem?.message).toContain("git.company.internal");
    expect(status.forge).toBeUndefined();
    expect(calls.some((call) => call.command === "gh")).toBe(false);
  });

  it("keeps GitHub-only actions to GitHub", async () => {
    const { runner } = fakeRunner(remote("https://codeberg.org/acme/app.git"));
    const service = new PullRequestService(runner, { knownHosts: noHosts, drivers: { gitea: fakeDriver().driver } });
    await expect(service.review(INPUT, { event: "APPROVE", body: "" })).rejects.toThrow(/can't send reviews/u);
  });

  it("uses the first remote when there is no origin", async () => {
    const { runner } = fakeRunner((call) =>
      call.command === "git" && call.args.join(" ") === "remote -v"
        ? ok("upstream\thttps://gitlab.com/acme/app.git (fetch)\nupstream\thttps://gitlab.com/acme/app.git (push)\n")
        : undefined,
    );
    const { driver } = fakeDriver();
    const service = new PullRequestService(runner, { knownHosts: noHosts, drivers: { gitlab: driver } });
    expect((await service.list(INPUT, "open")).forge?.kind).toBe("gitlab");
  });
});

describe("PullRequestService with a remote gh cannot place", () => {
  it("reports an unknown forge instead of gh's error", async () => {
    const { runner } = fakeRunner(({ command, args }) =>
      command === "gh" && args[0] === "pr"
        ? fail("none of the git remotes configured for this repository point to a known GitHub host.")
        : undefined,
    );
    const status = await new PullRequestService(runner).status(INPUT);
    expect(status.problem?.code).toBe("unknown_forge");
    expect(status.forge).toBeUndefined();
  });
});
