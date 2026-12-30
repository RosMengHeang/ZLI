export type ElectronDebuggerLike = {
  attach(version?: string): Promise<void> | void;
  detach(): Promise<void> | void;
  sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(event: "message", listener: (event: unknown, method: string, params: unknown) => void): void;
  removeListener(event: "message", listener: (event: unknown, method: string, params: unknown) => void): void;
};

export type CdpActivity = { readonly busy: boolean; readonly lastUsedAt: number };

/** Makes a page draw at full speed without sending pictures: only every two-billionth would be sent. */
const SILENT_SCREENCAST = { format: "jpeg", quality: 1, maxWidth: 16, maxHeight: 16, everyNthFrame: 2 ** 31 - 1 };

export class CdpSession {
  readonly #listeners = new Set<(method: string, params: unknown) => void>();
  readonly #messageListener = (_event: unknown, method: string, params: unknown) => {
    for (const listener of this.#listeners) listener(method, params);
  };
  #started = false;
  #starting: Promise<void> | undefined;
  #pending = 0;
  #lastUsedAt = Date.now();
  #streaming = false;
  #drawing = 0;

  constructor(private readonly debuggerLike: ElectronDebuggerLike) {}

  /** A phone can ask for a tab while the tab itself still starts, and Chromium refuses a second attach. */
  start(): Promise<void> {
    if (this.#started) return Promise.resolve();
    this.#starting ??= this.#attach().finally(() => {
      this.#starting = undefined;
    });
    return this.#starting;
  }

  async #attach(): Promise<void> {
    await this.debuggerLike.attach("1.3");
    this.debuggerLike.on("message", this.#messageListener);
    await this.debuggerLike.sendCommand("Browser.getVersion");
    this.#started = true;
  }

  async send(method: string, params?: Record<string, unknown>): Promise<unknown> {
    this.#pending += 1;
    try {
      await this.start();
      if (method === "Page.startScreencast") {
        // Started over a running silent one, a phone's screencast would open with a tiny picture.
        if (this.#drawing > 0 && !this.#streaming) this.#silentScreencast(false);
        this.#streaming = true;
      }
      if (method === "Page.stopScreencast") this.#streaming = false;
      const result = this.debuggerLike.sendCommand(method, params);
      // The phone left in the middle of a capture, which still needs the page to draw.
      if (method === "Page.stopScreencast" && this.#drawing > 0) this.#silentScreencast(true);
      return await result;
    } finally {
      this.#pending -= 1;
      this.#lastUsedAt = Date.now();
    }
  }

  /**
   * A hidden page draws about once a second, and a capture waits for several frames. A running screencast
   * makes it draw at full speed. The tab has only one, so a phone's is left alone.
   */
  async whileDrawing<T>(work: () => Promise<T>): Promise<T> {
    await this.start();
    this.#drawing += 1;
    if (this.#drawing === 1 && !this.#streaming) this.#silentScreencast(true);
    try {
      return await work();
    } finally {
      this.#drawing -= 1;
      if (this.#drawing === 0 && !this.#streaming) this.#silentScreencast(false);
    }
  }

  #silentScreencast(on: boolean): void {
    // Without it the capture is only slow, and a closed tab has none to stop.
    void (async () =>
      on
        ? this.debuggerLike.sendCommand("Page.startScreencast", SILENT_SCREENCAST)
        : this.debuggerLike.sendCommand("Page.stopScreencast"))().catch(() => undefined);
  }

  /** Busy while a command runs, or while someone besides the tab's own automation listens. */
  get activity(): CdpActivity {
    return { busy: this.#pending > 0 || this.#listeners.size > 1, lastUsedAt: this.#lastUsedAt };
  }

  onMessage(listener: (method: string, params: unknown) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async close(): Promise<void> {
    if (!this.#started) return;
    this.debuggerLike.removeListener("message", this.#messageListener);
    this.#listeners.clear();
    this.#started = false;
    await this.debuggerLike.detach();
  }
}
