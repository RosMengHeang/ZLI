import type { RpcResponse, RuntimeProjection } from "@zli-v2/contracts";
import { useEffect, useRef, useState } from "react";

import { readCheckpointDiff } from "../chat/checkpointClient.js";
import type { RunVerdict } from "./bestOf.js";
import { finalReply } from "./compareRuns.js";
import type { CheckState } from "./runChecks.js";
import { JUDGE_QUESTION, type JudgedRun, judgeContext, parseVerdict } from "./runJudge.js";
import type { RunView } from "./runView.js";

type Dispatch = (request: unknown) => Promise<RpcResponse | undefined>;

const MAX_FILES_PER_RUN = 60;

export type AskReviewer = (question: string, context: string) => Promise<{ threadId: string } | { error: string }>;

export type ReviewState = { kind: "idle" } | { kind: "asking" } | { kind: "error"; message: string };

async function judgedRun(dispatch: Dispatch, run: RunView, check: CheckState | undefined): Promise<JudgedRun> {
  const patches: { path: string; patch: string }[] = [];
  const omitted = run.files.slice(MAX_FILES_PER_RUN).map((file) => file.path);
  for (const file of run.files.slice(0, MAX_FILES_PER_RUN)) {
    if (file.binary) {
      omitted.push(file.path);
      continue;
    }
    try {
      const diff = await readCheckpointDiff(dispatch, file.firstCheckpointId, file.path, file.lastCheckpointId);
      if (diff.truncated) omitted.push(file.path);
      else patches.push({ path: file.path, patch: diff.patch });
    } catch {
      omitted.push(file.path);
    }
  }
  return {
    index: run.index,
    reply: run.reply,
    check: check?.kind === "passed" || check?.kind === "failed" ? check.kind : undefined,
    patches,
    omitted,
  };
}

/**
 * Asks a separate read-only agent which run to keep. It reads the runs by number, without their agents' names. Its
 * chat is removed once it answers, or when Compare closes first.
 */
export function useRunReview({
  projection,
  dispatch,
  prompt,
  runs,
  checks,
  onAsk,
  onDone,
  onVerdict,
}: {
  projection: RuntimeProjection | undefined;
  dispatch: Dispatch;
  prompt: string;
  runs: readonly RunView[];
  checks: ReadonlyMap<string, CheckState>;
  onAsk: AskReviewer | undefined;
  onDone(threadId: string): void;
  onVerdict(verdict: RunVerdict): void;
}): { state: ReviewState; ask(): void; cancel(): void } {
  const [state, setState] = useState<ReviewState>({ kind: "idle" });
  const [threadId, setThreadId] = useState<string>();
  /** The round being asked. A cancelled or closed round's late answer is dropped. */
  const round = useRef(0);
  const open = useRef<string>(undefined);
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  const end = () => {
    round.current += 1;
    if (open.current) doneRef.current(open.current);
    open.current = undefined;
  };
  const endRef = useRef(end);
  endRef.current = end;
  useEffect(() => () => endRef.current(), []);

  const settle = (next: ReviewState) => {
    end();
    setThreadId(undefined);
    setState(next);
  };

  const ask = async () => {
    if (!onAsk || state.kind === "asking") return;
    round.current += 1;
    const mine = round.current;
    setState({ kind: "asking" });
    try {
      const judged = await Promise.all(
        runs.map((run) => judgedRun(dispatch, run, checks.get(run.worktree?.worktreeId ?? ""))),
      );
      if (round.current !== mine) return;
      const result = await onAsk(JUDGE_QUESTION, judgeContext(prompt, judged));
      if (round.current !== mine) {
        if ("threadId" in result) doneRef.current(result.threadId);
        return;
      }
      if ("error" in result) {
        setState({ kind: "error", message: result.error });
        return;
      }
      open.current = result.threadId;
      setThreadId(result.threadId);
    } catch (cause) {
      if (round.current !== mine) return;
      setState({ kind: "error", message: cause instanceof Error ? cause.message : "The reviewer could not start." });
    }
  };

  const thread = threadId ? projection?.threads.find((entry) => entry.threadId === threadId) : undefined;
  const answer = thread?.status === "idle" ? finalReply(projection?.messages, threadId) : undefined;
  const failed = thread?.status === "failed" || thread?.status === "stopped";
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the answer or the failure ends a round.
  useEffect(() => {
    if (!threadId || open.current !== threadId) return;
    if (answer) {
      onVerdict(
        parseVerdict(
          answer,
          runs.map((run) => run.sessionId),
        ),
      );
      settle({ kind: "idle" });
    } else if (failed) settle({ kind: "error", message: "The reviewer stopped before it answered. Try again." });
  }, [answer, failed, threadId]);

  return { state, ask: () => void ask(), cancel: () => settle({ kind: "idle" }) };
}
