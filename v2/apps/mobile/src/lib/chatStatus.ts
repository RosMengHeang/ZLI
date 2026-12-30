import type { PhoneRunGroup, ThreadActivityTodo } from "@zli-v2/contracts";

import { runsLine } from "./runs.js";

export type ChatStatusLine = {
  /** What the line says in words. The rest is only counted beside it. */
  lead: "asking" | "plan" | "running" | "runs";
  /** A count beside the words, such as "2/4" or "2 running". */
  count?: string;
  text: string;
  /** Things running on the desktop, when the words are about something else. */
  running: number;
  /** Best-of runs, when the words are about something else. */
  runs: number;
  /** All of it, for a screen reader. */
  spoken: string;
};

export type RunsShown = { group: PhoneRunGroup; asking: readonly number[] };

/** The one line above a chat's message box. A run that waits on the person comes first, then the plan's step. */
export function chatStatusLine(
  plan: readonly ThreadActivityTodo[] | undefined,
  running: readonly { name: string }[],
  runs: readonly RunsShown[],
): ChatStatusLine | undefined {
  const total = runs.reduce((sum, { group }) => sum + group.runs.length, 0);
  const asks = runs.find(({ asking }) => asking.length > 0);
  const first = running[0];
  const firstRuns = runs[0];
  const done = plan?.filter((todo) => todo.status === "completed").length ?? 0;
  const now = plan?.find((todo) => todo.status === "in_progress") ?? plan?.find((todo) => todo.status === "pending");
  const step = now?.text ?? "Plan finished";

  const spoken = [
    ...(asks ? [runsLine(asks.group, asks.asking).text] : []),
    ...(plan ? [`Plan, ${done} of ${plan.length} done${now ? `, now ${now.text}` : ""}`] : []),
    ...(first ? [`${running.length} running, ${first.name}`] : []),
    ...runs.filter((entry) => entry !== asks).map(({ group, asking }) => runsLine(group, asking).text),
  ].join(", ");

  if (asks) {
    return {
      lead: "asking",
      text: runsLine(asks.group, asks.asking).text,
      running: running.length,
      runs: 0,
      spoken,
    };
  }
  if (plan) {
    return { lead: "plan", count: `${done}/${plan.length}`, text: step, running: running.length, runs: total, spoken };
  }
  if (first) {
    return { lead: "running", count: `${running.length} running`, text: first.name, running: 0, runs: total, spoken };
  }
  if (firstRuns) {
    return { lead: "runs", text: runsLine(firstRuns.group, firstRuns.asking).text, running: 0, runs: 0, spoken };
  }
  return undefined;
}
