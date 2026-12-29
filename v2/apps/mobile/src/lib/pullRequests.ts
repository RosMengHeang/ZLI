import type {
  PullRequestCheck,
  PullRequestCheckLogResult,
  PullRequestCommentsResult,
  PullRequestInfo,
  PullRequestLookupResult,
  PullRequestStatusResult,
  RuntimeProjection,
  WorktreeProjection,
} from "@zli-v2/contracts";

import type { RemoteLink } from "./link.js";
import type { StatusView, Tone } from "./views.js";

/** Worktrees that can have a pull request: ready, with Git, and on a branch. */
export function pullRequestWorktrees(projection: RuntimeProjection | undefined): WorktreeProjection[] {
  if (!projection) return [];
  const gitProjects = new Set(
    projection.projects.filter((project) => project.git !== false).map((project) => project.projectId),
  );
  return projection.worktrees.filter(
    (worktree) => worktree.status === "ready" && gitProjects.has(worktree.projectId) && worktree.branch !== "HEAD",
  );
}

export type ChecksSummary = { passed: number; failed: number; pending: number; total: number };

export function checksSummary(pullRequest: Pick<PullRequestInfo, "checks">): ChecksSummary | undefined {
  const checks = pullRequest.checks;
  if (!checks || checks.length === 0) return undefined;
  const count = (state: string) => checks.filter((check) => check.state === state).length;
  return { passed: count("passed"), failed: count("failed"), pending: count("pending"), total: checks.length };
}

/** One word for the pull request's state, in the colors the desktop uses for it. */
export function pullRequestState(pullRequest: PullRequestInfo): StatusView {
  if (pullRequest.state === "MERGED") return { label: "Merged", tone: "blue" };
  if (pullRequest.state === "CLOSED") return { label: "Closed", tone: "neutral" };
  if (pullRequest.isDraft) return { label: "Draft", tone: "neutral" };
  const checks = checksSummary(pullRequest);
  if (checks && checks.failed > 0) return { label: "Checks failed", tone: "red" };
  if (pullRequest.reviewDecision === "CHANGES_REQUESTED") return { label: "Changes asked", tone: "amber" };
  if (checks && checks.pending > 0) return { label: "Checks running", tone: "amber" };
  if (pullRequest.reviewDecision === "APPROVED") return { label: "Approved", tone: "green" };
  return { label: "Open", tone: "green" };
}

export function checksLine(checks: ChecksSummary | undefined): string | undefined {
  if (!checks) return undefined;
  if (checks.failed > 0) return `${checks.failed} of ${checks.total} checks failed`;
  if (checks.pending > 0) return `${checks.pending} of ${checks.total} checks running`;
  return `${checks.total} ${checks.total === 1 ? "check" : "checks"} passed`;
}

/** One thing about an open pull request, and the part of its page that says more. */
export type PullRequestPoint = { text: string; tone: Tone; about: "checks" | "comments" | "draft" };

/** Two fit on a phone's line. */
export const POINTS_SHOWN = 2;

/** What an open pull request waits for, most pressing first, or how far it got when nothing holds it up. */
export function pullRequestPoints(pullRequest: PullRequestInfo): PullRequestPoint[] {
  if (pullRequest.state !== "OPEN") return [];
  const checks = checksSummary(pullRequest);
  const many = (count: number) => `${count} ${count === 1 ? "check" : "checks"}`;
  const points: PullRequestPoint[] = [];
  if (checks && checks.failed > 0) points.push({ text: `${many(checks.failed)} failed`, tone: "red", about: "checks" });
  if (pullRequest.reviewDecision === "CHANGES_REQUESTED") {
    points.push({ text: "Changes requested", tone: "amber", about: "comments" });
  }
  if (pullRequest.isDraft) points.push({ text: "Draft", tone: "neutral", about: "draft" });
  if (checks && checks.pending > 0) {
    points.push({ text: `${many(checks.pending)} running`, tone: "amber", about: "checks" });
  }
  if (pullRequest.reviewDecision === "APPROVED") points.push({ text: "Approved", tone: "green", about: "comments" });
  if (pullRequest.reviewDecision === "REVIEW_REQUIRED") {
    points.push({ text: "Review required", tone: "neutral", about: "comments" });
  }
  if (checks && checks.passed > 0 && checks.failed + checks.pending === 0) {
    points.push({ text: "Checks passed", tone: "neutral", about: "checks" });
  }
  return points;
}

