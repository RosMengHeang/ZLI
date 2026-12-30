import { firstSentence, MAX_TRIES, type TaskProjection, type TaskResult, tryNumber } from "@zli-v2/contracts";

export interface JobCardView {
  state: "waiting" | "working" | "needs" | "done" | "ended";
  label: string;
  /** Which try it is on, until when it waits, why it needs the person, or what proves it is done. */
  detail?: string;
  /** ZLI stopped it, so the person can send it on with one press. */
  canContinue: boolean;
}

/** This near, a time alone cannot be taken for another day. */
const SOON_MS = 18 * 60 * 60_000;

const ENDED = { failed: "Failed", stopped: "Stopped", cancelled: "Dropped" } as const;

/** How a buddy's job stands, in the words both the PC and the phone show. */
export function jobCard(task: TaskProjection, now: Date): JobCardView {
  const view = (state: JobCardView["state"], label: string, detail?: string, canContinue = false): JobCardView => ({
    state,
    label,
    ...(detail ? { detail } : {}),
    canContinue,
  });
  switch (task.status) {
    case "queued":
      return view("waiting", "Waiting");
    case "preparing":
      return view("working", "Starting");
    case "working":
      if (task.waitsUntil) return view("waiting", "Waits for the usage limit", goesOn(new Date(task.waitsUntil), now));
      return view("working", "Working", task.tries?.length ? `Try ${tryNumber(task)} of ${MAX_TRIES}` : undefined);
    case "needs_you": {
      const kind = task.needs?.kind;
      return view("needs", "Needs you", task.needs?.text, kind === "stuck" || kind === "budget");
    }
    case "ready":
    case "shipped":
    case "closed":
      return view("done", task.status === "shipped" ? "Shipped" : "Done", task.result && proofLine(task.result));
    default:
      return view("ended", ENDED[task.status]);
  }
}

function goesOn(until: Date, now: Date): string {
  const time = until.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (until.getTime() - now.getTime() < SOON_MS) return `Until ${time}`;
  return `Until ${until.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" })}, ${time}`;
}

/** What stands behind a result. A job from before ZLI kept proof says nothing. */
export function proofLine(result: TaskResult): string | undefined {
  switch (result.proof) {
    case "checked": {
      const check = result.ran?.findLast((entry) => entry.passed);
      return check ? `Checked: ${firstSentence(check.command, 80)} passed` : "Checked";
    }
    case "shown":
      if (result.files > 0) return `Shown: ${counted(result.files, "file")}`;
      return `Shown: ${result.screenshots.length > 0 ? counted(result.screenshots.length, "screenshot") : "a link"}`;
    case "unchecked": {
      const failed = result.ran?.findLast((entry) => !entry.passed);
      return failed ? `Finished, but ${firstSentence(failed.command, 80)} fails` : "Finished, not checked";
    }
    default:
      return undefined;
  }
}

function counted(count: number, what: string): string {
  return `${count} ${what}${count === 1 ? "" : "s"}`;
}
