import type { GoalProjection, TeamState } from "@zli-v2/contracts";

type Team = GoalProjection & { team: TeamState };

/** What the team as a whole is doing, in a word or two. */
export function teamStatus(team: Team): string {
  if (team.status === "stopped") return "Stopped";
  if (team.status === "done" || team.team.phase === "done") return "Done";
  if (team.team.phase === "plan_ready") return "Plan ready";
  if (team.status === "needs_you") return "Waiting for you";
  switch (team.team.phase) {
    case "planning":
      return "Planning";
    case "combining":
      return "Combining";
    case "summing_up":
      return "Writing summary";
    default:
      return "Working";
  }
}
