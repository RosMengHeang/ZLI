import {
  type CheckRun,
  checkRuns,
  oneLine,
  redactSecrets,
  type ThreadActivityProjection,
  type ThreadCheckpoint,
} from "@zli-v2/contracts";

import { checkPassed, runsCheck, sameCheck, shortCommand } from "./checkCommand.js";

/** What ZLI itself saw a chat do, for telling whether its work is really done. */
export type WorkRecord = {
  files: string[];
  added: number;
  removed: number;
  /** The checks that ran since the last edit, and the end of what each printed. */
  checks: (CheckRun & { output?: string })[];
  /** Whether a check passed after the last edit. A chat that changed nothing needs none. */
  proof: "none-needed" | "missing" | "failed" | "passed";
};

const MAX_CHECKS = 8;
const LINE_CHARS = 300;
const OUTPUT_CHARS = 600;

/** `steps` and `checkpoints` are the chat's own, across the threads it ran in. */
export function workRecord(
  steps: readonly ThreadActivityProjection[],
  checkpoints: readonly ThreadCheckpoint[],
): WorkRecord {
  const ordered = [...steps].sort((left, right) => (left.startedAt ?? "").localeCompare(right.startedAt ?? ""));
  const edits = ordered.filter((step) => step.kind === "file-edit" && step.status !== "failed");
  // Agents change files by command too, which only the saved turns show. Those only say in which turn it was.
  const saved = checkpoints.flatMap((checkpoint) => checkpoint.files.map((file) => file.path));
  const files = [...new Set(saved.length > 0 ? saved : edits.flatMap((step) => step.files ?? []))];
  const last = ordered.findLastIndex((step) => edits.includes(step));
  const changed = checkpoints.findLast((checkpoint) => checkpoint.files.length > 0)?.turnId;
  const turn = changed === undefined ? -1 : ordered.findIndex((step) => step.turnId === changed);
  const since = ordered
    .slice(Math.max(last + 1, turn))
    .filter((step) => step.kind === "command" && runsCheck(step.command ?? step.title));
  const ran = checkRuns(since, MAX_CHECKS).flatMap((check) => {
    const run = since.findLast(
      (step) =>
        !step.background &&
        step.status !== "running" &&
        oneLine((step.command ?? step.title).trim(), LINE_CHARS) === check.command,
    );
    const passed = check.passed && checkPassed(run?.command ?? run?.title ?? "", run?.detail ?? "");
    if (passed === undefined) return [];
    const output = redactSecrets(run?.detail ?? "").text.trim();
    return [
      {
        command: redactSecrets(check.command).text,
        passed,
        ...(check.detail ? { detail: redactSecrets(check.detail).text } : {}),
        ...(output ? { output: output.slice(-OUTPUT_CHARS) } : {}),
      },
    ];
  });
  // Run again, a check counts as it went last, also when its line was written another way.
  const checks = ran.filter(
    ({ command }, index) => !ran.slice(index + 1).some((later) => sameCheck(command, later.command)),
  );
  const proof =
    files.length === 0 && edits.length === 0
      ? "none-needed"
      : checks.length === 0
        ? "missing"
        : checks.every((check) => check.passed)
          ? "passed"
          : "failed";
  const sum = (key: "additions" | "deletions") => checkpoints.reduce((total, entry) => total + entry[key], 0);
  return { files, added: sum("additions"), removed: sum("deletions"), checks, proof };
}

/** "pnpm test passed, 4 files changed." Empty when there is nothing to show. */
export function proofLine({ checks, files }: WorkRecord): string {
  const passed = checks.filter((check) => check.passed).map((check) => oneLine(shortCommand(check.command), 60));
  const parts = [
    ...(passed.length > 0 ? [`${passed.slice(-2).join(" and ")} passed`] : []),
    ...(files.length > 0 ? [`${files.length} ${files.length === 1 ? "file" : "files"} changed`] : []),
  ];
  return parts.length > 0 ? `${parts.join(", ")}.` : "";
}
