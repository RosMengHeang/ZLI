/** A lookup that answers from its own cache does so well within this; a slower one is doing the real work. */
const QUICK_MS = 150;
/** Older than this, the last answer is no longer used in place of a new one. */
const RECENT_MS = 15 * 60_000;

/**
 * A slow lookup, such as asking every installed agent for its version, that need not hold up an answer each time.
 * `get` gives the new result when it comes at once, else the last one while that is recent; the new one is then
 * there for the next call. `fresh` always waits for the new one.
 */
export class RecentLookup<T> {
  private last: { value: T; at: number } | undefined;

  constructor(
    private readonly read: () => Promise<T>,
    /** Given when nothing was read yet and the read fails or outlasts `firstWaitMs`. */
    private readonly fallback: T,
    private readonly firstWaitMs?: number,
  ) {}

  async fresh(): Promise<T> {
    try {
      const value = await this.read();
      this.last = { value, at: Date.now() };
      return value;
    } catch {
      return this.recent() ?? this.fallback;
    }
  }

  async get(): Promise<T> {
    const recent = this.recent();
    const reading = this.fresh();
    const waitMs = recent === undefined ? this.firstWaitMs : QUICK_MS;
    if (waitMs === undefined) return reading;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<T>((resolve) => {
      timer = setTimeout(resolve, waitMs, recent ?? this.fallback);
    });
    return Promise.race([reading, late]).finally(() => clearTimeout(timer));
  }

  private recent(): T | undefined {
    return this.last && Date.now() - this.last.at < RECENT_MS ? this.last.value : undefined;
  }
}
