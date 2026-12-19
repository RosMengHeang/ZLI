import type { ForgeInfo, PullRequestInfo } from "@zli-v2/contracts";
import { useState } from "react";

import { Markdown } from "../chat/Markdown.js";
import { useRuntime } from "../runtime/RuntimeProvider.js";
import { checksView } from "../shell/overview.js";
import { Button, IconButton } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";
import { openExternalLink } from "./links.js";
import { pullRequestState, updatedPhrase } from "./PullRequestPane.js";
import { checksSummary } from "./PullRequestSection.js";

import "./review.css";

/**
 * A pull request no worktree has checked out: what it is, its description and checks, read from the list. Its
 * code and review threads need a checkout, so the one action here makes one and opens a chat in it.
 */
export function RepositoryPullRequestPane({
  pullRequest,
  forge,
  onWorkOn,
}: {
  pullRequest: PullRequestInfo;
  forge?: ForgeInfo | undefined;
  /** Checks the pull request out in a worktree and opens a chat there; resolves with a failure to show. */
  onWorkOn(): Promise<string | undefined>;
}) {
  const { bridge } = useRuntime();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string>();

  const forgeName = forge?.label ?? "GitHub";
  const mark = forge?.kind === "gitlab" ? "!" : "#";
  const state = pullRequestState(pullRequest);
  const checks = pullRequest.checks ?? [];
  const summary = checks.length > 0 ? checksSummary(checks) : undefined;
  const count = checksView(pullRequest);
  const head = pullRequest.headRefName;
  const base = pullRequest.baseRefName;
  const branchName = pullRequest.fromFork || !head ? `pr-${pullRequest.number}` : head;

  const open = () => {
    void openExternalLink(bridge, pullRequest.url).then((failure) => {
      if (failure) setError(failure);
    });
  };
  const workOn = () => {
    setWorking(true);
    setError(undefined);
    void onWorkOn().then((failure) => {
      setWorking(false);
      if (failure) setError(failure);
    });
  };

  return (
    <div className="pr-pane">
      <header className="pr-pane-head">
        <div className="pr-pane-title-row">
          <h2 className="pr-pane-title">{pullRequest.title ?? `Pull request ${mark}${pullRequest.number}`}</h2>
          <div className="pr-pane-actions">
            <IconButton label={`Open on ${forgeName}`} icon="externalLink" size="sm" onClick={open} />
            <Button
              variant="primary"
              size="sm"
              icon="branch"
              disabled={working}
              title={`Checks out ${branchName} in a new worktree and opens a chat there`}
              onClick={workOn}
            >
              {working ? "Checking out…" : "Work on it"}
            </Button>
          </div>
        </div>
        <div className="pr-pane-byline">
          <span className={`pr-state is-${state.toLowerCase()}`}>
            <Icon name={state === "Merged" ? "merge" : "pullRequest"} size={12} />
            {state}
          </span>
          {pullRequest.author ? <span className="pr-pane-author">{pullRequest.author.login}</span> : null}
          {head ? (
            <span className="pr-pane-branches is-mono" title={`${head} into ${base ?? "base"}`}>
              <span className="pr-pane-branch">{head}</span>
              <Icon name="arrowRight" size={11} />
              <span className="pr-pane-branch">{base ?? "base"}</span>
            </span>
          ) : null}
          {pullRequest.fromFork ? <span className="pr-pane-fork">From a fork</span> : null}
          {pullRequest.updatedAt ? <span className="pr-pane-time">{updatedPhrase(pullRequest.updatedAt)}</span> : null}
        </div>
      </header>
      <div className="pr-pane-tabs">
        <span className="pr-pane-hint">Check it out to see its code and review threads here.</span>
        <span className="pr-pane-spacer" />
        {pullRequest.additions !== undefined && pullRequest.deletions !== undefined ? (
          <span className="pr-pane-size">
            <span className="env-add">+{pullRequest.additions}</span>
            <span className="env-del">−{pullRequest.deletions}</span>
          </span>
        ) : null}
      </div>
      <div className="pr-pane-body">
        {error ? (
          <p className="inline-error" role="alert">
            {error}
          </p>
        ) : null}
        <section className="pr-pane-section" aria-label="Description">
          {pullRequest.body ? (
            <div className="pr-pane-description">
              <Markdown text={pullRequest.body} />
            </div>
          ) : (
            <p className="pr-pane-note">The author left no description.</p>
          )}
        </section>
        {summary ? (
          <section className="pr-pane-section" aria-label="Checks">
            <div className={`pr-pane-checks-head is-${summary.tone}`}>
              <Icon
                name={summary.tone === "danger" ? "alert" : summary.tone === "success" ? "check" : "loader"}
                size={13}
              />
              <span className="pr-pane-checks-text">{summary.text}</span>
              {count ? <span className={`pr-checks-count is-${count.tone}`}>{count.count}</span> : null}
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}
