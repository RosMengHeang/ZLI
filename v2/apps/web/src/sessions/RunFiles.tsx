import type { CheckpointDiffResult } from "@zli-v2/contracts";
import { useEffect, useState } from "react";

import { readCheckpointDiff } from "../chat/checkpointClient.js";
import { DiffView } from "../review/DiffView.js";
import { useRuntime } from "../runtime/RuntimeProvider.js";
import type { FileMatrixRow, PartPicks, RunFile } from "./compareRuns.js";
import { Lines } from "./RunNumbers.js";
import type { RunView } from "./runView.js";

function cellLabel(file: RunFile | undefined): string {
  if (!file) return "not changed";
  if (file.binary) return `${file.kind}, binary`;
  return `${file.additions} added, ${file.deletions} removed`;
}

/** Every file any run changed, with what each run did to it. While keeping parts, each cell picks a version. */
export function FileMatrix({
  runs,
  rows,
  selected,
  parts,
  hideAgents,
  onSelect,
  onPick,
}: {
  runs: readonly RunView[];
  rows: readonly FileMatrixRow[];
  /** The file whose diffs show below. */
  selected: string | undefined;
  parts: { keptIndex: number; picks: PartPicks } | undefined;
  hideAgents: boolean;
  onSelect(path: string): void;
  onPick(path: string, runIndex: number): void;
}) {
  return (
    <div className="runs-compare-matrix-scroll">
      <table className="runs-compare-matrix">
        <thead>
          <tr>
            <th scope="col">File</th>
            {runs.map((run) => (
              <th key={run.index} scope="col" className={parts?.keptIndex === run.index ? "is-kept" : undefined}>
                <span className="runs-compare-matrix-run">Run {run.index}</span>
                {hideAgents ? null : <span className="runs-compare-matrix-agent">{run.approach ?? run.name}</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.path} className={row.path === selected ? "is-selected" : undefined}>
              <th scope="row" title={row.path}>
                <button
                  type="button"
                  className="runs-compare-matrix-path"
                  aria-pressed={row.path === selected}
                  onClick={() => onSelect(row.path)}
                >
                  {row.path}
                </button>
              </th>
              {row.cells.map((file, position) => {
                const run = runs[position];
                if (!run) return null;
                const label = `Run ${run.index}, ${row.path}: ${cellLabel(file)}`;
                if (parts) {
                  const picked = (parts.picks.get(row.path) ?? parts.keptIndex) === run.index;
                  const kept = run.index === parts.keptIndex;
                  const canPick = kept || (file !== undefined && run.state !== "running" && run.session !== undefined);
                  return (
                    <td key={run.index} className={kept ? "is-kept" : undefined}>
                      {canPick ? (
                        <label className={`runs-compare-pick${picked ? " is-picked" : ""}`}>
                          <input
                            type="radio"
                            name={`pick-${row.path}`}
                            checked={picked}
                            aria-label={kept ? `Keep run ${run.index}'s ${row.path}` : `Use ${label}`}
                            onChange={() => onPick(row.path, run.index)}
                          />
                          {file ? (
                            <Lines additions={file.additions} deletions={file.deletions} />
                          ) : (
                            <span className="runs-compare-cell-none">as is</span>
                          )}
                        </label>
                      ) : (
                        <span className="runs-compare-cell-none" title={label}>
                          <span aria-hidden="true">–</span>
                          <span className="runs-compare-sr">{label}</span>
                        </span>
                      )}
                    </td>
                  );
                }
                return (
                  <td key={run.index}>
                    {file ? (
                      <span title={label}>
                        <span className="runs-compare-sr">{label}</span>
                        <span aria-hidden="true">
                          {file.binary ? (
                            <span className="runs-compare-file-kind">binary</span>
                          ) : (
                            <Lines additions={file.additions} deletions={file.deletions} />
                          )}
                        </span>
                      </span>
                    ) : (
                      <span className="runs-compare-cell-none" title={label}>
                        <span aria-hidden="true">–</span>
                        <span className="runs-compare-sr">{label}</span>
                      </span>
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** "1", "1 and 2", or "1, 2, and 3". */
function listOf(runs: readonly RunView[]): string {
  return new Intl.ListFormat("en").format(runs.map((run) => String(run.index)));
}

type DiffLoad =
  | { state: "loading" }
  | { state: "ready"; diff: CheckpointDiffResult }
  | { state: "error"; message: string };

function useRunDiffs(runs: readonly RunView[], path: string): ReadonlyMap<number, DiffLoad> {
  const { dispatch } = useRuntime();
  const [loads, setLoads] = useState<ReadonlyMap<number, DiffLoad>>(new Map());
  // The checkpoints name the versions, so the diffs load again only when a run changes the file.
  const wanted = JSON.stringify(
    runs.flatMap((run) => {
      const file = run.files.find((entry) => entry.path === path);
      return file ? [[run.index, file.firstCheckpointId, file.lastCheckpointId]] : [];
    }),
  );
  useEffect(() => {
    let current = true;
    setLoads(new Map());
    for (const [index, first, last] of JSON.parse(wanted) as [number, string, string][]) {
      readCheckpointDiff(dispatch, first, path, last)
        .then((diff): DiffLoad => ({ state: "ready", diff }))
        .catch(
          (cause): DiffLoad => ({
            state: "error",
            message: cause instanceof Error ? cause.message : "The diff could not load.",
          }),
        )
        .then((load) => current && setLoads((known) => new Map(known).set(index, load)));
    }
    return () => {
      current = false;
    };
  }, [dispatch, path, wanted]);
  return loads;
}

/** One file as every run changed it, side by side. Runs that made the same change share a column. */
export function RunDiffs({ runs, path, hideAgents }: { runs: readonly RunView[]; path: string; hideAgents: boolean }) {
  const loads = useRunDiffs(runs, path);
  const changed = runs.filter((run) => run.files.some((file) => file.path === path));
  const untouched = runs.filter((run) => !changed.includes(run));
  const columns: { runs: RunView[]; load: DiffLoad }[] = [];
  for (const run of changed) {
    const load = loads.get(run.index) ?? { state: "loading" };
    const same =
      load.state === "ready" && load.diff.patch && !load.diff.truncated
        ? columns.find((column) => column.load.state === "ready" && column.load.diff.patch === load.diff.patch)
        : undefined;
    if (same) same.runs.push(run);
    else columns.push({ runs: [run], load });
  }
  return (
    <div className="runs-diffs">
      <div className="runs-diffs-columns">
        {columns.map(({ runs: shared, load }) => {
          const numbers = listOf(shared);
          const title = shared.length > 1 ? `Runs ${numbers} made the same change` : `Run ${numbers}`;
          return (
            <section key={numbers} className="runs-diff" aria-label={`Run ${numbers} diff`}>
              <h4 className="runs-diff-title">
                {title}
                {shared.length === 1 && !hideAgents ? <span>{shared[0]?.approach ?? shared[0]?.name}</span> : null}
              </h4>
              {load.state === "loading" ? (
                <p className="runs-compare-empty">Loading the diff.</p>
              ) : load.state === "error" ? (
                <p className="runs-compare-error" role="alert">
                  {load.message}
                </p>
              ) : (
                <DiffView worktreeId={shared[0]?.worktree?.worktreeId ?? ""} diff={load.diff} />
              )}
            </section>
          );
        })}
      </div>
      {untouched.length > 0 ? (
        <p className="runs-compare-hint">
          {untouched.length === 1 ? "Run" : "Runs"} {listOf(untouched)} did not change this file.
        </p>
      ) : null}
    </div>
  );
}
