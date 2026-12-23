import type { ThreadActivityProjection } from "@zli-v2/contracts";
import type { ReactNode } from "react";

import { Badge, type BadgeTone } from "../ui/Badge.js";
import { Button } from "../ui/Button.js";
import { ModelMark } from "../ui/ModelMark.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { formatCost, formatTokens } from "../usage/usage.js";
import { type RunState, type RunSummary, runStateLabel } from "./bestOf.js";
import { formatDuration, Lines, plural } from "./RunNumbers.js";
import { RunTrack, TRACK_SLOTS } from "./RunTrack.js";
import { latestStep, type RunLead, runTrack, type TrackSpan } from "./raceTrack.js";
import type { CheckState } from "./runChecks.js";
import type { PreviewState } from "./runPreview.js";
import type { RunView } from "./runView.js";

const stateTone: Record<RunState, BadgeTone> = { running: "working", done: "success", failed: "danger" };

const checkLabel: Record<CheckState["kind"], string> = {
  idle: "Not run",
  running: "Running",
  passed: "Passed",
  failed: "Failed",
  stopped: "No result",
};

function checksText(summary: RunSummary): string | undefined {
  const checks = summary.checks;
  if (!checks) return undefined;
  if (checks.failed === 0) return `${checks.passed} passed`;
  if (checks.passed === 0) return `${checks.failed} failed`;
  return `${checks.passed} of ${checks.passed + checks.failed} passed`;
}

function Stat({ label, lead, children }: { label: string; lead?: string | undefined; children: ReactNode }) {
  return (
    <div className={lead ? "is-lead" : undefined}>
      <dt>{label}</dt>
      <dd>{children}</dd>
      {lead ? <dd className="runs-board-lead">{lead}</dd> : null}
    </div>
  );
}

