import {
  type BuddyProjection,
  buddiesInOrder,
  type CheckEvidence,
  checkEvidence,
  dependentsOf,
  type GoalProjection,
  isBuddyHome,
  MAX_TASK_BUDGET,
  MAX_TEAM_TASKS,
  type RuntimeProjection,
  type TaskProjection,
  type TeamBlock,
  type TeamPlanTask,
  type TeamState,
  type TeamTaskState,
  taskSpend,
  teamBlocks,
  teamDefaults,
  teamOverlaps,
  teamSpend,
  teamStalled,
  teamsOf,
  teamTaskState,
} from "@zli-v2/contracts";
import { PasteGuard } from "../chat/PastedSecrets.js";
import { useEffect, useState } from "react";

import { DiffView } from "../review/DiffView.js";
import { openExternalLink } from "../review/links.js";
import { PullRequestDialog } from "../review/PullRequestDialog.js";
import { makeCommandId } from "../runtime/commandId.js";
import { useRuntime } from "../runtime/RuntimeProvider.js";
import { BuddyAvatar } from "../teammates/BuddyAvatar.js";
import { lookOf } from "../teammates/pixelBuddies.js";
import { Button, IconButton } from "../ui/Button.js";
import { Select } from "../ui/Field.js";
import { friendlySteps } from "./stepLabel.js";
import { teamStatus } from "./teamStatus.js";
import type { Run } from "./useRun.js";
import "./teamView.css";

export { teamStatus };

type Team = GoalProjection & { team: TeamState };

/** The page id of a team, as BuddiesPane and the sidebar pass it around. */
export function teamPageId(goalId: string): string {
  return `team:${goalId}`;
}

/** The team a page id names, or "new" for the New team form. */
export function teamFromPageId(pageId: string | undefined): string | undefined {
  return pageId?.startsWith("team:") ? pageId.slice("team:".length) : undefined;
}

const STATE_LABEL: Record<TeamTaskState, string> = {
  planned: "Planned",
  queued: "Up next",
  working: "Working",
  needs_you: "Waiting for you",
  in_review: "In review",
  done: "Done",
  failed: "Failed",
  dropped: "Dropped",
};

function Face({ buddy, size = 18, mood }: { buddy: BuddyProjection | undefined; size?: number; mood?: "working" }) {
  if (!buddy) return null;
  return <BuddyAvatar buddy={buddy.color} look={lookOf(buddy)} image={buddy.image} size={size} mood={mood ?? "idle"} />;
}

/**
 * A team's page: the goal, the plan (editable until Go), a live board of its tasks, the lead's notes, and at the
 * end the summary with the combined diff and a way to open a pull request.
 */
export function TeamView({
  projection,
  goalId,
  run,
  onOpenThread,
  onSelect,
  onOpenChanges,
}: {
  projection: RuntimeProjection;
  goalId: string;
  run: Run;
  /** Opens a task's chat. */
  onOpenThread(threadId: string): void;
  /** Opens a buddy's page. */
  onSelect?(buddyId: string): void;
  /** Opens the Changes panel to commit uncommitted work before creating a PR. */
  onOpenChanges?: () => void;
}) {
  const team = teamsOf(projection).find((entry) => entry.goalId === goalId);
  if (!team)
    return (
      <div className="team-view">
        <p className="team-empty">This team is gone.</p>
      </div>
    );
  const buddies = projection.buddies ?? [];
  const lead = buddies.find((buddy) => buddy.buddyId === team.buddyId);
  const live = team.status === "working" || team.status === "needs_you";
  const phase = team.team.phase;
  const status = teamStatus(team);
  return (
    <div className="team-view">
      <header className="team-head">
        <div className="team-head-text">
          <h2 className="team-goal">{team.text}</h2>
          <p className="team-meta">
            {lead && onSelect ? (
              <button type="button" className="team-lead" onClick={() => onSelect(lead.buddyId)}>
                <Face buddy={lead} size={16} />
                Led by {lead.name}
              </button>
            ) : lead ? (
              <span>Led by {lead.name}</span>
            ) : null}
            <span className={`team-status is-${team.status === "needs_you" ? "waiting" : team.status}`}>{status}</span>
          </p>
        </div>
        {live ? <StopTeam team={team} projection={projection} run={run} /> : null}
      </header>

      {team.status === "needs_you" && team.needs && phase !== "plan_ready" ? (
        <section className="team-card team-needs" aria-label="Waiting for you">
          <p>{team.needs}.</p>
          <Button size="sm" variant="primary" onClick={() => void run({ type: "goal.resume", goalId })}>
            Keep going
          </Button>
        </section>
      ) : null}

      {team.team.notes ? (
        <section className="team-card team-notes" aria-label="Notes from the lead">
          <h3 className="team-heading">Notes from {lead?.name ?? "the lead"}</h3>
          <p>{team.team.notes}</p>
        </section>
      ) : null}

      {phase === "planning" ? (
        <p className="team-hint">{lead?.name ?? "The lead"} is writing the plan.</p>
      ) : phase === "plan_ready" && team.status !== "stopped" && team.status !== "done" ? (
        <PlanEditor
          key={team.team.plan.map((item) => item.planTaskId).join()}
          team={team}
          projection={projection}
          run={run}
        />
      ) : (
        <TaskBoard team={team} projection={projection} run={run} onOpenThread={onOpenThread} />
      )}

      {team.team.combine && phase !== "working" ? (
        <Combine team={team} projection={projection} onOpenThread={onOpenThread} />
      ) : null}

      {phase === "summing_up" || phase === "done" || team.summary ? (
        <Summary team={team} projection={projection} run={run} {...(onOpenChanges ? { onOpenChanges } : {})} />
      ) : null}
    </div>
  );
}

