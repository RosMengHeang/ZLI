import type { RuntimeProjection, WorktreeProjection } from "@zli-v2/contracts";

import { providerDisplayName } from "../agent/providers.js";
import { type RunGroup, type RunState, type RunSummary, runReplied, runState, runSummary } from "./bestOf.js";
import { finalReply, type RunFile, runFiles, runTokens } from "./compareRuns.js";
import { approachLabel } from "./runLineups.js";
import type { AgentSession } from "./sessions.js";

/** Everything Compare shows about one run. */
export type RunView = {
  /** Counted from 1, as the person sees it. */
  index: number;
  sessionId: string;
  session: AgentSession | undefined;
  threadId: string | undefined;
  state: RunState;
  summary: RunSummary;
  files: RunFile[];
  worktree: WorktreeProjection | undefined;
  name: string;
  model: string | undefined;
  modelLabel: string;
  approach: string | undefined;
  reply: string | undefined;
  tokens: number | undefined;
};

export function runViews(projection: RuntimeProjection, group: RunGroup, sessions: readonly AgentSession[]): RunView[] {
  return group.sessionIds.map((sessionId, position) => {
    const session = sessions.find((entry) => entry.sessionId === sessionId);
    const threadId = session?.thread?.threadId;
    const discovery = projection.providers?.find((entry) => entry.provider === session?.provider);
    const listed = discovery?.status === "found" ? discovery.models : undefined;
    const model = session?.thread?.model;
    return {
      index: position + 1,
      sessionId,
      session,
      threadId,
      state: runState(session, runReplied(projection.messages, threadId)),
      summary: runSummary(projection, threadId),
      files: runFiles(projection.checkpoints, threadId),
      worktree: projection.worktrees.find((entry) => entry.worktreeId === session?.worktreeId),
      name: session ? providerDisplayName(session.provider, projection.providers) : "Deleted",
      model,
      modelLabel: model ? (listed?.find((entry) => entry.id === model)?.label ?? model) : "Auto",
      approach: approachLabel(group.approaches?.[sessionId]),
      reply: finalReply(projection.messages, threadId),
      tokens: runTokens(projection.usage, threadId),
    };
  });
}
