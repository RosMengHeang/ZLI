import {
  branchBlock,
  type ContextChoice,
  changesBlock,
  conversationThreads,
  issueBlock,
  pageBlock,
  pullRequestBlock,
  recentTranscript,
  terminalBlock,
  threadMessages,
} from "@zli-v2/client-runtime";
import {
  type FileListEntry,
  FileListResult,
  type GitBranchesResult,
  IssueGetResult,
  IssueListResult,
  type IssueSource,
  IssueSourcesResult,
  type IssueSummary,
  type PhonePrompt,
  type PullRequestInfo,
  type RuntimeProjection,
  SkillListResult,
  TerminalReadResult,
  type ThreadProjection,
} from "@zli-v2/contracts";

import { readBranches, readFileDiff, refreshChanges, reviewFor, stageStateOf } from "./changes.js";
import { chatName } from "./chatName.js";
import type { Recipient } from "./composerChips.js";
import { sendCommand } from "./launch.js";
import type { RemoteLink } from "./link.js";
import { wasTakenOver } from "./listIndex.js";
import { readPullRequest } from "./pullRequests.js";
import { providerName } from "./views.js";

type SourceLink = Pick<RemoteLink, "command" | "getSnapshot" | "subscribe">;
type Parsed<Value> = { safeParse(value: unknown): { success: true; data: Value } | { success: false } };

const MAX_AGE_MS = 30_000;
const TERMINAL_BYTES = 32 * 1024;
/** Each one asks the desktop about a branch, so only the first few are asked about. */
const MAX_PULL_REQUESTS = 6;

/** One read per list per half minute, kept apart for each desktop. */
const cache = new WeakMap<object, Map<string, { at: number; value: Promise<unknown> }>>();

export function cachedRead<Value>(link: object, key: string, read: () => Promise<Value>): Promise<Value> {
  const known = cache.get(link) ?? new Map<string, { at: number; value: Promise<unknown> }>();
  cache.set(link, known);
  const hit = known.get(key);
  if (hit && Date.now() - hit.at < MAX_AGE_MS) return hit.value as Promise<Value>;
  for (const [old, entry] of known) if (Date.now() - entry.at >= MAX_AGE_MS) known.delete(old);
  const value = read();
  known.set(key, { at: Date.now(), value });
  value.catch(() => known.delete(key));
  return value;
}

async function ask<Value>(
  link: Pick<RemoteLink, "command">,
  command: Record<string, unknown> & { type: string },
  schema: Parsed<Value>,
  fallback: string,
): Promise<Value> {
  const outcome = await sendCommand(link, command, fallback);
  if (!outcome.ok) throw new Error(outcome.error);
  const parsed = schema.safeParse(outcome.result);
  if (!parsed.success) throw new Error(fallback);
  return parsed.data;
}

export function readFiles(link: SourceLink, worktreeId: string): Promise<readonly FileListEntry[]> {
  return cachedRead(link, `files:${worktreeId}`, async () => {
    const list = await ask(link, { type: "files.list", worktreeId }, FileListResult, "The files could not be listed.");
    return list.files;
  });
}

export function readSkills(link: SourceLink, projectId: string | undefined): Promise<SkillListResult> {
  return cachedRead(link, `skills:${projectId ?? ""}`, () =>
    ask(
      link,
      { type: "skills.list", ...(projectId ? { projectId } : {}) },
      SkillListResult,
      "The skills could not be listed.",
    ),
  );
}

export function readPrompts(
  link: Pick<RemoteLink, "savedPrompts">,
  projectId: string | undefined,
): Promise<readonly PhonePrompt[]> {
  return cachedRead(link, `prompts:${projectId ?? ""}`, async () => {
    const answer = await link.savedPrompts(projectId);
    if (answer.error) throw new Error(answer.error);
    return answer.prompts ?? [];
  });
}

type IssueList = { source: IssueSource; issues: readonly IssueSummary[] };

async function readIssues(link: SourceLink, projectId: string): Promise<IssueList | undefined> {
  const { sources } = await ask(
    link,
    { type: "issues.sources", projectId },
    IssueSourcesResult,
    "The issues could not be listed.",
  );
  const source = sources[0];
  if (!source) return undefined;
  const { issues } = await ask(
    link,
    { type: "issues.list", projectId, source, state: "open" },
    IssueListResult,
    "The issues could not be listed.",
  );
  return { source, issues };
}

/** What "#" lists that has to be asked for. A part that cannot be read is left out. */
export type ContextSources = {
  files: readonly FileListEntry[];
  branches: GitBranchesResult | undefined;
  issues: IssueList | undefined;
  pullRequests: readonly PullRequestInfo[];
};

