import { LIST_OUTPUT_BYTES } from "../forges/ForgeDriver.js";
import type { ProcessResult, ProcessRunner } from "./PullRequestService.js";
import { repositoryKey } from "./repositoryKey.js";

const HOST = "github.com";
const LINK = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9_.-]*)\/([A-Za-z0-9][A-Za-z0-9_.-]*)\/pull\/(\d{1,9})$/u;
/** GitHub gives up on a query after ten seconds, so one asks for this many pull requests at most. */
const MAX_LINKS = 20;
const MAX_READS = 4;
/** Longer than GitHub works on a query. After that each link is asked for alone, with the full time to answer. */
const READ_TIMEOUT_MS = 15_000;
/** The longest links wait for chats still finding out which of theirs to read. */
const GATHER_MS = 50;
/** Failures of the connection or the account, which every link asked for alone would run into as well. */
const SHARED_FAILURE = /error connecting to|\bPost "https?:|rate limit|HTTP 401|gh auth login/iu;

/** What gh would print for a link, null when it would find none, undefined when only gh itself can tell. */
export type LinkedRead = Record<string, unknown> | null | undefined;

/** Runs `work`, or gives the answer another chat of the same repository is already waiting for. */
export type Share = (name: string, work: () => Promise<ProcessResult>) => Promise<ProcessResult>;

type Waiting = { cwd: string; answer: Promise<LinkedRead>; settle(answer: LinkedRead): void };

/**
 * Reads the pull requests chats link. Every chat in the sidebar asks for its own at the same moment, so the links
 * that wait together go to GitHub in one query instead of one gh each.
 */
export class LinkedPullRequests {
  private readonly waiting = new Map<string, Waiting>();
  private readonly running = new Map<string, Promise<ProcessResult>>();
  private reads = 0;
  private preparing = 0;
  private gathering: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly runner: ProcessRunner) {}

  /**
   * Says that a chat will call `read` soon, so links that are ready wait a moment for its own. Until then it runs what
   * is the same for the whole repository through the returned function.
   */
  async prepare(cwd: string): Promise<Share> {
    this.preparing += 1;
    const repository = await repositoryKey(cwd);
    return (name, work) => this.share(`${name} ${repository}`, work);
  }

  /** Called once for every `prepare`. */
  read(cwd: string, urls: readonly string[]): Promise<LinkedRead[]> {
    this.preparing -= 1;
    const answers = urls.map((url) => (LINK.test(url) ? this.join(cwd, url) : undefined));
    if (this.preparing === 0) setImmediate(() => this.start());
    else if (this.waiting.size > 0) this.gathering ??= setTimeout(() => this.start(), GATHER_MS);
    return Promise.all(answers);
  }

  /** Gives callers that ask while `work` runs the same answer. One it could not get is asked for again alone. */
  private async share(key: string, work: () => Promise<ProcessResult>): Promise<ProcessResult> {
    const running = this.running.get(key);
    if (running) {
      const answer = await running.catch(() => undefined);
      if (answer && (answer.code === 0 || SHARED_FAILURE.test(answer.stderr))) return answer;
      return work();
    }
    const own = work();
    this.running.set(key, own);
    try {
      return await own;
    } finally {
      this.running.delete(key);
    }
  }

  private join(cwd: string, url: string): Promise<LinkedRead> {
    let entry = this.waiting.get(url);
    if (!entry) {
      let settle: (answer: LinkedRead) => void = () => undefined;
      const answer = new Promise<LinkedRead>((done) => {
        settle = done;
      });
      entry = { cwd, answer, settle };
      this.waiting.set(url, entry);
    }
    return entry.answer;
  }

  private start(): void {
    clearTimeout(this.gathering);
    this.gathering = undefined;
    while (this.waiting.size > 0 && this.reads < MAX_READS) {
      const batch = [...this.waiting].slice(0, MAX_LINKS);
      for (const [url] of batch) this.waiting.delete(url);
      this.reads += 1;
      void this.ask(
        batch.map(([url]) => url),
        batch[0]?.[1].cwd ?? "",
      )
        .catch(() => [])
        .then((answers) => {
          batch.forEach(([, entry], index) => {
            entry.settle(answers[index]);
          });
          this.reads -= 1;
          this.start();
        });
    }
  }

  private async ask(urls: readonly string[], cwd: string): Promise<LinkedRead[]> {
    // One link costs the same either way, so it stays with `gh pr view`.
    if (urls.length < 2) return [];
    const { args, query } = linksQuery(urls);
    const answer = await this.runner("gh", args, {
      cwd,
      timeoutMs: READ_TIMEOUT_MS,
      maxOutputBytes: LIST_OUTPUT_BYTES,
      input: query,
    });
    return readLinks(answer, urls);
  }
}

