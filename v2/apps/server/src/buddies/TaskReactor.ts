import {
  agentNameTaken,
  type BuddyProjection,
  CommandId,
  checkEvidence,
  checkRuns,
  findBuddy,
  firstSentence,
  groupHold,
  groupMembers,
  isActiveTask,
  isBuddyHome,
  isBusyTask,
  isOpenTask,
  isSecretCard,
  isTeam,
  isWorktreeSetupBlocking,
  jobAccess,
  jobSpend,
  KEEP_GOING,
  MAX_ACTIVE_JOBS,
  MAX_GOAL_ROUNDS,
  overBudget,
  type PermissionMode,
  type ProjectProjection,
  type ProviderDiscovery,
  type ReasoningEffort,
  type RuntimeCommand,
  type RuntimeEvent,
  type RuntimeEventEnvelope,
  type RuntimeProjection,
  redactSecrets,
  runsUntilDone,
  type TaskProjection,
  type TaskProof,
  type TaskResult,
  taskGroup,
  taskSpend,
  taskThreadIds,
  teamDefaults,
  teamSpend,
  teamTaskState,
  type WorktreeProjection,
  worktreeFolderName,
} from "@zli-v2/contracts";

import type { CommandReceipt, Engine } from "../orchestration/Engine.js";
import { CONTINUE_PROMPT, type ProviderReactor } from "../providers/ProviderReactor.js";
import { RESUME_TEXT } from "../providers/UsageLimitResumer.js";
import { BuddyApprovals, buddyAccess } from "./approvals.js";
import {
  candidatesFor,
  modelTier,
  permissionFor,
  pickEngine,
  profileJob,
  qualityFor,
  trackRecords,
} from "./autopick.js";
import {
  answerText,
  continueText,
  handbackText,
  handoffGoal,
  jobBrief,
  leadBrief,
  nudgeText,
  reviewNotesText,
  reviseText,
  stepUpText,
} from "./brief.js";
import { shortCommand } from "./checkCommand.js";
import type { BuddyHomes } from "./homes.js";
import { Lanes } from "./lanes.js";
import { lessonFromAnswer, lessonFromRevision } from "./lessons.js";
import { type Decision, parseDecision } from "./manageBrief.js";
import { stableId } from "./stableId.js";
import type { TeamGit } from "./teamGit.js";
import { BIG_STEP_ANSWERS, checkedMove, firstMove, jobProof, type Move, stoppedJobBrief } from "./untilDone.js";
import { type WorkRecord, workRecord } from "./workRecord.js";

export type TaskReactorOptions = {
  git?: TeamGit;
  /** The agents ZLI found. The engine's projection does not carry them. */
  providers: () => Promise<readonly ProviderDiscovery[]>;
  /** Highest share of a plan-limit window used, 0–100, by provider. Missing readings count as 0. */
  usage?: () => Promise<ReadonlyMap<string, number>>;
  now?: () => Date;
  onError?: (error: unknown) => void;
  /** How long one turn of a job's agent may run before ZLI stops it, so a stuck agent cannot run up the plan. */
  turnLimitMs?: number;
  /** How often running jobs are looked at again, so a turn over the limit is noticed without new events. */
  checkEveryMs?: number;
  /** Where web jobs run: each buddy's home. Without it, web jobs fail. */
  homes?: BuddyHomes;
  /**
   * A buddy's words on how a stopped job goes on. "limit" says it was asked often enough today, nothing that it gave
   * none. Without this, a job that stops early gets one reminder and ends with what it has.
   */
  decide?: (
    state: RuntimeProjection,
    reader: BuddyProjection,
    ask: { key: string; text: string },
    signal: AbortSignal,
  ) => Promise<string | undefined>;
  /** Whether a chat's ended turn is still having its files saved, and when that is over. */
  changes?: Pick<ProviderReactor, "savingChanges" | "onChangesSaved">;
};

/** Saving a turn's files ends by itself, as git is stopped when it hangs. Past this a job goes on without it. */
const SAVE_LIMIT_MS = 5 * 60_000;
/** One turn of a job's agent past this is stuck or looping, not working. */
const TURN_LIMIT_MS = 90 * 60_000;
/** How long after a usage limit's reset a job's agent has to go on before the person is asked. */
const RESET_GRACE_MS = 10 * 60_000;

/** A chat in these states has no turn going. */
const ENDED_TURN: ReadonlySet<string> = new Set(["idle", "failed", "stopped"]);

/** One look at a stopped job by a buddy, for the step the job was on. */
type Reading = { step: string; over: boolean; decision?: Decision | undefined };

function isRunning(task: TaskProjection): boolean {
  return task.status === "working" || task.status === "needs_you";
}

export { stableId };

function slug(text: string, max = 32): string {
  return (
    text
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/gu, "-")
      .replace(/^-+|-+$/gu, "")
      .slice(0, max)
      .replace(/-+$/u, "") || "job"
  );
}

/** Whether a chat's turn just ended, however it did. */
function turnOver(event: RuntimeEvent): boolean {
  return event.type === "thread.status.changed" && ["idle", "stopped", "failed"].includes(event.status);
}

/** Starts the note on a job that waits because Stop kept its last message from the agent. */
const STOPPED_UNSENT = "You stopped it before it got its last message.";
const BUDGET_RAISED = "The person raised your spending limit for this task to";

/** Events that need a one-time reaction, beyond keeping jobs in step with their chats. */
const REACTIONS = new Set([
  "task.question.answered",
  "task.revised",
  "task.result.recorded",
  "task.review.attached",
  "task.cancelled",
  "task.closed",
  "task.takeover.started",
  "task.takeover.ended",
  "goal.task.budget.set",
  "buddy.updated",
]);

/**
 * Runs buddy jobs. It starts queued jobs within the limits (each in its own worktree and chat, with a
 * brief), keeps each job's status in step with its chat, records the result when the buddy calls
 * task_done, and passes work on by the buddies' handoff rules. When an Auto job gets stuck it steps up
 * to a stronger model once; when an agent hits its usage limit the job moves to the next best one.
 *
 * Every command it sends has an id made from the job and the step, so after a restart the same step is
 * never taken twice.
 */
