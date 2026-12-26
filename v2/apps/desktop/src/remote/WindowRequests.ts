export const WINDOW_SILENT = "ZLI on the computer did not answer. Try again in a moment.";

/**
 * Passes a phone's requests to the window, which keeps and does the work. The window may be starting or reloading, so
 * an answer that never comes is an error.
 */
export class WindowRequests<Action, Answer extends { error?: string | undefined }> {
  #nextId = 0;
  readonly #waiting = new Map<number, (answer: Answer | { error: string }) => void>();

  constructor(
    private readonly options: {
      /** Hands the window a request. False when there is no window to take it. */
      send: (request: { requestId: number; action: Action }) => boolean;
      timeoutMs: number;
    },
  ) {}

  ask = (action: Action): Promise<Answer | { error: string }> =>
    new Promise((resolve) => {
      this.#nextId += 1;
      const requestId = this.#nextId;
      const finish = (answer: Answer | { error: string }) => {
        clearTimeout(timer);
        this.#waiting.delete(requestId);
        resolve(answer);
      };
      const timer = setTimeout(() => finish({ error: WINDOW_SILENT }), this.options.timeoutMs);
      this.#waiting.set(requestId, finish);
      if (!this.options.send({ requestId, action })) finish({ error: WINDOW_SILENT });
    });

  answer(requestId: number, answer: Answer): void {
    this.#waiting.get(requestId)?.(answer);
  }
}
