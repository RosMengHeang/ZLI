import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { linksQuery } from "./linkedPullRequests.js";
import { type ProcessResult, type ProcessRunner, PullRequestError, PullRequestService } from "./PullRequestService.js";

type Json = Record<string, unknown>;
type Call = { command: string; args: readonly string[]; cwd: string };
type Fake = {
  remotes?: string;
  /** What GitHub holds, by "owner/name#number". */
  pulls?: Record<string, Json>;
  /** Errors GitHub reports for a pull request instead of answering, by the same key. */
  errors?: Record<string, { type: string; path?: "repository" | "pullRequest" | "checks" }>;
  batch?(answer: ProcessResult): ProcessResult | Error | Promise<ProcessResult>;
  call?(call: Call): ProcessResult | Error | undefined;
};

const ok = (stdout = ""): ProcessResult => ({ code: 0, stdout, stderr: "" });
const fail = (stderr: string, stdout = ""): ProcessResult => ({ code: 1, stdout, stderr });
const link = (number: number, repo = "acme/app") => `https://github.com/${repo}/pull/${number}`;
const at = (worktreePath: string) => ({ worktreePath, fallbackBase: "main" });
const missingProgram = () => Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });

const RUN = {
  __typename: "CheckRun",
  name: "test",
  status: "COMPLETED",
  conclusion: "FAILURE",
  startedAt: "2026-01-02T00:00:00Z",
  detailsUrl: "https://github.com/acme/app/actions/runs/1/job/2",
};
const STATUS = {
  __typename: "StatusContext",
  context: "deploy",
  state: "PENDING",
  targetUrl: "https://ci.example.com/",
};

/** A pull request as GitHub's API returns it. */
const pull = (number: number, more: Json = {}, repo = "acme/app"): Json => ({
  url: link(number, repo),
  state: "OPEN",
  isDraft: false,
  number,
  title: `Change ${number}`,
  body: "",
  author: { login: "ana", id: "U_1" },
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-02T00:00:00Z",
  closedAt: null,
  baseRefName: "main",
  headRefName: `change-${number}`,
  additions: 1,
  deletions: 2,
  changedFiles: 3,
  reviewDecision: null,
  autoMergeRequest: null,
  statusCheckRollup: {
    nodes: [
      {
        commit: {
          statusCheckRollup: {
            contexts: {
              nodes: [
                { ...RUN, checkSuite: { workflowRun: { workflow: { name: "CI" } } } },
                { ...STATUS, createdAt: "2026-01-02T00:00:00Z" },
              ],
              pageInfo: { hasNextPage: false },
            },
          },
        },
      },
    ],
  },
  ...more,
});

const actor = (value: unknown) => {
  const { login, id } = (value ?? {}) as { login?: string; id?: string };
  return id ? { id, is_bot: false, login, name: "" } : { is_bot: true, login: `app/${login ?? ""}` };
};

/** The same pull request as `gh pr view --json` prints it. */
function printed(raw: Json): string {
  const auto = raw.autoMergeRequest as Json | null;
  return JSON.stringify({
    ...raw,
    author: actor(raw.author),
    autoMergeRequest: auto && { ...auto, enabledBy: actor(auto.enabledBy) },
    reviewDecision: raw.reviewDecision ?? "",
    statusCheckRollup: [
      { ...RUN, workflowName: "CI" },
      { ...STATUS, startedAt: "2026-01-02T00:00:00Z" },
    ],
  });
}

