import type { PullRequestInfo } from "@zli-v2/contracts";
import { Fragment, type ReactNode } from "react";

import type { AgentSession } from "../sessions/sessions.js";
import type { ChatDetail, ChatPart, Lines } from "../settings/sidebarCustom.js";
import { Icon } from "../ui/Icon.js";
import { PixelGrid } from "./SessionDot.js";

/*
 * The pieces of a chat's row that the sidebar and its preview in Settings share, so the preview is the real row.
 */

/** A worktree's open or merged pull request, with a CI dot when the branch has checks. */
function pullRequestBadge(
  pullRequest: PullRequestInfo | undefined,
): { label: string; tone: string; title: string } | undefined {
  if (!pullRequest || pullRequest.state === "CLOSED") return undefined;
  const state = pullRequest.state === "MERGED" ? "Merged" : pullRequest.isDraft ? "Draft" : "Open";
  const checks = pullRequest.checks ?? [];
  const failed = checks.filter((check) => check.state === "failed").length;
  const pending = checks.filter((check) => check.state === "pending").length;
  const tone = pullRequest.state === "MERGED" ? "info" : failed > 0 ? "danger" : pending > 0 ? "warning" : "success";
  const detail =
    checks.length === 0
      ? state
      : failed > 0
        ? `${state}, ${failed} check${failed === 1 ? "" : "s"} failed`
        : pending > 0
          ? `${state}, checks running`
          : `${state}, checks passed`;
  return {
    label: `#${pullRequest.number}`,
    tone,
    title: `Pull request ${detail.toLowerCase()}`,
  };
}

/**
 * The end of an activity row's title line: when the chat last moved, then what it is doing (Working with its pixels,
 * Needs input, Failed, Finished) if it has something to say.
 */
export function ActivityState({
  session,
  unread,
  time,
}: {
  session: Pick<AgentSession, "status">;
  unread: boolean;
  time: string;
}) {
  return (
    <>
      {time ? <span className="activity-state">{time}</span> : null}
      <StateWord status={session.status} unread={unread} />
    </>
  );
}

function StateWord({ status, unread }: { status: AgentSession["status"]; unread: boolean }) {
  if (status === "working" || status === "starting" || status === "preparing")
    return (
      <span className="activity-state is-working">
        <PixelGrid tone="working" />
        Working
      </span>
    );
  if (status === "waiting") return <span className="activity-state is-waiting">Needs input</span>;
  if (status === "failed") return <span className="activity-state is-failed">Failed</span>;
  return status === "ready" && unread ? <span className="activity-state is-done">Finished</span> : null;
}

export function WorktreePrBadge({ pullRequest }: { pullRequest: PullRequestInfo | undefined }) {
  const badge = pullRequestBadge(pullRequest);
  if (!badge) return null;
  return (
    <span className={`worktree-pr is-${badge.tone}`} title={badge.title}>
      <Icon name="pullRequest" size={10} />
      {badge.label}
    </span>
  );
}

/** Lines added and removed. */
export function ChangedLines({ additions, deletions }: { additions: number; deletions: number }) {
  return additions + deletions > 0 ? (
    <span className="chat-changes" title={`${additions} lines added, ${deletions} removed`}>
      {additions > 0 ? <span className="is-added">+{additions}</span> : null}
      {deletions > 0 ? <span className="is-removed">−{deletions}</span> : null}
    </span>
  ) : null;
}

export function BranchName({ branch }: { branch: string }) {
  return (
    <span className="activity-branch">
      <Icon name="branch" size={11} />
      <span>{branch}</span>
    </span>
  );
}

const keyed = (parts: readonly ChatDetail[], part: (detail: ChatDetail) => ReactNode) =>
  parts.map((detail) => <Fragment key={detail}>{part(detail)}</Fragment>);

const detailsIn = (line: readonly ChatPart[]): ChatDetail[] => line.filter((entry) => entry !== "title");

/** The lines under a chat's title, or nothing when there are none. */
export function ChatMeta({ lines, part }: { lines: Lines<ChatPart>; part(detail: ChatDetail): ReactNode }) {
  return lines.map((line) => (
    <span className="activity-meta" key={line.join()}>
      {keyed(detailsIn(line), part)}
    </span>
  ));
}

/** The details before and after the title, on the first line. */
export function besideTitle(lines: Lines<ChatPart>): { before: ChatDetail[]; after: ChatDetail[] } {
  const first = lines[0] ?? [];
  const at = first.indexOf("title");
  return { before: detailsIn(first.slice(0, Math.max(at, 0))), after: detailsIn(first.slice(at + 1)) };
}

/**
 * The lines of a chat in the activity list. An agent placed first keeps its mark on the left of them all. The state
 * always shows, right after the time or at the end of the title's line.
 */
export function ChatRowLines({
  lines,
  title,
  mark,
  part,
  state,
}: {
  lines: Lines<ChatPart>;
  title: ReactNode;
  mark: ReactNode;
  part(detail: ChatDetail): ReactNode;
  /** What the chat is doing, after its time when `withTime` is set. */
  state(withTime: boolean): ReactNode;
}) {
  const { before, after } = besideTitle(lines);
  const marked = before[0] === "agent";
  return (
    <>
      {marked ? (
        <span className="activity-mark" aria-hidden="true">
          {mark}
        </span>
      ) : null}
      <span className="activity-copy">
        <span className="activity-title">
          {keyed(marked ? before.slice(1) : before, part)}
          {title}
          {keyed(after, (detail) => (detail === "time" ? state(true) : part(detail)))}
          {after.includes("time") ? null : state(false)}
        </span>
        <ChatMeta lines={lines.slice(1)} part={part} />
      </span>
    </>
  );
}