export function readContextSources(
  link: SourceLink,
  worktreeId: string,
  projectId: string | undefined,
): Promise<ContextSources> {
  return cachedRead(link, `context:${worktreeId}`, async () => {
    const worktrees = (link.getSnapshot().projection?.worktrees ?? []).filter(
      (worktree) =>
        worktree.status === "ready" && (worktree.worktreeId === worktreeId || worktree.projectId === projectId),
    );
    const own = worktrees.filter((worktree) => worktree.worktreeId === worktreeId);
    const others = worktrees.filter((worktree) => worktree.worktreeId !== worktreeId);
    const [files, branches, issues, pulls] = await Promise.all([
      readFiles(link, worktreeId).catch(() => []),
      readBranches(link, worktreeId),
      projectId ? readIssues(link, projectId).catch(() => undefined) : undefined,
      Promise.all(
        [...own, ...others].slice(0, MAX_PULL_REQUESTS).map(async (worktree) => {
          const read = await readPullRequest(link, worktree.worktreeId);
          return read.kind === "loaded" ? read.status.pullRequest : undefined;
        }),
      ),
    ]);
    const byNumber = new Map(pulls.flatMap((pull) => (pull ? [[pull.number, pull] as const] : [])));
    return { files, branches, issues, pullRequests: [...byNumber.values()] };
  });
}

/** The desktop reads a phone only the diffs of files in its list of changes, so that list is read again first. */
async function readChanges(link: SourceLink, worktreeId: string): Promise<string> {
  const read = await refreshChanges(link, worktreeId);
  if (!read.ok) throw new Error(read.error);
  const files = (reviewFor(link.getSnapshot().projection, worktreeId)?.files ?? [])
    .filter((file) => stageStateOf(file) !== "committed")
    .map((file) => ({ path: file.path, status: file.kind }));
  return changesBlock(files, async (path) => {
    const read = await readFileDiff(link, worktreeId, path);
    if (!read.ok) throw new Error(read.error);
    return read.diff;
  });
}

async function readTerminal(link: SourceLink, terminalId: string, title: string): Promise<string> {
  const { text } = await ask(
    link,
    { type: "terminal.read", terminalId, maxBytes: TERMINAL_BYTES },
    TerminalReadResult,
    "The terminal could not be read.",
  );
  return terminalBlock(title, text);
}

const PULL_STATES = { OPEN: "Open", MERGED: "Merged", CLOSED: "Closed" } as const;

/** Everything "#" offers in a folder, in the desktop's order. */
export function contextChoices(
  link: SourceLink,
  projection: RuntimeProjection,
  place: { worktreeId: string; projectId: string | undefined; threadId?: string | undefined },
  sources: ContextSources | undefined,
): ContextChoice[] {
  const { worktreeId, projectId, threadId } = place;
  const out: ContextChoice[] = [];
  const changed = sources?.files.filter((file) => file.status).length ?? 0;
  if (changed > 0)
    out.push({
      key: "diff",
      kind: "diff",
      label: "Uncommitted changes",
      detail: changed === 1 ? "1 file" : `${changed} files`,
      load: () => readChanges(link, worktreeId),
    });

  const branchOf = new Map(
    projection.worktrees
      .filter((worktree) => worktree.worktreeId === worktreeId || (projectId && worktree.projectId === projectId))
      .map((worktree) => [worktree.worktreeId as string, worktree.branch]),
  );
  for (const thread of projection.threads) {
    if (!branchOf.has(thread.worktreeId) || thread.forkOf || wasTakenOver(projection.threads, thread.threadId))
      continue;
    const chain = conversationThreads(thread, projection.threads);
    if (chain.some((entry) => entry.threadId === threadId)) continue;
    const said = chain.flatMap((entry) => threadMessages(projection, entry.threadId));
    if (!said.some((message) => message.role === "user")) continue;
    const title = chatName(projection, thread);
    out.push({
      key: `chat:${thread.threadId}`,
      kind: "chat",
      label: title,
      detail: branchOf.get(thread.worktreeId),
      load: async () => recentTranscript(title, said),
    });
  }

  for (const pullRequest of sources?.pullRequests ?? [])
    out.push({
      key: `pr:${pullRequest.number}`,
      kind: "pullRequest",
      label: `#${pullRequest.number} ${pullRequest.title ?? ""}`.trim(),
      detail: pullRequest.isDraft ? "Draft" : PULL_STATES[pullRequest.state as keyof typeof PULL_STATES],
      load: async () => pullRequestBlock(pullRequest),
    });

  const issues = sources?.issues;
  if (issues && projectId)
    for (const issue of issues.issues)
      out.push({
        key: `issue:${issue.key}`,
        kind: "issue",
        label: `${issue.reference} ${issue.title}`,
        detail: issue.stateName,
        load: async () => {
          const read = await ask(
            link,
            { type: "issues.get", projectId, source: issues.source, key: issue.key },
            IssueGetResult,
            "The desktop sent no issue.",
          );
          return issueBlock(read.issue);
        },
      });

  const branches = sources?.branches;
  if (branches)
    for (const name of new Set([...(branches.current ? [branches.current] : []), ...branches.local]))
      out.push({
        key: `branch:${name}`,
        kind: "branch",
        label: name,
        detail: name === branches.current ? "Current" : undefined,
        load: async () => branchBlock(name, branches),
      });

  for (const terminal of projection.terminals) {
    if (terminal.worktreeId !== worktreeId) continue;
    const title = terminal.name ?? (terminal.title.trim() || "Terminal");
    out.push({
      key: `terminal:${terminal.terminalId}`,
      kind: "terminal",
      label: title,
      detail: terminal.kind === "agent" ? "Agent" : terminal.status === "running" ? "Running" : undefined,
      load: () => readTerminal(link, terminal.terminalId, title),
    });
  }

  for (const tab of projection.browserTabs) {
    if (tab.worktreeId !== worktreeId || !tab.url) continue;
    out.push({
      key: `browser:${tab.browserTabId}`,
      kind: "browser",
      label: tab.title.trim() || tab.url,
      detail: tab.url,
      load: async () => pageBlock(tab),
    });
  }
  return out;
}

