import {
  type CheckRun,
  checkRuns,
  oneLine,
  redactSecrets,
  type ThreadActivityProjection,
  type ThreadCheckpoint,
} from "@zli-v2/contracts";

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
  // Agents change files by command too, which only the saved turns show. Those do not say when in the turn it was.
  const saved = checkpoints.flatMap((checkpoint) => checkpoint.files.map((file) => file.path));
  const files = [...new Set(saved.length > 0 ? saved : edits.flatMap((step) => step.files ?? []))];
  const last = ordered.findLastIndex((step) => edits.includes(step));
  const since = ordered.slice(last + 1);
  const checks = checkRuns(since, MAX_CHECKS).map((check) => {
    const run = since.findLast(
      (step) =>
        step.kind === "command" &&
        !step.background &&
        step.status !== "running" &&
        oneLine((step.command ?? step.title).trim(), LINE_CHARS) === check.command,
    );
    const output = redactSecrets(run?.detail ?? "").text.trim();
    return { ...check, ...(output ? { output: output.slice(-OUTPUT_CHARS) } : {}) };
  });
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

/** The command itself, without the folder it ran in or what caught its output. */
function shortCommand(command: string): string {
  const own = command.replace(/^cd (?:"[^"]*"|'[^']*'|[^\s;&]+)\s*(?:&&|;)\s*/u, "");
  return own.split(/\s+(?:\d?>|\|(?!\|))/u)[0]?.trim() || command;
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
