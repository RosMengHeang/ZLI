import { type PermissionMode, type ProviderModelOption, permissionProblem } from "@zli-v2/contracts";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";

import { DEFAULT_RUNS, MAX_RUNS, MIN_RUNS, type RunAgent, resizeRuns } from "../sessions/bestOf.js";
import {
  approachLabel,
  type LineupId,
  lastLineup,
  lineupRuns,
  RUN_APPROACHES,
  recordText,
  runRecord,
  runResults,
  saveLastLineup,
} from "../sessions/runLineups.js";
import { Button, IconButton } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";
import { DEFAULT_MODEL, ModelMark, modelOptions } from "../ui/ModelMark.js";
import { Picker, type PickerOption } from "../ui/Picker.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { Segmented, type SegmentedOption } from "../ui/Segmented.js";

/** An installed agent a run can use, with the models it lists. */
export type BestOfAgentOption = {
  provider: string;
  name: string;
  models?: readonly ProviderModelOption[] | undefined;
};

const RUN_COUNTS = Array.from({ length: MAX_RUNS - MIN_RUNS + 1 }, (_, index) => MIN_RUNS + index);
const AS_WRITTEN = "";

const APPROACH_OPTIONS: PickerOption<string>[] = [
  { value: AS_WRITTEN, label: "As written", description: "Your message with nothing added" },
  ...RUN_APPROACHES.map(({ id, label, description }) => ({ value: id, label, description })),
];

/**
 * Picks how many runs to start and the agent, model, and approach for each, by row or from a preset. It sits above the composer and
 * closes on Escape or a click elsewhere; clicks inside a picker's list, which renders in the body,
 * count as inside.
 */
