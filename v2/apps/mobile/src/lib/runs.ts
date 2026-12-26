import { DEFAULT_RUNS, MAX_RUNS, MIN_RUNS, type PhoneRun, type PhoneRunGroup } from "@zli-v2/contracts";

import type { LinkSnapshot } from "./link.js";
import type { FoundProvider } from "./models.js";
import type { StatusView } from "./views.js";

/** The agent and model one new run uses. No model means the agent's own default. */
export type RunPick = { provider: string; model: string | undefined };

export const RUN_COUNTS = Array.from({ length: MAX_RUNS - MIN_RUNS + 1 }, (_, index) => MIN_RUNS + index);

/** A run that asks the person something has not stopped, but "Running" would hide that it waits. */
export function runStatus(state: PhoneRun["state"], asks = false): StatusView {
  if (asks && state === "running") return { label: "Needs you", tone: "amber" };
  if (state === "running") return { label: "Running", tone: "blue" };
  return state === "done" ? { label: "Done", tone: "green" } : { label: "Failed", tone: "red" };
}

export function checksLabel(checks: PhoneRun["checks"]): string {
  if (!checks || checks.passed + checks.failed === 0) return "No checks run";
  if (checks.failed === 0) return `${checks.passed} passed`;
  if (checks.passed === 0) return `${checks.failed} failed`;
  return `${checks.passed} of ${checks.passed + checks.failed} passed`;
}

/** Checks in a table cell: how many passed of how many ran. */
export function checksCell(checks: PhoneRun["checks"]): string | undefined {
  const total = checks ? checks.passed + checks.failed : 0;
  return total > 0 ? `${checks?.passed}/${total}` : undefined;
}

export type RunLead = "fastest" | "cheapest" | "smallest";

export const LEAD_LABEL: Record<RunLead, string> = {
  fastest: "Fastest",
  cheapest: "Cheapest",
  smallest: "Smallest change",
};

/**
 * The finished run that leads on each number, by the desktop's rules: nothing leads on a tie, or while a finished
 * run's number is unknown.
 */
export function runLeads(runs: readonly PhoneRun[]): Partial<Record<RunLead, number>> {
  const done = runs.filter((run) => run.state === "done");
  const lowest = (among: readonly PhoneRun[], value: (run: PhoneRun) => number | undefined): number | undefined => {
    const known = among.flatMap((run) => {
      const amount = value(run);
      return amount === undefined ? [] : [{ number: run.number, amount }];
    });
    if (known.length < 2 || known.length < among.length) return undefined;
    const best = Math.min(...known.map((entry) => entry.amount));
    const leaders = known.filter((entry) => entry.amount === best);
    return leaders.length === 1 ? leaders[0]?.number : undefined;
  };
  const fastest = lowest(done, (run) => run.durationMs);
  const cheapest = lowest(done, (run) => run.costUsd);
  // A run that changed nothing did not make the smallest change.
  const smallest = lowest(
    done.filter((run) => run.files > 0),
    (run) => run.additions + run.deletions,
  );
  return { ...(fastest ? { fastest } : {}), ...(cheapest ? { cheapest } : {}), ...(smallest ? { smallest } : {}) };
}

/** The run Compare opens on: the reviewer's pick, else the first that finished. */
export function firstShown(group: PhoneRunGroup): PhoneRun | undefined {
  return (
    group.runs.find((run) => run.sessionId === group.verdict?.sessionId) ??
    group.runs.find((run) => run.state === "done") ??
    group.runs[0]
  );
}

/** What a group of runs comes to, in one line. */
export function runsLine(group: PhoneRunGroup, asking: readonly number[] = []): { text: string; ready: boolean } {
  const total = group.runs.length;
  if (asking.length > 0) {
    return {
      text: asking.length === 1 ? `Run ${asking[0]} needs you` : `Runs ${asking.join(" and ")} need you`,
      ready: false,
    };
  }
  const done = group.runs.filter((run) => run.state !== "running").length;
  return done < total
    ? { text: `${done} of ${total} runs finished`, ready: false }
    : { text: `Compare ${total} runs`, ready: true };
}

export function costLabel(costUsd: number | undefined): string {
  if (costUsd === undefined) return "Not reported";
  return costUsd > 0 && costUsd < 0.01 ? "Under $0.01" : `$${costUsd.toFixed(2)}`;
}

export function timeLabel(run: Pick<PhoneRun, "durationMs" | "state">): string {
  if (run.durationMs === undefined) return run.state === "running" ? "Still working" : "Unknown";
  const seconds = Math.round(run.durationMs / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 > 0 ? `${minutes} min ${seconds % 60} s` : `${minutes} min`;
  return minutes % 60 > 0 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${Math.floor(minutes / 60)} h`;
}

/** What keeping one run does to the others, by name, since it cannot be undone. */
export function keepWarning(group: PhoneRunGroup, kept: PhoneRun): { message: string; branches: string[] } {
  const others = group.runs.filter((run) => run.sessionId !== kept.sessionId);
  const branches = others.flatMap((run) => (run.deletesBranch && run.branch ? [run.branch] : []));
  const working = others.filter((run) => run.state === "running").map((run) => run.number);
  const names = others.map((run) => run.number).join(others.length === 2 ? " and " : ", ");
  const stops =
    working.length > 0
      ? ` ${working.length === 1 ? `Run ${working[0]} is` : `Runs ${working.join(" and ")} are`} still working and will stop.`
      : "";
  return {
    message: `Deletes ${others.length === 1 ? "run" : "runs"} ${names} with ${
      branches.length > 0 ? "their worktrees and these branches" : "their chats"
    }.${stops} This cannot be undone.`,
    branches,
  };
}

/** Whether this chat can start several runs now, by the same rules the desktop checks again. */
export function canStartRuns(
  { state, projection, runs, capabilities }: Pick<LinkSnapshot, "state" | "projection" | "runs" | "capabilities">,
  threadId: string,
): boolean {
  if (state.kind !== "online" || !capabilities.runs || !projection) return false;
  const thread = projection.threads.find((entry) => entry.threadId === threadId);
  const worktree = projection.worktrees.find((entry) => entry.worktreeId === thread?.worktreeId);
  if (!thread || thread.forkOf || worktree?.status !== "ready") return false;
  if (projection.projects.find((entry) => entry.projectId === worktree.projectId)?.git === false) return false;
  return !(runs ?? []).some((group) => group.runs.some((run) => run.threadId === threadId));
}

/** New runs start as the chat's own agent and model, or as the first agent that is ready. */
export function firstPick(
  thread: { provider: string; model?: string | undefined },
  providers: readonly FoundProvider[],
): RunPick | undefined {
  if (providers.some((entry) => entry.provider === thread.provider)) {
    return { provider: thread.provider, model: thread.model };
  }
  const [first] = providers;
  return first ? { provider: first.provider, model: undefined } : undefined;
}

export function resizePicks(picks: readonly RunPick[], count: number, fill: RunPick): RunPick[] {
  return Array.from({ length: count }, (_, index) => picks[index] ?? { ...fill });
}

export { DEFAULT_RUNS };
