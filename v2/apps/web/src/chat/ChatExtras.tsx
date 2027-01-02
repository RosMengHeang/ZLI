import type { PullRequestInfo } from "@zli-v2/contracts";
import { useState } from "react";

import { openExternalLink } from "../review/links.js";
import { usePullRequestEntry } from "../review/pullRequestStore.js";
import { useRuntime } from "../runtime/RuntimeProvider.js";
import { Button, IconButton } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";

/* ---------- Picking up after a cut ---------- */

/** The chat stopped in the middle of a task, for example when the app closed. One click carries on. */
export function ContinueRow({
  onContinue,
  onRegenerate,
}: {
  onContinue(): void;
  /** Sends the person's last message again instead of picking up the cut-off reply. */
  onRegenerate?: (() => void) | undefined;
}) {
  return (
    <div className="chat-continue">
      <span className="chat-continue-line" aria-hidden="true" />
      <Button size="xs" variant="secondary" icon="play" onClick={onContinue}>
        Continue
      </Button>
      {onRegenerate ? (
        <Button size="xs" variant="ghost" icon="reload" onClick={onRegenerate}>
          Regenerate
        </Button>
      ) : null}
      <span className="chat-continue-line" aria-hidden="true" />
    </div>
  );
}

/* ---------- Follow-ups ---------- */

const BULLET = /^\s*(?:[-*•]|\d+[.)])\s+(.+)$/u;

/** The suggestions of the latest reply as cards: do one here, or start it as its own chat. */
export function FollowUps({
  items,
  onHere,
  onNewChat,
}: {
  items: readonly string[];
  onHere(task: string): void;
  onNewChat?: ((task: string) => void) | undefined;
}) {
  return (
    <section className="follow-ups" aria-label="Suggested next steps">
      {items.map((item) => (
        <div className="follow-up" key={item}>
          <Icon name="sparkle" size={12} />
          <span className="follow-up-text" title={item}>
            {item}
          </span>
          <span className="follow-up-actions">
            <Button size="xs" variant="ghost" onClick={() => onHere(item)}>
              Do it here
            </Button>
            {onNewChat ? (
              <Button size="xs" variant="ghost" icon="squarePen" onClick={() => onNewChat(item)}>
                New chat
              </Button>
            ) : null}
          </span>
        </div>
      ))}
    </section>
  );
}

/* ---------- Review findings ---------- */

export type ReviewFinding = { file: string; line?: number; text: string };

const FINDING_REF = /`?((?:[\w@.-]+\/)*[\w@.-]+\.[A-Za-z0-9]{1,6})(?::(\d+)(?:[-–]\d+)?)?`?/u;

/**
 * The findings of a review reply: its list items that name a file, such as "- `src/app.ts:12` misses a null
 * check". Two or more make a review; fewer is an ordinary answer.
 */
