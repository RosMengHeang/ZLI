import { liveStepLabel } from "@zli-v2/client-runtime";
import type { RuntimeProjection } from "@zli-v2/contracts";

import { sameThreads, threadsById } from "./listIndex.js";
import { currentActivity } from "./views.js";

/** The parts that change many times a second while an agent works, and that no list of chats shows. */
const CHATTER = new Set(["messages", "activities", "lastSequence"]);

/**
 * Whether nothing a list or menu shows differs between two projections. Every message and step also stamps its thread
 * with the time, so a thread that differs only in that counts as the same.
 */
export function sameLists(before: RuntimeProjection, after: RuntimeProjection): boolean {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]) as Set<keyof RuntimeProjection>;
  return [...keys].every(
    (key) =>
      CHATTER.has(key) ||
      before[key] === after[key] ||
      (key === "threads" && sameThreads(before.threads, after.threads)),
  );
}

/** Hands out the same projection until something a list shows changes. One per connection. */
export class QuietFeed {
  #seen: RuntimeProjection | undefined;
  #kept: RuntimeProjection | undefined;

  read(now: RuntimeProjection | undefined): RuntimeProjection | undefined {
    if (now === this.#seen) return this.#kept;
    if (!this.#kept || !now || !sameLists(this.#kept, now)) this.#kept = now;
    this.#seen = now;
    return this.#kept;
  }
}

/** What a working agent does right now, in a few words, or nothing while it is not working. */
export function liveLine(projection: RuntimeProjection | undefined, threadId: string): string | undefined {
  const thread = projection && threadsById(projection.threads).get(threadId);
  if (!thread || (thread.status !== "working" && thread.status !== "starting")) return undefined;
  if (thread.status === "starting") return "Starting";
  return liveStepLabel(currentActivity(projection, thread));
}
