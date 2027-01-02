import type { GitUpstream, PullRequestInfo } from "@zli-v2/contracts";
import { type ReactNode, useId } from "react";

import { checksView } from "../shell/overview.js";
import { Icon, type IconName } from "../ui/Icon.js";
import { DockShape, DockTabs, dockPanelProps } from "../ui/StepDock.js";

export type ShipStepId = "commit" | "push" | "pr" | "checks";
export type ShipStepState = "done" | "now" | "todo" | "failed";
export type ShipStep = { id: ShipStepId; label: string; detail: string; state: ShipStepState };

/**
 * Where a branch is on its way out: committed, pushed, a pull request opened, and its checks. Each step is done,
 * the one to do now, still to come, or failed (only checks fail).
 */
export function shipSteps({
  localFiles,
  commitsAhead,
  upstream,
  pullRequest,
}: {
  /** Files with changes that are not committed yet. */
  localFiles: number;
  /** Commits the base does not have; absent when unknown. */
  commitsAhead: number | undefined;
  upstream: GitUpstream | undefined;
  pullRequest: PullRequestInfo | undefined;
}): ShipStep[] {
  const tracked = upstream && !upstream.gone ? upstream : undefined;
  const committed = localFiles === 0 && ((commitsAhead ?? 0) > 0 || !!pullRequest || (tracked?.ahead ?? 0) > 0);
  const commit: ShipStep = {
    id: "commit",
    label: "Commit",
    state: localFiles > 0 ? "now" : committed ? "done" : "todo",
    detail: localFiles > 0 ? `${localFiles} file${localFiles === 1 ? "" : "s"}` : "",
  };
  // A merged branch is often deleted on origin, and a pull request can come from a fork: having one means the
  // commits were pushed, even when Git tracks nothing.
  const pushed = committed && (tracked ? tracked.ahead === 0 : !!pullRequest);
  const push: ShipStep = {
    id: "push",
    label: "Push",
    state: pushed ? "done" : commit.state === "done" ? "now" : "todo",
    detail: tracked && tracked.ahead > 0 ? `${tracked.ahead} to push` : "",
  };
  const merged = pullRequest?.state === "MERGED";
  const closed = pullRequest?.state === "CLOSED";
  const pr: ShipStep = {
    id: "pr",
    label: "Pull request",
    state: pullRequest && !closed ? "done" : push.state === "done" ? "now" : "todo",
    detail: pullRequest ? `#${pullRequest.number}` : "",
  };
  const checks = pullRequest?.state === "OPEN" ? checksView(pullRequest) : undefined;
  const check: ShipStep = {
    id: "checks",
    label: "Checks",
    state:
      checks?.tone === "passed" || merged
        ? "done"
        : checks?.tone === "failed"
          ? "failed"
          : pullRequest?.state === "OPEN"
            ? "now"
            : "todo",
    detail: checks ? checks.count : merged ? "merged" : "",
  };
  return [commit, push, pr, check];
}

/** The step to open: the first that wants something, the last once all are done, Commit when nothing has begun. */
export function currentShipStep(steps: readonly ShipStep[]): ShipStepId {
  const waiting = steps.find((step) => step.state === "now" || step.state === "failed");
  if (waiting) return waiting.id;
  return steps.every((step) => step.state === "done") ? "checks" : "commit";
}

const stateWords: Record<ShipStepState, string> = {
  done: "done",
  now: "to do now",
  todo: "not started",
  failed: "failed",
};

const stepIcons: Record<ShipStepId, IconName> = {
  commit: "commit",
  push: "upload",
  pr: "pullRequest",
  checks: "checks",
};

function stepIcon({ id, state }: ShipStep): IconName {
  return state === "done" ? "check" : state === "failed" ? "alert" : stepIcons[id];
}

/** The four steps as tabs on one card. Only the open step's content shows, so there is one thing to do at a time. */
export function ShipDock({
  steps,
  selected,
  onSelect,
  onUse,
  children,
}: {
  steps: readonly ShipStep[];
  selected: ShipStepId;
  onSelect(step: ShipStepId): void;
  /** Something in the open step took focus: the person is working in it. */
  onUse(): void;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section className="step-dock ship-dock" aria-label="Ship progress">
      <DockShape selected={steps.findIndex((step) => step.id === selected)} count={steps.length} />
      <DockTabs
        id={id}
        label="Steps"
        selected={selected}
        onSelect={onSelect}
        tabs={steps.map((step) => ({
          id: step.id,
          label: step.label,
          name: [step.label, step.detail, stateWords[step.state]].filter(Boolean).join(", "),
          icon: <Icon name={stepIcon(step)} size={15} />,
          state: step.state,
          short: step.id === "pr" ? "PR" : undefined,
        }))}
      />
      <div className="step-dock-body" {...dockPanelProps(id, selected)} onFocusCapture={onUse}>
        {children}
      </div>
    </section>
  );
}

/** What the open step shows, on the inner panel. Its buttons go after it, in a `.step-dock-foot` strip. */
export function ShipDockPanel({ children }: { children: ReactNode }) {
  return <div className="step-dock-panel">{children}</div>;
}

/** What the open step is about: one line, and a quieter one under it. */
export function ShipDockHead({ title, note }: { title: ReactNode; note?: ReactNode }) {
  return (
    <div className="step-dock-head">
      <h3>{title}</h3>
      {note ? <p>{note}</p> : null}
    </div>
  );
}
