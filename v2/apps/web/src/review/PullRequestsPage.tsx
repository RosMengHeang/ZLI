import type { ForgeInfo, PullRequestInfo, RuntimeProjection, WorktreeProjection } from "@zli-v2/contracts";
import { type CSSProperties, useEffect, useMemo, useState } from "react";

import { useRuntime } from "../runtime/RuntimeProvider.js";
import { relativeTime } from "../sessions/sessions.js";
import { Icon } from "../ui/Icon.js";
import { MenuButton, type MenuItem } from "../ui/Menu.js";
import { AuthorAvatar, type AuthorAvatarStatus } from "./AuthorAvatar.js";
import { PullRequestPane } from "./PullRequestPane.js";
import { usePullRequestEntries, usePullRequestPolling } from "./pullRequestStore.js";
import { RepositoryPullRequestPane } from "./RepositoryPullRequestPane.js";
import { listSources, pullRequestKey, useRepositoryPullRequests } from "./repositoryPullRequests.js";

/**
 * One pull request in the list. With `worktree`, a folder of the app's has its branch checked out and opens live;
 * without, it was listed from the repository.
 */
export type PullRequestRow = {
  worktree?: WorktreeProjection | undefined;
  pullRequest: PullRequestInfo;
  project?: string | undefined;
  projectId?: string | undefined;
  forge?: ForgeInfo | undefined;
};

const SILENT_PROBLEMS = new Set(["no_origin", "unknown_forge", "detached"]);

/** What the page and the app call a row by: its worktree when it has one, else its link. */
export function rowId(row: PullRequestRow): string {
  return row.worktree?.worktreeId ?? pullRequestKey(row.pullRequest.url);
}

