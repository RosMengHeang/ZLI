import type { GoalProjection, TaskProjection, TaskResult, TeamPlanTask, TeamState, TeamTaskState } from "./buddies.js";
import { teamTaskState } from "./buddies.js";
import type { ThreadCheckpoint } from "./checkpoints.js";
import type {
  ThreadActivityProjection,
  ThreadProjection,
  ThreadTurnProjection,
  ThreadUsageRecord,
} from "./provider.js";

/**
 * What ZLI itself saw while agents worked, kept apart from what the agents say about it. A job's summary and the
 * checks it lists in task_done are its claims; the commands its chat ran, the files its turns changed, and the
 * cost its agent reported are the record.
 */

/** Commands that test, type-check, lint or build: the ones counted as checks. */
const CHECK_COMMAND =
  /\b(?:test|tests|vitest|jest|pytest|mocha|unittest|rspec|playwright|cypress|typecheck|tsc|lint|eslint|biome|clippy|ruff|mypy|build|check|verify)\b/iu;

export function isCheckCommand(line: string): boolean {
  return CHECK_COMMAND.test(line);
}

export type CheckRun = {
  command: string;
  passed: boolean;
  /** The last line of its output, when it failed. */
  detail?: string | undefined;
};

const LISTED_CHECKS = 8;
const LINE_CHARS = 300;

