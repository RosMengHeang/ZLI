import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { Worker } from "node:worker_threads";

export type FreezeEntry = { at: string; what: string; event: string; [detail: string]: unknown };

/** The parts of Electron's WebContents a freeze check needs. */
export type WatchedPage = {
  isDestroyed(): boolean;
  isCrashed(): boolean;
  mainFrame: {
    executeJavaScript(code: string): Promise<unknown>;
    collectJavaScriptCallStack?(): Promise<unknown>;
  };
};

export type FreezeTarget = { page: WatchedPage; what: string; details?: Record<string, unknown> };

export type FreezeLogOptions = {
  path: string;
  version: string;
  /** The pages on screen now. Empty while the person is not looking at ZLI, so hidden pages are left asleep. */
  targets: () => FreezeTarget[];
  /** Facts about the whole app, saved with each freeze. */
  appDetails?: () => Record<string, unknown>;
  tickMs?: number;
};

type PageState = { waiting: boolean; missed: number; frozen: boolean; target: FreezeTarget };

const TICK_MS = 2_000;
/** Freezes are counted in ticks, not clock time, so a computer waking from sleep does not look like one. */
const MISSED_TICKS = 3;
const STACK_TIMEOUT_MS = 2_000;
const MAX_STACK_LENGTH = 8_000;
const MAX_FILE_BYTES = 256 * 1024;

/** Runs beside the main thread, which cannot report its own freeze. It writes at once: the person may kill ZLI. */
const MAIN_THREAD_WATCHER = `
const { appendFileSync } = require("node:fs");
const { workerData } = require("node:worker_threads");
const beats = new Int32Array(workerData.beats);
let seen = Atomics.load(beats, 0);
let missed = 0;
const write = (event, details) => {
  const entry = { at: new Date().toISOString(), what: "main process", event, version: workerData.version, ...details };
  try { appendFileSync(workerData.path, JSON.stringify(entry) + "\\n"); } catch {}
};
setInterval(() => {
  const now = Atomics.load(beats, 0);
  if (now === seen) {
    missed += 1;
    if (missed === workerData.missedTicks) write("froze");
    return;
  }
  if (missed >= workerData.missedTicks) write("recovered", { afterMs: missed * workerData.tickMs });
  seen = now;
  missed = 0;
}, workerData.tickMs);
`;

/**
 * Saves a line to disk when a page or the main process stops answering, so a freeze the person ends by
 * restarting ZLI can still be explained.
 */
export class FreezeLog {
  readonly #options: FreezeLogOptions;
  readonly #tickMs: number;
  readonly #pages = new Map<WatchedPage, PageState>();
  readonly #beats = new Int32Array(new SharedArrayBuffer(4));
  #timer: NodeJS.Timeout | undefined;
  #worker: Worker | undefined;

  constructor(options: FreezeLogOptions) {
    this.#options = options;
    this.#tickMs = options.tickMs ?? TICK_MS;
  }

  start(): void {
    if (this.#timer) return;
    this.#timer = setInterval(() => this.#tick(), this.#tickMs);
    this.#timer.unref();
    this.#worker = new Worker(MAIN_THREAD_WATCHER, {
      eval: true,
      workerData: {
        beats: this.#beats.buffer,
        path: this.#options.path,
        version: this.#options.version,
        tickMs: this.#tickMs,
        missedTicks: MISSED_TICKS,
      },
    });
    this.#worker.on("error", () => undefined);
    this.#worker.unref();
  }

  stop(): void {
    clearInterval(this.#timer);
    this.#timer = undefined;
    void this.#worker?.terminate();
    this.#worker = undefined;
    this.#pages.clear();
  }

  record(what: string, event: string, details: Record<string, unknown> = {}): void {
    const entry: FreezeEntry = {
      at: new Date().toISOString(),
      what,
      event,
      version: this.#options.version,
      ...details,
    };
    try {
      appendFileSync(this.#options.path, `${JSON.stringify(entry)}\n`);
    } catch {
      // A full or read-only disk must not break the app.
    }
  }

  #tick(): void {
    Atomics.add(this.#beats, 0, 1);
    for (const target of this.#options.targets()) {
      const state = this.#pages.get(target.page);
      if (state) state.target = target;
      else this.#pages.set(target.page, { waiting: false, missed: 0, frozen: false, target });
      if (!state?.waiting) this.#ping(target.page);
    }
    for (const [page, state] of this.#pages) {
      if (page.isDestroyed() || page.isCrashed() || !state.waiting) {
        this.#pages.delete(page);
        continue;
      }
      state.missed += 1;
      // A page that navigated can drop the first ping, so a second one has to go unanswered too.
      if (state.missed === MISSED_TICKS - 1) this.#ping(page);
      if (state.missed > MISSED_TICKS && !state.frozen) {
        state.frozen = true;
        this.#recordFreeze(state);
      }
    }
  }

  #ping(page: WatchedPage): void {
    const state = this.#pages.get(page);
    if (!state) return;
    state.waiting = true;
    const answered = () => {
      if (!state.waiting) return;
      if (state.frozen) this.record(state.target.what, "recovered", { afterMs: state.missed * this.#tickMs });
      Object.assign(state, { waiting: false, missed: 0, frozen: false });
    };
    try {
      // The frame's own call: the one on webContents waits for the page to finish loading.
      page.mainFrame.executeJavaScript("0").then(answered, answered);
    } catch {
      answered();
    }
  }

  #recordFreeze({ target }: PageState): void {
    this.record(target.what, "froze", { ...target.details, ...this.#options.appDetails?.() });
    void readStack(target.page).then((stack) => {
      if (stack) this.record(target.what, "was running", { stack });
    });
  }
}

/** What the frozen page is running. Only pages with ZLI's Document-Policy header give it. */
async function readStack(page: WatchedPage): Promise<string | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const stack = await Promise.race([
      page.mainFrame.collectJavaScriptCallStack?.(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), STACK_TIMEOUT_MS);
      }),
    ]);
    return typeof stack === "string" && stack ? stack.slice(0, MAX_STACK_LENGTH) : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** The newest entries from earlier launches. Also trims a file that has grown too long. */
export function readFreezes(path: string, limit = 20): FreezeEntry[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const lines = text.split("\n").filter(Boolean);
  if (Buffer.byteLength(text) > MAX_FILE_BYTES) {
    try {
      writeFileSync(path, `${lines.slice(-limit).join("\n")}\n`);
    } catch {
      // Trimmed at a later launch.
    }
  }
  return lines.slice(-limit).flatMap((line) => {
    try {
      return [JSON.parse(line) as FreezeEntry];
    } catch {
      return [];
    }
  });
}
