import type {
  GitBranchesResult,
  ProjectProjection,
  PullRequestInfo,
  ReviewProjection,
  WorktreeProjection,
} from "@zli-v2/contracts";
import {
  type FocusEvent,
  type KeyboardEvent,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { OpenInButton } from "../files/OpenInButton.js";
import { MachineRow } from "../machines/MachineSwitcher.js";
import { BranchMenu } from "../review/BranchMenu.js";
import { trackDescription, trackText, useBranches } from "../review/branches.js";
import { changeTotals, stageStateOf } from "../review/changes.js";
import { openExternalLink } from "../review/links.js";

const MergePullRequestDialog = lazy(() =>
  import("../review/MergePullRequestDialog.js").then((module) => ({ default: module.MergePullRequestDialog })),
);

import { useOtherPullRequests } from "../review/PullRequestStack.js";
import { pushBranch, switchBranch } from "../review/pullRequestClient.js";
import { recordPullRequest, refreshPullRequest, usePullRequestEntry } from "../review/pullRequestStore.js";
import { useShippedPullRequests } from "../review/shippedPullRequests.js";
import { makeCommandId } from "../runtime/commandId.js";
import { useRuntime } from "../runtime/RuntimeProvider.js";
import {
  ChangesBlock,
  hasWork,
  type OverviewSource,
  PullRequestsBlock,
  RunningBody,
  useOverviewData,
} from "../shell/OverviewCards.js";
import { checksView } from "../shell/overview.js";
import { stopRunningEntry } from "../shell/running.js";
import { Button, IconButton } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";
import { SearchList, type SearchListItem } from "../ui/SearchList.js";
import type { AgentSession } from "./sessions.js";

/** Git answers a commit or a first read through the projection; past this the popover stops waiting. */
export const GIT_ANSWER_TIMEOUT_MS = 60_000;
const EDGE = 8;
/** How long a failed branch switch stays explained under the branch row. */
const BRANCH_ERROR_MS = 8_000;
const GAP = 6;

export type CommitPlan =
  | { kind: "commit"; push: boolean; staged: boolean }
  | { kind: "push"; reason: string }
  | { kind: "none"; reason: string; push: boolean };

/** The one Git action the popover offers, given the worktree's changes and branches. */
export function commitPlan(review: ReviewProjection | undefined, branches: GitBranchesResult | undefined): CommitPlan {
  // Until the branches are read, origin is assumed; a failed push says why.
  const origin = !branches || branches.remote.length > 0 || !!branches.defaultBranch;
  if (!review) return { kind: "none", reason: "Reading the changes.", push: origin };
  if (review.state === "conflicted") {
    return { kind: "none", reason: "Finish or abort the merge in Changes first.", push: origin };
  }
  const states = review.files.map(stageStateOf);
  const current = branches?.current;
  if (states.some((state) => state !== "committed")) {
    return {
      kind: "commit",
      push: origin && (!branches || !!current),
      staged: states.some((state) => state === "staged" || state === "partial"),
    };
  }
  const upstream = current ? branches?.details?.[current]?.upstream : undefined;
  if (branches && origin && current) {
    if (upstream && !upstream.gone && upstream.ahead > 0) {
      return { kind: "push", reason: trackDescription(upstream) ?? "Commits are waiting to be pushed." };
    }
    if (!upstream && !branches.remote.includes(current)) {
      return { kind: "push", reason: `${current} is not on origin yet.` };
    }
  }
  return { kind: "none", reason: "No changes to commit.", push: origin };
}

/** A long path keeps its last folders, which tell worktrees apart. */
export function shortPath(path: string, max = 34): string {
  if (path.length <= max) return path;
  const parts = path.split(/[\\/]/u);
  const separator = path.includes("\\") ? "\\" : "/";
  let tail = parts.pop() ?? "";
  while (parts.length > 0 && tail.length + (parts.at(-1)?.length ?? 0) + 2 <= max)
    tail = `${parts.pop()}${separator}${tail}`;
  return `…${separator}${tail.length > max - 2 ? tail.slice(-(max - 2)) : tail}`;
}

type Placement = { left: number; top: number; maxHeight: number };

/**
 * The tile's Environment button: where the agent works, its changes, its branch, and one Git action to
 * commit and push. Git work keeps going when the popover closes, and its result shows when it opens again.
 */
export function EnvironmentButton({
  worktree,
  review,
  noGit,
  onOpenChanges,
  onOpenPullRequest,
  card,
  onOpenUrl,
}: {
  worktree: WorktreeProjection;
  review: ReviewProjection | undefined;
  /** The project folder is not a Git repository. */
  noGit: boolean;
  onOpenChanges(): void;
  /** Shows the pull request in the side panel; without it the pull request opens on GitHub. */
  onOpenPullRequest?: (() => void) | undefined;
  /**
   * Shows the environment as a card pinned inside the tile instead of a popover. Chat mode uses it, so the
   * folder, branch, pull request, and changes stay in view while the person talks to the agent.
   */
  card?:
    | {
        open: boolean;
        host: HTMLElement | null;
        subAgentRef?: (host: HTMLDivElement | null) => void;
        onOpenChange(open: boolean): void;
        /** The tile is narrow; the card still floats over the chat. */
        overlay?: boolean | undefined;
        /** What the Running and Changes blocks read: the chat, its project, and the account it runs under. */
        session?: AgentSession | undefined;
        project?: ProjectProjection | undefined;
        accountName?: string | undefined;
        /** Other chats working in this same folder. A branch switch here moves them too. */
        sharedChats?: number | undefined;
        /**
         * Moves this chat alone to its own worktree on the branch, for a chat that has not started. With other
         * chats in the folder, picking a branch does this instead of checking the branch out under them.
         */
        onMoveToBranch?: ((branch: string) => Promise<string | undefined>) | undefined;
      }
    | undefined;
  /** Opens a local address from the Running group, in the browser panel. */
  onOpenUrl?: ((url: string) => void) | undefined;
}) {
  const { dispatch, bridge } = useRuntime();
  const [popoverOpen, setOpen] = useState(false);
  const open = card ? card.open : popoverOpen;
  const pullRequest = usePullRequestEntry(open && !noGit ? worktree.worktreeId : undefined)?.status?.pullRequest;
  const shippedPullRequests = useShippedPullRequests();
  const [commitOpen, setCommitOpen] = useState(false);
  const [branchList, setBranchList] = useState(false);
  const branchRowRef = useRef<HTMLButtonElement>(null);
  const [merging, setMerging] = useState(false);
  const [placement, setPlacement] = useState<Placement>();
  const [branchMenuOpen, setBranchMenuOpen] = useState(false);
  const [message, setMessage] = useState("");
  const [phase, setPhase] = useState<"committing" | "pushing">();
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<string>();
  /** Why the last branch switch failed. It sits under the branch row and goes away by itself. */
  const [branchError, setBranchError] = useState<string>();
  useEffect(() => {
    if (!branchError) return;
    const timer = window.setTimeout(() => setBranchError(undefined), BRANCH_ERROR_MS);
    return () => window.clearTimeout(timer);
  }, [branchError]);
  const [notice, setNotice] = useState<string>();
  /** A branch the person picked while other chats share the folder, waiting for them to confirm. */
  const [confirmBranch, setConfirmBranch] = useState<string>();
  const sharedChats = card?.sharedChats ?? 0;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const commitRef = useRef<{ since: string | undefined; push: boolean; timer: number }>(undefined);
  const branchState = useBranches(dispatch, worktree.worktreeId, (open || branchMenuOpen) && !noGit);
  const branches = branchState.branches;
  const worktreeId = worktree.worktreeId;
  const hasReview = !!review;

  const close = (returnFocus: boolean) => {
    setOpen(false);
    setPlacement(undefined);
    if (returnFocus) triggerRef.current?.focus();
  };

  useLayoutEffect(() => {
    if (!open || card) return;
    const anchor = triggerRef.current?.getBoundingClientRect();
    const popover = popoverRef.current;
    if (!anchor || !popover) return;
    const width = popover.offsetWidth;
    setPlacement({
      left: Math.max(EDGE, Math.min(anchor.right - width, window.innerWidth - width - EDGE)),
      top: anchor.bottom + GAP,
      maxHeight: Math.max(160, window.innerHeight - anchor.bottom - GAP - EDGE),
    });
  }, [open, card]);

  // The popover is measured while hidden, and hidden elements cannot take focus, so focus waits for placement.
  const placed = placement !== undefined;
  useLayoutEffect(() => {
    if (placed) popoverRef.current?.querySelector<HTMLElement>("button, input")?.focus({ preventScroll: true });
  }, [placed]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: close only sets state and reads refs, so opening is the only change.
  useEffect(() => {
    if (!open || card) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      close(false);
    };
    const onLeave = () => close(false);
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("resize", onLeave);
    window.addEventListener("blur", onLeave);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("resize", onLeave);
      window.removeEventListener("blur", onLeave);
    };
  }, [open, card]);

  // Opening the popover reads the uncommitted changes when nothing has read this worktree's changes yet.
  useEffect(() => {
    if (!open || noGit || hasReview) return;
    let live = true;
    setReading(true);
    const timer = window.setTimeout(() => {
      if (!live) return;
      setReading(false);
      setError("The changes could not be read. Open Changes to try again.");
    }, GIT_ANSWER_TIMEOUT_MS);
    const fail = (text: string) => {
      if (!live) return;
      window.clearTimeout(timer);
      setReading(false);
      setError(text);
    };
    dispatch({
      protocolVersion: 1,
      commandId: makeCommandId(),
      command: { type: "review.refresh", worktreeId, baseRef: "HEAD" },
    }).then(
      (response) => {
        if (!response) fail("The runtime is not connected.");
        else if (response.accepted === false) fail(response.error.message);
      },
      (cause: unknown) => fail(cause instanceof Error ? cause.message : "The changes could not be read."),
    );
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [open, noGit, hasReview, worktreeId, dispatch]);

  useEffect(() => {
    if (hasReview) setReading(false);
  }, [hasReview]);

  useEffect(
    () => () => {
      if (commitRef.current) window.clearTimeout(commitRef.current.timer);
    },
    [],
  );

  const push = async (afterCommit: boolean) => {
    setPhase("pushing");
    try {
      const result = await pushBranch(dispatch, worktreeId);
      setNotice(
        afterCommit ? `Committed and pushed ${result.branch} to origin.` : `Pushed ${result.branch} to origin.`,
      );
      void refreshPullRequest(dispatch, worktreeId, true);
      void branchState.reload();
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : "The push failed.";
      setError(afterCommit ? `Committed, but the push failed. ${reason}` : reason);
    } finally {
      setPhase(undefined);
    }
  };

  // The commit is done when Git sends back a new review for this worktree.
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a new review can finish a commit.
  useEffect(() => {
    const pending = commitRef.current;
    if (!pending || !review || review.updatedAt === pending.since) return;
    window.clearTimeout(pending.timer);
    commitRef.current = undefined;
    if (review.errorMessage) {
      setError(review.errorMessage);
      setPhase(undefined);
      return;
    }
    setMessage("");
    if (pending.push) void push(true);
    else {
      setNotice(`Committed to ${branches?.current ?? worktree.branch}.`);
      setPhase(undefined);
    }
  }, [review]);

  const plan = commitPlan(review, branches);
  const files = review?.files ?? [];
  const totals = changeTotals(files);

  const runAction = async (pushAfter?: boolean) => {
    if (phase) return;
    setError(undefined);
    setNotice(undefined);
    if (plan.kind === "push") {
      await push(false);
      return;
    }
    const text = message.trim();
    if (plan.kind !== "commit" || !text) return;
    setPhase("committing");
    const timer = window.setTimeout(() => {
      if (!commitRef.current) return;
      commitRef.current = undefined;
      setPhase(undefined);
      setError("Git has not answered the commit yet. Open Changes to see where it stands.");
    }, GIT_ANSWER_TIMEOUT_MS);
    commitRef.current = { since: review?.updatedAt, push: pushAfter ?? plan.push, timer };
    const failed = (reason: string) => {
      window.clearTimeout(timer);
      commitRef.current = undefined;
      setPhase(undefined);
      setError(reason);
    };
    try {
      const response = await dispatch({
        protocolVersion: 1,
        commandId: makeCommandId(),
        command: { type: "review.commit", worktreeId, message: text },
      });
      if (!response) failed("The runtime is not connected.");
      else if (response.accepted === false) failed(response.error.message);
    } catch (cause) {
      failed(cause instanceof Error ? cause.message : "The commit failed.");
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || card) return;
    event.preventDefault();
    event.stopPropagation();
    close(true);
  };

  const onBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (card) return;
    const next = event.relatedTarget;
    if (next instanceof Node && !popoverRef.current?.contains(next) && !triggerRef.current?.contains(next))
      close(false);
  };

  const local = worktree.kind === "checkout";
  const branchName = branches?.current ?? worktree.branch;
  const upstream = branches?.current ? branches.details?.[branches.current]?.upstream : undefined;
  const track = upstream?.gone ? "" : trackText(upstream);
  const actionLabel =
    phase === "committing"
      ? "Committing"
      : phase === "pushing"
        ? "Pushing"
        : plan.kind === "push"
          ? "Push"
          : !plan.push
            ? "Commit"
            : "Commit and push";
  const hint =
    plan.kind === "commit"
      ? `${plan.staged ? "Commits only the staged changes" : "Commits every change, new files included"}${
          plan.push ? ", then pushes the branch to origin." : ". There is no origin to push to."
        }`
      : plan.reason;

  const changesRow = (
    <button
      type="button"
      className="env-row is-action"
      title={
        review && review.baseRef !== "HEAD"
          ? `Changes against ${review.baseRef}. Opens Changes.`
          : "Uncommitted changes. Opens Changes."
      }
      onClick={() => {
        close(false);
        onOpenChanges();
      }}
    >
      <Icon name="diff" size={14} />
      <span className="env-row-label">Changes</span>
      <span className="env-row-end">
        {!review ? (
          reading ? (
            <>
              <span className="spinner" aria-hidden="true" />
              Reading
            </>
          ) : null
        ) : files.length === 0 ? (
          "None"
        ) : (
          <>
            <span className="env-add">+{totals.additions.toLocaleString("en-US")}</span>
            <span className="env-del">−{totals.deletions.toLocaleString("en-US")}</span>
          </>
        )}
      </span>
      <Icon name="chevronRight" size={13} />
    </button>
  );
  const branchRow = (
    <button
      type="button"
      className="env-row is-action"
      aria-haspopup="dialog"
      aria-label={`Branch ${branchName}`}
      title="Switch, create, rename, or delete branches"
      onClick={() => {
        close(false);
        setBranchMenuOpen(true);
      }}
    >
      <Icon name="branch" size={14} />
      <span className="env-row-label is-mono">{branchName}</span>
      {track ? (
        <span className="env-row-end" title={trackDescription(upstream)}>
          {track}
        </span>
      ) : null}
      <Icon name="chevronDown" size={13} />
    </button>
  );
  const checks = checksView(pullRequest);
  const pullRequestState = pullRequest
    ? pullRequest.isDraft
      ? "Draft"
      : pullRequest.state === "OPEN"
        ? "Open"
        : pullRequest.state === "MERGED"
          ? "Merged"
          : "Closed"
    : "";
  const pullRequestRow = pullRequest ? (
    <button
      type="button"
      className="env-row is-action env-pr"
      title={`Open pull request #${pullRequest.number} on GitHub`}
      onClick={() => {
        void openExternalLink(bridge, pullRequest.url).then((failure) => {
          if (failure) setError(failure);
        });
      }}
    >
      <Icon name="pullRequest" size={14} />
      <span className="env-row-label">
        <span className="is-mono">#{pullRequest.number}</span>{" "}
        <span className={`env-pr-state is-${pullRequestState.toLowerCase()}`}>{pullRequestState}</span>
      </span>
      {checks ? (
        <span className={`env-row-end env-checks is-${checks.tone}`} title={`Checks ${checks.headline}`}>
          <Icon name={checks.tone === "failed" ? "alert" : checks.tone === "pending" ? "loader" : "check"} size={12} />
          {checks.count}
        </span>
      ) : null}
      <Icon name="externalLink" size={12} />
    </button>
  ) : null;
  const commitForm = (
    <>
      <div className="env-commit">
        {plan.kind === "commit" ? (
          <input
            className="input input-sm"
            aria-label="Commit message"
            placeholder="Commit message"
            value={message}
            disabled={!!phase}
            onChange={(event) => setMessage(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || !message.trim()) return;
              event.preventDefault();
              void runAction();
            }}
          />
        ) : null}
        <Button
          variant={plan.kind === "none" ? "secondary" : "primary"}
          size="sm"
          icon={plan.kind === "push" ? "upload" : "commit"}
          loading={!!phase}
          disabled={plan.kind === "none" || (plan.kind === "commit" && !message.trim())}
          onClick={() => void runAction()}
        >
          {actionLabel}
        </Button>
      </div>
      {error ? (
        <p className="inline-error env-line" role="alert">
          <Icon name="alert" size={13} />
          <span>{error}</span>
        </p>
      ) : notice ? (
        <p className="env-line is-done" role="status">
          <Icon name="check" size={13} />
          <span>{notice}</span>
        </p>
      ) : (
        <p className="env-line">{hint}</p>
      )}
    </>
  );
  const noGitLine = <p className="env-line">This folder is not a Git repository, so it has no changes or branches.</p>;
  const body = (
    <>
      <div className="env-row" title={worktree.path}>
        <Icon name={local ? "monitor" : "folderTree"} size={14} />
        <span className="env-row-text">
          <span className="env-row-label">{local ? "Local" : "Worktree"}</span>
          <span className="env-row-detail">{shortPath(worktree.path)}</span>
        </span>
      </div>
      {noGit ? (
        noGitLine
      ) : (
        <>
          {changesRow}
          {branchRow}
          {pullRequestRow}
          {commitForm}
        </>
      )}
    </>
  );

  // ---------- The card's rows ----------

  /**
   * Checks the branch out in this folder. Other chats in the folder would move with it, so a chat that has not
   * started gets its own worktree on the branch instead, and a running one asks first.
   */
  const switchTo = async (name: string, confirmed = false) => {
    setError(undefined);
    setBranchError(undefined);
    setNotice(undefined);
    if (sharedChats > 0 && card?.onMoveToBranch) {
      setConfirmBranch(undefined);
      const failure = await card.onMoveToBranch(name);
      if (failure) setBranchError(failure);
      return;
    }
    if (sharedChats > 0 && !confirmed) {
      setConfirmBranch(name);
      return;
    }
    setConfirmBranch(undefined);
    try {
      branchState.apply(await switchBranch(dispatch, worktreeId, name));
      void refreshPullRequest(dispatch, worktreeId, true);
      if (review) {
        void dispatch({
          protocolVersion: 1,
          commandId: makeCommandId(),
          command: { type: "review.refresh", worktreeId, baseRef: review.baseRef },
        }).catch(() => undefined);
      }
    } catch (cause) {
      setBranchError(cause instanceof Error ? cause.message : `${name} could not be checked out.`);
    }
  };

  /** The branch row opens a dropdown of this repository's branches, filtered as the person types. */
  const branchItems: SearchListItem[] = [...(branches?.local ?? [])]
    .sort((left, right) => (left === branchName ? -1 : right === branchName ? 1 : left.localeCompare(right)))
    .map((name) => {
      const elsewhere = name === branchName ? undefined : branches?.details?.[name]?.worktreePath;
      return {
        id: name,
        label: name,
        icon: "branch",
        checked: name === branchName,
        disabled: !!elsewhere,
        detail: elsewhere ? `In ${shortPath(elsewhere, 30)}` : undefined,
        title: elsewhere ? `Checked out in ${elsewhere}, so it cannot be checked out here too.` : undefined,
      };
    });
  const closeBranchList = useCallback((returnFocus: boolean) => {
    setBranchList(false);
    if (returnFocus) branchRowRef.current?.focus();
  }, []);

  const cardBranchRow = (
    <button
      ref={branchRowRef}
      type="button"
      className={`env-row is-action${branchList ? " is-open" : ""}`}
      aria-haspopup="listbox"
      aria-expanded={branchList}
      aria-label={`Branch ${branchName}. Switch branch`}
      onClick={() => {
        setBranchError(undefined);
        setBranchList((value) => !value);
      }}
    >
      <Icon name="branch" size={14} />
      <span className="env-row-label is-mono">{branchName}</span>
      {track ? (
        <span className="env-row-end env-track" title={trackDescription(upstream)}>
          {track}
        </span>
      ) : null}
      <Icon name="chevronDown" size={13} />
    </button>
  );

  const openOnGitHub = () => {
    if (!pullRequest) return;
    void openExternalLink(bridge, pullRequest.url).then((failure) => {
      if (failure) setError(failure);
    });
  };
  const mergeable = pullRequest?.state === "OPEN" && !pullRequest.isDraft;
  // Beside the branch's own pull request.
  const mergeButton =
    pullRequest && mergeable ? (
      <Button
        variant="secondary"
        size="xs"
        icon="merge"
        disabled={!!pullRequest.autoMerge}
        title={pullRequest.autoMerge ? "Auto-merge is on. GitHub merges it once checks pass." : undefined}
        onClick={() => setMerging(true)}
      >
        {pullRequest.autoMerge ? "Auto-merge on" : "Merge"}
      </Button>
    ) : undefined;
  // Commit and push: the row says what is waiting, and opening it says exactly what the button will do.
  const ahead = upstream && !upstream.gone ? upstream.ahead : 0;
  const fileCount = files.length;
  // The files to commit are counted right above the row, so only what waits to be pushed is said here.
  const pushSummary = plan.kind !== "push" ? "" : ahead > 0 ? `${ahead} to push` : "Not on origin";
  const commitTitle = plan.kind === "push" ? "Push" : plan.push ? "Commit & push" : "Commit";
  const commitExplain =
    plan.kind === "commit"
      ? `Saves ${plan.staged ? "the staged changes" : `all ${fileCount} changed ${fileCount === 1 ? "file" : "files"}`} as one commit on ${branchName}${plan.push ? ", then sends it to origin." : ". There is no origin to send it to."}`
      : plan.kind === "push"
        ? `${plan.reason} Sends ${branchName} to origin so others, and a pull request, can see it.`
        : plan.reason;
  const commitShown = (commitOpen && plan.kind !== "none") || !!phase || !!error || !!notice;
  const commitRowShown = plan.kind !== "none" || !!phase;
  const cardCommit =
    commitRowShown || commitShown ? (
      <div className="env-commit-slot">
        {commitRowShown ? (
          <button
            type="button"
            className="env-row is-action env-commit-row"
            aria-expanded={commitShown}
            onClick={() => setCommitOpen((value) => !value)}
          >
            <Icon name={plan.kind === "push" ? "upload" : "commit"} size={14} />
            <span className="env-row-label">{commitTitle}</span>
            {pushSummary ? <span className="zli-pill env-commit-count is-working">{pushSummary}</span> : null}
            <Icon name={commitShown ? "chevronDown" : "chevronRight"} size={13} />
          </button>
        ) : null}
        {commitShown ? (
          <div className="env-commit-panel">
            {plan.kind === "commit" ? (
              <input
                className="input input-sm env-commit-message"
                aria-label="Commit message"
                placeholder="Describe what changed"
                value={message}
                disabled={!!phase}
                onChange={(event) => setMessage(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || !message.trim()) return;
                  event.preventDefault();
                  void runAction();
                }}
              />
            ) : null}
            {error ? (
              <p className="inline-error env-line" role="alert">
                <Icon name="alert" size={13} />
                <span>{error}</span>
              </p>
            ) : notice && !phase ? (
              <p className="env-line is-done" role="status">
                <Icon name="check" size={13} />
                <span>{notice}</span>
              </p>
            ) : (
              <p className="env-line">{commitExplain}</p>
            )}
            {plan.kind === "none" ? null : (
              <div className="env-commit-actions">
                <Button
                  variant="primary"
                  size="sm"
                  icon={plan.kind === "push" ? "upload" : "commit"}
                  loading={!!phase}
                  disabled={plan.kind === "commit" && !message.trim()}
                  onClick={() => void runAction()}
                >
                  {phase === "committing"
                    ? "Committing"
                    : phase === "pushing"
                      ? "Pushing"
                      : plan.kind === "push"
                        ? "Push to origin"
                        : commitTitle}
                </Button>
                {plan.kind === "commit" && plan.push && !phase ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={!message.trim()}
                    title="Commit without pushing"
                    onClick={() => void runAction(false)}
                  >
                    Commit only
                  </Button>
                ) : null}
              </div>
            )}
          </div>
        ) : null}
      </div>
    ) : undefined;

  // The branch sits with the folder and the machine: together they are where the chat works.
  const cardBranch = noGit ? (
    noGitLine
  ) : (
    <>
      {cardBranchRow}
      {confirmBranch ? (
        <div className="env-line env-branch-confirm" role="alert">
          <Icon name="alert" size={13} />
          <span>
            {sharedChats === 1 ? "1 other chat works" : `${sharedChats} other chats work`} in this folder. Switching to{" "}
            <span className="is-mono">{confirmBranch}</span> moves {sharedChats === 1 ? "it" : "them"} too. To keep{" "}
            {sharedChats === 1 ? "it" : "them"} where {sharedChats === 1 ? "it is" : "they are"}, start a new chat in a
            worktree on that branch.
          </span>
          <span className="env-branch-confirm-actions">
            <Button size="xs" variant="ghost" onClick={() => setConfirmBranch(undefined)}>
              Cancel
            </Button>
            <Button size="xs" variant="secondary" onClick={() => void switchTo(confirmBranch, true)}>
              Switch anyway
            </Button>
          </span>
        </div>
      ) : null}
      {branchError ? (
        <p className="inline-error env-line env-branch-error" role="alert">
          <Icon name="alert" size={13} />
          <span>{branchError}</span>
          <IconButton
            icon="x"
            size="xs"
            iconSize={12}
            label="Dismiss"
            tooltip="Dismiss"
            onClick={() => setBranchError(undefined)}
          />
        </p>
      ) : null}
    </>
  );
  const folderLabel = worktree.path.split(/[\\/]/u).filter(Boolean).at(-1) ?? worktree.path;

  return (
    <>
      <IconButton
        ref={triggerRef}
        label="Environment"
        tooltip={
          card
            ? card.open
              ? "Hide the environment card"
              : "Show the environment card: folder, branch, and changes"
            : "Environment: folder, changes, and branch"
        }
        icon="monitor"
        size="sm"
        iconSize={13}
        aria-haspopup={card ? undefined : "dialog"}
        aria-expanded={open}
        className={card?.open ? "is-on" : undefined}
        onClick={() => {
          if (card) card.onOpenChange(!card.open);
          else if (open) close(false);
          else setOpen(true);
        }}
      />
      {open && !card
        ? createPortal(
            <div
              ref={popoverRef}
              className="popover env-popover"
              role="dialog"
              aria-label="Environment"
              style={placement ?? { left: 0, top: 0, visibility: "hidden" }}
              onKeyDown={onKeyDown}
              onBlur={onBlur}
            >
              <p className="popover-title">Environment</p>
              {body}
            </div>,
            document.body,
          )
        : null}
      {open && card?.host
        ? createPortal(
            <section className="env-card" aria-label="Chat overview">
              {card.overlay ? (
                <IconButton
                  className="env-card-close"
                  label="Close"
                  tooltip="Close the computer column"
                  icon="x"
                  size="sm"
                  iconSize={14}
                  onClick={() => {
                    card.onOpenChange(false);
                    triggerRef.current?.focus();
                  }}
                />
              ) : null}
              {/*
                One Environment well of white blocks: where the chat works, what runs for it, then what it changed,
                with Commit & push and its pull requests.
              */}
              <section className="zli-well env-panel" aria-label="Environment">
                <div className="zli-block env-block env-place">
                  <div className="env-where" title={worktree.path}>
                    <Icon name="folder" size={14} className="env-where-icon" />
                    <span className="env-where-text">
                      <span className="env-where-name">{folderLabel}</span>
                      {local ? (
                        <span className="env-where-path is-mono">{shortPath(worktree.path)}</span>
                      ) : (
                        <span className="env-where-path">
                          {card.project ? `Worktree of ${card.project.name}` : "Worktree"}
                        </span>
                      )}
                    </span>
                    <OpenInButton worktreeId={worktreeId} onError={setError} />
                  </div>
                  <MachineRow machine={bridge?.machine} onError={setError} />
                  {cardBranch}
                </div>
                <EnvironmentRunning
                  source={{
                    worktree,
                    review,
                    project: card.project,
                    session: card.session,
                    accountName: card.accountName,
                  }}
                  onOpenUrl={onOpenUrl}
                />
                {noGit ? null : (
                  <EnvironmentChanges
                    source={{
                      worktree,
                      review,
                      project: card.project,
                      session: card.session,
                      accountName: card.accountName,
                    }}
                    shipped={card.session ? shippedPullRequests.get(card.session.sessionId) : undefined}
                    pullRequestAction={mergeButton}
                    commit={cardCommit}
                    reading={reading}
                    onOpen={(pane) => {
                      if (pane === "review") onOpenChanges();
                      else if (onOpenPullRequest) onOpenPullRequest();
                      else openOnGitHub();
                    }}
                  />
                )}
                <div ref={card.subAgentRef} style={{ display: "contents" }} />
              </section>
            </section>,
            card.host,
          )
        : null}
      {branchList ? (
        <SearchList
          anchorRef={branchRowRef}
          label="Branches"
          placeholder="Search branches"
          items={branchItems}
          status={branches ? undefined : (branchState.error ?? "Reading branches…")}
          actions={[
            {
              id: "manage",
              label: "New, rename, or delete a branch",
              icon: "plus",
              run: () => {
                closeBranchList(false);
                setBranchMenuOpen(true);
              },
            },
          ]}
          onPick={(name) => {
            closeBranchList(true);
            if (name !== branchName) void switchTo(name);
          }}
          onClose={closeBranchList}
        />
      ) : null}
      {merging && pullRequest ? (
        <Suspense fallback={null}>
          <MergePullRequestDialog
            worktree={worktree}
            pullRequest={pullRequest}
            onClose={() => setMerging(false)}
            onMerged={(result) => {
              setMerging(false);
              recordPullRequest(worktreeId, result.pullRequest);
              setNotice(`Merged #${result.pullRequest.number}.`);
              void refreshPullRequest(dispatch, worktreeId, true);
              void branchState.reload();
            }}
            onAutoMerge={(result) => {
              setMerging(false);
              recordPullRequest(worktreeId, result.pullRequest);
            }}
          />
        </Suspense>
      ) : null}
      {branchMenuOpen ? (
        <BranchMenu
          worktree={worktree}
          branches={branches}
          onClose={() => {
            setBranchMenuOpen(false);
            triggerRef.current?.focus();
          }}
          onChanged={(result, _text, done) => {
            branchState.apply(result);
            setError(undefined);
            // The branch row shows the change; no message under Commit for it.
            setNotice(undefined);
            if (done) {
              setBranchMenuOpen(false);
              triggerRef.current?.focus();
            }
            if (review) {
              void dispatch({
                protocolVersion: 1,
                commandId: makeCommandId(),
                command: { type: "review.refresh", worktreeId, baseRef: review.baseRef },
              }).catch(() => undefined);
            }
            void refreshPullRequest(dispatch, worktreeId, true);
          }}
        />
      ) : null}
    </>
  );
}

