import type { Engine } from "../orchestration/Engine.js";
import { KEPT_EVENT_TYPES } from "./HistoryRetention.js";

/** Starts after startup is done, so it never slows opening the app. */
const FIRST_RUN_MS = 5 * 60_000;
/** Small batches with a pause between them keep each hold on the command queue short. */
const BATCH_ROWS = 200;
const BATCH_PAUSE_MS = 1_000;
/** Rewriting a large file to free little space is not worth it. */
const VACUUM_FROM_BYTES = 1024 * 1024;

/**
 * Compresses long log entries that the full snapshot already includes, a batch at a time, then gives the
 * freed space back to the disk. Newer entries stay plain text, so an earlier version can still replay them.
 */
export class EventCompaction {
  #timer: ReturnType<typeof setTimeout> | undefined;
  #savedBytes = 0;
  #stopped = false;

  constructor(
    private readonly engine: Pick<Engine, "compressStoredEvents" | "vacuum">,
    private readonly log: (message: string, detail: Record<string, unknown>) => void = () => undefined,
  ) {}

  start(): void {
    this.#schedule(FIRST_RUN_MS);
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /** Runs one batch. Returns false once nothing is left to compress. */
  async runBatch(): Promise<boolean> {
    const { rewritten, savedBytes } = await this.engine.compressStoredEvents(BATCH_ROWS, KEPT_EVENT_TYPES);
    this.#savedBytes += savedBytes;
    if (rewritten > 0) return true;
    if (this.#savedBytes >= VACUUM_FROM_BYTES) {
      await this.engine.vacuum();
      this.log("stored events compressed", { savedBytes: this.#savedBytes });
    }
    this.#savedBytes = 0;
    return false;
  }

  #schedule(delay: number): void {
    if (this.#stopped) return;
    this.#timer = setTimeout(() => {
      void this.runBatch().then(
        (more) => {
          if (more) this.#schedule(BATCH_PAUSE_MS);
        },
        (error: unknown) =>
          this.log("event compression failed", { error: error instanceof Error ? error.message : String(error) }),
      );
    }, delay);
    this.#timer.unref?.();
  }
}
