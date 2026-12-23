import {
  type RpcResponse,
  type RuntimeProjection,
  type TerminalProjection,
  TerminalReadResult,
} from "@zli-v2/contracts";
import { useEffect, useRef, useState } from "react";

import { actionTerminalCommand } from "../plugins/plugins.js";
import { makeCommandId } from "../runtime/commandId.js";

type Dispatch = (request: unknown) => Promise<RpcResponse | undefined>;

const PASSED = "ZLI_CHECK_PASSED";
const FAILED = "ZLI_CHECK_FAILED";
const OUTPUT_BYTES = 60_000;
const TITLE = "Check, run ";

export type CheckState =
  | { kind: "idle" }
  | { kind: "running" }
  | { kind: "passed" | "failed"; output: string }
  /** The command ended without saying how, for example because its terminal was closed. */
  | { kind: "stopped"; output: string };

/**
 * Runs the check and then prints how it ended, since a terminal's exit code is not kept. cmd.exe reads ERRORLEVEL
 * at the end instead of using && and ||, which miss some batch files' failures; crash codes there are negative.
 */
export function withResultMarker(command: string, windows: boolean): string {
  return windows
    ? `${command} & if errorlevel 1 (echo ${FAILED}) else if not errorlevel 0 (echo ${FAILED}) else (echo ${PASSED})`
    : `(${command}\n) && echo ${PASSED} || echo ${FAILED}`;
}

export function checkTerminalCommand(
  command: string,
  worktree: { worktreeId: string; path: string },
  runIndex: number,
  windows = typeof navigator !== "undefined" && navigator.userAgent.includes("Windows"),
) {
  return actionTerminalCommand(
    { name: `${TITLE}${runIndex}`, command: withResultMarker(command, windows) },
    worktree,
    windows,
  );
}

export function readCheckOutput(text: string): CheckState {
  const lines = text.trimEnd().split(/\r?\n/u);
  const marker = lines.findLastIndex((line) => line.trim() === PASSED || line.trim() === FAILED);
  const output = lines
    .slice(0, marker < 0 ? undefined : marker)
    .join("\n")
    .trimEnd();
  if (marker < 0) return { kind: "stopped", output };
  return { kind: lines[marker]?.trim() === PASSED ? "passed" : "failed", output };
}

/**
 * The newest check of a run's files as they are now. A check that started before the agent's last change is about
 * older files, so it does not count.
 */
export function checkTerminal(
  projection: Pick<RuntimeProjection, "terminals" | "checkpoints">,
  worktreeId: string | undefined,
): TerminalProjection | undefined {
  const terminal = projection.terminals.findLast(
    (entry) => entry.worktreeId === worktreeId && entry.kind !== "agent" && entry.title.startsWith(TITLE),
  );
  if (!terminal?.createdAt) return terminal;
  const started = Date.parse(terminal.createdAt);
  const changedSince = projection.checkpoints?.some(
    (entry) => entry.worktreeId === worktreeId && entry.recordedAt && Date.parse(entry.recordedAt) > started,
  );
  return changedSince ? undefined : terminal;
}

/** Where each run's check stands, by worktree. A finished check's output is read once. */
export function useCheckStates(
  projection: RuntimeProjection | undefined,
  worktreeIds: readonly (string | undefined)[],
  dispatch: Dispatch,
): ReadonlyMap<string, CheckState> {
  const [results, setResults] = useState<ReadonlyMap<string, CheckState>>(new Map());
  const reading = useRef(new Set<string>());
  const states = new Map<string, CheckState>();
  const ended: string[] = [];
  for (const worktreeId of worktreeIds) {
    const terminal = projection && worktreeId ? checkTerminal(projection, worktreeId) : undefined;
    if (!worktreeId || !terminal) continue;
    if (terminal.status === "failed") {
      states.set(worktreeId, { kind: "stopped", output: terminal.errorMessage ?? "" });
    } else if (terminal.status === "exited") {
      states.set(worktreeId, results.get(terminal.terminalId) ?? { kind: "running" });
      ended.push(terminal.terminalId);
    } else states.set(worktreeId, { kind: "running" });
  }
  const endedKey = ended.join(" ");
  useEffect(() => {
    for (const terminalId of endedKey.split(" ").filter(Boolean)) {
      if (reading.current.has(terminalId)) continue;
      reading.current.add(terminalId);
      void readTerminal(dispatch, terminalId)
        .then(readCheckOutput)
        .catch((): CheckState => ({ kind: "stopped", output: "The output of this check could not be read." }))
        .then((state) => setResults((current) => new Map(current).set(terminalId, state)));
    }
  }, [dispatch, endedKey]);
  return states;
}

/** What a terminal printed, as plain text. */
export async function readTerminal(dispatch: Dispatch, terminalId: string): Promise<string> {
  const response = await dispatch({
    protocolVersion: 1,
    commandId: makeCommandId(),
    command: { type: "terminal.read", terminalId, maxBytes: OUTPUT_BYTES },
  });
  if (!response?.accepted) throw new Error("The terminal could not be read.");
  return TerminalReadResult.parse(response.result).text;
}