export class TaskReactor {
  private readonly unsubscribe: () => void;
  private readonly unsubscribeSaved: (() => void) | undefined;
  /** Chats whose job waits for a save of its files, and since when. */
  private readonly unsaved = new Map<string, number>();
  private running: Promise<void> | undefined;
  private dirty = false;
  /** Events still to react to, oldest first. One stays here until its reaction is done. */
  private readonly reactions: RuntimeEventEnvelope[] = [];
  /** Each buddy's jobs in order, the buddies side by side: one slow start holds up nobody else. */
  private readonly lanes: Lanes;
  /** The stopped jobs a buddy reads, by job. They run outside the lanes, since one can take minutes. */
  private readonly readings = new Map<string, Reading>();
  private readonly reads = new Set<Promise<void>>();
  private readonly closing = new AbortController();
  /** Chats with a turn going. */
  private readonly working = new Set<string>();
  private readonly now: () => Date;
  private readonly startedAt: number;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    private readonly engine: Engine,
    private readonly options: TaskReactorOptions,
  ) {
    this.now = options.now ?? (() => new Date());
    this.startedAt = this.now().getTime();
    this.approvals = new BuddyApprovals(engine);
    this.lanes = new Lanes(
      (buddyId) => this.advance(buddyId),
      (error) => this.options.onError?.(error),
    );
    this.unsubscribe = engine.subscribe((envelope) => this.observe(envelope));
    this.unsubscribeSaved = options.changes?.onChangesSaved((threadId) => {
      if (this.unsaved.delete(threadId)) this.schedule();
    });
    this.timer = setInterval(() => this.schedule(), options.checkEveryMs ?? 15_000);
    this.timer.unref?.();
    this.schedule();
  }

  stop(): void {
    this.closing.abort();
    this.unsubscribe();
    this.unsubscribeSaved?.();
    clearInterval(this.timer);
  }

  async waitForIdle(): Promise<void> {
    while (this.running || this.lanes.busy || this.reads.size > 0) {
      await this.running;
      await this.lanes.idle();
      await Promise.all(this.reads);
    }
  }

  private observe(envelope: RuntimeEventEnvelope): void {
    const type = envelope.event.type;
    if (REACTIONS.has(type) || turnOver(envelope.event)) this.reactions.push(envelope);
    if (this.midTurn(envelope.event)) return;
    if (
      type.startsWith("task.") ||
      type.startsWith("goal.") ||
      type.startsWith("thread.") ||
      type.startsWith("worktree.") ||
      type.startsWith("buddies.") ||
      type.startsWith("buddy.") ||
      type === "runtime.ready"
    )
      this.schedule();
  }

  /** Whether the event is words or a step of a turn still going. No job changes on those; the turn's end counts. */
  private midTurn(event: RuntimeEvent): boolean {
    if (event.type === "thread.status.changed") {
      if (event.status === "working") this.working.add(event.threadId);
      else this.working.delete(event.threadId);
    }
    if (event.type === "thread.message.appended") return this.working.has(event.message.threadId);
    return event.type === "thread.activity.updated" && this.working.has(event.activity.threadId);
  }

  private schedule(): void {
    this.dirty = true;
    if (this.running) return;
    this.running = this.loop().finally(() => {
      this.running = undefined;
    });
  }

  private async loop(): Promise<void> {
    while (this.dirty) {
      this.dirty = false;
      try {
        await this.runOnce();
      } catch (error) {
        this.options.onError?.(error);
      }
    }
  }

  /** Job attempts that already asked for their failed worktree to be made again. */
  private readonly worktreeRetries = new Set<string>();

  private readonly approvals: BuddyApprovals;

  private async runOnce(): Promise<void> {
    for (let next = this.reactions[0]; next; next = this.reactions[0])
      try {
        await this.react(next);
      } finally {
        this.reactions.shift();
      }
    const state = await this.engine.projection();
    await this.approvals.answer(state);
    const tasks = state.tasks ?? [];
    // Forget retries for attempts that are over, so the set does not grow for the life of the server.
    const attempts = new Set(tasks.filter((task) => task.status === "preparing").map(attemptKey));
    for (const attempt of this.worktreeRetries) if (!attempts.has(attempt)) this.worktreeRetries.delete(attempt);
    for (const buddyId of new Set(tasks.filter(isActiveTask).map((task) => task.buddyId))) this.lanes.run(buddyId);
    if (!state.buddySettings?.paused) await this.startQueued(await this.engine.projection());
  }

  /** Takes each of a buddy's running jobs one step on, in order. */
  private async advance(buddyId: string): Promise<void> {
    for (const { taskId } of (await this.engine.projection()).tasks?.filter((task) => task.buddyId === buddyId) ?? []) {
      // Read again for each job, so two that start together do not pick the same name for their chats.
      const state = await this.engine.projection();
      const task = this.unheld(state, taskId);
      if (task?.status === "preparing") await this.prepare(state, task);
      else if (task && isRunning(task)) {
        const saved = await this.savedState(state, task);
        const current = saved && this.unheld(saved, taskId);
        if (current && isRunning(current)) await this.sync(saved, current);
      }
    }
  }

  /**
   * The job, unless an event about it is still to be reacted to. A job the person answered, sent back or gave more
   * to spend is working again before its chat has the message saying so: that chat is idle, but the job is not over.
   * The pass that reacts starts the buddy's jobs again afterwards.
   */
  private unheld(state: RuntimeProjection, taskId: string): TaskProjection | undefined {
    if (this.reactions.some(({ event }) => "taskId" in event && event.taskId === taskId)) return undefined;
    return state.tasks?.find((entry) => entry.taskId === taskId);
  }

  /** Starts the oldest queued jobs that fit within each buddy's limit and the overall limit. */
  private async startQueued(state: RuntimeProjection): Promise<void> {
    const tasks = state.tasks ?? [];
    // A job that waits for a teammate's part does nothing meanwhile. Counted, it could keep that part from starting.
    const running = tasks.filter((task) => isActiveTask(task) && !this.waitsForPart(state, task));
    let total = running.length;
    const perBuddy = new Map<string, number>();
    for (const task of running) perBuddy.set(task.buddyId, (perBuddy.get(task.buddyId) ?? 0) + 1);
    const queued = tasks
      .filter((task) => task.status === "queued")
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    // A folder two jobs would share (a buddy's home for web jobs, a project's checkout for the Primary) takes one
    // job at a time: its tools find the calling job by its folder, so a second one there could report as the first.
    const places = new Set<string>();
    for (const task of tasks) {
      const place = isActiveTask(task) ? sharedPlace(state, task) : undefined;
      if (place) places.add(place);
    }
    // A team runs only so many of its jobs at once, as the person set in its defaults.
    const maxParallel = teamDefaults(state.buddySettings).maxParallel;
    const perTeam = new Map<string, number>();
    for (const task of tasks)
      if (isActiveTask(task) && teamOf(state, task))
        perTeam.set(task.origin.goalId as string, (perTeam.get(task.origin.goalId as string) ?? 0) + 1);
    for (const task of queued) {
      if (total >= MAX_ACTIVE_JOBS) return;
      const team = teamOf(state, task);
      if (team) {
        if (team.status !== "working") continue;
        const item = team.team.plan.find((entry) => entry.taskId === task.taskId);
        const dependencies = team.team.plan.filter((entry) => item?.dependsOn?.includes(entry.planTaskId));
        if (dependencies.some((entry) => teamTaskState(state, team, entry) !== "done")) continue;
        // What the team's chats reported so far, running ones included, not only the costs of jobs that ended.
        const limit = teamDefaults(state.buddySettings).budgetUsd;
        if (limit && teamSpend(state, team.goalId).usd >= limit) continue;
        // A task tried again after it hit its own limit waits until the person raises the limit.
        if (item?.budgetUsd !== undefined && taskSpend(state, task).usd >= item.budgetUsd) continue;
      }
      if (team && (perTeam.get(team.goalId) ?? 0) >= maxParallel) continue;
      const buddy = findBuddy(state, task.buddyId);
      if (!buddy || buddy.archived) {
        await this.dispatch({ type: "task.cancel", taskId: task.taskId }, `task:${task.taskId}:orphan`);
        continue;
      }
      const active = perBuddy.get(task.buddyId) ?? 0;
      if (active >= buddy.maxActiveJobs) continue;
      // Past its weekly budget, a buddy's new jobs wait until the person raises it or the week moves on.
      if (overBudget(state, buddy, this.now())) continue;
      // Spending lands only when a job ends, so count each running job at this week's average cost too; otherwise
      // jobs started side by side could all slip under the budget and overshoot it together.
      if (budgetReserved(state, buddy, active, this.now())) continue;
      // A paused group's work, or a group past its weekly budget, waits too.
      const group = taskGroup(state, task);
      if (group && groupHold(state, group, this.now())) continue;
      const place = sharedPlace(state, task);
      if (place && places.has(place)) continue;
      if (place) places.add(place);
      perBuddy.set(task.buddyId, active + 1);
      if (team) perTeam.set(team.goalId, (perTeam.get(team.goalId) ?? 0) + 1);
      total += 1;
      await this.dispatch(
        { type: "task.prepare", taskId: task.taskId },
        `task:${task.taskId}:prepare:${task.picks.length}:${task.updatedAt}`,
      );
    }
  }

  private placement(state: RuntimeProjection, task: TaskProjection, buddy: BuddyProjection) {
    if (handsOut(state, task, buddy) && !task.parentTaskId && !task.origin.threadId && !task.origin.goalId) {
      const checkout = state.worktrees.find(
        (worktree) =>
          worktree.projectId === task.projectId && worktree.kind === "checkout" && worktree.status === "ready",
      );
      if (checkout) return { worktreeId: checkout.worktreeId, shared: true, create: false };
    }
    return { worktreeId: stableId(`buddy-worktree:${task.taskId}`), shared: false, create: true };
  }

  private async prepare(state: RuntimeProjection, task: TaskProjection): Promise<void> {
    const buddy = findBuddy(state, task.buddyId);
    const project = state.projects.find((candidate) => candidate.projectId === task.projectId);
    if (!buddy || !project) {
      await this.fail(task, "Its buddy or project is gone.");
      return;
    }
    // A web job runs in the buddy's own home, with its own browser.
    if (isBuddyHome(project)) {
      const home = this.options.homes ? await this.options.homes.home(state, buddy) : undefined;
      if (!home) {
        await this.fail(task, "Its home folder could not be made.");
        return;
      }
      await this.begin(await this.engine.projection(), task, buddy, project, home, true);
      return;
    }
    const place = this.placement(state, task, buddy);
    const worktree = state.worktrees.find((candidate) => candidate.worktreeId === place.worktreeId);
    const branch = worktree?.branch ?? `${slug(buddy.name, 16)}/${slug(task.goal)}-${place.worktreeId.slice(0, 10)}`;
    if (!worktree) {
      if (!place.create) {
        await this.fail(task, "The worktree it should work in is gone.");
        return;
      }
      const workspaceRoot = `${project.path.replace(/[\\/]+$/u, "")}-worktrees`;
      const parent = task.parentTaskId
        ? state.tasks?.find((candidate) => candidate.taskId === task.parentTaskId)
        : undefined;
      const goal = state.goals?.find((entry) => entry.goalId === task.origin.goalId);
      const dependency = goal?.team?.plan.find((entry) => entry.taskId === task.taskId)?.dependsOn?.[0];
      const first = goal?.team?.plan.find((entry) => entry.planTaskId === dependency);
      const pinned =
        parent?.result?.commit ?? state.tasks?.find((entry) => entry.taskId === first?.taskId)?.result?.commit;
      const baseRef = pinned ?? task.baseRef ?? parent?.branch;
      const sourceId =
        task.origin.threadId ?? state.goals?.find((goal) => goal.goalId === task.origin.goalId)?.sourceThreadId;
      const sourceWorktreeId = state.threads.find((entry) => entry.threadId === sourceId)?.worktreeId;
      // A buddy chat runs in the buddy's home, not the project, so it has no changes to carry over.
      const source = state.worktrees.find(
        (entry) => entry.worktreeId === sourceWorktreeId && entry.projectId === project.projectId,
      );
      const snapshotOf =
        goal?.team?.phase === "summing_up"
          ? goal.team.combine?.worktreeId
          : pinned || goal?.team?.phase === "combining"
            ? undefined
            : (parent?.worktreeId ?? source?.worktreeId);
      if (task.kind === "review" && !snapshotOf && !pinned && goal?.team?.phase !== "combining") {
        await this.fail(task, "Restore the source worktree before retrying this job.");
        return;
      }
      const receipt = await this.dispatch(
        {
          type: "worktree.create",
          worktreeId: place.worktreeId,
          projectId: project.projectId,
          path: `${workspaceRoot}/${worktreeFolderName(branch, place.worktreeId)}`,
          workspaceRoot,
          branch,
          ...(snapshotOf ? { snapshotOf } : {}),
          ...(baseRef ? { baseRef } : {}),
        } as RuntimeCommand,
        `task:${task.taskId}:worktree`,
      );
      if (receipt.status === "rejected")
        await this.fail(task, receipt.error?.message ?? "Its worktree could not be made.");
      return;
    }
    // A failed worktree is made again once per attempt, so Try again (or a passing hiccup) can recover; failing
    // again in the same attempt ends the job.
    if (worktree.status === "failed" && place.create) {
      const attempt = attemptKey(task);
      if (!this.worktreeRetries.has(attempt)) {
        this.worktreeRetries.add(attempt);
        await this.dispatch(
          { type: "worktree.retry", worktreeId: worktree.worktreeId } as RuntimeCommand,
          `task:${task.taskId}:worktree-retry:${task.updatedAt}`,
        );
        return;
      }
    }
    if (worktree.status === "failed" || worktree.status === "cancelled" || worktree.status === "cancelling") {
      await this.fail(task, "Its worktree could not be made.");
      return;
    }
    const setup = state.worktreeSetups?.find((entry) => entry.worktreeId === worktree.worktreeId);
    if (worktree.status !== "ready" || isWorktreeSetupBlocking(setup)) return;
    const team = teamOf(state, task);
    const item = team?.team.plan.find((entry) => entry.taskId === task.taskId);
    if (team && item?.dependsOn?.length && !task.threadId) {
      const git = this.options.git;
      try {
        for (const id of item.dependsOn) {
          const required = team.team.plan.find((entry) => entry.planTaskId === id);
          const job = state.tasks?.find((entry) => entry.taskId === required?.taskId);
          const source = state.worktrees.find((entry) => entry.worktreeId === job?.worktreeId);
          if (
            !git ||
            !source ||
            source.kind === "checkout" ||
            !job?.branch ||
            !required ||
            teamTaskState(state, team, required) !== "done"
          )
            throw new Error("The prerequisite branch is unavailable.");
          const { branch, goal, result } = job;
          const commit =
            result?.commit ?? (await this.oneByOne(() => git.checkpoint(source.path, branch, firstSentence(goal, 72))));
          const outcome = await git.merge(worktree.path, commit, `Include ${firstSentence(job.goal, 72)}`);
          if (outcome.kind !== "merged")
            throw new Error(
              outcome.kind === "conflict" ? `Resolve conflicts in ${outcome.files.join(", ")}` : outcome.message,
            );
        }
      } catch (error) {
        await this.fail(task, error instanceof Error ? error.message : "Could not include the prerequisite branch.");
        return;
      }
    }
    await this.begin(state, task, buddy, project, worktree, place.shared);
  }

  private committing: Promise<unknown> = Promise.resolve();

  /** Two buddies can need the same earlier branch committed, and git refuses two commits in one folder at once. */
  private oneByOne<T>(commit: () => Promise<T>): Promise<T> {
    const next = this.committing.then(commit);
    this.committing = next.catch(() => undefined);
    return next;
  }

  /** What kind of job this is: a lead's planning turn, a web job, or read from its goal. */
  private profileOf(state: RuntimeProjection, task: TaskProjection, project: ProjectProjection) {
    if (task.profile) return task.profile;
    if (this.goalOf(state, task)) return { kind: "plan", size: "m", risk: "low", needsBrowser: false } as const;
    const read = profileJob({ goal: task.goal, skill: task.skill, kind: task.kind, origin: task.origin.kind });
    return isBuddyHome(project) ? { ...read, kind: "web" as const, needsBrowser: true } : read;
  }

  /** The goal a job plans, when it is the lead's planning turn on it. */
  private goalOf(state: RuntimeProjection, task: TaskProjection) {
    if (task.origin.kind !== "goal" || !task.origin.goalId) return undefined;
    return (state.goals ?? []).find((goal) => goal.goalId === task.origin.goalId && goal.buddyId === task.buddyId);
  }

  /** The job's first message: a lead's plan brief, or the usual job brief. */
  private briefFor(
    state: RuntimeProjection,
    task: TaskProjection,
    buddy: BuddyProjection,
    project: ProjectProjection,
    worktree: WorktreeProjection,
  ): string {
    const goal = this.goalOf(state, task);
    if (goal) return leadBrief({ buddy, goal, state, maxRounds: MAX_GOAL_ROUNDS * (goal.resumes + 1) });
    const parent = task.parentTaskId
      ? state.tasks?.find((candidate) => candidate.taskId === task.parentTaskId)
      : undefined;
    return jobBrief({
      buddy,
      task,
      project,
      branch: worktree.branch,
      parent,
      primary: handsOut(state, task, buddy) && !isBuddyHome(project),
      homePath: isBuddyHome(project) ? worktree.path : undefined,
      about: state.buddySettings?.aboutMe,
      group: taskGroup(state, task),
    });
  }

  /** Picks the agent, starts the job's chat with its brief, and marks the job started. */
  private async begin(
    state: RuntimeProjection,
    task: TaskProjection,
    buddy: BuddyProjection,
    project: ProjectProjection,
    worktree: WorktreeProjection,
    shared: boolean,
  ): Promise<void> {
    const profile = this.profileOf(state, task, project);
    const author =
      task.kind === "review"
        ? state.tasks?.find((entry) => entry.taskId === task.parentTaskId)?.pick?.provider
        : undefined;
    const independent =
      author && buddy.engine.mode === "auto" && !task.override
        ? await this.pick(state, task, buddy, profile, { exclude: (provider) => provider === author })
        : undefined;
    const pick = independent ?? (await this.pick(state, task, buddy, profile));
    if (!pick) {
      await this.fail(task, "No agent can run this job. Install or sign in to one in Settings.");
      return;
    }
    const threadId = stableId(`buddy-thread:${task.taskId}:0:${task.updatedAt}`);
    const started = await this.startThread(state, task, buddy, project, worktree, threadId, pick, shared);
    if (!started) return;
    // The chat shows the job; the brief goes with it as context, so the chat is named after the job.
    await this.queue(
      threadId,
      task.goal,
      `buddy:${task.taskId}:brief`,
      this.briefFor(state, task, buddy, project, worktree),
      pick.effort,
    );
    await this.dispatch(
      {
        type: "task.start",
        taskId: task.taskId,
        threadId,
        worktreeId: worktree.worktreeId,
        branch: worktree.branch,
        profile,
        pick,
      },
      `task:${task.taskId}:start:${threadId}`,
    );
  }

  private async pick(
    state: RuntimeProjection,
    task: TaskProjection,
    buddy: BuddyProjection,
    profile: NonNullable<TaskProjection["profile"]>,
    extra: { exclude?: (provider: string) => boolean; minTier?: number } = {},
  ) {
    const tasks = state.tasks ?? [];
    const [used, providers] = await Promise.all([
      this.options.usage?.().catch(() => new Map<string, number>()) ?? new Map<string, number>(),
      this.options.providers().catch(() => []),
    ]);
    const last = [...tasks].reverse().find((candidate) => candidate.buddyId === buddy.buddyId && candidate.pick)
      ?.pick?.provider;
    const preferred = new Set(
      tasks
        .filter((candidate) => candidate.override && candidate.profile?.kind === profile.kind)
        .map((candidate) => candidate.override?.provider as string),
    );
    return pickEngine({
      buddy: { engine: buddy.engine, permissionMode: jobAccess(state, task) },
      profile,
      candidates: candidatesFor(providers, buddy, task.override),
      records: trackRecords(tasks),
      quality: qualityFor(buddy, state.buddySettings),
      used,
      lastProvider: last,
      preferred,
      override: task.override !== undefined,
      ...(extra.exclude ? { exclude: (candidate) => extra.exclude?.(candidate.provider) ?? false } : {}),
      ...(extra.minTier !== undefined ? { minTier: extra.minTier } : {}),
      now: this.now().toISOString(),
    });
  }

  private async startThread(
    state: RuntimeProjection,
    task: TaskProjection,
    buddy: BuddyProjection,
    project: ProjectProjection,
    worktree: WorktreeProjection,
    threadId: string,
    pick: NonNullable<TaskProjection["pick"]>,
    shared: boolean,
  ): Promise<boolean> {
    let name: string | undefined;
    for (const candidate of [
      buddy.name,
      `${buddy.name} 2`,
      `${buddy.name} 3`,
      `${buddy.name} ${task.taskId.slice(0, 4)}`,
    ])
      if (!agentNameTaken(state, { projectId: project.projectId, name: candidate })) {
        name = candidate;
        break;
      }
    const receipt = await this.dispatch(
      {
        type: "thread.start",
        threadId,
        worktreeId: worktree.worktreeId,
        provider: pick.provider,
        cwd: worktree.path,
        permissionMode: task.kind === "review" ? "read-only" : pick.permissionMode,
        unattended: true,
        ...(pick.model ? { model: pick.model } : {}),
        ...(pick.accountId ? { accountId: pick.accountId } : {}),
        ...(name ? { name } : {}),
        ...(shared || state.threads.some((thread) => thread.worktreeId === worktree.worktreeId)
          ? { shareWorktree: true }
          : {}),
      } as RuntimeCommand,
      `task:${task.taskId}:thread:${threadId}`,
    );
    if (receipt.status === "rejected") {
      await this.fail(task, receipt.error?.message ?? "Its chat could not start.");
      return false;
    }
    return true;
  }

  /** Keeps a running job's status in step with its chat. */
  private async sync(state: RuntimeProjection, task: TaskProjection): Promise<void> {
    const thread = state.threads.find((candidate) => candidate.threadId === task.threadId);
    if (!thread) return;
    const request = (state.requests ?? []).find(
      (candidate) => candidate.threadId === thread.threadId && this.approvals.waitsOnPerson(state, thread, candidate),
    );
    if (request) {
      if (task.status !== "needs_you")
        await this.setStatus(task, "needs_you", { kind: "approval", text: approvalText(state, task) });
      return;
    }
    if (task.status === "needs_you" && task.needs?.kind === "approval") {
      await this.setStatus(task, "working");
      return;
    }
    if (task.status === "needs_you") {
      // The person sent the change in the job's own chat instead. A turn can be over before this looks at it.
      if ((task.needs?.kind === "stuck" || task.needs?.kind === "question") && wroteSince(state, task)) {
        await this.dispatch(
          { type: "task.status", taskId: task.taskId, status: "working", fresh: true },
          `task:${task.taskId}:fresh:${task.updatedAt}`,
        );
        return;
      }
      const goesOn = thread.status === "idle" ? !stoppedUnsent(state, thread.threadId) : thread.status !== "stopped";
      if (goesOn && task.needs?.text?.startsWith(STOPPED_UNSENT)) await this.setStatus(task, "working");
      return;
    }
    if (await this.overLimit(state, task, thread)) return;
    if (thread.status === "working" || thread.status === "starting" || thread.status === "waiting") {
      const turn = (state.turns ?? []).findLast((entry) => entry.threadId === thread.threadId && !entry.completedAt);
      const limit = this.options.turnLimitMs ?? TURN_LIMIT_MS;
      const since = turn ? Date.parse(turn.startedAt) : Date.parse(task.updatedAt);
      if (Number.isFinite(since) && this.now().getTime() - since > limit) {
        await this.dispatch(
          { type: "thread.stop", threadId: thread.threadId } as RuntimeCommand,
          `task:${task.taskId}:overtime:${turn?.turnId ?? thread.status}`,
        );
        await this.fail(
          task,
          thread.status === "waiting"
            ? "It got stuck waiting on a prompt nobody could answer, so I stopped it. Try again."
            : `It worked for over ${Math.round(limit / 60_000)} minutes without finishing, so I stopped it. Try again, or split it into smaller jobs.`,
        );
        return;
      }
    }
    if (task.waitsUntil && !thread.usageLimit)
      await this.dispatch({ type: "task.wait", taskId: task.taskId }, `task:${task.taskId}:waited:${task.waitsUntil}`);
    if (thread.usageLimit) {
      if (task.waitsUntil === thread.usageLimit.resetsAt && this.resetsLater(task.waitsUntil)) return;
      await this.switchAway(state, task, `${task.pick?.model ?? thread.provider} hit its usage limit`);
      return;
    }
    if (thread.status === "failed") {
      await this.stepUp(state, task, thread.errorMessage);
      return;
    }
    const resting = this.resting(task, thread);
    const waiting = (state.queuedMessages ?? []).some((message) => message.threadId === thread.threadId);
    if (resting && waiting) {
      await this.dispatch(
        { type: "thread.wake", threadId: thread.threadId } as RuntimeCommand,
        `task:${task.taskId}:wake:${thread.updatedAt}`,
      );
      return;
    }
    // Idle before its first answer means the brief has not gone in yet. A chat that rests may have been cut off
    // before it said a word.
    const answered = (state.messages ?? []).some(
      (message) =>
        message.threadId === thread.threadId && (message.role === "assistant" || (resting && message.role === "user")),
    );
    if (thread.status === "stopped" && !(resting && answered)) {
      // A job let go on past its spending limit wakes its stopped chat with a queued note: it is not over yet.
      const resuming =
        Boolean(thread.providerSessionId) &&
        (state.queuedMessages ?? []).some(
          (message) => message.threadId === thread.threadId && message.text.startsWith(BUDGET_RAISED),
        );
      if (resuming) return;
      await this.setStatus(task, "stopped");
      return;
    }
    if (thread.status !== "idle" && !resting) return;
    if (waiting) return;
    if (!resting && stoppedUnsent(state, thread.threadId)) {
      if (answered)
        await this.setStatus(task, "needs_you", {
          kind: "stuck",
          // Each offers what its row has buttons for.
          text: `${STOPPED_UNSENT} ${
            teamOf(state, task)
              ? "Send it again in its chat, use the work as is, or drop it"
              : "Steer it to send the change again, or drop it"
          }`,
        });
      else await this.setStatus(task, "stopped");
      return;
    }
    if (!answered || this.helping(state, thread.threadId)) return;
    if (this.options.decide && runsUntilDone(task)) {
      // What it gave to a teammate is part of the job. The end of that part starts another pass.
      if (this.waitsForPart(state, task)) return;
      if (await this.keepGoing(state, task, thread.threadId, this.options.decide)) return;
    } else if (task.finished) {
      const failedCheck = task.finished.checks?.find((check) => !check.passed);
      if (failedCheck && teamOf(state, task)) {
        await this.fail(task, firstSentence(`Check failed: ${failedCheck.command}`, 200));
        return;
      }
      // A team task's claim that a check passed has to hold up against the last run of it ZLI saw.
      const contradicted = teamOf(state, task)
        ? checkEvidence(task.finished.checks, await this.ranChecks(state, task)).find(
            (entry) => entry.verdict === "contradicted",
          )
        : undefined;
      if (contradicted) {
        await this.fail(
          task,
          `It said ${contradicted.command} passed, but the last run ZLI saw failed${contradicted.detail ? `: ${contradicted.detail}` : ""}`.slice(
            0,
            290,
          ),
        );
        return;
      }
      await this.recordResult(state, task, task.finished.summary, task.finished.screenshots);
      return;
    }
    // It ended its turn to wait for a secret, and the answer starts the next one.
    if ((state.requests ?? []).some((entry) => entry.threadId === thread.threadId && isSecretCard(entry.requestId)))
      return;
    if (!task.nudged) {
      await this.followUp(state, task, nudgeText(), `buddy:${task.taskId}:nudge:${task.revisions.length}`);
      await this.dispatch(
        { type: "task.status", taskId: task.taskId, status: "working", nudged: true },
        `task:${task.taskId}:nudged:${task.revisions.length}`,
      );
      return;
    }
    const last = [...(state.messages ?? [])]
      .reverse()
      .find((message) => message.threadId === thread.threadId && message.role === "assistant");
    await this.recordResult(
      state,
      task,
      last?.text.trim() ? firstSentence(last.text, 400) : "Finished without a summary.",
      [],
    );
  }

  /** Whether the job's own agent is done for now, and a part it gave to a teammate is not. */
  private waitsForPart(state: RuntimeProjection, task: TaskProjection): boolean {
    if (!this.options.decide || !runsUntilDone(task) || task.status !== "working" || task.finished) return false;
    const chat = state.threads.find((thread) => thread.threadId === task.threadId)?.status;
    return (
      (chat === "idle" || chat === "stopped") &&
      (state.tasks ?? []).some((entry) => entry.parentTaskId === task.taskId && isBusyTask(entry))
    );
  }

  /** Whether ZLI closed or let its agent go, so the job is not over: its next message starts the chat again. */
  private resting(task: TaskProjection, thread: RuntimeProjection["threads"][number]): boolean {
    return (
      thread.status === "stopped" &&
      this.options.decide !== undefined &&
      runsUntilDone(task) &&
      thread.providerSessionId !== undefined &&
      !thread.stopRequested
    );
  }

  /**
   * Stops a team task or a job that spent past the limit the person set for it, and asks them how to go on. Spending is
   * known only as the agent reports it, at the end of a turn or as it goes, so a turn can run past the limit
   * before it is stopped. A job that already handed in its work, or was nudged for its summary, is left to
   * finish: stopping it would only throw the work away.
   */
  private async overLimit(
    state: RuntimeProjection,
    task: TaskProjection,
    thread: RuntimeProjection["threads"][number],
  ): Promise<boolean> {
    const team = teamOf(state, task);
    const budget = runsUntilDone(task) ? state.buddySettings?.jobs?.budgetUsd : undefined;
    // Each time the person says to keep going, the job gets as much again.
    const legs = 1 + task.revisions.filter((revision) => revision.note === KEEP_GOING).length;
    const limit = team
      ? team.team.plan.find((entry) => entry.taskId === task.taskId)?.budgetUsd
      : budget && budget * legs;
    if (limit === undefined) return false;
    const busy = thread.status === "working" || thread.status === "starting" || thread.status === "waiting";
    if (!busy && ((thread.status !== "idle" && !this.resting(task, thread)) || task.finished || task.nudged))
      return false;
    const spent = taskSpend(state, task).usd;
    if (spent < limit) return false;
    if (busy)
      await this.dispatch(
        { type: "thread.interrupt", threadId: thread.threadId } as RuntimeCommand,
        `task:${task.taskId}:budget-stop:${thread.activeTurnId ?? thread.status}:${limit}`,
      );
    await this.setStatus(task, "needs_you", {
      kind: "budget",
      text: team
        ? `Spent $${spent.toFixed(2)} of its $${limit.toFixed(2)} limit, so I stopped it. Raise the limit, use the work as it is, or drop it`
        : `Spent $${spent.toFixed(2)} of its $${limit.toFixed(2)} budget, so I stopped it. Keep going gives it $${(budget ?? 0).toFixed(2)} more`,
    });
    return true;
  }

  /**
   * The state to take a job on from. A turn's files are saved just after it ends, and the result counts them, so a
   * chat that ended its turn gives none while that goes on, nor does another agent start in its folder. The end of the
   * save starts another pass, also when no file changed.
   */
  private async savedState(state: RuntimeProjection, task: TaskProjection): Promise<RuntimeProjection | undefined> {
    const ended = (current: RuntimeProjection) =>
      current.threads.find((entry) => entry.threadId === task.threadId && ENDED_TURN.has(entry.status));
    if (!this.options.changes || !ended(state)) return state;
    if (this.saving(ended(state))) return undefined;
    // The save may have ended after the state was read. What it recorded is in this one.
    const saved = await this.engine.projection();
    return this.saving(ended(saved)) ? undefined : saved;
  }

  /**
   * Whether a sub-agent of the chat still works. Claude can end its turn while one does, and the job is not done
   * without it. One that has run longer than a whole turn may is stuck, and holds the job no more.
   */
  private helping(state: RuntimeProjection, threadId: string): boolean {
    const since = this.now().getTime() - (this.options.turnLimitMs ?? TURN_LIMIT_MS);
    return (state.activities ?? []).some(
      (step) =>
        step.threadId === threadId &&
        step.subAgent !== undefined &&
        step.status === "running" &&
        step.startedAt !== undefined &&
        Date.parse(step.startedAt) > since,
    );
  }

  private saving(thread: RuntimeProjection["threads"][number] | undefined): boolean {
    if (!thread || !this.options.changes?.savingChanges(thread.threadId)) return false;
    const now = this.now().getTime();
    const since = this.unsaved.get(thread.threadId) ?? now;
    this.unsaved.set(thread.threadId, since);
    return now - since <= SAVE_LIMIT_MS;
  }

  /**
   * Takes a stopped job on until its work is proven or it needs the person. False when it should get the reminder:
   * nobody could say what is next, and it never called itself finished.
   */
  private async keepGoing(
    state: RuntimeProjection,
    task: TaskProjection,
    threadId: string,
    decide: NonNullable<TaskReactorOptions["decide"]>,
  ): Promise<boolean> {
    if (state.buddySettings?.paused) return true;
    const last = (state.turns ?? []).findLast((entry) => entry.threadId === threadId);
    const turn = last?.turnId ?? "";
    const home = isBuddyHome(state.projects.find((entry) => entry.projectId === task.projectId));
    const record = await this.recordOf(state, task);
    const first = firstMove(task, record, home);
    if (first.kind === "next") return this.make(state, task, first, { turn, record, home });

    const answered = task.questions.filter((question) => question.answer !== undefined).length;
    const step = [
      threadId,
      turn,
      task.revisions.length,
      answered,
      task.tries?.length ?? 0,
      Boolean(task.finished),
    ].join();
    const reading = this.readings.get(task.taskId);
    if (reading?.step !== step) {
      this.read(state, task, record, step, decide);
      return true;
    }
    if (!reading.over) return true;
    if (!reading.decision && !task.finished && !task.nudged) return false;
    return this.make(state, task, checkedMove(task, reading.decision, record, home), { turn, record, home });
  }

  /** Asks the Primary, or the job's own buddy without one, how the job goes on. Its answer starts another pass. */
  private read(
    state: RuntimeProjection,
    task: TaskProjection,
    record: WorkRecord,
    step: string,
    decide: NonNullable<TaskReactorOptions["decide"]>,
  ): void {
    const reading: Reading = { step, over: false };
    this.readings.set(task.taskId, reading);
    const { signal } = this.closing;
    const ask = async () => {
      const primary = state.buddies?.find((buddy) => buddy.role === "primary" && !buddy.archived);
      const reader = primary ?? findBuddy(state, task.buddyId);
      if (!reader) return;
      const text = stoppedJobBrief(state, reader, task, record);
      for (const attempt of [1, 2]) {
        // Each start of ZLI asks anew: the chat it asked in before may have ended without an answer.
        const key = `job-read:${task.taskId}:${step}:${attempt}:${Date.now()}`;
        const said = await decide(state, reader, { key, text }, signal);
        if (said === "limit" || signal.aborted) return;
        reading.decision = said ? parseDecision(said) : undefined;
        if (reading.decision) return;
      }
    };
    const stopped = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    const job = Promise.race([ask(), stopped])
      .catch((error) => this.options.onError?.(error))
      .finally(() => {
        reading.over = true;
        this.reads.delete(job);
        if (!signal.aborted) this.schedule();
      });
    this.reads.add(job);
  }

  private async make(
    state: RuntimeProjection,
    task: TaskProjection,
    move: Move,
    { turn, record, home }: { turn: string; record: WorkRecord; home: boolean },
  ): Promise<true> {
    this.readings.delete(task.taskId);
    const key = `${task.revisions.length}:${task.questions.length}:${task.tries?.length ?? 0}:${turn}`;
    if (move.kind === "next") {
      // Noted after it is sent. A crash in between sends it again under the same id, which ZLI takes only once.
      await this.followUp(state, task, continueText(move.text), `buddy:${task.taskId}:go:${key}`);
      await this.dispatch(
        { type: "task.continue", taskId: task.taskId, note: move.text.slice(0, 2_000) },
        `task:${task.taskId}:go:${key}`,
      );
    } else if (move.kind === "ask")
      await this.dispatch(
        {
          type: "task.question.ask",
          taskId: task.taskId,
          questionId: stableId(`task-ask:${task.taskId}:${key}`),
          text: redactSecrets(move.text).text,
          ...(move.options ? { options: move.options } : {}),
        },
        `task:${task.taskId}:ask:${key}`,
      );
    else if (move.kind === "stuck")
      await this.setStatus(task, "needs_you", { kind: "stuck", text: move.text.slice(0, 300) });
    else {
      const summary = task.finished?.summary ?? move.text;
      const screenshots = task.finished?.screenshots ?? [];
      const proof = jobProof({ finished: { summary, screenshots } }, record, home);
      await this.recordResult(state, task, summary, screenshots, { proof, checks: record.checks });
    }
    return true;
  }

  /** What ZLI recorded of the job's work, across the chats it ran in and their helpers. */
  private async recordOf(state: RuntimeProjection, task: TaskProjection): Promise<WorkRecord> {
    const own = new Set<string>(taskThreadIds(state, task));
    for (const thread of state.threads) if (thread.startedBy && own.has(thread.startedBy)) own.add(thread.threadId);
    const { activities } = await this.engine.threadSteps([...own]);
    return workRecord(
      activities,
      (state.checkpoints ?? []).filter((checkpoint) => own.has(checkpoint.threadId)),
    );
  }

  /** The check commands the job's chats ran, as ZLI recorded them, with how the last run of each ended. */
  private async ranChecks(state: RuntimeProjection, task: TaskProjection) {
    // Asked for, not read from the state: it leaves out the steps of chats that went quiet, like a failed attempt's.
    const { activities } = await this.engine.threadSteps(taskThreadIds(state, task));
    // Across chats they come parked ones first, and the last run of a check is the one that counts.
    return checkRuns(
      activities.sort((left, right) => (left.startedAt ?? "").localeCompare(right.startedAt ?? "")),
      20,
    );
  }

  private async recordResult(
    state: RuntimeProjection,
    task: TaskProjection,
    summary: string,
    screenshots: readonly string[],
    shown?: { proof: TaskProof; checks: WorkRecord["checks"] },
  ): Promise<void> {
    const checkpoints = (state.checkpoints ?? []).filter((checkpoint) => checkpoint.threadId === task.threadId);
    const paths = new Set<string>();
    let insertions = 0;
    let deletions = 0;
    for (const checkpoint of checkpoints) {
      for (const file of checkpoint.files) paths.add(file.path);
      insertions += checkpoint.additions;
      deletions += checkpoint.deletions;
    }
    const cost = (state.usage ?? [])
      .filter((record) => record.threadId === task.threadId)
      .reduce((sum, record) => sum + (record.usage.costUsd ?? 0), 0);
    const ran =
      shown?.checks.map(({ command, passed }) => ({ command: shortCommand(command), passed })) ??
      (await this.ranChecks(state, task));
    const overlaps: TaskResult["overlaps"] = [];
    for (const other of state.tasks ?? []) {
      if (other.taskId === task.taskId || other.projectId !== task.projectId || !isOpenTask(other) || !other.threadId)
        continue;
      const shared = new Set<string>();
      for (const checkpoint of state.checkpoints ?? [])
        if (checkpoint.threadId === other.threadId)
          for (const file of checkpoint.files) if (paths.has(file.path)) shared.add(file.path);
      if (shared.size > 0) overlaps.push({ taskId: other.taskId, paths: [...shared].slice(0, 20) });
    }
    const startedAt = task.startedAt ? Date.parse(task.startedAt) : this.now().getTime();
    let commit: string | undefined;
    const own = state.worktrees.find((entry) => entry.worktreeId === task.worktreeId);
    if (
      this.options.git &&
      teamOf(state, task) &&
      task.kind === "job" &&
      task.branch &&
      own &&
      own.kind !== "checkout" &&
      own.worktreeId === stableId(`buddy-worktree:${task.taskId}`)
    ) {
      try {
        commit = await this.options.git.checkpoint(own.path, task.branch, firstSentence(task.goal, 72));
      } catch (error) {
        await this.fail(task, error instanceof Error ? error.message : "Could not record the task commit.");
        return;
      }
    }
    await this.dispatch(
      {
        type: "task.result",
        taskId: task.taskId,
        result: {
          summary: summary.slice(0, 2_000) || "Finished.",
          ...(shown ? { proof: shown.proof } : {}),
          ...(task.finished?.checks ? { checks: task.finished.checks } : {}),
          ...(task.finished?.remaining ? { remaining: task.finished.remaining } : {}),
          ...(ran.length > 0 ? { ran: ran.map(({ command, passed }) => ({ command, passed })) } : {}),
          ...(commit ? { commit } : {}),
          files: paths.size,
          paths: [...paths].slice(0, 100),
          insertions,
          deletions,
          screenshots: screenshots.slice(0, 8),
          ...(cost > 0 ? { costUsd: Math.round(cost * 10_000) / 10_000 } : {}),
          durationMs: Math.max(0, this.now().getTime() - startedAt),
          overlaps: overlaps.slice(0, 10),
        },
      },
      `task:${task.taskId}:result:${task.revisions.length}`,
    );
  }

  /** An Auto job that failed starts once more on a stronger model, on the same branch. */
  private async stepUp(state: RuntimeProjection, task: TaskProjection, error: string | undefined): Promise<void> {
    const buddy = findBuddy(state, task.buddyId);
    if (
      buddy &&
      task.pick?.source === "auto" &&
      task.picks.length < (teamDefaults(state.buddySettings).retries ?? 2) &&
      task.profile
    ) {
      const pick = await this.pick(state, task, buddy, task.profile, { minTier: modelTier(task.pick.model) });
      if (
        pick &&
        (await this.moveTo(state, task, buddy, {
          ...pick,
          reason: `Stepped up to ${pick.model ?? pick.provider}: stuck on ${task.pick.model ?? task.pick.provider}`,
        }))
      )
        return;
    }
    await this.fail(task, error ? firstSentence(error, 200) : "Its agent stopped with an error.");
  }

  /** Whether a usage limit still has to reset, or did so just now, so its chat is about to go on. */
  private resetsLater(until: string | undefined): boolean {
    // While ZLI was closed nothing could go on, so the time counts from its start.
    return until !== undefined && this.now().getTime() < Math.max(Date.parse(until), this.startedAt) + RESET_GRACE_MS;
  }

  private async switchAway(state: RuntimeProjection, task: TaskProjection, why: string): Promise<void> {
    const buddy = findBuddy(state, task.buddyId);
    const from = task.pick?.provider;
    if (
      buddy &&
      task.profile &&
      from &&
      task.pick?.source !== "locked" &&
      task.pick?.source !== "you" &&
      task.picks.length < (teamDefaults(state.buddySettings).retries ?? 2)
    ) {
      const tried = new Set<string>([from, ...task.picks.map((pick) => pick.provider)]);
      const pick = await this.pick(state, task, buddy, task.profile, { exclude: (provider) => tried.has(provider) });
      if (
        pick &&
        (await this.moveTo(state, task, buddy, {
          ...pick,
          reason: `Switched to ${pick.model ?? pick.provider}: ${why}`,
        }))
      )
        return;
    }
    const thread = state.threads.find((entry) => entry.threadId === task.threadId);
    const until = thread?.usageLimit?.resetsAt;
    if (thread && until && runsUntilDone(task) && thread.providerSessionId && this.resetsLater(until)) {
      await this.dispatch(
        { type: "thread.limit.resume", threadId: thread.threadId, autoResume: true },
        `task:${task.taskId}:resume:${thread.threadId}:${until}`,
      );
      await this.dispatch({ type: "task.wait", taskId: task.taskId, until }, `task:${task.taskId}:wait:${until}`);
      return;
    }
    await this.setStatus(task, "needs_you", { kind: "stuck", text: `${why}; no other agent can take over` });
  }

  private async moveTo(
    state: RuntimeProjection,
    task: TaskProjection,
    buddy: BuddyProjection,
    pick: NonNullable<TaskProjection["pick"]>,
  ): Promise<boolean> {
    const worktree = state.worktrees.find((candidate) => candidate.worktreeId === task.worktreeId);
    const project = state.projects.find((candidate) => candidate.projectId === task.projectId);
    if (!worktree || !project || worktree.status !== "ready") return false;
    if (task.threadId)
      await this.dispatch(
        { type: "thread.stop", threadId: task.threadId } as RuntimeCommand,
        `task:${task.taskId}:stop:${task.threadId}`,
      );
    const threadId = stableId(`buddy-thread:${task.taskId}:${task.picks.length + 1}`);
    if (!(await this.startThread(state, task, buddy, project, worktree, threadId, pick, true))) return false;
    await this.queue(
      threadId,
      task.goal,
      `buddy:${task.taskId}:brief:${threadId}`,
      `${this.briefFor(state, task, buddy, project, worktree)}\n\n${stepUpText(task)}`,
      pick.effort,
    );
    await this.dispatch(
      { type: "task.engine", taskId: task.taskId, pick, threadId },
      `task:${task.taskId}:engine:${threadId}`,
    );
    return true;
  }

  /** One-time reactions: answers, change requests, handoffs, and clean-up. */
  private async react(envelope: RuntimeEventEnvelope): Promise<void> {
    const event = envelope.event;
    // In line with the changes of access, so one made during the turn never lands after its end.
    if (event.type === "thread.status.changed") {
      this.approvals.turnEnded(event.threadId);
      return;
    }
    const state = await this.engine.projection();
    if (event.type === "buddy.updated") {
      const { permissionMode } = event.changes;
      if (permissionMode) this.approvals.accessChanged(state, event.buddyId, permissionMode);
      return;
    }
    const taskId = "taskId" in event ? (event.taskId as string) : undefined;
    const task = state.tasks?.find((candidate) => candidate.taskId === taskId);
    if (!task) return;
    switch (event.type) {
      case "task.question.answered": {
        const question = task.questions.find((candidate) => candidate.questionId === event.questionId);
        if (task.threadId && question)
          await this.followUp(
            state,
            task,
            answerText(question.text, event.answer),
            `buddy:${task.taskId}:answer:${event.questionId}`,
          );
        // The person's own answer is kept, so the buddy does not ask the same thing on its next job.
        // A yes to one step is no standing permission.
        if (question && question.options?.[0] !== BIG_STEP_ANSWERS[0])
          await this.learn(task, lessonFromAnswer(task, question.text, event.answer), event.questionId);
        return;
      }
      case "task.revised":
        if (task.threadId)
          await this.followUp(state, task, reviseText(event.note), `buddy:${task.taskId}:revise:${envelope.sequence}`);
        // A change the person asked for is kept at once. A reviewer's notes wait for the daily look-back.
        if (!isReviewNote(event.note) && event.note !== KEEP_GOING)
          await this.learn(task, lessonFromRevision(task, event.note), `revise:${envelope.sequence}`);
        return;
      case "task.result.recorded":
        await this.afterResult(state, task, envelope.sequence);
        return;
      case "task.review.attached":
        await this.afterReview(state, task, event.review);
        return;
      // The person drives the buddy's browser: its turn stops so the two never click at once.
      case "task.takeover.started":
        if (task.threadId)
          await this.dispatch(
            { type: "thread.interrupt", threadId: task.threadId } as RuntimeCommand,
            `task:${task.taskId}:takeover:${envelope.sequence}`,
          );
        return;
      case "task.takeover.ended":
        if (task.threadId)
          await this.followUp(
            state,
            task,
            handbackText(event.note),
            `buddy:${task.taskId}:handback:${envelope.sequence}`,
          );
        return;
      // A job stopped at its spending limit goes on where it left off once the person raises the limit.
      case "goal.task.budget.set": {
        const thread = state.threads.find((entry) => entry.threadId === task.threadId);
        // Its chat may be stopped, by the limit's own interrupt or by a restart of ZLI: a queued note wakes it.
        const restarted = thread?.status === "stopped" && Boolean(thread.providerSessionId);
        if (task.status !== "working" || !task.threadId || task.finished) return;
        if (thread?.status !== "idle" && !restarted) return;
        const limit = event.budgetUsd > 0 ? `$${event.budgetUsd.toFixed(2)}` : "no limit";
        await this.queue(
          task.threadId,
          `${BUDGET_RAISED} ${limit}. Carry on where you stopped, then call task_done.`,
          `buddy:${task.taskId}:budget-raised:${envelope.sequence}`,
        );
        if (restarted)
          await this.dispatch(
            { type: "thread.wake", threadId: task.threadId } as RuntimeCommand,
            `task:${task.taskId}:budget-wake:${envelope.sequence}`,
          );
        return;
      }
      case "task.cancelled":
        if (task.threadId)
          await this.dispatch(
            { type: "thread.stop", threadId: task.threadId } as RuntimeCommand,
            `task:${task.taskId}:cancel-stop`,
          );
        return;
      case "task.closed": {
        if (!event.undone || !task.worktreeId || task.worktreeId !== stableId(`buddy-worktree:${task.taskId}`)) return;
        if (task.threadId)
          await this.dispatch(
            { type: "thread.stop", threadId: task.threadId } as RuntimeCommand,
            `task:${task.taskId}:undo-stop`,
          );
        await this.dispatch(
          { type: "worktree.remove", worktreeId: task.worktreeId, force: true, deleteBranch: true } as RuntimeCommand,
          `task:${task.taskId}:undo`,
        );
        return;
      }
    }
  }

  /** Keeps a lesson that came from the person's own words: it needs no review, they said it. */
  private async learn(
    task: TaskProjection,
    lesson: { text: string; projectId?: string | undefined; taskId?: string | undefined },
    key: string,
  ): Promise<void> {
    await this.dispatch(
      {
        type: "buddy.memory.add",
        buddyId: task.buddyId,
        note: {
          noteId: stableId(`buddy-lesson:${task.taskId}:${key}`),
          text: lesson.text,
          source: "you",
          ...(lesson.projectId ? { projectId: lesson.projectId } : {}),
          ...(lesson.taskId ? { taskId: lesson.taskId } : {}),
        },
      } as RuntimeCommand,
      `task:${task.taskId}:learn:${key}`,
    );
  }

  private async afterResult(state: RuntimeProjection, task: TaskProjection, sequence: number): Promise<void> {
    const buddy = findBuddy(state, task.buddyId);
    const parent = task.parentTaskId
      ? state.tasks?.find((candidate) => candidate.taskId === task.parentTaskId)
      : undefined;
    // A job handed on by another buddy reports back into that buddy's job. A goal's jobs report to its lead's
    // next planning turn instead, all together, once they have all ended.
    if (parent?.threadId && isOpenTask(parent) && task.kind === "job" && task.result && !task.origin.goalId)
      await this.queue(
        parent.threadId,
        `${buddy?.name ?? "A buddy"} finished the job you handed on (${firstSentence(task.goal, 80)}): ${task.result.summary}`,
        `buddy:${parent.taskId}:report:${task.taskId}:${sequence}`,
      );
    if (!buddy || task.kind === "review") return;
    // Handoff rules are for code: a planning turn or a web job is not handed on.
    if (task.profile?.kind === "plan" || task.profile?.kind === "web") return;
    // A team's tasks get their reviews from the team, not from each buddy's own rules.
    if (teamOf(state, task)) return;
    // A group's jobs get their reviews from the group, not from each buddy's own rules.
    if (task.origin.groupId && taskGroup(state, task)) {
      await this.groupReview(state, task, buddy);
      return;
    }
    for (const rule of buddy.handoffs) {
      if (!rule.enabled || rule.when !== "finished") continue;
      const to = findBuddy(state, rule.to);
      if (!to || to.archived) continue;
      const round = task.reviews.length + 1;
      if (round > rule.maxRounds) continue;
      const review = rule.action === "check";
      await this.dispatch(
        {
          type: "task.assign",
          task: {
            taskId: stableId(`handoff:${task.taskId}:${rule.ruleId}:${round}`),
            buddyId: to.buddyId,
            projectId: task.projectId,
            kind: review ? "review" : "job",
            goal: handoffGoal(rule.action, task, buddy.name),
            origin: { kind: "handoff", ruleId: rule.ruleId },
            parentTaskId: task.taskId,
            round,
            ...(task.branch && !review ? { baseRef: task.branch } : {}),
          },
        },
        `task:${task.taskId}:handoff:${rule.ruleId}:${round}`,
      );
    }
  }

  /**
   * A job started in a group chat is checked by another member before it reaches the person: the lead, or the
   * next member when the lead did the job. Notes go back to the job's buddy, for the group's review rounds.
   */
  private async groupReview(state: RuntimeProjection, task: TaskProjection, buddy: BuddyProjection): Promise<void> {
    const group = taskGroup(state, task);
    if (!group || !task.origin.groupId) return;
    const rounds = groupReviewRounds(state, task) ?? 0;
    const round = task.reviews.length + 1;
    if (round > rounds || task.reviews.at(-1)?.verdict === "ok") return;
    const others = groupMembers(state, group).filter((member) => member.buddyId !== buddy.buddyId);
    const reviewer = others.find((member) => member.buddyId === group.leadId) ?? others[0];
    if (!reviewer) return;
    await this.dispatch(
      {
        type: "task.assign",
        task: {
          taskId: stableId(`group-review:${task.taskId}:${round}`),
          buddyId: reviewer.buddyId,
          projectId: task.projectId,
          kind: "review",
          goal: handoffGoal("check", task, buddy.name),
          origin: { kind: "handoff", groupId: group.groupId },
          parentTaskId: task.taskId,
          round,
        },
      },
      `task:${task.taskId}:group-review:${round}`,
    );
  }

  /** A review with notes goes back to the job's buddy, until the round limit; then the person decides. */
  private async afterReview(
    state: RuntimeProjection,
    task: TaskProjection,
    review: TaskProjection["reviews"][number],
  ): Promise<void> {
    if (review.verdict !== "notes" || review.notes.length === 0) return;
    const reviewer = findBuddy(state, review.buddyId);
    const owner = findBuddy(state, task.buddyId);
    const rule = owner?.handoffs.find((candidate) => candidate.to === review.buddyId && candidate.enabled);
    const maxRounds = teamOf(state, task)?.team.reviewRounds ?? groupReviewRounds(state, task) ?? rule?.maxRounds ?? 2;
    if (task.reviews.length >= maxRounds || task.status !== "ready") {
      if (task.status === "ready")
        await this.setStatus(task, "needs_you", {
          kind: "handoff_limit",
          text: `${reviewer?.name ?? "The reviewer"} still has notes after ${task.reviews.length} rounds`,
        });
      return;
    }
    await this.dispatch(
      { type: "task.revise", taskId: task.taskId, note: reviewNotesText(reviewer?.name ?? "A reviewer", review.notes) },
      `task:${task.taskId}:review-revise:${review.taskId}`,
    );
  }

  private async setStatus(
    task: TaskProjection,
    status: TaskProjection["status"],
    needs?: TaskProjection["needs"],
  ): Promise<void> {
    await this.dispatch(
      { type: "task.status", taskId: task.taskId, status, ...(needs ? { needs } : {}) },
      `task:${task.taskId}:status:${status}:${needs?.kind ?? ""}:${task.updatedAt}`,
    );
  }

  private async fail(task: TaskProjection, why: string): Promise<void> {
    await this.setStatus(task, "failed", { kind: "stuck", text: why.slice(0, 300) });
  }

  /**
   * The next message in a job's own chat. It goes out with what the job may do now, so a changed permission holds
   * from the next turn on, and a job from a buddy that asks first keeps asking. An agent that keeps its permission for the whole chat keeps it.
   */
  private async followUp(state: RuntimeProjection, task: TaskProjection, text: string, key: string): Promise<void> {
    if (!task.threadId) return;
    const thread = state.threads.find((candidate) => candidate.threadId === task.threadId);
    const access = buddyAccess(state, task.threadId);
    const permissionMode =
      thread?.capabilities.permissionSwitch !== "in-session" || !access
        ? undefined
        : task.kind === "review"
          ? "read-only"
          : task.profile
            ? permissionFor(task.profile, access)
            : access;
    await this.queue(task.threadId, text, key, undefined, undefined, permissionMode);
  }

  private queue(
    threadId: string,
    text: string,
    queueKey: string,
    context?: string,
    reasoningEffort?: ReasoningEffort,
    permissionMode?: PermissionMode,
  ): Promise<CommandReceipt> {
    return this.dispatch(
      {
        type: "thread.queue",
        threadId,
        queueId: queueKey.slice(0, 200),
        text,
        ...(context ? { context } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(permissionMode ? { permissionMode } : {}),
      } as RuntimeCommand,
      `queue:${queueKey}:${threadId}`,
    );
  }

  private dispatch(command: RuntimeCommand, key: string): Promise<CommandReceipt> {
    return this.engine.dispatchPromise({ protocolVersion: 1, commandId: CommandId.parse(stableId(key)), command });
  }
}

