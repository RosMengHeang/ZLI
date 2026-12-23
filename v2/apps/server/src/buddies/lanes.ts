type Lane = { again: boolean; done: Promise<void> };

/**
 * Work kept in order for each key, with the keys side by side, so one buddy's slow step holds up nobody else.
 * Asking for a key that is already working runs it once more afterwards, however often it was asked for meanwhile.
 */
export class Lanes {
  private readonly lanes = new Map<string, Lane>();

  constructor(
    private readonly work: (key: string) => Promise<void>,
    private readonly onError: (error: unknown) => void,
  ) {}

  run(key: string): void {
    const running = this.lanes.get(key);
    if (running) {
      running.again = true;
      return;
    }
    const lane: Lane = { again: true, done: Promise.resolve() };
    this.lanes.set(key, lane);
    lane.done = this.drain(key, lane);
  }

  get busy(): boolean {
    return this.lanes.size > 0;
  }

  async idle(): Promise<void> {
    while (this.lanes.size > 0) await Promise.all([...this.lanes.values()].map((lane) => lane.done));
  }

  private async drain(key: string, lane: Lane): Promise<void> {
    while (lane.again) {
      lane.again = false;
      try {
        await this.work(key);
      } catch (error) {
        this.onError(error);
      }
    }
    this.lanes.delete(key);
  }
}