export type PullRequestRead = { kind: "loaded"; status: PullRequestStatusResult } | { kind: "failed"; message: string };

export async function readPullRequest(link: Pick<RemoteLink, "command">, worktreeId: string): Promise<PullRequestRead> {
  try {
    const response = await link.command({ type: "review.pr.status", worktreeId });
    if (!response.accepted) return { kind: "failed", message: response.error.message };
    return { kind: "loaded", status: response.result as PullRequestStatusResult };
  } catch (cause) {
    return { kind: "failed", message: cause instanceof Error ? cause.message : "The desktop did not answer." };
  }
}

/**
 * The pull requests behind a chat's links that belong to its project, or undefined when the desktop cannot tell, as
 * one from before phones could ask.
 */
export async function lookupPullRequests(
  link: Pick<RemoteLink, "command">,
  worktreeId: string,
  urls: readonly string[],
): Promise<readonly PullRequestInfo[] | undefined> {
  try {
    const response = await link.command({ type: "review.pr.lookup", worktreeId, urls: urls.slice(-30) });
    return response.accepted ? (response.result as PullRequestLookupResult).pullRequests : undefined;
  } catch {
    return undefined;
  }
}

export type CommentsRead =
  | { kind: "loaded"; comments: PullRequestCommentsResult }
  | { kind: "failed"; message: string };

/** The unresolved review threads and written reviews of the branch's pull request. */
export async function readComments(link: Pick<RemoteLink, "command">, worktreeId: string): Promise<CommentsRead> {
  try {
    const response = await link.command({ type: "review.pr.comments", worktreeId });
    if (!response.accepted) return { kind: "failed", message: response.error.message };
    return { kind: "loaded", comments: response.result as PullRequestCommentsResult };
  } catch (cause) {
    return { kind: "failed", message: cause instanceof Error ? cause.message : "The desktop did not answer." };
  }
}

export type CheckLogRead = { kind: "loaded"; log: PullRequestCheckLogResult } | { kind: "failed"; message: string };

/** The end of a failed check's log, read through the desktop's signed-in forge CLI. */
export async function readCheckLog(
  link: Pick<RemoteLink, "command">,
  worktreeId: string,
  url: string,
): Promise<CheckLogRead> {
  try {
    const response = await link.command({ type: "review.pr.checkLog", worktreeId, url });
    if (!response.accepted) return { kind: "failed", message: response.error.message };
    return { kind: "loaded", log: response.result as PullRequestCheckLogResult };
  } catch (cause) {
    return { kind: "failed", message: cause instanceof Error ? cause.message : "The desktop did not answer." };
  }
}

/** Failed checks first, then running, then the rest, keeping GitHub's order within each. */
export function sortedChecks(checks: readonly PullRequestCheck[]): PullRequestCheck[] {
  const rank: Record<PullRequestCheck["state"], number> = { failed: 0, pending: 1, passed: 2, skipped: 3 };
  return checks
    .map((check, index) => ({ check, index }))
    .sort((left, right) => rank[left.check.state] - rank[right.check.state] || left.index - right.index)
    .map(({ check }) => check);
}

/** "just now", "5 min ago", "3 h ago", "2 d ago", then the date. */
export function timeAgo(iso: string | undefined, now: number = Date.now()): string | undefined {
  if (!iso) return undefined;
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return undefined;
  const minutes = Math.floor((now - then) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  if (days < 14) return `${days} d ago`;
  return new Date(then).toLocaleDateString();
}
