import { isOpenTask, type RuntimeProjection, taskThreadIds } from "@zli-v2/contracts";

import type { Engine } from "../orchestration/Engine.js";

/** Starts once opening the app is done. */
const FIRST_RUN_MS = 20_000;
const CHECK_EVERY_MS = 60_000;
/** Chats parked per step, with a pause between steps, so each hold on the command queue stays short. */
const BATCH_CHATS = 2;
const BATCH_PAUSE_MS = 250;
/** A chat this long without a change is not being worked on. Its next step brings the others back first. */
const QUIET_MS = 10 * 60_000;

const RESTING = new Set(["idle", "stopped", "failed"]);

/**
 * The chats whose steps nothing in the runtime reads until they carry on or someone opens them. A buddy's current
 * chat and the chats of an open job stay: the buddy reactors read their steps from the projection.
 */
export function parkableThreads(
  projection: RuntimeProjection,
  now: number,
  limit = Number.POSITIVE_INFINITY,
): string[] {
  const held = new Set<string>();
  const withSteps = new Set<string>();
  for (const step of projection.activities ?? []) {
    withSteps.add(step.threadId);
    if (step.status === "running") held.add(step.threadId);
  }
  if (withSteps.size === 0) return [];
  for (const buddy of projection.buddies ?? []) if (buddy.chatThreadId) held.add(buddy.chatThreadId);
  for (const task of projection.tasks ?? [])
    if (isOpenTask(task)) for (const threadId of taskThreadIds(projection, task)) held.add(threadId);
  const parkable: string[] = [];
  for (const thread of projection.threads) {
    if (parkable.length === limit) break;
    if (!withSteps.has(thread.threadId) || held.has(thread.threadId) || !RESTING.has(thread.status)) continue;
    if (thread.updatedAt && now - Date.parse(thread.updatedAt) < QUIET_MS) continue;
    parkable.push(thread.threadId);
  }
  return parkable;
}

/** Moves quiet chats' steps out of memory a few chats at a time. `onParked` runs when a sweep that parked any ends. */
export class StepParking {
  #timer: ReturnType<typeof setTimeout> | undefined;
  #stopped = false;
  #parked = 0;

  constructor(
    private readonly engine: Pick<Engine, "parkSteps">,
    private readonly options: {
      onParked?: (steps: number) => void;
      log?: (message: string, detail: Record<string, unknown>) => void;
      now?: () => number;
    } = {},
  ) {}

  start(): void {
    this.#schedule(FIRST_RUN_MS);
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /** Parks one batch. Returns false once no chat is left to park. */
  async runBatch(): Promise<boolean> {
    const now = (this.options.now ?? Date.now)();
    const steps = await this.engine.parkSteps((projection) => parkableThreads(projection, now, BATCH_CHATS));
    this.#parked += steps;
    if (steps > 0) return true;
    if (this.#parked > 0) this.options.onParked?.(this.#parked);
    this.#parked = 0;
    return false;
  }

  #schedule(delay: number): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => {
      void this.runBatch().then(
        (more) => this.#schedule(more ? BATCH_PAUSE_MS : CHECK_EVERY_MS),
        (error: unknown) => {
          this.options.log?.("step parking failed", { error: error instanceof Error ? error.message : String(error) });
          this.#schedule(CHECK_EVERY_MS);
        },
      );
    }, delay);
    this.#timer.unref?.();
  }
}
