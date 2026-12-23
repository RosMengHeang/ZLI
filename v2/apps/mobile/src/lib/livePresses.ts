import type { LiveStatus } from "./liveStatus.js";

/** A second tap this soon was meant for the button that was there before. */
const FRESH_MS = 1_000;

/**
 * Decides which presses on the live status count. An answered request makes way for the next one, whose buttons take
 * the same place, so the second tap of a double tap would answer something the person has not read.
 */
export class LivePresses {
  /** Every target shown now, with the time it replaced another one. */
  private shownAt: Map<string, number> | undefined;
  private readonly sending = new Set<string>();

  /** Notes what the status shows. What it shows first replaces nothing: a press on it may be what woke the app. */
  show(status: LiveStatus | undefined, now: number): void {
    const before = this.shownAt;
    this.shownAt = new Map(
      (status?.actions ?? []).map(({ target }) => [target, before ? (before.get(target) ?? now) : -Infinity]),
    );
  }

  /** Whether a press goes ahead. One that does is followed by `end`, and until then blocks others on the same thing. */
  begin(target: string, now: number): boolean {
    if (now - (this.shownAt?.get(target) ?? -Infinity) < FRESH_MS) return false;
    const subject = subjectOf(target);
    if (this.sending.has(subject)) return false;
    this.sending.add(subject);
    return true;
  }

  end(target: string): void {
    this.sending.delete(subjectOf(target));
  }
}

/** The request or agent a target is about, whichever answer it gives. */
function subjectOf(target: string): string {
  return target.split("/").slice(0, 3).join("/");
}