export function oneLine(text: string, limit: number): string {
  const flat = text.replace(/\s+/gu, " ");
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

export function lastLine(text: string | undefined): string | undefined {
  const line = text
    ?.split("\n")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .at(-1);
  return line ? oneLine(line, LINE_CHARS) : undefined;
}

/**
 * The latest finished run of each check command, oldest first. A command that failed and then passed counts as
 * passed: the last run is what the work looks like now. Background commands are left out, since their step
 * ends before the process does.
 */
export function checkRuns(activities: readonly ThreadActivityProjection[], limit = LISTED_CHECKS): CheckRun[] {
  const seen = new Set<string>();
  const runs: CheckRun[] = [];
  for (let index = activities.length - 1; index >= 0 && runs.length < limit; index -= 1) {
    const step = activities[index];
    if (step?.kind !== "command" || step.status === "running" || step.background) continue;
    const line = oneLine((step.command ?? step.title).trim(), LINE_CHARS);
    if (!isCheckCommand(line) || seen.has(line)) continue;
    seen.add(line);
    const passed = step.status === "completed";
    runs.unshift({ command: line, passed, ...(passed ? {} : { detail: lastLine(step.detail) }) });
  }
  return runs;
}

/**
 * contradicted: the agent said it passed and the last recorded run failed. unverified: the agent said it ran it,
 * and ZLI saw no run. failed and passed: the record agrees with the claim, or there was no claim.
 */
export type CheckVerdict = "passed" | "failed" | "contradicted" | "unverified";

export type CheckEvidence = {
  command: string;
  verdict: CheckVerdict;
  /** What the agent said, when it said anything about this command. */
  claimed?: boolean | undefined;
  /** What the last recorded run did, when ZLI saw one. */
  recorded?: boolean | undefined;
  detail?: string | undefined;
};

function sameCommand(left: string, right: string): boolean {
  // A one-shot test run can omit the watch-mode switch in its summary, but never a suite or file filter.
  const normalize = (text: string) =>
    text
      .trim()
      .replace(/\s+/gu, " ")
      .replace(/^(pnpm|npm|yarn) test -- --run$/u, "$1 test");
  return normalize(left) === normalize(right);
}

/** Lines up what an agent said about its checks with the runs ZLI recorded. Claims come first, in their order. */
export function checkEvidence(
  claimed: readonly { command: string; passed: boolean }[] | undefined,
  recorded: readonly CheckRun[] | undefined,
): CheckEvidence[] {
  const runs = [...(recorded ?? [])];
  const out: CheckEvidence[] = [];
  for (const claim of claimed ?? []) {
    const index = runs.findLastIndex((run) => sameCommand(run.command, claim.command));
    const run = index === -1 ? undefined : runs.splice(index, 1)[0];
    if (!run) {
      out.push({ command: claim.command, claimed: claim.passed, verdict: claim.passed ? "unverified" : "failed" });
      continue;
    }
    out.push({
      command: claim.command,
      claimed: claim.passed,
      recorded: run.passed,
      verdict: run.passed ? "passed" : claim.passed ? "contradicted" : "failed",
      ...(run.detail ? { detail: run.detail } : {}),
    });
  }
  for (const run of runs)
    out.push({
      command: run.command,
      recorded: run.passed,
      verdict: run.passed ? "passed" : "failed",
      ...(run.detail ? { detail: run.detail } : {}),
    });
  return out;
}

type WorkState = {
  tasks?: readonly TaskProjection[] | undefined;
  threads: readonly Pick<ThreadProjection, "threadId" | "worktreeId" | "unattended" | "judging" | "buddyChat">[];
  usage?: readonly ThreadUsageRecord[] | undefined;
  turns?: readonly ThreadTurnProjection[] | undefined;
  activities?: readonly ThreadActivityProjection[] | undefined;
  checkpoints?: readonly ThreadCheckpoint[] | undefined;
};

/**
 * Every chat a job ran in: its current one, and the earlier ones from Try again or a switch of agent. Those all
 * start in the job's own worktree as unattended chats, so they are found there. A buddy also talks with the person
 * from its home, where its web jobs run: that chat is no part of them. A worktree another job also uses
 * (a project checkout) only counts the current chat, since the rest may be someone else's.
 */
export function taskThreadIds(state: WorkState, task: Pick<TaskProjection, "taskId" | "threadId" | "worktreeId">) {
  const ids = new Set<string>();
  if (task.threadId) ids.add(task.threadId);
  const worktreeId = task.worktreeId;
  if (!worktreeId) return [...ids];
  const shared = (state.tasks ?? []).some((other) => other.taskId !== task.taskId && other.worktreeId === worktreeId);
  if (shared) return [...ids];
  for (const thread of state.threads)
    if (thread.worktreeId === worktreeId && thread.unattended && !thread.judging && !thread.buddyChat)
      ids.add(thread.threadId);
  return [...ids];
}

export type Spend = {
  /** The cost the agents reported, in US dollars. */
  usd: number;
  /** Chats with at least one turn whose cost is unknown. */
  unmetered: number;
};

/** What a set of chats cost, as their agents reported it, and how many of them reported nothing. */
export function threadSpend(state: Pick<WorkState, "usage" | "turns">, threadIds: readonly string[]): Spend {
  let usd = 0;
  let unmetered = 0;
  for (const threadId of threadIds) {
    const records = (state.usage ?? []).filter((record) => record.threadId === threadId);
    const costs = records.filter((record) => record.usage.costUsd !== undefined);
    for (const record of costs) usd += record.usage.costUsd ?? 0;
    const priced = new Set(costs.map((record) => record.turnId));
    if (
      records.some((record) => !priced.has(record.turnId)) ||
      state.turns?.some((turn) => turn.threadId === threadId && turn.completedAt && !priced.has(turn.turnId))
    )
      unmetered += 1;
  }
  return { usd: Math.round(usd * 10_000) / 10_000, unmetered };
}

/**
 * What one job has cost so far across all of its chats. A cost on its result counts when it is higher, as for a
 * job whose chats' usage was trimmed away.
 */
export function taskSpend(
  state: WorkState,
  task: Pick<TaskProjection, "taskId" | "threadId" | "worktreeId"> & {
    result?: Pick<TaskResult, "costUsd"> | undefined;
  },
): Spend {
  const spend = threadSpend(state, taskThreadIds(state, task));
  const reported = task.result?.costUsd;
  if (reported === undefined || reported <= spend.usd) return spend;
  return { usd: reported, unmetered: spend.unmetered };
}

/**
 * What a job counts for in a weekly budget: the cost on its result or, when higher, what its own chat reported, which
 * can come in just after the result. Only its own chat: a web job runs in its buddy's home, where the buddy also talks
 * with the person.
 */
export function jobSpend(
  state: Pick<WorkState, "usage" | "turns">,
  task: Pick<TaskProjection, "threadId"> & { result?: Pick<TaskResult, "costUsd"> | undefined },
): number {
  return Math.max(task.result?.costUsd ?? 0, threadSpend(state, task.threadId ? [task.threadId] : []).usd);
}

/** What a team has cost so far: every job it ran, reviews and merge fixes included, and the lead's turns. */
export function teamSpend(state: WorkState, goalId: string): Spend {
  const total: Spend = { usd: 0, unmetered: 0 };
  for (const task of state.tasks ?? []) {
    if (task.origin.goalId !== goalId) continue;
    const spend = taskSpend(state, task);
    total.usd += spend.usd;
    total.unmetered += spend.unmetered;
  }
  total.usd = Math.round(total.usd * 10_000) / 10_000;
  return total;
}

type Team = Pick<GoalProjection, "buddyId"> & { team: Pick<TeamState, "buddyIds" | "reviewRounds" | "plan"> };
type TeamWorkState = WorkState & Parameters<typeof teamTaskState>[0];

/** The plan tasks that wait, directly or through others, on the given one. */
export function dependentsOf<Item extends Pick<TeamPlanTask, "planTaskId" | "dependsOn">>(
  plan: readonly Item[],
  planTaskId: string,
): Item[] {
  const found = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const item of plan)
      if (!found.has(item.planTaskId) && item.dependsOn?.some((id) => id === planTaskId || found.has(id))) {
        found.add(item.planTaskId);
        grew = true;
      }
  }
  return plan.filter((item) => found.has(item.planTaskId));
}