export function BestOfPopover({
  agents,
  current,
  projectId,
  permissionMode,
  starting,
  error,
  onStart,
  onClose,
}: {
  agents: readonly BestOfAgentOption[];
  /** The chat's own agent and model, used for every run until the person changes one. */
  current: RunAgent;
  /** Whose earlier comparisons say how often each agent and model was kept. */
  projectId?: string | undefined;
  /** What every run may do. An agent that lacks this level cannot be picked. */
  permissionMode: PermissionMode;
  starting: boolean;
  error?: string | undefined;
  onStart(runs: RunAgent[]): void;
  onClose(): void;
}) {
  const [runs, setRuns] = useState<RunAgent[]>(() => resizeRuns([], DEFAULT_RUNS, current));
  /** The preset the rows follow. Changing a row by hand leaves it. */
  const [lineup, setLineup] = useState<LineupId | undefined>("same");
  const providers = useMemo(
    () => agents.map((agent) => agent.provider).filter((provider) => !permissionProblem(provider, permissionMode)),
    [agents, permissionMode],
  );
  const last = useMemo(() => lastLineup(providers), [providers]);
  const results = useMemo(() => runResults(), []);
  const ref = useRef<HTMLDivElement>(null);
  const startRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    startRef.current?.focus();
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (ref.current?.contains(target) || target.closest(".picker-menu, .send-split")) return;
      closeRef.current();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, []);

  const agentOptions = useMemo((): PickerOption<string>[] => {
    const listed = agents.some((agent) => agent.provider === current.provider)
      ? agents
      : [{ provider: current.provider, name: current.provider }, ...agents];
    return listed.map((agent) => {
      const problem = permissionProblem(agent.provider, permissionMode);
      return {
        value: agent.provider,
        label: agent.name,
        icon: <ProviderMark provider={agent.provider} size={15} />,
        ...(problem
          ? { description: problem, disabled: true }
          : { description: recordText(runRecord(results, projectId, (run) => run.provider === agent.provider)) }),
      };
    });
  }, [agents, current.provider, permissionMode, projectId, results]);
  // The chat's own agent is every run's first choice, and an older chat can hold a level its agent lacks.
  const blocked = runs.map((run) => permissionProblem(run.provider, permissionMode)).find(Boolean);

  const lineups: SegmentedOption<LineupId>[] = [
    { value: "same", label: "Same agent", tooltip: "Every run is this chat's agent, with your message as written" },
    { value: "approaches", label: "Different approaches", tooltip: "One agent, with a different approach per run" },
    ...(providers.some((provider) => provider !== current.provider)
      ? [{ value: "agents" as const, label: "Different agents", tooltip: "Your installed agents, one per run" }]
      : []),
    ...(last ? [{ value: "last" as const, label: "Last used", tooltip: "The runs you started last time" }] : []),
  ];
  const pickLineup = (next: LineupId) => {
    setLineup(next);
    setRuns((list) =>
      lineupRuns(next, next === "last" ? (last?.length ?? list.length) : list.length, current, providers, last),
    );
  };
  const pickCount = (count: number) =>
    setRuns((list) =>
      lineup ? lineupRuns(lineup, count, current, providers, last) : resizeRuns(list, count, current),
    );

  const update = (index: number, change: Partial<RunAgent>) => {
    setLineup(undefined);
    setRuns((list) => list.map((run, position) => (position === index ? { ...run, ...change } : run)));
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    onClose();
  };

  const start = () => {
    saveLastLineup(runs);
    onStart(runs);
  };

  const count = runs.length;
  return (
    <div ref={ref} className="best-of zli-glass" role="dialog" aria-label="Send as Best of N" onKeyDown={onKeyDown}>
      <div className="best-of-head">
        <Icon name="split" size={14} />
        <span className="best-of-title">Best of N</span>
        <fieldset className="best-of-counts" aria-label="Runs">
          {RUN_COUNTS.map((option) => (
            <button
              key={option}
              type="button"
              className="best-of-count"
              aria-pressed={option === count}
              aria-label={`${option} runs`}
              onClick={() => pickCount(option)}
            >
              {option}
            </button>
          ))}
        </fieldset>
        <IconButton label="Close" icon="x" size="xs" iconSize={12} onClick={onClose} />
      </div>
      <Segmented
        label="Start from"
        className="best-of-lineups"
        value={lineup}
        options={lineups}
        onChange={pickLineup}
      />
      <ol className="best-of-runs">
        {runs.map((run, index) => {
          const agent = agents.find((entry) => entry.provider === run.provider);
          const models = modelOptions(agent?.models, run.model, run.provider).map((option) => {
            const record = recordText(
              runRecord(
                results,
                projectId,
                (past) => past.provider === run.provider && (past.model ?? DEFAULT_MODEL) === option.value,
              ),
            );
            return record ? { ...option, description: record } : option;
          });
          const modelLabel = models.find((option) => option.value === (run.model ?? DEFAULT_MODEL))?.label ?? run.model;
          const agentName = agent?.name ?? run.provider;
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: a row is the run at that position.
            <li className="best-of-run" key={index}>
              <span className="best-of-run-label">Run {index + 1}</span>
              <Picker
                label={`Agent for run ${index + 1}`}
                className="best-of-agent"
                value={run.provider}
                options={agentOptions}
                onChange={(provider) => update(index, { provider, model: undefined })}
              >
                <ProviderMark provider={run.provider} size={13} />
                <span className="picker-trigger-label">{agentName}</span>
              </Picker>
              <Picker
                label={`Model for run ${index + 1}`}
                className="best-of-model"
                value={run.model ?? DEFAULT_MODEL}
                options={models}
                onChange={(model) => update(index, { model: model || undefined })}
              >
                <ModelMark id={run.model} label={modelLabel} agent={run.provider} size={13} />
                <span className="picker-trigger-label">{modelLabel}</span>
              </Picker>
              <Picker
                label={`Approach for run ${index + 1}`}
                className="best-of-approach"
                value={run.approach ?? AS_WRITTEN}
                options={APPROACH_OPTIONS}
                onChange={(approach) => update(index, { approach: approach || undefined })}
              >
                <span className="picker-trigger-label">{approachLabel(run.approach) ?? "As written"}</span>
              </Picker>
            </li>
          );
        })}
      </ol>
      {blocked || error ? (
        <p className="best-of-error" role="alert">
          <Icon name="alert" size={12} />
          {blocked ? `${blocked} Choose Read only or Full access.` : error}
        </p>
      ) : null}
      <div className="best-of-footer">
        <span>Creates {count} worktrees from the current state</span>
        <Button ref={startRef} variant="primary" size="sm" disabled={starting || blocked !== undefined} onClick={start}>
          {starting ? "Starting" : "Start runs"}
        </Button>
      </div>
    </div>
  );
}