export function reviewFindings(text: string): ReviewFinding[] {
  const findings: ReviewFinding[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const bullet = BULLET.exec(line);
    if (!bullet?.[1]) continue;
    const ref = FINDING_REF.exec(bullet[1]);
    if (!ref?.[1]?.includes(".")) continue;
    const rest = bullet[1]
      .replace(ref[0], "")
      .replace(/^[\s:—–-]+/u, "")
      .replace(/\*\*|__|`/gu, "")
      .trim();
    if (rest.length < 4) continue;
    findings.push({ file: ref[1], ...(ref[2] ? { line: Number(ref[2]) } : {}), text: rest });
    if (findings.length === 30) break;
  }
  return findings.length >= 2 ? findings : [];
}

/** A review's findings grouped by file, with a fix for one or for all. */
export function ReviewCard({
  findings,
  onFixAll,
  onFixOne,
  onOpenFile,
}: {
  findings: readonly ReviewFinding[];
  onFixAll(): void;
  onFixOne(finding: ReviewFinding): void;
  onOpenFile?: ((path: string) => void) | undefined;
}) {
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const keyOf = (finding: ReviewFinding) => `${finding.file}:${finding.line ?? ""}:${finding.text}`;
  const open = findings.filter((finding) => !dismissed.has(keyOf(finding)));
  const files = [...new Set(open.map((finding) => finding.file))];
  if (open.length === 0) return null;
  return (
    <section className="review-card" aria-label="Review findings">
      <header className="review-card-head">
        <Icon name="eye" size={13} />
        <span className="review-card-title">
          Review · {open.length} {open.length === 1 ? "finding" : "findings"} in {files.length}{" "}
          {files.length === 1 ? "file" : "files"}
        </span>
        <Button size="xs" variant="primary" icon="wrench" onClick={onFixAll}>
          Fix all
        </Button>
      </header>
      {files.map((file) => (
        <div className="review-card-file" key={file}>
          <button
            type="button"
            className="review-card-file-name"
            disabled={!onOpenFile}
            onClick={() => onOpenFile?.(file)}
            title={onOpenFile ? `Open ${file}` : file}
          >
            <Icon name="file" size={11} />
            {file}
          </button>
          <ul>
            {open
              .filter((finding) => finding.file === file)
              .map((finding) => (
                <li key={keyOf(finding)} className="review-finding">
                  {finding.line ? <span className="review-finding-line">{finding.line}</span> : null}
                  <span className="review-finding-text">{finding.text}</span>
                  <span className="review-finding-actions">
                    <Button size="xs" variant="ghost" onClick={() => onFixOne(finding)}>
                      Fix this one
                    </Button>
                    <IconButton
                      label="Dismiss this finding"
                      tooltip="Dismiss"
                      icon="x"
                      size="xs"
                      iconSize={10}
                      onClick={() => setDismissed((current) => new Set(current).add(keyOf(finding)))}
                    />
                  </span>
                </li>
              ))}
          </ul>
        </div>
      ))}
    </section>
  );
}

/* ---------- The branch's pull request ---------- */

type ChecksSummary = {
  state: "passed" | "failed" | "pending" | "none";
  failed: number;
  passed: number;
  total: number;
};

export function checksSummary(pullRequest: PullRequestInfo): ChecksSummary {
  const checks = (pullRequest.checks ?? []).filter((check) => check.state !== "skipped");
  const failed = checks.filter((check) => check.state === "failed").length;
  const passed = checks.filter((check) => check.state === "passed").length;
  const total = checks.length;
  if (total === 0) return { state: "none", failed: 0, passed: 0, total: 0 };
  if (failed > 0) return { state: "failed", failed, passed, total };
  if (checks.some((check) => check.state === "pending")) return { state: "pending", failed: 0, passed, total };
  return { state: "passed", failed: 0, passed, total };
}

/**
 * The pull request of the chat's branch, as a chip under the message box: its checks, and a way to have the agent
 * fix the ones that fail. Absent until the branch has an open pull request.
 */
export function PullRequestStrip({
  worktreeId,
  displayName,
  onAsk,
}: {
  worktreeId: string | undefined;
  displayName: string;
  onAsk?: ((text: string) => void) | undefined;
}) {
  const { bridge } = useRuntime();
  const entry = usePullRequestEntry(worktreeId);
  const pullRequest = entry?.status?.pullRequest;
  if (!pullRequest || pullRequest.state === "CLOSED") return null;
  const checks = checksSummary(pullRequest);
  const merged = pullRequest.state === "MERGED";
  const failedNames = (pullRequest.checks ?? []).filter((check) => check.state === "failed").map((check) => check.name);
  const state = merged
    ? "Merged"
    : checks.state === "failed"
      ? `${checks.passed}/${checks.total} checks passed, ${checks.failed} failed`
      : checks.state === "pending"
        ? `${checks.passed}/${checks.total} checks passed, the rest running`
        : checks.state === "passed"
          ? `${checks.passed}/${checks.total} checks passed`
          : pullRequest.isDraft
            ? "Draft"
            : "Open";
  // The number and a dot for the checks; the title and the state of the checks show on hover.
  return (
    <span className={`pr-chip is-${merged ? "merged" : checks.state}`}>
      <button
        type="button"
        className="pr-chip-open"
        data-tooltip={`${pullRequest.title ?? "Pull request"} · ${state}`}
        aria-label={`Open #${pullRequest.number} on GitHub, ${state}`}
        onClick={() => {
          if (bridge) void openExternalLink(bridge, pullRequest.url);
        }}
      >
        <Icon name={merged ? "merge" : "pullRequest"} size={12} />
        <span className="pr-chip-number">#{pullRequest.number}</span>
        <span className="pr-chip-dot" aria-hidden="true" />
        {!merged && checks.state !== "none" ? (
          <span className="pr-chip-checks" aria-hidden="true">
            {checks.passed}/{checks.total}
          </span>
        ) : null}
      </button>
      {!merged && checks.state === "failed" && onAsk ? (
        <IconButton
          label="Fix failing checks"
          tooltip={`Ask ${displayName} to fix ${failedNames.join(", ")}`}
          icon="wrench"
          size="xs"
          onClick={() =>
            onAsk(
              `The pull request's checks failed: ${failedNames.join(", ")}. Find out why with gh, fix it, and push.`,
            )
          }
        />
      ) : null}
    </span>
  );
}
