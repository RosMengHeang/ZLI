import type {
  PullRequestCheck,
  PullRequestInfo,
  PullRequestMergeResult,
  PullRequestUpdateResult,
  WorktreeProjection,
} from "@zli-v2/contracts";
import { lazy, type ReactNode, Suspense, useEffect, useRef, useState } from "react";

import { useRuntime } from "../runtime/RuntimeProvider.js";
import type { SessionMode } from "../sessions/sessions.js";
import { ConnectorLogo } from "../settings/connectorLogos.js";
import { requestSettings } from "../settings/openSettings.js";
import { checksView } from "../shell/overview.js";
import { Badge, type BadgeTone } from "../ui/Badge.js";
import { Button, IconButton } from "../ui/Button.js";
import { Icon, type IconName } from "../ui/Icon.js";
import { forgeWords, isSetupProblem } from "./forgeWords.js";
import { openExternalLink, useCopyFeedback } from "./links.js";
import { PullRequestComments } from "./PullRequestComments.js";
import { PullRequestDialog } from "./PullRequestDialog.js";
import { readCheckLog, setAutoMerge } from "./pullRequestClient.js";
import { recordPullRequest, refreshPullRequest, usePullRequestEntry } from "./pullRequestStore.js";
import { SendToAgentDialog } from "./SendToAgentDialog.js";
import { ShipDockHead, ShipDockPanel } from "./ShipDock.js";

const MergePullRequestDialog = lazy(() =>
  import("./MergePullRequestDialog.js").then((module) => ({ default: module.MergePullRequestDialog })),
);

const PublishDialog = lazy(() =>
  import("../forges/PublishDialog.js").then((module) => ({ default: module.PublishDialog })),
);

const ReviewPullRequestDialog = lazy(() =>
  import("./ReviewPullRequestDialog.js").then((module) => ({ default: module.ReviewPullRequestDialog })),
);

const stateLabel: Record<PullRequestInfo["state"], string> = { OPEN: "Open", CLOSED: "Closed", MERGED: "Merged" };
const stateTone: Record<PullRequestInfo["state"], BadgeTone> = { OPEN: "success", CLOSED: "neutral", MERGED: "info" };

const stateIcon: Record<PullRequestInfo["state"], IconName> = { OPEN: "pullRequest", CLOSED: "x", MERGED: "merge" };

function pullRequestStateLabel(pullRequest: PullRequestInfo): string {
  return pullRequest.state === "OPEN" && pullRequest.isDraft ? "Draft" : stateLabel[pullRequest.state];
}

/**
 * Worktrees whose Create pull request dialog is open. A reload can take this section away for a moment; the dialog
 * comes back with it.
 */
const createOpen = new Set<string>();

/**
 * The Pull request and Checks steps of the Changes panel: the branch's pull request when there is one, or the action
 * that creates it. Status comes from the shared store, which the shell keeps current; `checkKey` changes whenever the
 * panel refreshes, which checks again. It stays mounted while another step is open, so its dialogs do too.
 */