function fakeGitHub(fake: Fake, together = true): { runner: ProcessRunner; calls: Call[] } {
  const calls: Call[] = [];
  const runner: ProcessRunner = async (command, args, options) => {
    const call = { command, args, cwd: options.cwd };
    calls.push(call);
    const override = fake.call?.(call);
    if (override instanceof Error) throw override;
    if (override) return override;
    // Git takes a moment, during which the other chats ask too.
    if (command === "git") await new Promise((done) => setTimeout(done, 20));
    if (command === "git") return ok(`origin\t${fake.remotes ?? "https://github.com/acme/app.git"} (fetch)\n`);
    if (args[0] === "repo") return ok(JSON.stringify({ url: "https://github.com/acme/app" }));
    if (args[0] === "pr") {
      const [, repo, number] = /github\.com\/(.+)\/pull\/(\d+)$/u.exec(args[2] ?? "") ?? [];
      const raw = fake.pulls?.[`${repo}#${number}`];
      if (!raw || fake.errors?.[`${repo}#${number}`]) return fail("GraphQL: Could not resolve");
      return ok(printed(raw));
    }
    if (!together) return fail("unknown command");
    const data: Json = {};
    const errors: Json[] = [];
    const asked = /(l\d+): repository\(owner: "([^"]+)", name: "([^"]+)"\) \{ pullRequest\(number: (\d+)\)/gu;
    for (const [, alias = "", owner, name, number] of (options.input ?? "").matchAll(asked)) {
      const key = `${owner}/${name}#${number}`;
      const error = fake.errors?.[key] ?? (fake.pulls?.[key] ? undefined : { type: "NOT_FOUND" });
      const deep = error?.path === "checks";
      data[alias] = error?.path === "repository" ? null : { pullRequest: error && !deep ? null : fake.pulls?.[key] };
      if (!error) continue;
      const path = [
        alias,
        ...(error.path === "repository" ? [] : ["pullRequest"]),
        ...(deep ? ["statusCheckRollup"] : []),
      ];
      errors.push({ type: error.type, path, message: "Could not resolve" });
    }
    const stdout = JSON.stringify({ data, ...(errors.length ? { errors } : {}) });
    const answer = errors.length ? fail("gh: Could not resolve", stdout) : ok(stdout);
    const changed = (await fake.batch?.(answer)) ?? answer;
    if (changed instanceof Error) throw changed;
    return changed;
  };
  return { runner, calls };
}

const gh = (calls: readonly Call[]) => calls.filter((call) => call.command === "gh").map((call) => call.args[0]);

/** Every row's answer when they ask at the same time, and the same rows when each link goes to gh alone. */
async function both(fake: Fake, rows: readonly (readonly string[])[], cwd = (index: number) => `/none/${index}`) {
  const shared = fakeGitHub(fake);
  const service = new PullRequestService(shared.runner);
  const answers = await Promise.all(rows.map((urls, index) => service.lookup(at(cwd(index)), urls)));
  const alone: unknown[] = [];
  for (const [index, urls] of rows.entries()) {
    alone.push(await new PullRequestService(fakeGitHub(fake, false).runner).lookup(at(cwd(index)), urls));
  }
  return { answers, alone, calls: shared.calls };
}

const pulls = (...numbers: number[]) => Object.fromEntries(numbers.map((n) => [`acme/app#${n}`, pull(n)]));

let folder: string | undefined;
afterEach(async () => {
  if (folder) await rm(folder, { recursive: true, force: true });
  folder = undefined;
});

/** A repository with linked worktrees, as Git lays them out. */
async function worktrees(count: number): Promise<string[]> {
  folder = await mkdtemp(join(tmpdir(), "zli-lookup-"));
  const paths: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const path = join(folder, `w${index}`);
    const gitDir = join(folder, "repo", ".git", "worktrees", `w${index}`);
    await mkdir(path);
    await mkdir(gitDir, { recursive: true });
    await writeFile(join(path, ".git"), `gitdir: ${gitDir}\n`);
    await writeFile(join(gitDir, "commondir"), "../..\n");
    paths.push(path);
  }
  return paths;
}