/** Whether a row matches every word typed in the search: number, title, branch, author or project. */
export function matchesSearch(row: PullRequestRow, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return true;
  const { pullRequest } = row;
  const haystack = [
    `#${pullRequest.number}`,
    pullRequest.title,
    pullRequest.headRefName ?? row.worktree?.branch,
    pullRequest.author?.login,
    pullRequest.author ? `@${pullRequest.author.login}` : undefined,
    row.project,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  return words.every((word) => haystack.includes(word));
}
export type PullRequestSort = "updated" | "status" | "project" | "number";
export type SortDirection = "desc" | "asc";
export type PullRequestGroup = { label: string; rows: PullRequestRow[] };

const SORTS: readonly { value: PullRequestSort; label: string; short: string; detail: string }[] = [
  { value: "updated", label: "Last updated", short: "Updated", detail: "Open first, then merged and closed" },
  { value: "status", label: "Status", short: "Status", detail: "Failing checks first, drafts last" },
  { value: "project", label: "Project", short: "Project", detail: "One section per project, A to Z" },
  { value: "number", label: "Number", short: "Number", detail: "By pull request number" },
];
const SORT_KEY = "zli.pullRequests.sort";

export type PullRequestFilter = "open" | "merged" | "closed";
const FILTERS: readonly { value: PullRequestFilter; label: string }[] = [
  { value: "open", label: "Open" },
  { value: "merged", label: "Merged" },
  { value: "closed", label: "Closed" },
];

function inFilter(pullRequest: PullRequestInfo, filter: PullRequestFilter): boolean {
  return pullRequest.state === filter.toUpperCase();
}

/** Standings worth a word on a row: a failed check to fix, a draft, an approval. The rest show in the icon's color. */
const WORDED = new Set(["failed", "draft", "approved"]);

/** How many checks passed out of the ones that count, and the tick bar's fill and color. */
export function checkTicks(
  pullRequest: PullRequestInfo,
): { text: string; short: string; style: CSSProperties } | undefined {
  const checks = (pullRequest.checks ?? []).filter((check) => check.state !== "skipped");
  if (checks.length === 0) return undefined;
  const passed = checks.filter((check) => check.state === "passed").length;
  const failed = checks.some((check) => check.state === "failed");
  const pending = checks.some((check) => check.state === "pending");
  const color =
    pullRequest.state === "MERGED"
      ? "var(--zli-blue)"
      : failed
        ? "var(--zli-red)"
        : pending
          ? "var(--zli-working)"
          : "var(--zli-green)";
  const text = pending && !failed ? `Running, ${passed} of ${checks.length}` : `${passed} of ${checks.length} checks`;
  return {
    text,
    short: `${passed}/${checks.length}`,
    style: { "--p": `${Math.round((passed / checks.length) * 100)}%`, "--c": color } as CSSProperties,
  };
}

/** Where a pull request stands, as a word, a tone, and a rank for sorting by status (lower needs you sooner). */
export function standing(pullRequest: PullRequestInfo): { label: string; tone: AuthorAvatarStatus; rank: number } {
  if (pullRequest.state === "MERGED") return { label: "Merged", tone: "merged", rank: 4 };
  if (pullRequest.state === "CLOSED") return { label: "Closed", tone: "closed", rank: 4 };
  const checks = pullRequest.checks ?? [];
  if (checks.some((check) => check.state === "failed")) return { label: "Checks failed", tone: "failed", rank: 0 };
  if (checks.some((check) => check.state === "pending")) return { label: "Checks running", tone: "pending", rank: 1 };
  if (pullRequest.isDraft) return { label: "Draft", tone: "draft", rank: 3 };
  if (pullRequest.reviewDecision === "APPROVED") return { label: "Approved", tone: "approved", rank: 2 };
  return { label: "Open", tone: "open", rank: 2 };
}

const STATUS_GROUPS = ["Checks failed", "Checks running", "Ready to review", "Drafts", "Merged and closed"];

/**
 * Puts the rows into the list's sections for a sort. The direction orders rows inside each section: newest or
 * oldest for time, highest or lowest for number.
 */
export function groupPullRequests(
  rows: readonly PullRequestRow[],
  sort: PullRequestSort,
  direction: SortDirection = "desc",
): PullRequestGroup[] {
  const flip = direction === "desc" ? -1 : 1;
  const byTime = (left: PullRequestRow, right: PullRequestRow) =>
    flip * (left.pullRequest.updatedAt ?? "").localeCompare(right.pullRequest.updatedAt ?? "");
  const byNumber = (left: PullRequestRow, right: PullRequestRow) =>
    flip * (left.pullRequest.number - right.pullRequest.number);
  const order = sort === "number" ? byNumber : byTime;
  const isOpen = (row: PullRequestRow) => row.pullRequest.state === "OPEN";
  const groups = new Map<string, PullRequestRow[]>();
  const add = (label: string, row: PullRequestRow) => groups.set(label, [...(groups.get(label) ?? []), row]);

  if (sort === "status") {
    for (const row of rows) add(STATUS_GROUPS[standing(row.pullRequest).rank] ?? "Open", row);
    return STATUS_GROUPS.filter((label) => groups.has(label)).map((label) => ({
      label,
      rows: (groups.get(label) ?? []).sort(order),
    }));
  }
  if (sort === "project") {
    for (const row of rows) add(row.project ?? "No project", row);
    return [...groups.keys()]
      .sort((left, right) => left.localeCompare(right, undefined, { sensitivity: "base" }))
      .map((label) => ({
        label,
        rows: (groups.get(label) ?? []).sort((left, right) =>
          isOpen(left) === isOpen(right) ? order(left, right) : isOpen(left) ? -1 : 1,
        ),
      }));
  }
  return [
    { label: "Open", rows: rows.filter(isOpen).sort(order) },
    { label: "Merged and closed", rows: rows.filter((row) => !isOpen(row)).sort(order) },
  ].filter((group) => group.rows.length > 0);
}

type SavedSort = { sort: PullRequestSort; direction: SortDirection };

function readSort(): SavedSort {
  try {
    const saved = JSON.parse(window.localStorage.getItem(SORT_KEY) ?? "null") as Partial<SavedSort> | null;
    return {
      sort: SORTS.some((option) => option.value === saved?.sort) ? (saved?.sort as PullRequestSort) : "updated",
      direction: saved?.direction === "asc" ? "asc" : "desc",
    };
  } catch {
    return { sort: "updated", direction: "desc" };
  }
}

function saveSort(value: SavedSort) {
  try {
    window.localStorage.setItem(SORT_KEY, JSON.stringify(value));
  } catch {
    // The choice only lasts this session when storage is blocked.
  }
}

function directionLabel(sort: PullRequestSort, direction: SortDirection): string {
  if (sort === "number") return direction === "desc" ? "Highest first" : "Lowest first";
  return direction === "desc" ? "Newest first" : "Oldest first";
}

/**
 * Single-surface Pull Requests inbox and detail view: full-width spaced cards in Open, Merged, and Closed tabs,
 * opening any pull request into a full-width detail view with a Back button to return to the inbox.
 */
export function PullRequestsPage({
  projection,
  selectedId,
  onSelect,
  onOpenChanges,
  onShowAgent,
  onWorkOn,
}: {
  projection: RuntimeProjection;
  /** The open pull request: a worktree id, or the link key of a pull request no worktree has. Undefined shows the inbox. */
  selectedId: string | undefined;
  onSelect(id: string): void;
  onOpenChanges(worktreeId: string): void;
  onShowAgent(sessionId: string): void;
  /** Checks a listed pull request out in a worktree and opens a chat there; resolves with a failure to show. */
  onWorkOn?(projectId: string, pullRequest: PullRequestInfo): Promise<string | undefined>;
}) {
  const entries = usePullRequestEntries();
  const [filter, setFilter] = useState<PullRequestFilter>("open");
  const [query, setQuery] = useState("");
  const [{ sort, direction }, setSortState] = useState<SavedSort>(readSort);
  const setSort = (next: SavedSort) => {
    setSortState(next);
    saveSort(next);
  };
  const { dispatch } = useRuntime();
  usePullRequestPolling(
    dispatch,
    projection.worktrees.filter((entry) => entry.status === "ready").map((entry) => entry.worktreeId),
  );
  const sources = useMemo(() => listSources(projection), [projection]);
  const { lists, refresh } = useRepositoryPullRequests(dispatch, sources, filter, query);

  const rows: PullRequestRow[] = [];
  const seen = new Set<string>();
  for (const worktree of projection.worktrees) {
    const pullRequest = entries.get(worktree.worktreeId)?.status?.pullRequest;
    if (!pullRequest) continue;
    const project = projection.projects.find((entry) => entry.projectId === worktree.projectId);
    seen.add(pullRequestKey(pullRequest.url));
    rows.push({ worktree, pullRequest, project: project?.name, projectId: worktree.projectId });
  }
  for (const list of lists) {
    if (list.problem && SILENT_PROBLEMS.has(list.problem.code)) continue;
    for (const pullRequest of list.pullRequests) {
      const key = pullRequestKey(pullRequest.url);
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({ pullRequest, project: list.projectName, projectId: list.projectId, forge: list.forge });
    }
  }

  const counts: Record<PullRequestFilter, number> = {
    open: rows.filter((row) => row.pullRequest.state === "OPEN").length,
    merged: rows.filter((row) => row.pullRequest.state === "MERGED").length,
    closed: rows.filter((row) => row.pullRequest.state === "CLOSED").length,
  };

  const shown = rows.filter((row) => inFilter(row.pullRequest, filter) && matchesSearch(row, query));
  const groups = groupPullRequests(shown, sort, direction);
  const selected =
    selectedId !== undefined
      ? (rows.find((row) => rowId(row) === selectedId) ??
        rows.find((row) => pullRequestKey(row.pullRequest.url) === selectedId))
      : undefined;

  useEffect(() => {
    if (!selected) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        const target = event.target as HTMLElement | null;
        if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
        onSelect("all");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selected, onSelect]);

  const loading = lists.some((list) => list.loading);
  const firstLoad = loading && rows.length === 0;
  const troubles = lists.filter((list) => {
    if (list.problem && SILENT_PROBLEMS.has(list.problem.code)) return false;
    return Boolean(list.problem || list.error);
  });
  const sortOption = SORTS.find((option) => option.value === sort) ?? { label: "Last updated", short: "Updated" };

  const sortItems = (): MenuItem[] => [
    { heading: "Sort by" },
    ...SORTS.map((option) => ({
      id: option.value,
      label: option.label,
      title: option.detail,
      checked: option.value === sort,
      run: () => setSort({ sort: option.value, direction }),
    })),
  ];

  if (selected) {
    return (
      <section className="pr-page is-detail" aria-label="Pull request">
        <div className="pr-page-detail">
          <header className="pr-page-head">
            <button
              type="button"
              className="pr-back-btn"
              aria-label="Back to pull requests"
              onClick={() => onSelect("all")}
            >
              <Icon name="arrowLeft" size={14} />
              <span>Pull requests</span>
            </button>
            <span className="pr-page-head-sep" aria-hidden="true">
              /
            </span>
            <AuthorAvatar
              login={selected.pullRequest.author?.login ?? selected.project ?? `pr-${selected.pullRequest.number}`}
              size={22}
              status={standing(selected.pullRequest).tone}
            />
            <span className="pr-page-head-title">
              {selected.forge?.kind === "gitlab" ? "!" : "#"}
              {selected.pullRequest.number}
            </span>
            {selected.project ? <span className="pr-page-head-branch">{selected.project}</span> : null}
          </header>
          {selected.worktree ? (
            <PullRequestPane
              hideNumber
              worktree={selected.worktree}
              onOpenChanges={() => selected.worktree && onOpenChanges(selected.worktree.worktreeId)}
              onShowAgent={onShowAgent}
            />
          ) : (
            <RepositoryPullRequestPane
              key={selected.pullRequest.url}
              pullRequest={selected.pullRequest}
              forge={selected.forge}
              onWorkOn={async () =>
                selected.projectId && onWorkOn
                  ? onWorkOn(selected.projectId, selected.pullRequest)
                  : "This pull request's project is not open."
              }
            />
          )}
        </div>
      </section>
    );
  }

  const renderRow = (row: PullRequestRow) => {
    const { worktree, pullRequest } = row;
    const id = rowId(row);
    const state = standing(pullRequest);
    const ticks = pullRequest.state === "CLOSED" ? undefined : checkTicks(pullRequest);
    const branch = pullRequest.headRefName ?? worktree?.branch;
    const hasDiff = pullRequest.additions !== undefined && pullRequest.deletions !== undefined;
    return (
      <li key={id}>
        <button type="button" className={`pr-list-row pr-card is-${state.tone}`} onClick={() => onSelect(id)}>
          <AuthorAvatar
            login={pullRequest.author?.login ?? row.project ?? `pr-${pullRequest.number}`}
            size={36}
            status={state.tone}
          />
          <span className="pr-list-text">
            <span className="pr-list-title">
              <span className="pr-list-name">
                {pullRequest.title ?? worktree?.branch ?? pullRequest.headRefName ?? `#${pullRequest.number}`}
              </span>
              {pullRequest.updatedAt ? (
                <span className="pr-list-time">{relativeTime(pullRequest.updatedAt)}</span>
              ) : null}
            </span>
            <span className="pr-list-meta">
              {WORDED.has(state.tone) ? <span className={`pr-list-word is-${state.tone}`}>{state.label}</span> : null}
              <span className="pr-list-number">#{pullRequest.number}</span>
              {pullRequest.author ? <span className="pr-list-author">@{pullRequest.author.login}</span> : null}
              {row.project && sort !== "project" ? <span className="pr-list-project">{row.project}</span> : null}
              {branch ? (
                <span className="pr-list-branch" title={branch}>
                  <Icon name="branch" size={11} />
                  <span>{branch}</span>
                </span>
              ) : null}
              {worktree ? (
                <span className="pr-list-local" title={`Checked out in ${worktree.path}`}>
                  Checked out
                </span>
              ) : null}
              {hasDiff ? (
                <span className="pr-list-diff">
                  <span className="is-add">+{pullRequest.additions}</span>
                  <span className="is-del">−{pullRequest.deletions}</span>
                </span>
              ) : null}
              {ticks ? (
                <span className="pr-list-checks" title={ticks.text}>
                  <span className="zli-ticks zli-ticks-sm" style={ticks.style} aria-hidden="true" />
                  <span>{ticks.short}</span>
                </span>
              ) : null}
            </span>
          </span>
        </button>
      </li>
    );
  };

  return (
    <section className="pr-page is-inbox" aria-label="Pull requests">
      <nav className="pr-list pr-inbox" aria-label="Pull request list">
        <header className="pr-list-head">
          <h2>Pull requests</h2>
          {rows.length > 0 ? (
            <div className="pr-sort">
              <MenuButton
                label={`Sort by ${sortOption.label.toLowerCase()}`}
                tooltip="Sort by"
                icon="sort"
                size="xs"
                className="pr-sort-by"
                items={sortItems}
              >
                <span className="pr-sort-value">{sortOption.short}</span>
                <Icon name="chevronDown" size={11} />
              </MenuButton>
              <button
                type="button"
                className="pr-sort-direction"
                aria-label={`${directionLabel(sort, direction)}. Reverse the order`}
                data-tooltip={`${directionLabel(sort, direction)}. Click to reverse`}
                onClick={() => setSort({ sort, direction: direction === "desc" ? "asc" : "desc" })}
              >
                <Icon name="arrowUp" size={13} className={direction === "desc" ? "is-down" : undefined} />
              </button>
            </div>
          ) : null}
          {sources.length > 0 ? (
            <button
              type="button"
              className="pr-sort-direction pr-refresh"
              aria-label="Read the pull requests again"
              data-tooltip={loading ? "Reading pull requests" : "Read again"}
              aria-busy={loading}
              disabled={loading}
              onClick={refresh}
            >
              <Icon name={loading ? "loader" : "rotate"} size={13} className={loading ? "is-spinning" : undefined} />
            </button>
          ) : null}
        </header>
        <div className="pr-inbox-toolbar">
          <fieldset className="pr-filter" aria-label="Show pull requests">
            {FILTERS.map((option) => (
              <button
                key={option.value}
                type="button"
                aria-pressed={filter === option.value}
                onClick={() => setFilter(option.value)}
              >
                <span>{option.label}</span>
                {counts[option.value] > 0 ? <span className="pr-filter-count">{counts[option.value]}</span> : null}
              </button>
            ))}
          </fieldset>
          <label className="pr-search">
            <Icon name="search" size={13} />
            <input
              type="search"
              value={query}
              placeholder="Search by title, number, author or branch"
              aria-label="Search pull requests"
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && query) {
                  event.stopPropagation();
                  setQuery("");
                }
              }}
            />
          </label>
        </div>
        <div className="pr-list-scroll">
          {troubles.map((list) => (
            <p key={list.projectId} className="pr-list-problem" role="status">
              <Icon name="alert" size={13} />
              <span>
                {sources.length > 1 ? <strong>{list.projectName}: </strong> : null}
                {list.problem?.message ?? `The pull requests could not be read. ${list.error ?? ""}`.trim()}
              </span>
            </p>
          ))}
          {firstLoad ? (
            <p className="pr-list-empty" role="status">
              <span className="spinner" aria-hidden="true" /> Reading pull requests from{" "}
              {sources.length === 1 ? sources[0]?.projectName : `${sources.length} projects`}
            </p>
          ) : null}
          {!firstLoad && sources.length === 0 && rows.length === 0 ? (
            <p className="pr-list-empty">
              Open a project with a remote on GitHub, GitLab or Gitea to see its pull requests here.
            </p>
          ) : null}
          {!firstLoad && sources.length > 0 && shown.length === 0 && troubles.length < sources.length ? (
            <p className="pr-list-empty">
              {query.trim() ? `No ${filter} pull requests match "${query.trim()}".` : `No ${filter} pull requests.`}
            </p>
          ) : null}
          {groups.map((group) => (
            <section key={group.label} className="pr-list-section" aria-label={group.label}>
              <h3 className="pr-list-heading">
                <span>{group.label}</span>
                <span className="pr-list-heading-count">{group.rows.length}</span>
              </h3>
              <ul>{group.rows.map(renderRow)}</ul>
            </section>
          ))}
        </div>
      </nav>
    </section>
  );
}