export function PullRequestSection({
  worktree,
  view,
  base,
  checkKey,
  reviewedAt,
  mergeOpen,
  onMergeOpen,
  onCommitFirst,
  onShowAgent,
  onMerged,
}: {
  worktree: WorktreeProjection;
  /** The step to draw; absent while another step is open. */
  view: "pr" | "checks" | undefined;
  /** Base branch the person chose for merging, if any; the dialog starts with it. */
  base: string | undefined;
  checkKey: number;
  /** When Changes last read the branch: an open, untouched Create dialog reads it again then. */
  reviewedAt?: string | undefined;
  /** The merge dialog also opens from the panel's menu, so the panel holds its state. */
  mergeOpen: boolean;
  onMergeOpen(open: boolean): void;
  onCommitFirst(): void;
  onShowAgent?: ((sessionId: string, mode: SessionMode) => void) | undefined;
  onMerged?: ((result: PullRequestMergeResult) => void) | undefined;
}) {
  const { bridge, dispatch } = useRuntime();
  const entry = usePullRequestEntry(worktree.worktreeId);
  const status = entry?.status;
  const checking = entry?.checking ?? false;
  const error = entry?.error;
  const [dialogOpen, setDialogShown] = useState(() => createOpen.has(worktree.worktreeId));
  const setDialogOpen = (open: boolean) => {
    if (open) createOpen.add(worktree.worktreeId);
    else createOpen.delete(worktree.worktreeId);
    setDialogShown(open);
  };
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [fixing, setFixing] = useState<readonly PullRequestCheck[]>();
  const [reviewOpen, setReviewOpen] = useState(false);
  const [turningOff, setTurningOff] = useState(false);
  const [publishOpen, setPublishOpen] = useState(false);
  const [linkError, setLinkError] = useState<string>();
  const [copyState, copy] = useCopyFeedback();
  const commitAfterClose = useRef(false);
  const worktreeId = worktree.worktreeId;

  // The panel's refresh button is an explicit ask: the answer is fetched again, even a fresh one.
  // biome-ignore lint/correctness/useExhaustiveDependencies: checkKey is the trigger to check again.
  useEffect(() => {
    setLinkError(undefined);
    void refreshPullRequest(dispatch, worktreeId, true);
  }, [dispatch, worktreeId, checkKey]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: another worktree has other comments.
  useEffect(() => {
    setCommentsOpen(false);
    setReviewOpen(false);
    setFixing(undefined);
  }, [worktreeId]);

  // The dialog gives focus back to the Create PR button as it closes, so the commit field is
  // focused only once that has happened.
  useEffect(() => {
    if (dialogOpen || !commitAfterClose.current) return;
    commitAfterClose.current = false;
    onCommitFirst();
  }, [dialogOpen, onCommitFirst]);

  const pullRequest = status?.pullRequest;
  const updated = (result: PullRequestUpdateResult) => {
    recordPullRequest(worktreeId, result.pullRequest);
    void refreshPullRequest(dispatch, worktreeId, true);
  };
  const turnOffAutoMerge = async () => {
    setTurningOff(true);
    setLinkError(undefined);
    try {
      updated(await setAutoMerge(dispatch, worktreeId, { enabled: false }));
    } catch (cause) {
      setLinkError(cause instanceof Error ? cause.message : "Auto-merge could not be turned off.");
    } finally {
      setTurningOff(false);
    }
  };
  const problem = linkError ?? error ?? status?.problem?.message;
  const canCreate = !!status && !status.problem && !error && pullRequest?.state !== "OPEN";
  const words = forgeWords(status?.forge);
  const { capabilities } = words;

  const open = pullRequest?.state === "OPEN";
  const checks = pullRequest?.checks && capabilities.checks ? pullRequest.checks : [];
  const fixable = open ? checks.filter((check) => check.state === "failed" && check.url) : [];
  const ready = checksSummary(checks).tone !== "danger" && !checks.some((check) => check.state === "pending");

  const setupCard = (icon: ReactNode, title: string, detail: string | undefined, actions: ReactNode) => (
    <>
      <ShipDockPanel>
        <div className="review-pr-setup" role="status">
          {icon}
          <div className="review-pr-setup-copy">
            <span className="review-pr-setup-title">{title}</span>
            <span className="review-pr-setup-detail">{detail}</span>
          </div>
        </div>
      </ShipDockPanel>
      <div className="step-dock-foot">
        <span className="step-dock-space" />
        {actions}
      </div>
    </>
  );

  const content = () => {
    if (status?.problem?.code === "no_origin" && !linkError && !error) {
      return setupCard(
        <span className="review-pr-setup-icon" aria-hidden="true">
          <Icon name="upload" size={14} />
        </span>,
        "Not on a forge yet",
        "Publish it to GitHub, GitLab or Gitea to open pull requests from here.",
        <Button size="sm" variant="primary" onClick={() => setPublishOpen(true)}>
          Publish
        </Button>,
      );
    }
    // Setup problems get their own card with the way out, instead of a CLI error in the row.
    if (status && isSetupProblem(status.problem) && !linkError && !error) {
      const unknown = status.problem?.code === "unknown_forge";
      return setupCard(
        unknown ? (
          <span className="review-pr-setup-icon" aria-hidden="true">
            <Icon name="globe" size={14} />
          </span>
        ) : (
          <ConnectorLogo id={words.kind} title={words.label} size={20} />
        ),
        unknown ? "Unknown forge" : `${words.label} isn't connected`,
        status.problem?.message,
        <>
          <Button
            variant="ghost"
            size="sm"
            icon="reload"
            aria-label="Check again"
            tooltip="Check again"
            loading={checking}
            onClick={() => void refreshPullRequest(dispatch, worktreeId, true)}
          />
          <Button size="sm" onClick={() => requestSettings("forges")}>
            Forges
          </Button>
        </>,
      );
    }
    if (checking && !status) {
      return (
        <ShipDockPanel>
          <span className="review-pr-state" role="status">
            <span className="spinner" aria-hidden="true" />
            Checking for a {words.noun}
          </span>
        </ShipDockPanel>
      );
    }
    const head = pullRequest
      ? view === "pr"
        ? `${words.Noun} ${words.sign}${pullRequest.number}`
        : pullRequest.state === "MERGED"
          ? "Merged"
          : pullRequest.state === "CLOSED"
            ? "Closed without merging"
            : checks.length > 0
              ? checksSummary(checks).text
              : `No checks on this ${words.noun}`
      : view === "pr"
        ? `No ${words.noun} yet`
        : "No checks yet";
    return (
      <>
        <ShipDockPanel>
          {problem ? (
            <span className="review-pr-state is-problem" role="alert" title={problem}>
              <Icon name="alert" size={13} />
              <span>{problem}</span>
            </span>
          ) : (
            <ShipDockHead
              title={head}
              note={
                pullRequest ? undefined : view === "checks" ? (
                  `They run once this branch has a ${words.noun}.`
                ) : (
                  <>
                    <span className="is-mono">{status?.branch ?? worktree.branch}</span> into{" "}
                    <span className="is-mono">{base ?? status?.defaults?.base ?? "the default branch"}</span>
                  </>
                )
              }
            />
          )}
          {pullRequest ? (
            <span className="review-pr-state">
              {status?.forge ? (
                <ConnectorLogo id={words.kind} title={words.label} size={14} />
              ) : (
                <Icon name="pullRequest" size={13} />
              )}
              {view === "checks" ? (
                <span className="review-pr-number">
                  {words.sign}
                  {pullRequest.number}
                </span>
              ) : null}
              <Badge
                tone={pullRequest.isDraft && open ? "quiet" : stateTone[pullRequest.state]}
                icon={pullRequest.isDraft && open ? "pencil" : stateIcon[pullRequest.state]}
              >
                {pullRequestStateLabel(pullRequest)}
              </Badge>
              {pullRequest.reviewDecision === "APPROVED" ? (
                <Badge tone="success" icon="check">
                  Approved
                </Badge>
              ) : pullRequest.reviewDecision === "CHANGES_REQUESTED" ? (
                <Badge tone="danger" icon="annotate">
                  Changes requested
                </Badge>
              ) : null}
              {open && pullRequest.autoMerge ? (
                <Badge tone="info" icon="merge">
                  Auto-merge is on
                </Badge>
              ) : null}
            </span>
          ) : null}
          {view === "checks" && checks.length > 0 ? (
            <PullRequestChecks
              checks={checksView(pullRequest)?.checks ?? checks}
              forge={words.label}
              single={fixable.length < 2}
              onFix={(check) => setFixing([check])}
            />
          ) : null}
          {view === "checks" && commentsOpen && open && capabilities.reviewThreads ? (
            <PullRequestComments key={worktreeId} worktree={worktree} checkKey={checkKey} onShowAgent={onShowAgent} />
          ) : null}
        </ShipDockPanel>
        <div className="step-dock-foot">
          {pullRequest ? (
            <>
              {view === "pr" ? (
                <IconButton
                  label={
                    copyState === "copied"
                      ? "Link copied"
                      : copyState === "failed"
                        ? "Copy failed"
                        : `Copy ${words.noun} link`
                  }
                  icon={copyState === "copied" ? "check" : "copy"}
                  size="sm"
                  onClick={() => copy(pullRequest.url)}
                />
              ) : null}
              <Button
                variant="ghost"
                size="sm"
                onClick={() =>
                  void openExternalLink(bridge, pullRequest.url).then((failure) => failure && setLinkError(failure))
                }
              >
                Open {words.short}
              </Button>
            </>
          ) : null}
          {view === "checks" && open && capabilities.reviewThreads ? (
            <Button
              variant="ghost"
              size="sm"
              aria-label="Review comments"
              aria-expanded={commentsOpen}
              onClick={() => setCommentsOpen((shown) => !shown)}
            >
              Comments
            </Button>
          ) : null}
          {view === "checks" && open && capabilities.review ? (
            <Button variant="ghost" size="sm" onClick={() => setReviewOpen(true)}>
              Review
            </Button>
          ) : null}
          <span className="step-dock-space" />
          {open && pullRequest?.autoMerge && capabilities.autoMerge ? (
            <Button
              variant="ghost"
              size="sm"
              aria-label="Turn off auto-merge"
              tooltip="Turn off auto-merge"
              loading={turningOff}
              onClick={() => void turnOffAutoMerge()}
            >
              Turn off
            </Button>
          ) : null}
          {problem ? (
            <Button
              size="sm"
              icon="reload"
              loading={checking}
              onClick={() => void refreshPullRequest(dispatch, worktreeId, true)}
            >
              Check again
            </Button>
          ) : view === "pr" && canCreate ? (
            <Button
              size="sm"
              variant={pullRequest ? "secondary" : "primary"}
              icon="pullRequest"
              onClick={() => setDialogOpen(true)}
            >
              Create {words.short}
            </Button>
          ) : view === "checks" && fixable.length > 0 ? (
            <Button size="sm" variant="primary" icon="message" onClick={() => setFixing(fixable)}>
              {fixable.length > 1 ? "Send all to agent" : "Send to agent"}
            </Button>
          ) : view === "checks" && open && !pullRequest.isDraft ? (
            <Button
              size="sm"
              variant={ready && pullRequest.reviewDecision !== "CHANGES_REQUESTED" ? "primary" : "secondary"}
              icon="merge"
              onClick={() => onMergeOpen(true)}
            >
              Merge {words.short}
            </Button>
          ) : null}
        </div>
      </>
    );
  };

  return (
    <>
      {view ? (
        <fieldset className="review-pr">
          <legend className="sr-only">{words.Noun}</legend>
          {content()}
        </fieldset>
      ) : null}
      {publishOpen ? (
        <Suspense fallback={null}>
          <PublishDialog
            worktree={worktree}
            onClose={() => setPublishOpen(false)}
            onPublished={() => void refreshPullRequest(dispatch, worktreeId, true)}
          />
        </Suspense>
      ) : null}
      {mergeOpen && pullRequest?.state === "OPEN" ? (
        <Suspense fallback={null}>
          <MergePullRequestDialog
            worktree={worktree}
            pullRequest={pullRequest}
            forge={status?.forge}
            onClose={() => onMergeOpen(false)}
            onMerged={(result) => {
              onMergeOpen(false);
              recordPullRequest(worktreeId, result.pullRequest);
              onMerged?.(result);
            }}
            onAutoMerge={(result) => {
              onMergeOpen(false);
              updated(result);
            }}
          />
        </Suspense>
      ) : null}
      {reviewOpen && pullRequest?.state === "OPEN" ? (
        <Suspense fallback={null}>
          <ReviewPullRequestDialog
            worktree={worktree}
            pullRequest={pullRequest}
            onClose={() => setReviewOpen(false)}
            onReviewed={(result) => {
              setReviewOpen(false);
              updated(result);
            }}
          />
        </Suspense>
      ) : null}
      {fixing && pullRequest ? (
        <FixCheckDialog
          worktree={worktree}
          pullRequest={pullRequest}
          checks={fixing}
          onClose={() => setFixing(undefined)}
          onShowAgent={onShowAgent}
        />
      ) : null}
      {dialogOpen ? (
        <Suspense fallback={null}>
          <PullRequestDialog
            worktree={worktree}
            base={base}
            forge={status?.forge}
            reloadKey={reviewedAt}
            onClose={() => setDialogOpen(false)}
            onCreated={(created) => recordPullRequest(worktreeId, created)}
            onCommitFirst={() => {
              commitAfterClose.current = true;
              setDialogOpen(false);
            }}
          />
        </Suspense>
      ) : null}
    </>
  );
}

const checkIcon: Record<PullRequestCheck["state"], "check" | "alert" | "loader" | "x"> = {
  passed: "check",
  failed: "alert",
  pending: "loader",
  skipped: "x",
};

export function checksSummary(checks: readonly PullRequestCheck[]): { text: string; tone: BadgeTone } {
  const failed = checks.filter((check) => check.state === "failed").length;
  const pending = checks.filter((check) => check.state === "pending").length;
  if (failed > 0) {
    return { text: `${failed} check${failed === 1 ? "" : "s"} failed`, tone: "danger" };
  }
  if (pending > 0) {
    return { text: `${pending} check${pending === 1 ? "" : "s"} running`, tone: "warning" };
  }
  const passed = checks.filter((check) => check.state === "passed").length;
  if (passed === 0) return { text: "No checks ran", tone: "neutral" };
  const skipped = checks.length - passed;
  return {
    text: skipped > 0 ? `${passed} passed, ${skipped} skipped` : `${passed} check${passed === 1 ? "" : "s"} passed`,
    tone: "success",
  };
}

/** The pull request's CI checks, each with a link and, when several failed, its own way to hand it to an agent. */
function PullRequestChecks({
  checks,
  forge,
  single,
  onFix,
}: {
  checks: readonly PullRequestCheck[];
  forge: string;
  /** One failure at most: the step's main button already sends it. */
  single: boolean;
  onFix(check: PullRequestCheck): void;
}) {
  const { bridge } = useRuntime();
  return (
    <ul className="pr-check-list" aria-label="Checks">
      {checks.map((check) => (
        <li className={`pr-check is-${check.state}`} key={`${check.workflow ?? ""}:${check.name}`}>
          <Icon name={checkIcon[check.state]} size={12} />
          <span className="pr-check-name" title={check.workflow ? `${check.workflow} · ${check.name}` : check.name}>
            {check.name}
          </span>
          {check.state === "failed" && check.url && !single ? (
            <Button variant="ghost" size="xs" onClick={() => onFix(check)}>
              Send to agent
            </Button>
          ) : null}
          <span className="pr-check-state">{check.state}</span>
          {check.url ? (
            <IconButton
              label={`Open ${check.name} on ${forge}`}
              tooltip="Open check"
              icon="externalLink"
              size="xs"
              iconSize={11}
              onClick={() => void openExternalLink(bridge, check.url ?? "")}
            />
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export function formatCheckMessage(
  check: PullRequestCheck,
  pullRequest: PullRequestInfo,
  branch: string,
  log: { excerpt: string; truncated: boolean },
): string {
  const intro = `The CI check "${check.name}"${check.workflow ? ` (workflow "${check.workflow}")` : ""} failed on pull request #${pullRequest.number} for the branch ${branch}.\n${check.url}\nPlease find the cause and fix it.`;
  if (!log.excerpt) return `${intro}\n\nThe job log had no readable output. Open the link above for details.`;
  return `${intro}\n\nOutput of the failed step${log.truncated ? " (earlier lines left out)" : ""}:\n\`\`\`text\n${log.excerpt}\n\`\`\``;
}

/** Lines kept from each failed step when several checks go in one message, so it stays a readable size. */
const LINES_PER_CHECK_IN_GROUP = 60;

/** One message for several failed checks: what failed and where, then the end of each failed step's output. */
export function formatChecksMessage(
  checks: readonly PullRequestCheck[],
  pullRequest: PullRequestInfo,
  branch: string,
  logs: readonly { excerpt: string; truncated: boolean }[],
): string {
  const intro = `${checks.length} CI checks failed on pull request #${pullRequest.number} for the branch ${branch}. Please find the cause of each and fix them.`;
  const sections = checks.map((check, index) => {
    const log = logs[index] ?? { excerpt: "", truncated: false };
    const heading = `## ${check.name}${check.workflow ? ` (workflow "${check.workflow}")` : ""}\n${check.url ?? ""}`;
    if (!log.excerpt) return `${heading}\n\nThe job log had no readable output. Open the link above for details.`;
    const lines = log.excerpt.split("\n");
    const kept = lines.slice(-LINES_PER_CHECK_IN_GROUP).join("\n");
    const cut = log.truncated || lines.length > LINES_PER_CHECK_IN_GROUP;
    return `${heading}\n\nOutput of the failed step${cut ? " (earlier lines left out)" : ""}:\n\`\`\`text\n${kept}\n\`\`\``;
  });
  return [intro, ...sections].join("\n\n");
}

/** Reads each failed step's log from GitHub, then lets the person send them to an agent as one fix task. */
function FixCheckDialog({
  worktree,
  pullRequest,
  checks,
  onClose,
  onShowAgent,
}: {
  worktree: WorktreeProjection;
  pullRequest: PullRequestInfo;
  checks: readonly PullRequestCheck[];
  onClose(): void;
  onShowAgent?: ((sessionId: string, mode: SessionMode) => void) | undefined;
}) {
  const { dispatch } = useRuntime();
  const [logs, setLogs] = useState<readonly { excerpt: string; truncated: boolean }[]>();
  const [preparing, setPreparing] = useState<string>();
  const [unread, setUnread] = useState<readonly string[]>([]);
  const urls = checks.map((check) => check.url ?? "").join("\n");

  useEffect(() => {
    let cancelled = false;
    const wanted = urls.split("\n");
    setPreparing(
      wanted.length === 1 ? "Reading the failed step's log from GitHub" : "Reading the failed steps' logs from GitHub",
    );
    const failures: string[] = [];
    // One at a time: several checks often share a run, and GitHub limits how fast logs are read.
    const read = async () => {
      const results: { excerpt: string; truncated: boolean }[] = [];
      for (const url of wanted) {
        try {
          results.push(await readCheckLog(dispatch, worktree.worktreeId, url));
        } catch (cause) {
          // The message is still useful without the log: it names the check and links to it.
          results.push({ excerpt: "", truncated: false });
          failures.push(cause instanceof Error ? cause.message : "The log could not be read.");
        }
      }
      return results;
    };
    void read().then((results) => {
      if (cancelled) return;
      setLogs(results);
      setUnread(failures);
      setPreparing(undefined);
    });
    return () => {
      cancelled = true;
    };
  }, [dispatch, worktree.worktreeId, urls]);

  const single = checks.length === 1 ? checks[0] : undefined;
  const message = !logs
    ? ""
    : single
      ? formatCheckMessage(single, pullRequest, worktree.branch, logs[0] ?? { excerpt: "", truncated: false })
      : formatChecksMessage(checks, pullRequest, worktree.branch, logs);
  const notice =
    unread.length === 0
      ? undefined
      : single
        ? `The log could not be read: ${unread[0]} The message links to the check instead.`
        : `${unread.length} of ${checks.length} logs could not be read. The message links to those checks instead.`;

  return (
    <Suspense fallback={null}>
      <SendToAgentDialog
        label={single ? "Send failed check" : "Send failed checks"}
        title={single ? `Fix ${single.name}` : `Fix ${checks.length} failed checks`}
        worktree={worktree}
        message={message}
        preparing={preparing}
        notice={notice}
        noAgentMessage={`No agent is running in ${worktree.branch}. Start one with New agent, then send the ${single ? "failed check" : "failed checks"}.`}
        onClose={onClose}
        onShowAgent={onShowAgent}
      />
    </Suspense>
  );
}