/** How a dollar amount reads on the board. */
function usd(value: number): string {
  return `$${value.toFixed(2)}`;
}

/** A spending limit as typed: a positive amount, nothing for no limit, or invalid. */
function parseLimit(text: string): number | undefined | "invalid" {
  const trimmed = text.trim().replace(/^\$/u, "");
  if (!trimmed) return undefined;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value <= 0 || value > MAX_TASK_BUDGET) return "invalid";
  return Math.round(value * 100) / 100;
}

/**
 * Stop team asks once, in place, saying how many jobs it stops. Jobs already running get a stop request; an agent
 * in the middle of a tool call finishes that call before it stops.
 */
function StopTeam({ team, projection, run }: { team: Team; projection: RuntimeProjection; run: Run }) {
  const [asking, setAsking] = useState(false);
  const open = (projection.tasks ?? []).filter(
    (task) =>
      task.origin.goalId === team.goalId && ["queued", "preparing", "working", "needs_you"].includes(task.status),
  ).length;
  if (!asking)
    return (
      <Button size="sm" variant="ghost" onClick={() => setAsking(true)}>
        Stop team
      </Button>
    );
  return (
    <fieldset className="team-confirm" aria-label="Stop team?">
      <span>
        {open > 0 ? `Stops ${open} job${open === 1 ? "" : "s"}. Their branches stay.` : "No jobs are running."}
      </span>
      <Button size="xs" variant="ghost" onClick={() => setAsking(false)}>
        Cancel
      </Button>
      <Button size="xs" variant="danger" onClick={() => void run({ type: "goal.stop", goalId: team.goalId })}>
        Stop team
      </Button>
    </fieldset>
  );
}

/* ---------- Plan ---------- */

type Draft = {
  planTaskId: string;
  title: string;
  buddyId: string;
  notes: string;
  dependsOn: string[];
  /** The spending limit as typed, empty for none. */
  budget: string;
};

