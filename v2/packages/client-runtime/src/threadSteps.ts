import type { RuntimeProjection, ThreadStepsResult } from "@zli-v2/contracts";

import type { ProjectionStore } from "./ProjectionStore.js";

const RETRY_MS = [100, 250, 500, 1_000, 2_000] as const;
/** A chat that carries on in a new thread closes and opens at once; its steps must not go and come back. */
const DROP_AFTER_MS = 1_000;

/**
 * Loads the steps of chats a projection left out (`parkedThreads`) while something shows them, and drops them again
 * afterwards. In the store's projection, `parkedThreads` always names the chats whose steps are not all there.
 *
 * Steps that arrive are what they were right after one event, and updates add to a step's text, so they go in only
 * when the store has folded that event and nothing newer touched the chat. Otherwise they are read again.
 */
export class ThreadSteps {
  readonly #held = new Map<string, number>();
  /** Chats this loaded whose steps are still parked at the runtime, so they can be dropped and read again. */
  readonly #loaded = new Set<string>();
  /** Chats shown with the steps they had before the projection was replaced, until those are read again. */
  readonly #refreshing = new Set<string>();
  readonly #reading = new Set<string>();
  /**
   * Chats that took a step since the runtime parked them. That brought them back into its projection, so their new
   * steps arrive as events and have to stay here.
   */
  readonly #live = new Set<string>();
  /** The last event that changed a chat's steps. */
  readonly #changedAt = new Map<string, number>();
  #replacedAt = 0;
  #active = true;
  readonly #unsubscribe: () => void;
  readonly #waiting = new Set<() => void>();

  constructor(
    private readonly store: ProjectionStore,
    private readonly read: (threadId: string) => Promise<ThreadStepsResult | undefined>,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {
    this.#unsubscribe = store.subscribe((_projection, change) => {
      if (change.kind === "event") {
        const event = change.envelope.event;
        if (event.type === "thread.activity.updated") {
          this.#changedAt.set(event.activity.threadId, change.envelope.sequence);
          this.#live.add(event.activity.threadId);
          this.#loaded.delete(event.activity.threadId);
        } else if (event.type === "thread.status.changed")
          this.#changedAt.set(event.threadId, change.envelope.sequence);
      }
      for (const resume of [...this.#waiting]) resume();
    });
  }

  stop(): void {
    this.#active = false;
    this.#unsubscribe();
    for (const resume of [...this.#waiting]) resume();
  }

  /** Keeps these chats' steps in the projection until the returned function is called. */
  hold(threadIds: readonly string[]): () => void {
    const ids = [...new Set(threadIds)];
    for (const id of ids) {
      this.#held.set(id, (this.#held.get(id) ?? 0) + 1);
      void this.#load(id);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const id of ids) {
        const left = (this.#held.get(id) ?? 1) - 1;
        if (left > 0) this.#held.set(id, left);
        else {
          this.#held.delete(id);
          void this.sleep(DROP_AFTER_MS).then(() => {
            if (this.#active && !this.#held.has(id)) this.#drop(id);
          });
        }
      }
    };
  }

  /**
   * Puts a whole projection from the runtime in place. A chat that is held keeps the steps it shows until the ones
   * that go with the new projection arrive.
   */
  replace(incoming: RuntimeProjection): void {
    const current = this.store.current();
    const parked = new Set<string>(incoming.parkedThreads);
    const missing = new Set<string>(current?.parkedThreads);
    const same = current?.environment.environmentId === incoming.environment.environmentId;
    const kept = new Set([...this.#held.keys()].filter((id) => same && parked.has(id) && !missing.has(id)));
    this.#replacedAt = incoming.lastSequence;
    this.#changedAt.clear();
    this.#loaded.clear();
    this.#refreshing.clear();
    this.#live.clear();
    for (const step of incoming.activities ?? []) if (parked.has(step.threadId)) this.#live.add(step.threadId);
    for (const id of kept) this.#refreshing.add(id);
    this.store.replaceValidated(
      kept.size === 0
        ? incoming
        : {
            ...incoming,
            activities: [
              ...(incoming.activities ?? []).filter((step) => !kept.has(step.threadId)),
              ...(current?.activities ?? []).filter((step) => kept.has(step.threadId)),
            ],
            parkedThreads: (incoming.parkedThreads ?? []).filter((id) => !kept.has(id)),
          },
    );
    for (const id of this.#held.keys()) void this.#load(id);
  }

  #wanted(threadId: string): boolean {
    if (!this.#active || !this.#held.has(threadId)) return false;
    return (
      this.#refreshing.has(threadId) || (this.store.current()?.parkedThreads?.some((id) => id === threadId) ?? false)
    );
  }

  async #load(threadId: string): Promise<void> {
    if (this.#reading.has(threadId) || !this.#wanted(threadId)) return;
    this.#reading.add(threadId);
    try {
      for (let failures = 0; this.#wanted(threadId); ) {
        const steps = await this.read(threadId).catch(() => undefined);
        if (!steps) {
          await this.sleep(RETRY_MS[Math.min(failures, RETRY_MS.length - 1)] as number);
          failures += 1;
          continue;
        }
        while (this.#wanted(threadId) && (this.store.current()?.lastSequence ?? 0) < steps.sequence)
          await this.#nextChange();
        if (!this.#wanted(threadId)) return;
        if (steps.sequence < Math.max(this.#replacedAt, this.#changedAt.get(threadId) ?? 0)) continue;
        this.#put(threadId, steps);
      }
    } finally {
      this.#reading.delete(threadId);
    }
  }

  #put(threadId: string, steps: ThreadStepsResult): void {
    const current = this.store.current();
    if (!current) return;
    this.#refreshing.delete(threadId);
    if (!this.#live.has(threadId)) this.#loaded.add(threadId);
    this.store.replaceValidated({
      ...current,
      activities: [...(current.activities ?? []).filter((step) => step.threadId !== threadId), ...steps.activities],
      parkedThreads: (current.parkedThreads ?? []).filter((id) => id !== threadId),
    });
  }

  #drop(threadId: string): void {
    const refreshing = this.#refreshing.delete(threadId);
    const loaded = this.#loaded.delete(threadId);
    const current = this.store.current();
    if (!current || (!refreshing && !loaded)) return;
    this.store.replaceValidated({
      ...current,
      ...(this.#live.has(threadId)
        ? {}
        : { activities: (current.activities ?? []).filter((step) => step.threadId !== threadId) }),
      parkedThreads: [...(current.parkedThreads ?? []), threadId as RuntimeProjection["threads"][number]["threadId"]],
    });
  }

  #nextChange(): Promise<void> {
    return new Promise((resolve) => {
      const resume = () => {
        this.#waiting.delete(resume);
        resolve();
      };
      this.#waiting.add(resume);
    });
  }
}
