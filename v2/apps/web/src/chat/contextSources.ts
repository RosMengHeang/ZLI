import {
  branchBlock,
  type ContextChoice,
  changesBlock,
  issueBlock,
  pageBlock,
  pullRequestBlock,
  recentTranscript,
  terminalBlock,
} from "@zli-v2/client-runtime";
import { type IssueSource, type IssueSummary, type RuntimeProjection, TerminalReadResult } from "@zli-v2/contracts";
import { useEffect, useMemo, useState } from "react";

import { type FileIndex, useFileIndex } from "../files/FileIndex.js";
import { type Dispatch, listFiles, readFileDiff } from "../files/fileClient.js";
import { getIssue, issueSources, listIssues } from "../issues/issuesClient.js";
import { listBranches } from "../review/pullRequestClient.js";
import { refreshPullRequest, usePullRequestEntries } from "../review/pullRequestStore.js";
import { makeCommandId } from "../runtime/commandId.js";
import { useRuntime, useRuntimeSelector } from "../runtime/RuntimeProvider.js";
import { conversationThreads, deriveSessions, sessionTitle } from "../sessions/sessions.js";

export {
  CONTEXT_GROUPS,
  type ContextChoice,
  type ContextKind,
  contextBlock,
  MAX_DIFF_CHARS,
  matchContext,
  pullRequestBlock,
  recentTranscript,
  TERMINAL_LINES,
  terminalTail,
  withContextBlocks,
} from "@zli-v2/client-runtime";

const TERMINAL_BYTES = 32 * 1024;

/** Uncommitted changes as one diff, cut to a size the agent can read in one go. */
export async function diffBlock(dispatch: Dispatch, worktreeId: string): Promise<string> {
  const { files } = await listFiles(dispatch, worktreeId);
  return changesBlock(files, (path) => readFileDiff(dispatch, worktreeId, path));
}

async function readTerminalBlock(dispatch: Dispatch, terminalId: string, title: string): Promise<string> {
  const response = await dispatch({
    protocolVersion: 1,
    commandId: makeCommandId(),
    command: { type: "terminal.read", terminalId, maxBytes: TERMINAL_BYTES },
  });
  if (!response) throw new Error("ZLI is not connected to its runtime.");
  if (!response.accepted) throw new Error(response.error.message);
  const { text } = TerminalReadResult.parse(response.result);
  return terminalBlock(title, text);
}

const SOURCES_MAX_AGE_MS = 30_000;
type Loaded = { at: number; result: Promise<unknown> };
const loadCache = new Map<string, Loaded>();

/** One read per key per half minute, shared by every message box. */
function cached<T>(key: string, read: () => Promise<T>): Promise<T> {
  const hit = loadCache.get(key);
  if (hit && Date.now() - hit.at < SOURCES_MAX_AGE_MS) return hit.result as Promise<T>;
  // Lists too old to use again go, so projects opened since the app started do not pile up here.
  for (const [old, entry] of loadCache) if (Date.now() - entry.at >= SOURCES_MAX_AGE_MS) loadCache.delete(old);
  const result = read();
  loadCache.set(key, { at: Date.now(), result });
  result.catch(() => loadCache.delete(key));
  return result;
}

/** Forgets loaded issues and branches. For tests. */
export function resetContextSourceCache(): void {
  loadCache.clear();
}