/** The team a job works for, when it is one of a team's tasks, reviews or merge fixes. */
function teamOf(state: RuntimeProjection, task: TaskProjection) {
  const goalId = task.origin.goalId;
  if (!goalId || task.origin.kind === "goal") return undefined;
  const goal = (state.goals ?? []).find((entry) => entry.goalId === goalId);
  return goal && isTeam(goal) ? goal : undefined;
}

/** Why a job waits on an approval. A buddy with full access asks only when the buddy it works for has to. */
function approvalText(state: RuntimeProjection, task: TaskProjection): string {
  const full = findBuddy(state, task.buddyId)?.permissionMode === "full-access";
  return full && jobAccess(state, task) !== "full-access"
    ? "Waiting for your OK: the buddy that gave it this job asks first"
    : "Waiting for your OK in its chat";
}

/** Whether a change request came from a reviewer buddy, not the person. */
function isReviewNote(note: string): boolean {
  return note.includes(" checked your work and has notes:\n");
}

/**
 * Whether the buddy only plans this job and gives it to the team, from the project's checkout: the Primary, on work
 * nobody asked for just now, such as a routine. What the person asks for, and a team's task, it does itself on a
 * branch of its own, so it can be checked, kept going and merged like any other buddy's.
 */
function handsOut(state: RuntimeProjection, task: TaskProjection, buddy: BuddyProjection | undefined): boolean {
  return buddy?.role === "primary" && !runsUntilDone(task) && !teamOf(state, task);
}

