import { useMemo, useState } from "react";

import { providerDisplayName } from "../agent/providers.js";
import { useRuntimeSelector, useThreadSteps } from "../runtime/RuntimeProvider.js";
import { Button, IconButton } from "../ui/Button.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { type RunGroup, runStateLabel, runSummary } from "./bestOf.js";
import { formatDuration, Lines } from "./RunNumbers.js";
import { RunTrack, TRACK_SLOTS, useNow } from "./RunTrack.js";
import { latestStep, runSpan, runTrack, sharedAxis } from "./raceTrack.js";
import { approachLabel } from "./runLineups.js";
import type { AgentSession } from "./sessions.js";
import { useRunStates } from "./useRunStates.js";
import "./compare.css";

export type RunsCardProps = {
  group: RunGroup;
  sessions: readonly AgentSession[];
  onOpenRun(session: AgentSession): void;
  onCompare(): void;
};

/** The runs a chat started, live: one lane each with what the agent is doing, and a way into Compare. */
export function RunsCard({ group, sessions, onOpenRun, onCompare }: RunsCardProps) {
  const [open, setOpen] = useState(true);
  const groups = useMemo(() => [group], [group]);
  const states = useRunStates(groups, sessions);
  useThreadSteps(
    sessions.flatMap((session) =>
      session.thread && group.sessionIds.includes(session.sessionId) ? [session.thread.threadId] : [],
    ),
  );
  const threads = useRuntimeSelector((projection) => projection?.threads);
  const activities = useRuntimeSelector((projection) => projection?.activities);
  const checkpoints = useRuntimeSelector((projection) => projection?.checkpoints);
  const providers = useRuntimeSelector((projection) => projection?.providers);
  const count = group.sessionIds.length;
  const done = group.sessionIds.filter((id) => (states.get(id) ?? "running") !== "running").length;
  const finished = done === count;
  const now = useNow(!finished);

  const projection = {
    threads: threads ?? [],
    activities: activities ?? [],
    checkpoints: checkpoints ?? [],
    usage: [],
  };
  const lanes = group.sessionIds.map((sessionId, position) => {
    const session = sessions.find((entry) => entry.sessionId === sessionId);
    const threadId = session?.thread?.threadId;
    const state = states.get(sessionId) ?? "running";
    return {
      index: position + 1,
      sessionId,
      session,
      threadId,
      state,
      span: runSpan(projection, threadId, state, now),
    };
  });
  const axis = sharedAxis(lanes.map((lane) => lane.span));

  return (
    <section className="runs-card" aria-label={`Best of ${count}`}>
      <div className="runs-card-head">
        <span className="runs-card-text" role="status">
          {finished ? `${count} runs finished` : `${done} of ${count} runs finished`}
        </span>
        <IconButton
          label={open ? "Hide runs" : "Show runs"}
          icon={open ? "chevronUp" : "chevronDown"}
          size="xs"
          iconSize={12}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        />
        <Button size="xs" variant={finished ? "primary" : "ghost"} onClick={onCompare}>
          Compare
        </Button>
      </div>
      {open ? (
        <ol className="runs-lanes">
          {lanes.map(({ index, sessionId, session, threadId, state, span }) => {
            const name = session ? providerDisplayName(session.provider, providers) : "Deleted";
            const approach = approachLabel(group.approaches?.[sessionId]);
            const summary = runSummary(projection, threadId);
            const running = state === "running";
            const waiting = session?.thread?.status === "waiting";
            const step = latestStep(activities, threadId);
            return (
              <li key={sessionId}>
                <button
                  type="button"
                  className="runs-lane"
                  aria-label={`Open run ${index}, ${name}${approach ? `, ${approach}` : ""}, ${runStateLabel[state]}`}
                  disabled={!session}
                  onClick={() => session && onOpenRun(session)}
                >
                  <span className="runs-lane-number">{index}</span>
                  <span className="runs-lane-name">
                    {session ? <ProviderMark provider={session.provider} size={13} /> : null}
                    <span>{approach ?? name}</span>
                  </span>
                  {span ? (
                    <RunTrack track={runTrack(activities, threadId, span, axis, TRACK_SLOTS)} running={running} />
                  ) : (
                    <span />
                  )}
                  <span className={`runs-lane-step${running && waiting ? " is-waiting" : ""}`}>
                    {running ? (
                      waiting ? (
                        "Waiting for your answer"
                      ) : (
                        (step ?? "Starting")
                      )
                    ) : (
                      <Lines additions={summary.additions} deletions={summary.deletions} />
                    )}
                  </span>
                  <span className={`runs-lane-time is-${state}`}>
                    {state === "failed" ? "Failed" : span ? formatDuration(span.endMs - span.startMs) : ""}
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
      ) : null}
    </section>
  );
}