/** Who else "@" can send a message to: agents in other chats of the project, then buddies, who get it as a job. */
export function recipients(projection: RuntimeProjection, thread: ThreadProjection): Recipient[] {
  const worktrees = new Map(projection.worktrees.map((worktree) => [worktree.worktreeId as string, worktree]));
  const projectId = worktrees.get(thread.worktreeId)?.projectId;
  const out: Recipient[] = [];
  for (const peer of projection.threads) {
    if (peer.threadId === thread.threadId || peer.joins === thread.threadId || peer.forkOf) continue;
    if (peer.status === "stopped" || peer.status === "failed" || wasTakenOver(projection.threads, peer.threadId))
      continue;
    const worktree = worktrees.get(peer.worktreeId);
    if (!projectId || worktree?.projectId !== projectId) continue;
    const agent = providerName(peer.provider, projection.providers);
    out.push({
      kind: "peer",
      threadId: peer.threadId,
      // Two chats with the same agent are told apart by their titles.
      name: chatName(projection, peer),
      detail: `${agent}, ${worktree.branch}`,
      provider: peer.provider,
    });
  }
  for (const buddy of projection.buddies ?? []) {
    if (buddy.archived) continue;
    out.push({
      kind: "buddy",
      buddyId: buddy.buddyId,
      name: buddy.name,
      detail: `${buddy.title ? `${buddy.title}, ` : ""}gets this as a job`,
    });
  }
  return out;
}

/** Sends the message to the people it names. Resolves with the ones it did not reach. */
export async function sendToRecipients(
  link: Pick<RemoteLink, "command">,
  input: { thread: ThreadProjection; projectId: string | undefined; to: readonly Recipient[]; text: string },
  newId: () => string,
): Promise<{ failed: readonly Recipient[]; error?: string }> {
  const { thread, projectId, to, text } = input;
  const outcomes = await Promise.all(
    to.map(async (person) => ({
      person,
      outcome: await sendCommand(
        link,
        person.kind === "peer"
          ? {
              type: "thread.a2a",
              messageId: newId(),
              sourceThreadId: thread.threadId,
              targetThreadId: person.threadId,
              text,
            }
          : {
              type: "task.assign",
              task: {
                taskId: newId(),
                buddyId: person.buddyId,
                projectId,
                kind: "job",
                goal: text,
                origin: { kind: "chat", threadId: thread.threadId },
              },
            },
        "The message did not reach the desktop.",
      ),
    })),
  );
  const failed = outcomes.flatMap(({ person, outcome }) => (outcome.ok ? [] : [{ person, error: outcome.error }]));
  const first = failed[0];
  return first
    ? { failed: failed.map(({ person }) => person), error: `@${first.person.name} did not get it. ${first.error}` }
    : { failed: [] };
}