/**
 * The folder a job shares with others of its kind, or undefined for a job with its own worktree: a buddy's home
 * for its web jobs, a project's checkout for the Primary's jobs there. A review reads its parent's worktree, so
 * when that is a shared folder the review holds it too: otherwise the buddy's next job could start there, change
 * the files under review, and pick up the reviewer's questions as its own.
 */
function sharedPlace(state: RuntimeProjection, task: TaskProjection): string | undefined {
  if (task.kind === "review") {
    const parent = task.parentTaskId
      ? state.tasks?.find((candidate) => candidate.taskId === task.parentTaskId)
      : undefined;
    return parent && parent.kind !== "review" ? sharedPlace(state, parent) : undefined;
  }
  const project = state.projects.find((candidate) => candidate.projectId === task.projectId);
  if (!project) return undefined;
  if (isBuddyHome(project)) return `home:${task.buddyId}`;
  if (!handsOut(state, task, findBuddy(state, task.buddyId))) return undefined;
  // As in placement: the Primary works in the project's checkout only when there is a ready one.
  const checkout = state.worktrees.some(
    (worktree) => worktree.projectId === task.projectId && worktree.kind === "checkout" && worktree.status === "ready",
  );
  return checkout ? `checkout:${task.projectId}` : undefined;
}

/** One preparing attempt of a job: a new attempt (Try again) changes its updatedAt. */
function attemptKey(task: TaskProjection): string {
  return `${task.taskId}:${task.updatedAt}`;
}