/** The plan before Go: reassign, edit, remove, or add tasks, then Go. */
function PlanEditor({ team, projection, run }: { team: Team; projection: RuntimeProjection; run: Run }) {
  const people = buddiesInOrder(projection);
  const [draft, setDraft] = useState<Draft[]>(() =>
    team.team.plan.map((item) => ({
      planTaskId: item.planTaskId,
      title: item.title,
      buddyId: item.buddyId ?? team.buddyId,
      notes: item.notes ?? "",
      dependsOn: item.dependsOn ?? [],
      budget: item.budgetUsd !== undefined ? String(item.budgetUsd) : "",
    })),
  );
  const [busy, setBusy] = useState(false);
  const defaults = teamDefaults(projection.buddySettings);
  const previous = teamsOf(projection).filter(
    (other) => other.goalId !== team.goalId && other.projectId === team.projectId && other.team.plan.length > 0,
  );
  const reuse = (goalId: string) => {
    const plan = previous.find((goal) => goal.goalId === goalId)?.team.plan;
    if (!plan) return;
    const ids = new Map(plan.map((item) => [item.planTaskId, makeCommandId()]));
    setDraft(
      plan.map((item) => ({
        planTaskId: ids.get(item.planTaskId) as string,
        title: item.title,
        notes: item.notes ?? "",
        buddyId: people.find((person) => person.buddyId === item.buddyId)?.buddyId ?? team.buddyId,
        dependsOn: (item.dependsOn ?? []).flatMap((id) => ids.get(id) ?? []),
        budget: item.budgetUsd !== undefined ? String(item.budgetUsd) : "",
      })),
    );
  };
  const change = (index: number, fields: Partial<Draft>) =>
    setDraft((rows) => rows.map((row, at) => (at === index ? { ...row, ...fields } : row)));
  // By id: a pasted key is saved first, and the row can move or go meanwhile.
  const changeTask = (planTaskId: string, fields: Partial<Draft>) =>
    setDraft((rows) => rows.map((row) => (row.planTaskId === planTaskId ? { ...row, ...fields } : row)));
  const limits = draft.map((row) => parseLimit(row.budget));
  const ready =
    draft.length > 0 && draft.every((row) => row.title.trim()) && limits.every((limit) => limit !== "invalid");
  // Two tasks with the same title would do the same work twice on two branches.
  const titles = draft.map((row) => row.title.trim().toLowerCase()).filter(Boolean);
  const repeated = titles.some((title, index) => titles.indexOf(title) !== index);
  const first = draft.filter((row) => row.dependsOn.length === 0).length;
  const go = async () => {
    if (!ready || busy) return;
    setBusy(true);
    await run({
      type: "goal.plan.approve",
      goalId: team.goalId,
      plan: draft.map((row, index) => {
        const limit = limits[index];
        return {
          planTaskId: row.planTaskId,
          ...(row.dependsOn.length ? { dependsOn: row.dependsOn } : {}),
          title: row.title.trim(),
          buddyId: row.buddyId,
          ...(row.notes.trim() ? { notes: row.notes.trim() } : {}),
          ...(typeof limit === "number" ? { budgetUsd: limit } : {}),
        };
      }),
    });
    setBusy(false);
  };
  return (
    <section className="team-section" aria-label="Plan">
      <h3 className="team-heading">Plan</h3>
      {previous.length ? (
        <Select
          label="Replace draft with a previous plan"
          value=""
          options={[
            { value: "", label: "Reuse a project plan" },
            ...previous.map((goal) => ({ value: goal.goalId, label: goal.text.slice(0, 80) })),
          ]}
          onChange={reuse}
        />
      ) : null}
      <ol className="team-plan">
        {draft.map((row, index) => (
          <li key={row.planTaskId} className="team-card team-plan-row">
            <PasteGuard
              projectId={team.projectId}
              value={row.title}
              onChange={(title) => changeTask(row.planTaskId, { title })}
            >
              <div className="team-plan-top">
                <input
                  className="input input-sm team-plan-title"
                  aria-label={`Task ${index + 1}`}
                  maxLength={200}
                  value={row.title}
                  onChange={(event) => change(index, { title: event.target.value })}
                />
                <Select
                  label={`Buddy for task ${index + 1}`}
                  value={row.buddyId}
                  className="team-plan-buddy"
                  options={people.map((buddy) => ({
                    value: buddy.buddyId,
                    label: buddy.name,
                    description: buddy.title,
                  }))}
                  onChange={(buddyId) => change(index, { buddyId })}
                />
                <IconButton
                  label={`Remove task ${index + 1}`}
                  icon="x"
                  size="sm"
                  onClick={() =>
                    setDraft((rows) =>
                      rows
                        .filter((_, at) => at !== index)
                        .map((entry) => ({
                          ...entry,
                          dependsOn: entry.dependsOn.filter((id) => id !== row.planTaskId),
                        })),
                    )
                  }
                />
              </div>
            </PasteGuard>
            <PasteGuard
              projectId={team.projectId}
              value={row.notes}
              onChange={(notes) => changeTask(row.planTaskId, { notes })}
            >
              <textarea
                className="input team-plan-notes"
                aria-label={`Notes for task ${index + 1}`}
                rows={2}
                maxLength={2_000}
                placeholder="What done looks like"
                value={row.notes}
                onChange={(event) => change(index, { notes: event.target.value })}
              />
            </PasteGuard>
            <label className="team-plan-limit">
              <span>Spending limit</span>
              <input
                className="input input-sm"
                aria-label={`Spending limit for task ${index + 1}`}
                aria-invalid={limits[index] === "invalid"}
                inputMode="decimal"
                placeholder="No limit"
                value={row.budget}
                onChange={(event) => change(index, { budget: event.target.value })}
              />
              <span>USD</span>
              {limits[index] === "invalid" ? (
                <span className="team-plan-error" role="alert">
                  Enter an amount above 0, up to {MAX_TASK_BUDGET.toLocaleString("en-US")}.
                </span>
              ) : null}
            </label>
            {index > 0 ? (
              <fieldset className="team-prerequisites" aria-label={`Prerequisites for task ${index + 1}`}>
                <span>Wait for</span>
                {draft.slice(0, index).map((prior, i) => (
                  <label key={prior.planTaskId}>
                    <input
                      type="checkbox"
                      checked={row.dependsOn.includes(prior.planTaskId)}
                      onChange={(event) =>
                        change(index, {
                          dependsOn: event.target.checked
                            ? [...row.dependsOn, prior.planTaskId]
                            : row.dependsOn.filter((id) => id !== prior.planTaskId),
                        })
                      }
                    />
                    {prior.title || `Task ${i + 1}`}
                  </label>
                ))}
              </fieldset>
            ) : null}
          </li>
        ))}
      </ol>
      {draft.length > 0 ? (
        <p className="team-hint">
          Go starts {first} of {draft.length} task{draft.length === 1 ? "" : "s"} now, up to {defaults.maxParallel} at
          once, each on its own branch. A task that waits starts when what it waits for is done.
        </p>
      ) : null}
      {repeated ? (
        <p className="team-hint team-warn">Two tasks have the same title, so that work would run twice.</p>
      ) : null}
      {limits.some((limit) => typeof limit === "number") ? (
        <p className="team-hint">
          A limit holds only for agents that report what they spend. ZLI stops the task once its agent reports going
          past it, so the turn running then can go over.
        </p>
      ) : null}
      <footer className="team-plan-actions">
        <Button
          size="sm"
          variant="ghost"
          icon="plus"
          disabled={draft.length >= MAX_TEAM_TASKS}
          onClick={() =>
            setDraft((rows) => [
              ...rows,
              {
                planTaskId: makeCommandId(),
                title: "",
                buddyId: people[0]?.buddyId ?? team.buddyId,
                notes: "",
                dependsOn: [],
                budget: "",
              },
            ])
          }
        >
          Add task
        </Button>
        <span className="team-spacer" />
        <Button size="sm" variant="primary" icon="play" loading={busy} disabled={!ready} onClick={() => void go()}>
          Go
        </Button>
      </footer>
    </section>
  );
}