const ACTOR = "{ login ... on User { id } }";
const VIEW = `fragment view on PullRequest {
  url state isDraft number title body author ${ACTOR} createdAt updatedAt closedAt baseRefName headRefName
  additions deletions changedFiles reviewDecision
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

/** The query `gh pr view <link>` sends, for every link at once. */
export function linksQuery(urls: readonly string[]): { args: string[]; query: string } {
  const views = urls.map((url, index) => {
    const [, owner, name, number] = LINK.exec(url) ?? [];
    return `  l${index}: repository(owner: "${owner}", name: "${name}") { pullRequest(number: ${number}) { ...view } }`;
  });
  return {
    args: ["api", "graphql", "--hostname", HOST, "-F", "query=@-"],
    query: `query {\n${views.join("\n")}\n}\n${VIEW}`,
  };
}

/** Splits the answer to `linksQuery` into what gh prints for each link. */
export function readLinks(result: ProcessResult, urls: readonly string[]): LinkedRead[] {
  let answer: unknown;
  try {
    answer = JSON.parse(result.stdout);
  } catch {
    // Cut off, or not an answer at all.
  }
  if (!record(answer).data) {
    const shared = result.code !== 0 && SHARED_FAILURE.test(result.stderr);
    return urls.map(() => (shared ? null : undefined));
  }
  const data = record(record(answer).data);
  const errors = list(record(answer).errors).map(record);
  // gh fails when GitHub reports an error, so a failure without one is not understood here.
  if (result.code !== 0 && errors.length === 0) return urls.map(() => undefined);
  const missing = new Set<unknown>();
  const unclear = new Set<unknown>();
  for (const { type, path } of errors) {
    const [link, ...field] = list(path);
    if (typeof link !== "string" || !/^l\d+$/u.test(link)) return urls.map(() => undefined);
    const gone = type === "NOT_FOUND" && (field.length === 0 || (field.length === 1 && field[0] === "pullRequest"));
    (gone ? missing : unclear).add(link);
  }
  return urls.map((_, index) => {
    const link = `l${index}`;
    if (unclear.has(link)) return undefined;
    if (missing.has(link)) return null;
    const pullRequest = record(data[link]).pullRequest;
    return pullRequest ? printed(record(pullRequest)) : undefined;
  });
}

/** One pull request as `gh pr view --json` prints it. Undefined when it has more checks than one page. */
function printed(view: Json): Json | undefined {
  const commit = list(record(view.statusCheckRollup).nodes)[0];
  const contexts = record(record(record(record(commit).commit).statusCheckRollup).contexts);
  if (record(contexts.pageInfo).hasNextPage === true) return undefined;
  const autoMerge = view.autoMergeRequest;
  return {
    ...view,
    author: actor(view.author),
    autoMergeRequest: autoMerge ? { ...record(autoMerge), enabledBy: actor(record(autoMerge).enabledBy) } : null,
    statusCheckRollup: commit ? list(contexts.nodes).map((entry) => check(record(entry))) : null,
  };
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

type Json = Record<string, unknown>;

function record(value: unknown): Json {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {};
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
