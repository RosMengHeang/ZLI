import type { RuntimeProjection, ThreadActivityProjection } from "@zli-v2/contracts";

import type { RunState, RunSummary } from "./bestOf.js";
import { isCheckCommand } from "./evidence.js";

/** What happened in one slice of a run's time. Later names win when several steps share a slice. */
export type TrackSlot = "after" | "quiet" | "step" | "edit" | "passed" | "failed";

const SLOT_RANK: Record<TrackSlot, number> = { after: 0, quiet: 1, step: 2, edit: 3, passed: 4, failed: 5 };

export type TrackSpan = { startMs: number; endMs: number };

export type RunTrackData = { slots: TrackSlot[]; steps: number; edits: number; failed: number };

function slotFor(activity: ThreadActivityProjection): TrackSlot {
  if (activity.status === "failed") return "failed";
  if (activity.kind === "file-edit") return "edit";
  if (activity.status === "completed" && activity.kind === "command" && isCheckCommand(activity.title)) return "passed";
  return "step";
}

/**
 * A run's recorded steps laid out on a time axis every run of the group shares, so a run that took half as long
 * draws half as far. Nothing here is an estimate: a slot is marked only when a step started in it.
 */
export function runTrack(
  activities: readonly ThreadActivityProjection[] | undefined,
  threadId: string | undefined,
  run: TrackSpan,
  axis: TrackSpan,
  count: number,
): RunTrackData {
  const length = Math.max(1, axis.endMs - axis.startMs);
  const at = (ms: number) => Math.min(count - 1, Math.max(0, Math.floor(((ms - axis.startMs) / length) * count)));
  const first = at(run.startMs);
  const last = at(run.endMs);
  const slots = Array.from(
    { length: count },
    (_, index): TrackSlot => (index >= first && index <= last ? "quiet" : "after"),
  );
  const data: RunTrackData = { slots, steps: 0, edits: 0, failed: 0 };
  for (const activity of activities ?? []) {
    if (activity.threadId !== threadId || activity.kind === "reasoning") continue;
    const slot = slotFor(activity);
    data.steps += 1;
    if (slot === "edit") data.edits += 1;
    if (slot === "failed") data.failed += 1;
    const started = activity.startedAt ? Date.parse(activity.startedAt) : Number.NaN;
    if (!Number.isFinite(started)) continue;
    const index = at(started);
    if (SLOT_RANK[slot] > SLOT_RANK[slots[index] ?? "after"]) slots[index] = slot;
  }
  return data;
}

/** When the run's chat began, and when it stopped. A run still working ends now. */
export function runSpan(
  projection: Pick<RuntimeProjection, "threads">,
  threadId: string | undefined,
  state: RunState,
  now: number,
): TrackSpan | undefined {
  const thread = projection.threads.find((entry) => entry.threadId === threadId);
  const startMs = thread?.createdAt ? Date.parse(thread.createdAt) : Number.NaN;
  if (!Number.isFinite(startMs)) return undefined;
  const updated = thread?.updatedAt ? Date.parse(thread.updatedAt) : Number.NaN;
  const endMs = state === "running" || !Number.isFinite(updated) ? now : updated;
  return { startMs, endMs: Math.max(startMs, endMs) };
}

export function sharedAxis(spans: readonly (TrackSpan | undefined)[]): TrackSpan {
  const known = spans.filter((span) => span !== undefined);
  if (known.length === 0) return { startMs: 0, endMs: 1 };
  return {
    startMs: Math.min(...known.map((span) => span.startMs)),
    endMs: Math.max(...known.map((span) => span.endMs)),
  };
}

/** What the run is doing, or did last: the title of its newest step that is not thinking. */
export function latestStep(
  activities: readonly ThreadActivityProjection[] | undefined,
  threadId: string | undefined,
): string | undefined {
  if (!threadId) return undefined;
  return activities?.findLast((activity) => activity.threadId === threadId && activity.kind !== "reasoning")?.title;
}

export type RunLead = "fastest" | "cheapest" | "smallest";

/** The finished run that leads on each number. Nothing leads on a tie, or while a run's number is unknown. */
export function runLeads(
  runs: readonly { index: number; state: RunState; summary: RunSummary }[],
): Partial<Record<RunLead, number>> {
  const finished = runs.filter((run) => run.state === "done");
  const lowest = (value: (summary: RunSummary) => number | undefined, among = finished): number | undefined => {
    const known = among.flatMap((run) => {
      const number = value(run.summary);
      return number === undefined ? [] : [{ index: run.index, number }];
    });
    if (known.length < 2 || known.length < among.length) return undefined;
    const best = Math.min(...known.map((entry) => entry.number));
    const leaders = known.filter((entry) => entry.number === best);
    return leaders.length === 1 ? leaders[0]?.index : undefined;
  };
  const fastest = lowest((summary) => summary.durationMs);
  const cheapest = lowest((summary) => summary.costUsd);
  // A run that changed nothing did not make the smallest change.
  const smallest = lowest(
    (summary) => summary.additions + summary.deletions,
    finished.filter((run) => run.summary.files > 0),
  );
  return {
    ...(fastest ? { fastest } : {}),
    ...(cheapest ? { cheapest } : {}),
    ...(smallest ? { smallest } : {}),
  };
}