/** Whether the person wrote in the job's own chat since it began to wait for them. */
function wroteSince(state: RuntimeProjection, task: TaskProjection): boolean {
  return (state.messages ?? []).some(
    ({ threadId, role, queueId, text, createdAt }) =>
      threadId === task.threadId &&
      role === "user" &&
      !queueId?.startsWith("buddy:") &&
      text !== CONTINUE_PROMPT &&
      // A chat that goes on after a usage limit is free again, but that answers no question.
      !(text === RESUME_TEXT && task.needs?.kind === "question") &&
      createdAt !== undefined &&
      Date.parse(createdAt) > Date.parse(task.updatedAt),
  );
}

/** Whether an idle chat's last message never started a turn, as when Stop is pressed while it is being sent. */
function stoppedUnsent(state: RuntimeProjection, threadId: string): boolean {
  const own = (state.messages ?? []).filter((message) => message.threadId === threadId);
  const asked = own.findLastIndex((message) => message.role === "user");
  const at = own[asked]?.createdAt;
  if (!at || own.slice(asked).some((message) => message.role === "assistant")) return false;
  return !(state.turns ?? []).some((turn) => turn.threadId === threadId && turn.completedAt && turn.completedAt >= at);
}

/**
 * What a job cost: the cost on its result or, when higher, what its chat reported, since a cost can come in just
 * after the result. A failed job without a result counts what it reported. Undefined when nothing was reported.
 */