/** Every task one task waits for, directly or through others. */
function prerequisitesOf(plan: readonly TeamPlanTask[], item: TeamPlanTask): Set<string> {
  const found = new Set<string>();
  const stack = [...(item.dependsOn ?? [])];
  while (stack.length > 0) {
    const id = stack.pop() as string;
    if (found.has(id)) continue;
    found.add(id);
    stack.push(...(plan.find((entry) => entry.planTaskId === id)?.dependsOn ?? []));
  }
  return found;
}

export type TeamBlock = {
  planTaskId: string;
  /** The prerequisite holding it, and why. */
  waitsOn: { planTaskId: string; title: string; state: Extract<TeamTaskState, "failed" | "dropped"> }[];
};

/**
 * Tasks that cannot start because a task they wait for failed, or was stopped or cancelled outside the plan.
 * They wait until the person tries that task again, or drops it together with what waits on it.
 */
export function teamBlocks(state: TeamWorkState, team: Team): TeamBlock[] {
  const blocks: TeamBlock[] = [];
  const stateOf = new Map(team.team.plan.map((item) => [item.planTaskId, teamTaskState(state, team, item)]));
  for (const item of team.team.plan) {
    const own = stateOf.get(item.planTaskId);
    if (own !== "planned" && own !== "queued") continue;
    const waitsOn: TeamBlock["waitsOn"] = [];
    for (const id of prerequisitesOf(team.team.plan, item)) {
      const held = stateOf.get(id);
      const prior = team.team.plan.find((entry) => entry.planTaskId === id);
      if (prior && (held === "failed" || held === "dropped"))
        waitsOn.push({ planTaskId: id, title: prior.title, state: held });
    }
    if (waitsOn.length > 0) blocks.push({ planTaskId: item.planTaskId, waitsOn });
  }
  return blocks;
}

/**
 * Whether the team is stuck: nothing runs, is queued to run, or is being reviewed, and the plan is not finished,
 * so it moves again only when the person acts.
 */
export function teamStalled(state: TeamWorkState, team: Team): boolean {
  const states = team.team.plan.map((item) => teamTaskState(state, team, item));
  if (states.length === 0) return false;
  if (states.every((entry) => entry === "done" || entry === "dropped")) return false;
  const blocked = new Set(teamBlocks(state, team).map((block) => block.planTaskId));
  return team.team.plan.every((item, index) => {
    const entry = states[index];
    if (entry === "working" || entry === "in_review") return false;
    if (entry === "planned" || entry === "queued") return blocked.has(item.planTaskId);
    return true;
  });
}

export type TeamOverlap = {
  /** Two tasks that run side by side, neither waiting on the other. */
  planTaskIds: [string, string];
  /** Files both changed on their own branches. */
  paths: string[];
};

/** The files a job changed so far, from the snapshots ZLI took after each of its turns and from its result. */
export function taskPaths(state: WorkState, task: TaskProjection): Set<string> {
  const paths = new Set<string>(task.result?.paths ?? []);
  const threads = new Set(taskThreadIds(state, task));
  for (const checkpoint of state.checkpoints ?? [])
    if (threads.has(checkpoint.threadId)) for (const file of checkpoint.files) paths.add(file.path);
  return paths;
}

/**
 * Pairs of the team's tasks that changed the same files while working side by side. Each works on its own
 * branch, so neither can overwrite the other while it works, but the two meet when the team's branches are
 * merged. A task that waits on another starts from that one's work, so such a pair is left out. Dropped tasks
 * are left out too.
 */
export function teamOverlaps(state: TeamWorkState, team: Team): TeamOverlap[] {
  const items = team.team.plan.filter((item) => {
    if (!item.taskId) return false;
    const held = teamTaskState(state, team, item);
    return held !== "dropped" && held !== "planned";
  });
  const paths = new Map<string, Set<string>>();
  for (const item of items) {
    const task = (state.tasks ?? []).find((entry) => entry.taskId === item.taskId);
    if (task) paths.set(item.planTaskId, taskPaths(state, task));
  }
  const overlaps: TeamOverlap[] = [];
  for (let left = 0; left < items.length; left += 1)
    for (let right = left + 1; right < items.length; right += 1) {
      const a = items[left] as TeamPlanTask;
      const b = items[right] as TeamPlanTask;
      if (prerequisitesOf(team.team.plan, a).has(b.planTaskId) || prerequisitesOf(team.team.plan, b).has(a.planTaskId))
        continue;
      const mine = paths.get(a.planTaskId);
      const theirs = paths.get(b.planTaskId);
      if (!mine || !theirs) continue;
      const shared = [...mine].filter((path) => theirs.has(path)).sort();
      if (shared.length > 0) overlaps.push({ planTaskIds: [a.planTaskId, b.planTaskId], paths: shared.slice(0, 20) });
    }
  return overlaps;
}