/**
 * What runs for the chat, such as a dev server or an app an agent started, shown only while something runs. Read
 * here, not in the button, so usage and server checks do not re-render the whole card.
 */
function EnvironmentRunning({
  source,
  onOpenUrl,
}: {
  source: OverviewSource;
  onOpenUrl: ((url: string) => void) | undefined;
}) {
  const { bridge, dispatch } = useRuntime();
  const { running } = useOverviewData(source);
  if (running.length === 0) return null;
  const openOutside = (url: string) => {
    if (bridge) void openExternalLink(bridge, url);
  };
  return (
    <div className="zli-block env-block env-card-extra">
      <header className="env-block-head">
        <h3 className="env-block-title">Running</h3>
      </header>
      <RunningBody
        entries={running}
        onOpenUrl={onOpenUrl ?? openOutside}
        onStop={(entry) => stopRunningEntry(dispatch, entry)}
      />
    </div>
  );
}

const NO_CHANGES: NonNullable<ReturnType<typeof useOverviewData>["changes"]> = {};

/**
 * The changes and the pull requests, read here so usage and pull request updates do not re-render the whole card.
 * Changes gives way to the pull requests when nothing waits to be committed or pushed.
 */
function EnvironmentChanges({
  source,
  shipped,
  pullRequestAction,
  commit,
  reading,
  onOpen,
}: {
  source: OverviewSource;
  /** The pull request the chat merged or closed, kept with it. */
  shipped: PullRequestInfo | undefined;
  pullRequestAction: ReactNode;
  commit: ReactNode;
  reading: boolean;
  onOpen(pane: "review" | "pullRequest"): void;
}) {
  const { bridge } = useRuntime();
  const { changes } = useOverviewData(source);
  const others = useOtherPullRequests(source.session, shipped, changes?.pullRequest?.number);
  // Before Git answers there is nothing to say about the changes, but the chat's pull requests may be known.
  if (!changes && !commit && others.length === 0) return null;
  const shown = changes ?? NO_CHANGES;
  const hasPullRequests = !!shown.pullRequest || others.length > 0;
  return (
    <>
      {hasWork(shown, commit) || !hasPullRequests ? (
        <ChangesBlock changes={shown} reading={reading} commit={commit} onOpen={() => onOpen("review")} />
      ) : null}
      <PullRequestsBlock
        own={shown.pullRequest}
        others={others}
        action={pullRequestAction}
        onOpen={() => onOpen("pullRequest")}
        onOpenLink={(url) => {
          if (bridge) void openExternalLink(bridge, url);
        }}
      />
    </>
  );
}