/** One run as a row: who ran it, its numbers in columns that line up with the other runs, its steps, its actions. */
export function RunRow({
  run,
  span,
  axis,
  activities,
  leads,
  check,
  outputShown,
  preview,
  previewError,
  previewStarting,
  partsMode,
  picked,
  hideAgent,
  onToggleOutput,
  onPreview,
  onOpenPreview,
  onViewDiff,
  onOpenChat,
  onStop,
  onKeep,
  onKeepParts,
}: {
  run: RunView;
  span: TrackSpan | undefined;
  axis: TrackSpan;
  activities: readonly ThreadActivityProjection[] | undefined;
  leads: Partial<Record<RunLead, number>>;
  check: CheckState;
  outputShown: boolean;
  preview: PreviewState;
  previewError: string | undefined;
  /** Its preview command is being looked up or started. */
  previewStarting: boolean;
  partsMode: boolean;
  /** The reviewer picked this run. */
  picked: boolean;
  hideAgent: boolean;
  onToggleOutput(): void;
  onPreview(): void;
  onOpenPreview(url: string): void;
  onViewDiff(): void;
  onOpenChat(): void;
  onStop(): void;
  onKeep(): void;
  onKeepParts(): void;
}) {
  const { session, state, summary, worktree } = run;
  const running = state === "running";
  const waiting = running && session?.thread?.status === "waiting";
  const ready = worktree?.status === "ready";
  const checks = checksText(summary);
  const failedMessage = previewError ?? (preview.kind === "failed" ? preview.message : undefined);
  const elapsed = running && span ? span.endMs - span.startMs : summary.durationMs;
  const lead = (name: RunLead, text: string) => (leads[name] === run.index ? text : undefined);
  return (
    <li className={`runs-board-row${picked ? " is-picked" : ""}`} aria-label={`Run ${run.index}`}>
      <div className="runs-board-who">
        <div className="runs-board-title" title={worktree?.branch}>
          <span className="runs-board-number">Run {run.index}</span>
          <Badge tone={waiting ? "warning" : stateTone[state]} dot={!running || waiting} spinner={running && !waiting}>
            {waiting ? "Needs you" : running ? "Working" : runStateLabel[state]}
          </Badge>
          {picked ? <Badge>Reviewer's pick</Badge> : null}
        </div>
        <div className="runs-board-agent">
          {hideAgent ? (
            <span>Agent hidden</span>
          ) : (
            <>
              {session ? <ProviderMark provider={session.provider} size={14} /> : null}
              <span>{run.name}</span>
              <ModelMark id={run.model} label={run.modelLabel} agent={session?.provider} size={12} />
              <span className="runs-board-model">{run.modelLabel}</span>
            </>
          )}
        </div>
        {run.approach ? <div className="runs-board-approach">{run.approach}</div> : null}
      </div>
      <dl className="runs-board-stats">
        <Stat label="Time" lead={lead("fastest", "Fastest")}>
          {elapsed === undefined ? "Unknown" : formatDuration(elapsed)}
        </Stat>
        <Stat label="Cost" lead={lead("cheapest", "Cheapest")}>
          {summary.costUsd === undefined ? "Not reported" : formatCost(summary.costUsd)}
        </Stat>
        <Stat label="Tokens">{run.tokens === undefined ? "Not reported" : formatTokens(run.tokens)}</Stat>
        <Stat label="Changes" lead={lead("smallest", "Smallest")}>
          {plural(summary.files, "file")}
          <Lines additions={summary.additions} deletions={summary.deletions} />
        </Stat>
        <Stat label="Same check">
          {check.kind === "passed" || check.kind === "failed" || check.kind === "stopped" ? (
            <button
              type="button"
              className={`runs-board-check is-${check.kind}`}
              aria-expanded={outputShown}
              aria-label={`${checkLabel[check.kind]}, output of run ${run.index}'s check`}
              onClick={onToggleOutput}
            >
              {checkLabel[check.kind]}
            </button>
          ) : (
            <span className={check.kind === "running" ? "is-working" : "is-quiet"}>{checkLabel[check.kind]}</span>
          )}
        </Stat>
        {checks ? (
          <Stat label="Its own checks">
            <span className={summary.checks?.failed ? "is-failed" : "is-passed"}>{checks}</span>
          </Stat>
        ) : null}
      </dl>
      <div className="runs-board-race">
        {span ? (
          <RunTrack track={runTrack(activities, run.threadId, span, axis, TRACK_SLOTS)} running={running} />
        ) : null}
        {running ? <span className="runs-board-step">{latestStep(activities, run.threadId) ?? "Starting"}</span> : null}
        {failedMessage ? (
          <p className="runs-compare-error" role="alert">
            {failedMessage}
          </p>
        ) : null}
      </div>
      <div className="runs-board-actions">
        <Button size="sm" variant="ghost" disabled={!session} onClick={onOpenChat}>
          Open chat
        </Button>
        {running ? (
          <Button
            size="sm"
            variant="ghost"
            icon="stop"
            disabled={!session?.thread}
            tooltip="Stop this run so you can compare without it finishing"
            onClick={onStop}
          >
            Stop
          </Button>
        ) : null}
        {preview.kind === "ready" ? (
          <Button size="sm" icon="globe" tooltip={preview.url} onClick={() => onOpenPreview(preview.url)}>
            Open preview
          </Button>
        ) : (
          <Button
            size="sm"
            icon="play"
            variant="ghost"
            loading={preview.kind === "starting" || previewStarting}
            disabled={!session || !ready || partsMode || previewStarting}
            tooltip="Start this run's app in its worktree"
            onClick={onPreview}
          >
            {preview.kind === "starting" || previewStarting ? "Starting" : "Preview"}
          </Button>
        )}
        <Button size="sm" variant="ghost" icon="diff" disabled={!session || !worktree} onClick={onViewDiff}>
          Review
        </Button>
        {running ? null : (
          <>
            <Button
              size="sm"
              variant="ghost"
              disabled={!session || partsMode}
              tooltip="Keep this run and bring in files from the others"
              onClick={onKeepParts}
            >
              Keep parts
            </Button>
            <Button
              variant={picked ? "primary" : "secondary"}
              size="sm"
              icon="check"
              disabled={!session || partsMode}
              onClick={onKeep}
            >
              Keep this one
            </Button>
          </>
        )}
      </div>
      {outputShown && "output" in check ? (
        <pre className="runs-board-output">{check.output || "The check printed nothing."}</pre>
      ) : null}
    </li>
  );
}
