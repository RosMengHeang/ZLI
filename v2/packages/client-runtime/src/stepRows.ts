import type { ThreadActivityProjection } from "@zli-v2/contracts";

type Activity = ThreadActivityProjection;

/** Seconds as "8s", "1m 05s", or "1h 02m". */
export function elapsedLabel(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** How long a finished step took, from when the runtime saw it start to when it saw it end. */
export function stepDuration(entry: Pick<Activity, "startedAt" | "completedAt">): number | undefined {
  if (!entry.startedAt || !entry.completedAt) return undefined;
  const milliseconds = Date.parse(entry.completedAt) - Date.parse(entry.startedAt);
  return Number.isFinite(milliseconds) && milliseconds >= 0 ? milliseconds : undefined;
}

/** A step's time for the end of its row. Anything under a second is not worth the space. */
export function durationLabel(milliseconds: number | undefined): string | undefined {
  return milliseconds === undefined || milliseconds < 1_000 ? undefined : elapsedLabel(milliseconds);
}

/** "Thought for 12s". A count of one or two seconds reads as noise, and older steps have no times at all. */
export function thoughtLabel(entry: Pick<Activity, "startedAt" | "completedAt">): string {
  const milliseconds = stepDuration(entry);
  return milliseconds === undefined || milliseconds < 2_000
    ? "Thought for a few seconds"
    : `Thought for ${elapsedLabel(milliseconds)}`;
}

/** Reads, searches, and lookups in a row fold into one "Explored" step; edits and commands stand alone. */
const EXPLORE = new Set<Activity["kind"]>(["file-read", "search", "web"]);

export type StepRow =
  | { kind: "explore"; key: string; entries: Activity[] }
  | { kind: "thought"; key: string; entry: Activity }
  | { kind: "step"; key: string; entry: Activity };

export function groupSteps(activities: readonly Activity[]): StepRow[] {
  const rows: StepRow[] = [];
  for (const entry of activities) {
    const last = rows.at(-1);
    if (entry.kind === "reasoning") {
      rows.push({ kind: "thought", key: entry.activityId, entry });
      continue;
    }
    if (EXPLORE.has(entry.kind)) {
      if (last?.kind === "explore") last.entries.push(entry);
      else rows.push({ kind: "explore", key: `explore-${entry.activityId}`, entries: [entry] });
      continue;
    }
    rows.push({ kind: "step", key: entry.activityId, entry });
  }
  return rows;
}

export const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** "3 files, 1 search" for a run of lookups. */
export function exploreCounts(entries: readonly Activity[]): string {
  const files = new Set<string>();
  let unnamedReads = 0;
  let searches = 0;
  let web = 0;
  for (const entry of entries) {
    if (entry.kind === "file-read") {
      if (entry.files?.length) for (const file of entry.files) files.add(file);
      else unnamedReads += 1;
    } else if (entry.kind === "search") searches += 1;
    else web += 1;
  }
  const parts: string[] = [];
  const reads = files.size + unnamedReads;
  if (reads) parts.push(plural(reads, "file", "files"));
  if (searches) parts.push(plural(searches, "search", "searches"));
  if (web) parts.push(plural(web, "web page", "web pages"));
  return parts.join(", ");
}

export function lineTotal(entry: Activity): number | undefined {
  return entry.lines ? entry.lines.added + entry.lines.removed : undefined;
}

export function baseName(path: string): string {
  const normalized = path.replaceAll("\\", "/").replace(/\/+$/u, "");
  return normalized.slice(normalized.lastIndexOf("/") + 1) || normalized;
}

/** A run of lookups took from the first one's start to the last one's end; nothing while one still runs. */
export function groupDuration(entries: readonly Activity[]): number | undefined {
  let start = Number.POSITIVE_INFINITY;
  let end = Number.NEGATIVE_INFINITY;
  for (const entry of entries) {
    if (stepDuration(entry) === undefined) return undefined;
    start = Math.min(start, Date.parse(entry.startedAt ?? ""));
    end = Math.max(end, Date.parse(entry.completedAt ?? ""));
  }
  return entries.length > 0 ? end - start : undefined;
}

/**
 * Wording agents use when the person, or a permission rule, refused a call. A bare "permission
 * denied" is left out: that is usually the file system answering a command.
 */
const DENIED =
  /\b(?:the user doesn't want to proceed|tool use was rejected|(?:denied|rejected|declined) by (?:the )?user|user (?:denied|rejected|declined)|permission to use \S+ (?:was|has been) denied)/iu;

/** What a step's status word says: a refused call reads as Denied, not as a failure of the tool. */
export function stepState(entry: Activity): Activity["status"] | "denied" {
  if (entry.status === "failed" && entry.detail && DENIED.test(entry.detail)) return "denied";
  return entry.status;
}

/** What a step opens to: its command with what it printed, or its output alone. */
export function stepDetail(entry: Activity): string | undefined {
  return entry.command ? [`$ ${entry.command}`, entry.detail].filter(Boolean).join("\n") : entry.detail;
}

/** Output this long or shorter shows whole; longer output keeps its first and last lines. */
const FOLD_AFTER = 8;
export const FOLD_KEEP = 3;

/** The first and last lines of long output and how many lines sit between them. */
export function foldOutput(text: string): { head: string; hidden: number; tail: string } | undefined {
  const lines = text.split("\n");
  if (lines.length <= FOLD_AFTER) return undefined;
  return {
    head: lines.slice(0, FOLD_KEEP).join("\n"),
    hidden: lines.length - FOLD_KEEP * 2,
    tail: lines.slice(-FOLD_KEEP).join("\n"),
  };
}

/** Output past this size renders only its ends, so one huge log cannot freeze the chat. */
export const OUTPUT_RENDER_LIMIT = 200_000;
const TRIM_HEAD = 60_000;
const TRIM_TAIL = 20_000;

/** The start and end of output too large to render, and how many characters sit between them. */
export function trimOutput(
  text: string,
  limit = OUTPUT_RENDER_LIMIT,
): { head: string; hidden: number; tail: string } | undefined {
  if (text.length <= limit) return undefined;
  const head = Math.min(TRIM_HEAD, Math.floor(limit * 0.3));
  const tail = Math.min(TRIM_TAIL, Math.floor(limit * 0.1));
  return { head: text.slice(0, head), hidden: text.length - head - tail, tail: text.slice(-tail) };
}

export function hiddenSizeLabel(chars: number): string {
  return `${Math.max(1, Math.round(chars / 1024)).toLocaleString("en-US")} KB`;
}

/** One status for a run of lookups. */
export function rowStatus(entries: readonly Activity[]): Activity["status"] {
  if (entries.some((entry) => entry.status === "running")) return "running";
  if (entries.length > 0 && entries.every((entry) => entry.status === "failed")) return "failed";
  return "completed";
}

/** The pages a run of lookups read, each once, for the chips under it. */
export function sourcesOf(entries: readonly Activity[]): NonNullable<Activity["urls"]> {
  const seen = new Set<string>();
  return entries.flatMap((entry) =>
    (entry.urls ?? []).filter((source) => {
      if (seen.has(source.url)) return false;
      seen.add(source.url);
      return true;
    }),
  );
}
