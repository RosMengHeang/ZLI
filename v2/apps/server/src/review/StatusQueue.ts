/**
 * Starting a process blocks the server's thread for tens of milliseconds on Windows. Each start here gets its own turn
 * of the event loop, in order, so messages are handled in between. Work that runs long holds up nothing behind it.
 */
export class StatusQueue {
  private pausing = false;
  private readonly waiting: (() => void)[] = [];
  /** Shared work that has not started. Work that has is never joined: what it read may already be out of date. */
  private readonly unstarted = new Map<string, Promise<unknown>>();

  run<T>(work: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.waiting.push(() => void work().then(resolve, reject));
      this.startNext();
    });
  }

  /** One answer for everyone who asks before the work starts. */
  share<T>(key: string, work: () => Promise<T>): Promise<T> {
    const joined = this.unstarted.get(key) as Promise<T> | undefined;
    if (joined) return joined;
    let started = false;
    const answer = this.run(() => {
      started = true;
      this.unstarted.delete(key);
      return work();
    });
    if (!started) this.unstarted.set(key, answer);
    return answer;
  }

  private startNext(): void {
    if (this.pausing) return;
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