function jobCost(state: RuntimeProjection, task: TaskProjection): number | undefined {
  if (!task.result && task.status !== "failed") return undefined;
  const cost = jobSpend(state, task);
  return cost > 0 ? cost : undefined;
}

/**
 * Whether the buddy's running jobs, each counted at this week's average job cost, would use up what is left of its
 * budget. Failed jobs that reported a cost count too. A buddy with no costs of its own this week is counted at the
 * team's average; with no costs anywhere yet, it runs one job at a time until the first one reports.
 */
export function budgetReserved(state: RuntimeProjection, buddy: BuddyProjection, active: number, now: Date): boolean {
  if (buddy.budgetUsd === undefined) return false;
  const since = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const recent = (state.tasks ?? []).filter((task) => (task.endedAt ?? task.updatedAt) >= since);
  const costsOf = (tasks: readonly TaskProjection[]) =>
    tasks.map((task) => jobCost(state, task)).filter((cost): cost is number => cost !== undefined);
  const own = costsOf(recent.filter((task) => task.buddyId === buddy.buddyId));
  const spent = own.reduce((sum, cost) => sum + cost, 0);
  if (spent >= buddy.budgetUsd) return true;
  if (active === 0) return false;
  const costs = own.length > 0 ? own : costsOf(recent);
  if (costs.length === 0) return true;
  const average = costs.reduce((sum, cost) => sum + cost, 0) / costs.length;
  return spent + average * active >= buddy.budgetUsd;
}

/** The review rounds of a job started in a group chat: the group's own, or the team default. */
function groupReviewRounds(state: RuntimeProjection, task: TaskProjection): number | undefined {
  if (!task.origin.groupId) return undefined;
  const group = taskGroup(state, task);
  if (!group) return undefined;
  return group.reviewRounds ?? teamDefaults(state.buddySettings).reviewRounds;
}