describe("PullRequestService.lookup for many chats", () => {
  it("reads the links of every chat in one query and gives each its own, in its order", async () => {
    const paths = await worktrees(3);
    const rows = [[link(1), link(2)], [link(3)], [link(2), link(9), link(1)]];
    const { answers, alone, calls } = await both({ pulls: pulls(1, 2, 3) }, rows, (index) => paths[index] ?? "");
    expect(answers).toEqual(alone);
    expect(answers.map((answer) => answer.pullRequests.map((entry) => entry.number))).toEqual([[1, 2], [3], [2, 1]]);
    expect(gh(calls)).toEqual(["api"]);
    expect(calls.filter((call) => call.command === "git")).toHaveLength(1);
  });

  it("reads what gh prints for every kind of pull request", async () => {
    const kinds: Json[] = [
      pull(1, { state: "MERGED", closedAt: "2026-01-03T00:00:00Z", reviewDecision: "APPROVED", body: "Why" }),
      pull(2, { author: null }),
      pull(3, { author: { login: "renovate" } }),
      pull(4, { autoMergeRequest: { mergeMethod: "SQUASH", enabledBy: { login: "bo", id: "U_2" } } }),
      pull(5, { state: "CLOSED", isDraft: true, headRefName: "main" }),
    ];
    const fake = { pulls: Object.fromEntries(kinds.map((entry) => [`acme/app#${entry.number}`, entry])) };
    const { answers, alone } = await both(fake, [[1, 2, 3, 4, 5].map((n) => link(n))]);
    expect(answers).toEqual(alone);
    expect(answers[0]?.pullRequests).toHaveLength(5);
    expect(answers[0]?.pullRequests[0]?.checks?.map((entry) => [entry.name, entry.workflow, entry.state])).toEqual([
      ["test", "CI", "failed"],
      ["deploy", undefined, "pending"],
    ]);
  });

  it("asks for a single link as before", async () => {
    const { answers, alone, calls } = await both({ pulls: pulls(1) }, [[link(1)]]);
    expect(answers).toEqual(alone);
    expect(gh(calls)).toEqual(["pr"]);
  });

  it("keeps a private repository and a missing pull request from hiding the others", async () => {
    const { answers, alone, calls } = await both(
      { pulls: pulls(1, 2), errors: { "acme/app#7": { type: "NOT_FOUND", path: "repository" } } },
      [
        [link(1), link(7)],
        [link(404), link(2)],
      ],
    );
    expect(answers).toEqual(alone);
    expect(answers.map((answer) => answer.pullRequests.length)).toEqual([1, 1]);
    expect(gh(calls)).toEqual(["api"]);
  });

  it("asks alone for a pull request GitHub answered only in part", async () => {
    const { answers, alone, calls } = await both(
      {
        pulls: pulls(1, 2, 3),
        errors: { "acme/app#2": { type: "FORBIDDEN", path: "checks" }, "acme/app#3": { type: "SOMETHING_ELSE" } },
      },
      [[link(1), link(2)], [link(3)]],
    );
    expect(answers).toEqual(alone);
    expect(gh(calls)).toEqual(["api", "pr", "pr"]);
  });

  it("asks alone for a pull request with more than a page of checks", async () => {
    const long = pull(1);
    const rollup = JSON.stringify(long.statusCheckRollup).replace('"hasNextPage":false', '"hasNextPage":true');
    const fake = { pulls: { ...pulls(2), "acme/app#1": { ...long, statusCheckRollup: JSON.parse(rollup) } } };
    const { answers, alone, calls } = await both(fake, [[link(1), link(2)]]);
    expect(answers).toEqual(alone);
    expect(gh(calls)).toEqual(["api", "pr"]);
  });

  it.each([
    ["cut off", (answer: ProcessResult) => ({ ...answer, stdout: answer.stdout.slice(0, -40) })],
    ["without data", () => fail("gh: HTTP 502", '{"message":"Bad gateway"}')],
    ["a failure nobody explained", () => fail("gh: ?", '{"data":{"l0":null}}')],
    ["a rejected query", () => fail("gh: no field", '{"data":{},"errors":[{"path":["fragment view","x"]}]}')],
    ["an error without a place", () => fail("gh: oops", '{"data":{"l0":null},"errors":[{"message":"oops"}]}')],
    ["timed out", () => new PullRequestError("gh api did not finish within 15 seconds.")],
  ])("asks for each link alone when the shared answer is %s", async (_name, batch) => {
    const { answers, alone, calls } = await both({ pulls: pulls(1, 2), batch }, [[link(1), link(404)], [link(2)]]);
    expect(answers).toEqual(alone);
    expect(answers.map((answer) => answer.pullRequests.length)).toEqual([1, 1]);
    expect(gh(calls)).toEqual(["api", "pr", "pr", "pr"]);
  });

  it.each([
    ["offline", fail("error connecting to api.github.com")],
    ["signed out", fail("To get started with GitHub CLI, please run:  gh auth login")],
    ["refused", fail("gh: Bad credentials (HTTP 401)", '{"message":"Bad credentials"}')],
    ["over the limit", fail("gh: API rate limit exceeded", '{"errors":[{"type":"RATE_LIMITED"}]}')],
  ])("does not start a gh for each link while %s", async (_name, answer) => {
    const call = ({ command }: Call) => (command === "gh" ? answer : undefined);
    const { answers, alone, calls } = await both({ call }, [[link(1), link(2)], [link(3)]]);
    expect(answers).toEqual(alone);
    expect(answers).toEqual([
      { pullRequests: [], elsewhere: [] },
      { pullRequests: [], elsewhere: [] },
    ]);
    expect(gh(calls)).toEqual(["api"]);
  });

  it("finds nothing when gh is not installed", async () => {
    const call = ({ command }: Call) => (command === "gh" ? missingProgram() : undefined);
    const { answers, alone } = await both({ call }, [[link(1), link(2)], [link(3)]]);
    expect(answers).toEqual(alone);
  });

  it("does not let one chat's deleted folder fail the others", async () => {
    const [gone = "", kept = ""] = await worktrees(2);
    await rm(gone, { recursive: true });
    const call = (entry: Call) => (entry.cwd === gone ? missingProgram() : undefined);
    const { answers, alone } = await both({ pulls: pulls(1, 2, 3), call }, [[link(1)], [link(2), link(3)]], (index) =>
      index === 0 ? gone : kept,
    );
    expect(answers).toEqual(alone);
    expect(answers.map((answer) => answer.pullRequests.length)).toEqual([0, 2]);
  });

  it("keeps each project's own idea of which repositories are its own", async () => {
    const call = ({ command, cwd }: Call) => {
      if (command !== "git") return undefined;
      return ok(`origin\thttps://github.com/${cwd === "/none/0" ? "acme/app" : "other/tool"}.git (fetch)\n`);
    };
    const all = [link(1), link(2, "other/tool")];
    const fake = { pulls: { ...pulls(1), "other/tool#2": pull(2, {}, "other/tool") }, call };
    const { answers, alone } = await both(fake, [all, all]);
    expect(answers).toEqual(alone);
    expect(answers[0]?.elsewhere).toEqual([link(2, "other/tool")]);
  });

  it("leaves other GitHub hosts and odd links to gh", async () => {
    const enterprise = "https://git.acme.dev/acme/app/pull/3";
    const { calls } = await both({ remotes: "https://git.acme.dev/acme/app.git" }, [[enterprise, `${enterprise}4`]]);
    expect(gh(calls)).toEqual(["pr", "pr"]);
  });

  it("asks for a lot of links in several queries, a few at a time", async () => {
    const numbers = Array.from({ length: 130 }, (_, index) => index + 1);
    let running = 0;
    let most = 0;
    const batch = async (answer: ProcessResult) => {
      most = Math.max(most, ++running);
      await new Promise((done) => setTimeout(done, 5));
      running -= 1;
      return answer;
    };
    const rows = Array.from({ length: 26 }, (_, index) => numbers.slice(index * 5, index * 5 + 5).map((n) => link(n)));
    const { runner, calls } = fakeGitHub({ pulls: pulls(...numbers), batch });
    const service = new PullRequestService(runner);
    const answers = await Promise.all(rows.map((urls, index) => service.lookup(at(`/none/${index}`), urls)));
    expect(answers.map((answer) => answer.pullRequests.map((entry) => entry.number))).toEqual(
      rows.map((_, index) => numbers.slice(index * 5, index * 5 + 5)),
    );
    expect(gh(calls)).toEqual(Array.from({ length: 7 }, () => "api"));
    expect(most).toBe(4);
  });

  it("does not wait for a chat that is slow to find out which links are its own", async () => {
    const { runner } = fakeGitHub({ pulls: pulls(1, 2) });
    const service = new PullRequestService((command, args, options) =>
      options.cwd === "/slow" ? new Promise(() => undefined) : runner(command, args, options),
    );
    void service.lookup(at("/slow"), [link(3)]);
    expect((await service.lookup(at("/none"), [link(1), link(2)])).pullRequests).toHaveLength(2);
  });

  it("reads again on the next round instead of keeping an answer", async () => {
    const fake: Fake = { pulls: pulls(1, 2) };
    const service = new PullRequestService(fakeGitHub(fake).runner);
    await service.lookup(at("/none"), [link(1), link(2)]);
    fake.pulls = { ...pulls(1), "acme/app#2": pull(2, { state: "MERGED" }) };
    const second = await service.lookup(at("/none"), [link(1), link(2)]);
    expect(second.pullRequests.map((entry) => entry.state)).toEqual(["OPEN", "MERGED"]);
  });

  it("gives up on a shared query sooner than on a single one", async () => {
    const timeouts = vi.fn();
    const { runner } = fakeGitHub({ pulls: pulls(1, 2) });
    const service = new PullRequestService((command, args, options) => {
      if (args[0] === "api") timeouts(options.timeoutMs);
      return runner(command, args, options);
    });
    await service.lookup(at("/none"), [link(1), link(2)]);
    expect(timeouts).toHaveBeenCalledWith(15_000);
  });
});

describe("linksQuery", () => {
  it("names the host, so gh does not look for one in the folder", () => {
    const { args, query } = linksQuery([link(1), link(2, "me/fork")]);
    expect(args).toEqual(["api", "graphql", "--hostname", "github.com", "-F", "query=@-"]);
    expect(query).toContain('l1: repository(owner: "me", name: "fork") { pullRequest(number: 2) { ...view } }');
  });
});