/* ---------- Board ---------- */

/** The tasks once the plan went: who does each, where it is, what it is doing now, and a way into its chat. */
function TaskBoard({
  team,
  projection,
  run,
  onOpenThread,
}: {
  team: Team;
  projection: RuntimeProjection;
  run: Run;
  onOpenThread(threadId: string): void;
}) {
  const buddies = projection.buddies ?? [];
  const tasks = projection.tasks ?? [];
  const working = team.team.phase === "working" && team.status !== "stopped";
  const done = team.team.plan.filter((item) => teamTaskState(projection, team, item) === "done").length;
  const spend = teamSpend(projection, team.goalId);
  const limit = teamDefaults(projection.buddySettings).budgetUsd;
  const blocks = teamBlocks(projection, team);
  const stalled = working && teamStalled(projection, team);
  const overlaps = team.team.phase === "working" ? teamOverlaps(projection, team) : [];
  const titleOf = (planTaskId: string) =>
    team.team.plan.find((item) => item.planTaskId === planTaskId)?.title ?? "A task";
  return (
    <section className="team-section" aria-label="Tasks">
      <h3 className="team-heading">
        Tasks{" "}
        <span className="team-count">
          {done} of {team.team.plan.length} done
        </span>
        <span className="team-spacer" />
        <span className="team-count" title="What the team's agents reported spending, reviews and merges included">
          {usd(spend.usd)} reported{limit ? ` of ${usd(limit)}` : ""}
        </span>
      </h3>
      {limit && spend.usd >= limit ? (
        <p className="team-card team-alert" role="status">
          New jobs wait: the team reported {usd(spend.usd)} of its {usd(limit)} budget. Raise it in Settings &gt;
          Agents.
        </p>
      ) : null}
      {spend.unmetered > 0 ? (
        <p className="team-hint">
          {spend.unmetered} chat{spend.unmetered === 1 ? "" : "s"} reported no cost for at least one turn. The total may
          be higher. Limits only apply to reported costs.
        </p>
      ) : null}
      {stalled ? (
        <p className="team-card team-alert" role="status">
          Nothing is running.{" "}
          {blocks.length > 0
            ? "A task others wait on did not finish. Try it again, use it as it is, or drop it with what waits on it."
            : "Try the failed tasks again, use them as they are, or drop them."}
        </p>
      ) : null}
      {overlaps.length > 0 ? (
        <div className="team-card team-overlaps" role="note" aria-label="Files changed by more than one task">
          {overlaps.map((overlap) => (
            <p key={overlap.planTaskIds.join()}>
              “{titleOf(overlap.planTaskIds[0])}” and “{titleOf(overlap.planTaskIds[1])}” both changed{" "}
              {overlap.paths.slice(0, 3).map((path, index) => (
                <span key={path}>
                  {index > 0 ? ", " : ""}
                  <code>{path}</code>
                </span>
              ))}
              {overlap.paths.length > 3 ? ` and ${overlap.paths.length - 3} more` : ""}.
            </p>
          ))}
          <p className="team-hint-inline">
            Each works on its own branch, so neither overwrites the other now. They meet when the branches are merged,
            one at a time; a conflict goes to a buddy to resolve before anything lands.
          </p>
        </div>
      ) : null}
      <ul className="team-card team-board">
        {team.team.plan.map((item) => (
          <TaskRow
            key={item.planTaskId}
            item={item}
            team={team}
            waitingFor={team.team.plan
              .filter(
                (other) =>
                  item.dependsOn?.includes(other.planTaskId) && teamTaskState(projection, team, other) !== "done",
              )
              .map((other) => other.title)}
            block={blocks.find((block) => block.planTaskId === item.planTaskId)}
            state={teamTaskState(projection, team, item)}
            task={tasks.find((entry) => entry.taskId === item.taskId)}
            buddy={buddies.find((entry) => entry.buddyId === item.buddyId)}
            projection={projection}
            canChange={working}
            run={run}
            onOpenThread={onOpenThread}
            onAccept={() =>
              item.taskId ? void run({ type: "goal.task.accept", goalId: team.goalId, taskId: item.taskId }) : undefined
            }
            onRetry={() => (item.taskId ? void run({ type: "task.retry", taskId: item.taskId }) : undefined)}
          />
        ))}
      </ul>
      {working && team.team.plan.length < MAX_TEAM_TASKS ? (
        <AddTask team={team} projection={projection} run={run} />
      ) : null}
    </section>
  );
}