function useLoaded<T>(key: string | undefined, read: () => Promise<T>): T | undefined {
  const [state, setState] = useState<{ key: string; value: T }>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key names what read loads.
  useEffect(() => {
    if (!key) return;
    let cancelled = false;
    cached(key, read).then(
      (value) => {
        if (!cancelled) setState({ key, value });
      },
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [key]);
  return state && state.key === key ? state.value : undefined;
}

const whole = (projection: RuntimeProjection | undefined) => projection;
const none = () => undefined;

type IssueList = { source: IssueSource; issues: readonly IssueSummary[] };

/**
 * Everything "#" offers for the chat's worktree and project. Reads only while `wanted`, so a closed list
 * costs nothing.
 */
export function useContextChoices({
  wanted,
  worktreeId,
  projectId,
  currentChat,
}: {
  wanted: boolean;
  worktreeId: string | undefined;
  projectId: string | undefined;
  /** The chat this box belongs to, by session or thread id, left out of Chats. */
  currentChat: string | undefined;
}): { choices: ContextChoice[]; loading: boolean } {
  const { dispatch } = useRuntime();
  const projection = useRuntimeSelector(wanted ? whole : none);
  const index: FileIndex | undefined = useFileIndex(wanted ? worktreeId : undefined, { maxAgeMs: 15_000 });
  const pullRequests = usePullRequestEntries();
  // The branch's pull request is usually known already; ask once if it is not.
  useEffect(() => {
    if (wanted && worktreeId && !pullRequests.has(worktreeId))
      void refreshPullRequest(dispatch, worktreeId).catch(() => undefined);
  }, [wanted, worktreeId, pullRequests, dispatch]);
  const branches = useLoaded(wanted && worktreeId ? `branches:${worktreeId}` : undefined, () =>
    listBranches(dispatch, worktreeId as string),
  );
  const issues = useLoaded(
    wanted && projectId ? `issues:${projectId}` : undefined,
    async (): Promise<IssueList | undefined> => {
      const { sources } = await issueSources(dispatch, projectId as string);
      const source = sources[0];
      if (!source) return undefined;
      const result = await listIssues(dispatch, projectId as string, source, { state: "open" });
      return { source, issues: result.issues };
    },
  );

  const choices = useMemo((): ContextChoice[] => {
    if (!wanted || !projection) return [];
    const out: ContextChoice[] = [];
    const projectWorktrees = projection.worktrees.filter(
      (worktree) => worktree.worktreeId === worktreeId || (projectId && worktree.projectId === projectId),
    );
    const inProject = new Set<string>(projectWorktrees.map((worktree) => worktree.worktreeId));

    const changed = index?.entries.filter((entry) => entry.status).length ?? 0;
    if (worktreeId && changed > 0) {
      out.push({
        key: "diff",
        kind: "diff",
        label: "Uncommitted changes",
        detail: changed === 1 ? "1 file" : `${changed} files`,
        load: () => diffBlock(dispatch, worktreeId),
      });
    }

    const messages = projection.messages ?? [];
    for (const session of deriveSessions(projection)) {
      const thread = session.thread;
      if (!thread || session.mode !== "chat" || !inProject.has(session.worktreeId)) continue;
      if (currentChat && (session.sessionId === currentChat || thread.threadId === currentChat)) continue;
      const chain = new Set(conversationThreads(thread, session.threads).map((entry) => entry.threadId));
      const said = messages.filter((message) => chain.has(message.threadId));
      if (!said.some((message) => message.role === "user")) continue;
      const title = sessionTitle(session, messages, projection.providers);
      const worktree = projectWorktrees.find((entry) => entry.worktreeId === session.worktreeId);
      out.push({
        key: `chat:${session.sessionId}`,
        kind: "chat",
        label: title,
        detail: worktree?.branch,
        load: async () => recentTranscript(title, said),
      });
    }

    for (const worktree of projectWorktrees) {
      const pullRequest = pullRequests.get(worktree.worktreeId)?.status?.pullRequest;
      if (!pullRequest) continue;
      out.push({
        key: `pr:${pullRequest.number}`,
        kind: "pullRequest",
        label: `#${pullRequest.number} ${pullRequest.title ?? worktree.branch}`,
        detail: pullRequest.isDraft
          ? "Draft"
          : pullRequest.state === "OPEN"
            ? "Open"
            : pullRequest.state === "MERGED"
              ? "Merged"
              : "Closed",
        load: async () => pullRequestBlock(pullRequest),
      });
    }

    if (issues && projectId) {
      for (const issue of issues.issues) {
        out.push({
          key: `issue:${issue.key}`,
          kind: "issue",
          label: `${issue.reference} ${issue.title}`,
          detail: issue.stateName ?? undefined,
          load: async () => {
            const { issue: detail } = await getIssue(dispatch, projectId, issues.source, issue.key);
            return issueBlock(detail);
          },
        });
      }
    }

    if (branches) {
      const names = [...new Set([...(branches.current ? [branches.current] : []), ...branches.local])];
      for (const name of names) {
        out.push({
          key: `branch:${name}`,
          kind: "branch",
          label: name,
          detail: name === branches.current ? "Current" : undefined,
          load: async () => branchBlock(name, branches),
        });
      }
    }

    for (const terminal of projection.terminals) {
      if (terminal.worktreeId !== worktreeId) continue;
      const title = terminal.name ?? (terminal.title.trim() || "Terminal");
      out.push({
        key: `terminal:${terminal.terminalId}`,
        kind: "terminal",
        label: title,
        detail: terminal.kind === "agent" ? "Agent" : terminal.status === "running" ? "Running" : undefined,
        load: () => readTerminalBlock(dispatch, terminal.terminalId, title),
      });
    }

    for (const tab of projection.browserTabs) {
      if (tab.worktreeId !== worktreeId || !tab.url) continue;
      const title = tab.title.trim() || tab.url;
      out.push({
        key: `browser:${tab.browserTabId}`,
        kind: "browser",
        label: title,
        detail: tab.url,
        load: async () => pageBlock(tab),
      });
    }
    return out;
  }, [wanted, projection, worktreeId, projectId, currentChat, index, pullRequests, issues, branches, dispatch]);

  const loading = wanted && (!projection || (Boolean(worktreeId) && !index));
  return { choices, loading };
}
