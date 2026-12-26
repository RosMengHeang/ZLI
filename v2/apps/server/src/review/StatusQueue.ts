/** Starting a process blocks the server's thread for tens of milliseconds on Windows, so few start at once. */
const MAX_RUNNING = 4;
/** A process slower than this, such as one waiting on the network, stops holding up the ones behind it. */
const SLOW_MS = 1_000;

type Batch = { items: unknown[]; results?: Promise<readonly unknown[]> };

/** Runs status lookups a few at a time, in order, and lets lookups that wait for the same thing share one process. */
export class StatusQueue {
  private running = 0;
  private pausing = false;
  private readonly waiting: (() => void)[] = [];
  /** Batches that have not started; one that has is never joined, since what it reads may already be out of date. */
  private readonly open = new Map<string, Batch>();

  run<T>(work: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.waiting.push(() => {
        this.running += 1;
        let held = true;
        const release = () => {
          if (!held) return;
          held = false;
          this.running -= 1;
          this.startNext();
        };
        const slow = setTimeout(release, SLOW_MS);
        void work()
          .then(resolve, reject)
          .finally(() => {
            clearTimeout(slow);
            release();
          });
      });
      this.startNext();
    });
  }

  /** Adds `item` to the waiting batch of `key`, at most `max` together. `work` answers one result per item, in order. */
  async batch<Item, Result>(
    key: string,
    item: Item,
    max: number,
    work: (items: readonly Item[]) => Promise<readonly Result[]>,
  ): Promise<Result> {
    let batch = this.open.get(key);
    if (!batch || batch.items.length >= max) {
      const created: Batch = { items: [] };
      batch = created;
      this.open.set(key, created);
      created.items.push(item);
      created.results = this.run(() => {
        if (this.open.get(key) === created) this.open.delete(key);
        return work(created.items as Item[]);
      });
      return (await created.results)[0] as Result;
    }
    const index = batch.items.push(item) - 1;
    return (await batch.results)?.[index] as Result;
  }

  /** One answer for everyone who asks before the work starts. */
  share<T>(key: string, work: () => Promise<T>): Promise<T> {
    return this.batch<undefined, T>(key, undefined, Number.POSITIVE_INFINITY, async (items) => {
      const answer = await work();
      return items.map(() => answer);
    });
  }

  /** Each start gets its own turn of the event loop, so messages are handled in between. */
  private startNext(): void {
    if (this.pausing || this.running >= MAX_RUNNING) return;
    const next = this.waiting.shift();
    if (!next) return;
    this.pausing = true;
    setImmediate(() => {
      this.pausing = false;
      this.startNext();
    });
    next();
  }
}
