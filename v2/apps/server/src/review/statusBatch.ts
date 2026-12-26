import { access, readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

import type { ProcessResult } from "./PullRequestService.js";

/**
 * What the worktrees of one repository have in common: its shared Git folder. A folder ZLI cannot place, or one
 * with Git settings of its own, is only the same as itself.
 */
export async function repositoryKey(cwd: string): Promise<string> {
  try {
    const dotGit = join(cwd, ".git");
    let gitDir = dotGit;
    let common = dotGit;
    if (!(await stat(dotGit)).isDirectory()) {
      const link = /^gitdir: (.+)/u.exec(await readFile(dotGit, "utf8"))?.[1]?.trim();
      if (!link) return cwd;
      gitDir = resolve(cwd, link);
      common = await readFile(join(gitDir, "commondir"), "utf8").then(
        (path) => resolve(gitDir, path.trim()),
        () => gitDir,
      );
    }
    const ownSettings = await access(join(gitDir, "config.worktree")).then(
      () => true,
      () => false,
    );
    return ownSettings ? cwd : common;
  } catch {
    return cwd;
  }
}

/** `git log` arguments that read the commits of many branches at once; the branches go to stdin. */
export const SUBJECTS_ARGS = [
  "log",
  "--decorate=full",
  "--decorate-refs=refs/heads",
  "--format=%H%x00%P%x00%D%x00%s",
  "--stdin",
];

/**
 * Splits that log into each branch's own subjects, oldest first. Undefined means the branch needs its own
 * `git log`: it has two lines of commits, whose order only Git knows, or the output was not as expected.
 */
export function readSubjects(stdout: string, branches: readonly string[]): (string[] | undefined)[] {
  const commits = new Map<string, { parents: string[]; subject: string }>();
  const heads = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/u)) {
    if (!line) continue;
    const [hash = "", parents, refs, subject] = line.split("\0");
    if (!/^[0-9a-f]{40,64}$/u.test(hash) || parents === undefined || refs === undefined || subject === undefined) {
      return branches.map(() => undefined);
    }
    commits.set(hash, { parents: parents.split(" "), subject });
    for (const ref of refs.split(", ")) {
      const name = ref.replace(/^HEAD -> /u, "");
      if (name.startsWith("refs/heads/")) heads.set(name.slice("refs/heads/".length), hash);
    }
  }
  if (commits.size > 0 && heads.size === 0) return branches.map(() => undefined);
  return branches.map((branch) => {
    const subjects: string[] = [];
    let hash = heads.get(branch);
    while (hash) {
      const commit = commits.get(hash);
      if (!commit) break;
      if (commit.subject.trim()) subjects.push(commit.subject);
      const next: string[] = commit.parents.filter((parent) => commits.has(parent));
      if (next.length > 1) return undefined;
      hash = next[0];
    }
    return subjects.reverse();
  });
}

/** `gh pr view` reads these as a pull request's number instead of a branch. */
export const NUMBER_SELECTOR = /^#?[+-]?\d+$/u;

/** gh fills in the repository it would use for `gh pr view` itself, and reads the query from stdin. */
export function branchesArgs(host: string): string[] {
  return ["api", "graphql", "--hostname", host, "-F", "owner={owner}", "-F", "name={repo}", "-F", "query=@-"];
}

const ACTOR = "{ login ... on User { id } }";

/** For every branch, the query `gh pr view <branch>` sends for one. */
export function branchesQuery(branches: readonly string[]): string {
  const lookups = branches.map(
    (branch, index) =>
      `b${index}: pullRequests(headRefName: ${JSON.stringify(branch)}, first: 30, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { ...view } }`,
  );
  return `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name }
    ${lookups.join("\n    ")}
  }
}
fragment view on PullRequest {
  url state isDraft number title body author ${ACTOR} createdAt updatedAt closedAt baseRefName headRefName
  isCrossRepository additions deletions changedFiles reviewDecision
  autoMergeRequest { mergeMethod enabledBy ${ACTOR} }
  statusCheckRollup: commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) {
    nodes {
      __typename
      ... on StatusContext { context state targetUrl createdAt }
      ... on CheckRun { name checkSuite { workflowRun { workflow { name } } } status conclusion startedAt detailsUrl }
    }
    pageInfo { hasNextPage }
  } } } } }
}`;
}

type Json = Record<string, unknown>;

/**
 * Turns the answer into what `gh pr view` would have printed for each branch. Undefined means the branch needs its
 * own `gh pr view`: GitHub could not answer for it, or it has more checks than one page.
 */
export function readBranches(stdout: string, branches: readonly string[]): (ProcessResult | undefined)[] {
  const none = branches.map(() => undefined);
  let answer: unknown;
  try {
    answer = JSON.parse(stdout);
  } catch {
    return none;
  }
  const repository = record(record(record(answer).data).repository);
  const failed = new Set<unknown>();
  for (const error of list(record(answer).errors)) {
    const alias = list(record(error).path)[1];
    if (alias === undefined) return none;
    failed.add(alias);
  }
  if (failed.has("defaultBranchRef")) return none;
  const defaultBranch = record(repository.defaultBranchRef).name;
  return branches.map((branch, index) => {
    const alias = `b${index}`;
    const found = record(repository[alias]).nodes;
    if (failed.has(alias) || !Array.isArray(found)) return undefined;
    // As gh does: an open one before newer closed ones, never one from a fork's branch of the same name, and for the
    // default branch only an open one.
    const own = found.map(record).filter((entry) => entry.headRefName === branch && entry.isCrossRepository === false);
    const pullRequest = own.find((entry) => entry.state === "OPEN") ?? (branch === defaultBranch ? undefined : own[0]);
    if (!pullRequest) {
      return { code: 1, stdout: "", stderr: `no pull requests found for branch ${JSON.stringify(branch)}` };
    }
    const { isCrossRepository: _, ...view } = pullRequest;
    const commit = list(record(pullRequest.statusCheckRollup).nodes)[0];
    const contexts = record(record(record(record(commit).commit).statusCheckRollup).contexts);
    if (record(contexts.pageInfo).hasNextPage === true) return undefined;
    const autoMerge = pullRequest.autoMergeRequest;
    const printed = {
      ...view,
      author: actor(pullRequest.author),
      autoMergeRequest: autoMerge ? { ...record(autoMerge), enabledBy: actor(record(autoMerge).enabledBy) } : null,
      statusCheckRollup: commit ? list(contexts.nodes).map((entry) => check(record(entry))) : null,
    };
    return { code: 0, stdout: JSON.stringify(printed), stderr: "" };
  });
}

/** gh prints every account that is not a user, a deleted one included, as an app. */
function actor(value: unknown): Json {
  const { id, login } = record(value);
  return id ? { login } : { login: `app/${typeof login === "string" ? login : ""}` };
}

function check(entry: Json): Json {
  if (entry.__typename !== "CheckRun") return { ...entry, startedAt: entry.createdAt };
  const { checkSuite, ...rest } = entry;
  return { ...rest, workflowName: record(record(record(checkSuite).workflowRun).workflow).name };
}

function record(value: unknown): Json {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