const VERDICT_LABEL: Record<CheckEvidence["verdict"], string> = {
  passed: "Passed",
  failed: "Failed",
  contradicted: "Said it passed, last run failed",
  unverified: "Said it passed, no run recorded",
};

/** What the agent said about its checks beside what ZLI saw its chats run. */
function Evidence({ result }: { result: NonNullable<TaskProjection["result"]> }) {
  const rows = checkEvidence(result.checks, result.ran);
  if (rows.length === 0) return <p>No checks reported or run.</p>;
  return (
    <ul className="team-evidence" aria-label="Checks">
      {rows.map((row) => (
        <li key={row.command} className={`is-${row.verdict}`}>
          <code>{row.command}</code>
          <span>
            {VERDICT_LABEL[row.verdict]}
            {row.claimed === undefined && row.recorded !== undefined ? " (not mentioned by the agent)" : ""}
            {row.detail ? `: ${row.detail}` : ""}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** A task stopped at its spending limit: set a higher one to let it go on. */
function RaiseLimit({ team, item, spent, run }: { team: Team; item: TeamPlanTask; spent: number; run: Run }) {
  const [text, setText] = useState(String(Math.ceil((Math.max(spent, item.budgetUsd ?? 0) * 2 + 0.01) * 100) / 100));
  const limit = parseLimit(text);
  const valid = typeof limit === "number" && limit > spent;
  return (
    <form
      className="team-limit"
      aria-label={`Raise the limit for ${item.title}`}
      onSubmit={(event) => {
        event.preventDefault();
        if (valid)
          void run({ type: "goal.task.budget", goalId: team.goalId, taskId: item.planTaskId, budgetUsd: limit });
      }}
    >
      <input
        className="input input-sm"
        aria-label={`New limit for ${item.title}`}
        inputMode="decimal"
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      <Button size="xs" type="submit" disabled={!valid}>
        Raise limit
      </Button>
    </form>
  );
}

/** Drop asks once in the row and names the tasks that go with it, since those wait on this one. */
function DropTask({ team, item, run }: { team: Team; item: TeamPlanTask; run: Run }) {
  const [asking, setAsking] = useState(false);
  const dependents = dependentsOf(team.team.plan, item.planTaskId);
  if (!asking) return <IconButton label={`Stop ${item.title}`} icon="x" size="sm" onClick={() => setAsking(true)} />;
  return (
    <fieldset className="team-confirm" aria-label={`Drop ${item.title}?`}>
      <span>
        {dependents.length > 0
          ? `Also drops ${dependents.map((entry) => `“${entry.title}”`).join(", ")}.`
          : "Its job stops and it is left out."}
      </span>
      <Button size="xs" variant="ghost" onClick={() => setAsking(false)}>
        Keep
      </Button>
      <Button
        size="xs"
        variant="danger"
        onClick={() =>
          void run({
            type: "goal.task.drop",
            goalId: team.goalId,
            taskId: item.taskId ?? item.planTaskId,
            ...(dependents.length > 0 ? { cascade: true } : {}),
          })
        }
      >
        Drop
      </Button>
    </fieldset>
  );
}

function blockText(block: TeamBlock): string {
  return block.waitsOn
    .map((entry) => `Waits on “${entry.title}”, which ${entry.state === "failed" ? "failed" : "was dropped"}`)
    .join("; ");
}

function TaskRow({
  team,
  waitingFor,
  block,
  item,
  state,
  task,
  buddy,
  projection,
  canChange,
  run,
  onOpenThread,
  onAccept,
  onRetry,
}: {
  team: Team;
  item: TeamPlanTask;
  waitingFor: string[];
  block: TeamBlock | undefined;
  state: TeamTaskState;
  task: TaskProjection | undefined;
  buddy: BuddyProjection | undefined;
  projection: RuntimeProjection;
  canChange: boolean;
  run: Run;
  onOpenThread(threadId: string): void;
  onAccept(): void;
  onRetry(): void;
}) {
  const spend = task ? taskSpend(projection, task) : undefined;
  const limit = item.budgetUsd;
  const atLimit = task?.status === "needs_you" && task.needs?.kind === "budget";
  // Use as is fits a task waiting on the person for a reason the work itself does not settle.
  const usable =
    state === "needs_you" &&
    (task?.needs?.kind === "handoff_limit" || task?.needs?.kind === "budget" || task?.needs?.kind === "stuck");
  const threadId = task?.threadId;
  const reviewer = (projection.tasks ?? []).findLast(
    (entry) => entry.kind === "review" && entry.parentTaskId === task?.taskId,
  );
  const step =
    state === "working" && threadId
      ? friendlySteps((projection.activities ?? []).filter((activity) => activity.threadId === threadId)).at(-1)?.label
      : undefined;
  const reviewerName = reviewer
    ? projection.buddies?.find((entry) => entry.buddyId === reviewer.buddyId)?.name
    : undefined;
  const detail =
    step ??
    (block ? blockText(block) : undefined) ??
    (state === "in_review" && reviewerName
      ? `${reviewerName} is reviewing`
      : state === "needs_you"
        ? (task?.needs?.text ?? "Waiting for you")
        : state === "failed"
          ? (task?.needs?.text ?? "It stopped before it finished")
          : state === "done"
            ? task?.result?.summary
            : undefined);
  return (
    <li className={`team-task is-${state}`}>
      <span className="team-task-mark" aria-hidden="true" />
      <Face buddy={buddy} size={18} {...(state === "working" ? { mood: "working" as const } : {})} />
      <div className="team-task-text">
        <span className="team-task-title">{item.title}</span>
        <span className="team-task-meta" title={detail}>
          {buddy?.name ?? "Unassigned"} · {block ? "Blocked" : STATE_LABEL[state]}
          {waitingFor.length && !block ? ` · Waiting for ${waitingFor.join(", ")}` : ""}
          {detail ? ` · ${detail}` : ""}
        </span>
        {limit !== undefined || (spend && (spend.usd > 0 || spend.unmetered > 0)) ? (
          <span
            className={`team-task-meta team-task-spend${limit !== undefined && spend && spend.usd >= limit ? " is-over" : ""}`}
          >
            {spend?.unmetered && spend.usd === 0
              ? `No cost reported${limit !== undefined ? `, so its ${usd(limit)} limit cannot hold` : ""}`
              : `${usd(spend?.usd ?? 0)} reported${limit !== undefined ? ` of ${usd(limit)}` : ""}${spend?.unmetered ? ", some turns have no reported cost" : ""}`}
          </span>
        ) : null}
        {task?.branch ? (
          <span className="team-task-meta">
            <code>{task.branch}</code>
            {task.result?.commit ? ` · ${task.result.commit.slice(0, 8)}` : ""}
            {task.pick ? ` · ${task.pick.model ?? task.pick.provider}` : ""}
          </span>
        ) : null}
        {task?.result ? (
          <details>
            <summary>
              {task.result.files} files · +{task.result.insertions} −{task.result.deletions} ·{" "}
              {Math.round(task.result.durationMs / 1000)}s
              {task.result.costUsd !== undefined ? ` · $${task.result.costUsd.toFixed(2)}` : ""}
            </summary>
            <p>{task.result.summary}</p>
            <Evidence result={task.result} />
            {task.result.remaining ? <p>Remaining: {task.result.remaining}</p> : null}
            {task.result.paths?.map((path) => (
              <div key={path}>
                <code>{path}</code>
              </div>
            ))}
            {task.result.overlaps.map((other) => (
              <p key={other.taskId}>Also changed by another job: {other.paths.join(", ")}</p>
            ))}
          </details>
        ) : null}
      </div>
      <span className="team-task-actions">
        {atLimit && canChange && task ? <RaiseLimit team={team} item={item} spent={spend?.usd ?? 0} run={run} /> : null}
        {usable ? (
          <Button size="xs" variant="secondary" onClick={onAccept}>
            Use as is
          </Button>
        ) : null}
        {state === "failed" && canChange ? (
          <Button size="xs" variant="secondary" onClick={onRetry}>
            Try again
          </Button>
        ) : null}
        {threadId ? (
          <Button size="xs" variant="ghost" onClick={() => onOpenThread(threadId)}>
            Open chat
          </Button>
        ) : null}
        {canChange && state !== "done" && state !== "dropped" ? <DropTask team={team} item={item} run={run} /> : null}
      </span>
    </li>
  );
}

/** Adds a task while the team works. It starts at once. */
function AddTask({ team, projection, run }: { team: Team; projection: RuntimeProjection; run: Run }) {
  const people = buddiesInOrder(projection);
  const [title, setTitle] = useState("");
  const [buddyId, setBuddyId] = useState(people.find((buddy) => buddy.role !== "primary")?.buddyId ?? team.buddyId);
  // One id per task being added: a second press while the first is on its way, or a resend after an error, names
  // the same task, and the team adds it once.
  const [planTaskId, setPlanTaskId] = useState(makeCommandId);
  const [busy, setBusy] = useState(false);
  const add = async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    const ok = await run({
      type: "goal.task.add",
      goalId: team.goalId,
      task: { planTaskId, title: title.trim(), buddyId },
    });
    setBusy(false);
    if (ok) {
      setTitle("");
      setPlanTaskId(makeCommandId());
    }
  };
  return (
    <PasteGuard projectId={team.projectId} value={title} onChange={setTitle}>
      <form
        className="team-add"
        aria-label="Add a task"
        onSubmit={(event) => {
          event.preventDefault();
          void add();
        }}
      >
        <input
          className="input input-sm"
          aria-label="New task"
          placeholder="Add a task"
          maxLength={200}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
        <Select
          label="Buddy for the new task"
          value={buddyId}
          className="team-plan-buddy"
          options={people.map((buddy) => ({ value: buddy.buddyId, label: buddy.name }))}
          onChange={setBuddyId}
        />
        <Button size="sm" type="submit" loading={busy} disabled={!title.trim()}>
          Add
        </Button>
      </form>
    </PasteGuard>
  );
}

/* ---------- Combine and summary ---------- */

function Combine({
  team,
  projection,
  onOpenThread,
}: {
  team: Team;
  projection: RuntimeProjection;
  onOpenThread(threadId: string): void;
}) {
  const combine = team.team.combine;
  if (!combine || combine.branch === "web") return null;
  const approved = team.team.plan.filter((item) => item.taskId && teamTaskState(projection, team, item) === "done");
  const conflict = combine.conflict;
  const fix = conflict ? projection.tasks?.find((task) => task.taskId === conflict.resolveTaskId) : undefined;
  const fixer = fix ? projection.buddies?.find((buddy) => buddy.buddyId === fix.buddyId) : undefined;
  const title = conflict ? team.team.plan.find((item) => item.taskId === conflict.taskId)?.title : undefined;
  return (
    <section className="team-card team-combine" aria-label="Combine">
      <p className="team-combine-line">
        <span className="team-branch">{combine.branch}</span>
        {team.team.phase === "combining"
          ? ` · merged ${combine.merged.length} of ${approved.length}`
          : ` · ${combine.merged.length} task${combine.merged.length === 1 ? "" : "s"} merged`}
      </p>
      {conflict ? (
        <div className="team-conflict">
          <p>
            “{title ?? "A task"}” conflicts in {conflict.files.slice(0, 3).join(", ") || "some files"}.{" "}
            {fixer ? `${fixer.name} is resolving it.` : ""}
          </p>
          {fix?.threadId ? (
            <Button size="xs" variant="ghost" onClick={() => onOpenThread(fix.threadId as string)}>
              Open chat
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function Summary({
  team,
  projection,
  run,
  onOpenChanges,
}: {
  team: Team;
  projection: RuntimeProjection;
  run: Run;
  onOpenChanges?: () => void;
}) {
  const { bridge } = useRuntime();
  const [creating, setCreating] = useState(false);
  const combine = team.team.combine;
  const worktree = combine ? projection.worktrees.find((entry) => entry.worktreeId === combine.worktreeId) : undefined;
  const project = projection.projects.find((entry) => entry.projectId === team.projectId);
  const code = project !== undefined && !isBuddyHome(project) && combine?.branch !== "web";
  const diff = combine?.diff;
  return (
    <section className="team-card team-summary" aria-label="Summary">
      <h3 className="team-heading">Summary</h3>
      {team.summary ? (
        <p className="team-summary-text">{team.summary}</p>
      ) : (
        <p className="team-hint">The lead is writing the summary.</p>
      )}
      {code && diff ? (
        <p className="team-diffstat">
          {diff.files} file{diff.files === 1 ? "" : "s"} changed <span className="team-plus">+{diff.insertions}</span>{" "}
          <span className="team-minus">−{diff.deletions}</span>
          {diff.checked ? " · Git diff check passed" : ""}
        </p>
      ) : null}
      {code && worktree ? (
        <>
          <div className="team-summary-actions">
            {team.team.prUrl ? (
              <Button
                size="sm"
                icon="pullRequest"
                onClick={() => void openExternalLink(bridge, team.team.prUrl as string)}
              >
                Open pull request
              </Button>
            ) : (
              <Button size="sm" variant="primary" icon="pullRequest" onClick={() => setCreating(true)}>
                Create PR
              </Button>
            )}
          </div>
          <CombinedDiff
            worktreeId={worktree.worktreeId}
            baseRef={team.team.baseRef ?? "HEAD"}
            projection={projection}
          />
          {creating ? (
            <PullRequestDialog
              worktree={worktree}
              base={team.team.baseRef}
              onClose={() => setCreating(false)}
              onCreated={(pullRequest) => void run({ type: "goal.pr", goalId: team.goalId, prUrl: pullRequest.url })}
              onCommitFirst={() => {
                setCreating(false);
                onOpenChanges?.();
              }}
            />
          ) : null}
        </>
      ) : null}
    </section>
  );
}

/** The team branch against its base, one file list, each file's diff a click away. */
function CombinedDiff({
  worktreeId,
  baseRef,
  projection,
}: {
  worktreeId: string;
  baseRef: string;
  projection: RuntimeProjection;
}) {
  const { dispatch } = useRuntime();
  const [open, setOpen] = useState<string>();
  const review = projection.reviews?.find((entry) => entry.worktreeId === worktreeId);
  const send = (command: Record<string, unknown>) =>
    dispatch({ protocolVersion: 1, commandId: makeCommandId(), command }).catch(() => undefined);
  // biome-ignore lint/correctness/useExhaustiveDependencies: the diff is read once per branch and base.
  useEffect(() => {
    void send({ type: "review.refresh", worktreeId, baseRef });
  }, [worktreeId, baseRef]);
  const files = review?.baseRef === baseRef ? review.files : [];
  if (files.length === 0) return null;
  return (
    <div className="team-diff">
      <ul className="team-diff-files">
        {files.map((file) => (
          <li key={file.path}>
            <button
              type="button"
              className={`team-diff-file${open === file.path ? " is-open" : ""}`}
              aria-expanded={open === file.path}
              onClick={() => {
                const next = open === file.path ? undefined : file.path;
                setOpen(next);
                if (next) void send({ type: "review.diff", worktreeId, path: next });
              }}
            >
              <span className="team-diff-path">{file.path}</span>
              <span className="team-plus">+{file.additions}</span>
              <span className="team-minus">−{file.deletions}</span>
            </button>
            {open === file.path && review?.diff?.path === file.path ? (
              <DiffView worktreeId={worktreeId} diff={review.diff} />
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
