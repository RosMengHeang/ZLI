import { connect } from "node:net";

import { ACTIVE_TASK_STATUSES, type BrowserTabProjection, type RuntimeProjection } from "@zli-v2/contracts";

import { type BrowserAutomation, isSend } from "./BrowserAutomation.js";
import type { BrowserViewLike, BrowserWebContentsLike } from "./BrowserManager.js";
import type { BrowserSessionLike } from "./BrowserSession.js";
import { PARK_CHECK_SCRIPT, type ScrollMark, scrollBackScript } from "./tabParkingScripts.js";

/** How long a tab goes unseen and unused before its page is let go. */
const IDLE_MS = 30 * 60_000;
const SWEEP_MS = 60_000;
/** A tab that held something is asked again after this. */
const RETRY_MS = 10 * 60_000;
const CHECK_TIMEOUT_MS = 2_000;
/** A page that does not answer must not hold up the command that woke its tab for longer than this. */
const LOAD_TIMEOUT_MS = 10_000;
/** A page may take its time to say whether it can be left; a command for its tab waits no longer than this. */
const LEAVE_TIMEOUT_MS = 2_000;

type HistoryEntry = { url: string; title: string; pageState?: string };

/** The Electron calls parking needs beyond the manager's own. A page without them is never parked. */
type ParkableContents = BrowserWebContentsLike & {
  readonly navigationHistory?: {
    getAllEntries(): HistoryEntry[];
    getActiveIndex(): number;
    restore(options: { entries: HistoryEntry[]; index: number }): Promise<void>;
  };
  readonly mainFrame?: { readonly framesInSubtree: readonly { executeJavaScript(code: string): Promise<unknown> }[] };
  removeListener?(event: string, listener: (...args: unknown[]) => void): void;
  close?(options: { waitForBeforeUnload: boolean }): void;
  executeJavaScript?(code: string): Promise<unknown>;
  isCurrentlyAudible?(): boolean;
  isBeingCaptured?(): boolean;
  getZoomFactor?(): number;
  setZoomFactor?(factor: number): void;
  getUserAgent?(): string;
  setUserAgent?(userAgent: string): void;
};

/** What happened in a tab's view that its page cannot be asked about later. */
type ViewHistory = {
  /** Every address the view showed a page from. Each keeps its own session storage, gone with the view. */
  origins: Set<string>;
  navigations: number;
  /** Someone typed in the current page. Editors that draw their own text have no field to check. */
  typed: boolean;
  /** The current page opened a live connection, as chats, calls, and shared documents do. */
  socket: boolean;
  downloads: number;
};

/** What brings a parked tab's page back. */
export type ParkedPage = { entries: HistoryEntry[]; index: number; zoom: number; scrolled: readonly ScrollMark[] };

export type ParkableTab = {
  view: BrowserViewLike;
  projection: BrowserTabProjection;
  automation?: BrowserAutomation | undefined;
  /** Set while the tab has no page of its own. */
  parked?: ParkedPage | undefined;
};

export type TabParkingOptions = {
  /** Whether an agent or a buddy works in the tab's worktree. Its tabs then stay as they are. */
  readonly inUse: (worktreeId: string) => boolean;
  readonly now?: () => number;
  /** Whether the server on this computer that a page came from still answers. */
  readonly serverAnswers?: (url: URL) => Promise<boolean>;
  /** Runs the sweep every so often; tests run it themselves. */
  readonly every?: (milliseconds: number, sweep: () => void) => void;
};

export type TabParkingHost<Tab extends ParkableTab> = {
  tabs(): Iterable<readonly [string, Tab]>;
  shown(tab: Tab): boolean;
  removeView(view: BrowserViewLike): void;
  /** Gives the tab a new view and loads its page with `load`. */
  replaceView(browserTabId: string, tab: Tab, load: () => Promise<void>): Promise<void>;
  /** Sizes the view to its pane or device screen. */
  layout(tab: Tab): Promise<void>;
  /** The browser the tab's device screen says it is, when it has one. */
  userAgent(tab: Tab): string | undefined;
};

/**
 * Lets go of the pages of browser tabs nobody has looked at or used for a while; each holds its own renderer
 * process. The tab stays in every list, and its page comes back when the tab is shown or a command needs it. A tab
 * is kept when anything suggests it holds what a fresh load would lose. What a page keeps only in its own scripts or
 * draws on a canvas does not show from outside, unless someone typed it.
 */
export class TabParking<Tab extends ParkableTab> {
  readonly #lastUse = new WeakMap<Tab, number>();
  readonly #retryAt = new WeakMap<Tab, number>();
  /** Pages asked to close, until they have closed or refused. */
  readonly #leaving = new WeakMap<Tab, Promise<boolean>>();
  readonly #waking = new WeakMap<Tab, Promise<void>>();
  readonly #views = new WeakMap<object, ViewHistory>();
  readonly #now: () => number;
  #sweeping = false;

  constructor(
    private readonly host: TabParkingHost<Tab>,
    private readonly options: TabParkingOptions,
  ) {
    this.#now = options.now ?? Date.now;
    const every = options.every ?? ((milliseconds, sweep) => setInterval(sweep, milliseconds).unref());
    every(SWEEP_MS, () => void this.sweep());
  }

  /** The tab was shown just now. */
  used(tab: Tab): void {
    this.#lastUse.set(tab, this.#now());
  }

  watch(contents: BrowserWebContentsLike): void {
    contents.on("before-input-event", (_event, input) => {
      const { type, key, control, meta } = input as { type?: string; key?: string; control?: boolean; meta?: boolean };
      if (type !== "keyDown" || !key || key === " ") return;
      const pastes = (control || meta) && /^[vx]$/iu.test(key);
      if (pastes || (key.length === 1 && !control && !meta)) this.typed(contents);
    });
    contents.on("did-navigate", (_event, url) => {
      const view = this.#view(contents);
      view.navigations += 1;
      view.typed = false;
      view.socket = false;
      if (typeof url === "string" && /^https?:/iu.test(url)) view.origins.add(new URL(url).origin);
    });
  }

  /** Someone, or an agent for them, typed in the page. */
  typed(contents: object): void {
    this.#view(contents).typed = true;
  }

  watchSockets(browserSession: BrowserSessionLike): void {
    browserSession.webRequest?.onBeforeRequest({ urls: ["ws://*/*", "wss://*/*"] }, ({ webContents }, callback) => {
      if (webContents) this.#view(webContents).socket = true;
      callback({});
    });
  }

  watchDownload(contents: object, item: unknown): void {
    const view = this.#view(contents);
    view.downloads += 1;
    (item as { once?(event: "done", listener: () => void): void } | undefined)?.once?.("done", () => {
      view.downloads -= 1;
    });
  }

  #view(contents: object): ViewHistory {
    let view = this.#views.get(contents);
    if (!view) {
      view = { origins: new Set(), navigations: 0, typed: false, socket: false, downloads: 0 };
      this.#views.set(contents, view);
    }
    return view;
  }

  async sweep(): Promise<void> {
    if (this.#sweeping) return;
    this.#sweeping = true;
    try {
      for (const [browserTabId, tab] of [...this.host.tabs()]) {
        const now = this.#now();
        if (this.host.shown(tab) || !this.#lastUse.has(tab)) {
          this.used(tab);
          continue;
        }
        if (tab.parked || this.#leaving.has(tab)) continue;
        if (now - this.#usedAt(tab) < IDLE_MS || now < (this.#retryAt.get(tab) ?? 0)) continue;
        if (!(await this.#park(browserTabId, tab).catch(() => false))) this.#retryAt.set(tab, now + RETRY_MS);
      }
    } finally {
      this.#sweeping = false;
    }
  }

  /** Brings a parked tab's page back, and waits for it. Does nothing for a tab that has its page. */
  async wake(browserTabId: string, tab: Tab): Promise<void> {
    this.used(tab);
    await within(LEAVE_TIMEOUT_MS, this.#leaving.get(tab));
    // Closed while its page was leaving.
    if (![...this.host.tabs()].some(([, listed]) => listed === tab)) return;
    let waking = this.#waking.get(tab);
    const page = tab.parked;
    if (!waking && page) {
      waking = this.host
        .replaceView(browserTabId, tab, () => this.#restore(tab, page))
        .finally(() => this.#waking.delete(tab));
      this.#waking.set(tab, waking);
    }
    await waking;
  }

  #usedAt(tab: Tab): number {
    return Math.max(this.#lastUse.get(tab) ?? 0, tab.automation?.activity?.lastUsedAt ?? 0);
  }

  #busy(tab: Tab, contents: ParkableContents): boolean {
    const view = this.#view(contents);
    const method = tab.automation?.pageMethod;
    return (
      this.host.shown(tab) ||
      this.#waking.has(tab) ||
      tab.projection.status !== "idle" ||
      this.options.inUse(tab.projection.worktreeId) ||
      tab.automation?.activity?.busy !== false ||
      contents.isDestroyed() ||
      contents.isLoading?.() !== false ||
      contents.isCurrentlyAudible?.() !== false ||
      contents.isBeingCaptured?.() !== false ||
      contents.isDevToolsOpened?.() !== false ||
      view.typed ||
      view.downloads > 0 ||
      view.origins.size > 1 ||
      (view.socket && !isLoopback(new URL(contents.getURL()))) ||
      tab.automation.sending ||
      // The answer to a form cannot be loaded again without sending the form again. The tab's first page was only
      // asked for; for a later one that loaded before anyone listened, there is no telling.
      isSend(method) ||
      (method === undefined && view.navigations > 1)
    );
  }

  async #park(browserTabId: string, tab: Tab): Promise<boolean> {
    const contents: ParkableContents = tab.view.webContents;
    const history = contents.navigationHistory;
    const usedAt = this.#usedAt(tab);
    if (!history || !contents.close || this.#busy(tab, contents)) return false;
    const url = new URL(contents.getURL());
    if (isLoopback(url) && !(await (this.options.serverAnswers ?? serverAnswers)(url))) return false;
    const scrolled = await checkPage(contents);
    // The person or an agent may have come back to the tab while the page answered.
    if (!scrolled || this.#usedAt(tab) !== usedAt || this.#busy(tab, contents)) return false;
    const page: ParkedPage = {
      entries: history.getAllEntries(),
      index: history.getActiveIndex(),
      zoom: contents.getZoomFactor?.() ?? 1,
      scrolled,
    };
    if (!page.entries[page.index]) return false;
    const leaving = new Promise<boolean>((resolve) => {
      const settle = (left: boolean) => {
        contents.removeListener?.("destroyed", onDestroyed);
        contents.removeListener?.("will-prevent-unload", onStayed);
        this.#leaving.delete(tab);
        resolve(left);
      };
      const onDestroyed = () => {
        this.host.removeView(tab.view);
        // Disposed, but kept for its console and network lists, which an agent can still read.
        tab.automation?.dispose();
        tab.view = emptyView(url.href, tab.projection.title);
        tab.parked = page;
        settle(true);
        // It took so long to leave that the person is back.
        if (this.host.shown(tab)) void this.wake(browserTabId, tab);
      };
      // The page asked not to be left, as one with unsaved work does.
      const onStayed = () => settle(false);
      contents.on("destroyed", onDestroyed);
      contents.on("will-prevent-unload", onStayed);
    });
    this.#leaving.set(tab, leaving);
    contents.close({ waitForBeforeUnload: true });
    return (await within(LEAVE_TIMEOUT_MS, leaving)) ?? false;
  }

  async #restore(tab: Tab, page: ParkedPage): Promise<void> {
    const contents: ParkableContents = tab.view.webContents;
    // Electron crashes on device settings sent before the view's first navigation, so only the user agent is there from
    // the start. The rest goes in while the page is on its way.
    const userAgent = this.host.userAgent(tab);
    const ownUserAgent = contents.getUserAgent?.();
    if (userAgent) contents.setUserAgent?.(userAgent);
    let arrived = false;
    const stop = listen(contents, "did-navigate", () => {
      arrived = true;
    });
    const sized = next(contents, "did-start-navigation")
      .then(() => this.host.layout(tab))
      .then(() => arrived)
      .catch(() => false);
    // A failed load reports itself through the tab's status, as any other does.
    const loaded = contents.navigationHistory
      ?.restore({ entries: page.entries, index: page.index })
      .catch(() => undefined);
    const settled = Promise.all([loaded, sized]).then(async ([, late]) => {
      if (contents.isDestroyed()) return;
      // The page started before it had its device's screen, so it starts again.
      if (tab.projection.viewport && late) {
        const reloaded = next(contents, "did-stop-loading");
        contents.reload();
        await reloaded;
      }
      // The device settings carry the user agent from here on, so that leaving the device clears it too.
      if (userAgent && ownUserAgent && !contents.isDestroyed()) contents.setUserAgent?.(ownUserAgent);
    });
    await within(LOAD_TIMEOUT_MS, settled);
    stop();
    if (contents.isDestroyed()) return;
    if (contents.getZoomFactor?.() !== page.zoom) contents.setZoomFactor?.(page.zoom);
    if (page.scrolled.length > 0)
      await within(
        CHECK_TIMEOUT_MS,
        contents.executeJavaScript?.(scrollBackScript(page.scrolled)).catch(() => undefined),
      );
  }
}

/** Whether an agent or a buddy works in this worktree, or the person drives a buddy's browser there. */
export function worktreeBusy(projection: RuntimeProjection | undefined, worktreeId: string): boolean {
  if (!projection) return true;
  const chat = projection.buddies?.find((buddy) => buddy.home?.worktreeId === worktreeId)?.chatThreadId;
  return (
    projection.threads.some(
      (thread) =>
        (thread.worktreeId === worktreeId || thread.threadId === chat) &&
        !["idle", "failed", "stopped"].includes(thread.status),
    ) ||
    projection.terminals.some(
      (terminal) =>
        terminal.worktreeId === worktreeId &&
        terminal.kind === "agent" &&
        (terminal.status === "starting" || (terminal.status === "running" && terminal.activity !== "idle")),
    ) ||
    (projection.tasks ?? []).some(
      (task) => task.worktreeId === worktreeId && ACTIVE_TASK_STATUSES.includes(task.status),
    )
  );
}

/** Where the page is scrolled, or undefined when a frame holds something or does not answer. */
async function checkPage(contents: ParkableContents): Promise<ScrollMark[] | undefined> {
  const frames = contents.mainFrame?.framesInSubtree ?? [];
  const answers = await within(
    CHECK_TIMEOUT_MS,
    Promise.all(frames.map((frame) => frame.executeJavaScript(PARK_CHECK_SCRIPT))).catch(() => undefined),
  );
  if (!answers || answers.length === 0 || !answers.every(Array.isArray)) return undefined;
  return answers[0] as ScrollMark[];
}

function listen(contents: ParkableContents, event: string, listener: () => void): () => void {
  contents.on(event, listener);
  return () => contents.removeListener?.(event, listener);
}

function next(contents: ParkableContents, event: string): Promise<void> {
  return new Promise((resolve) => {
    const stop = listen(contents, event, () => {
      stop();
      resolve();
    });
  });
}

function within<T>(milliseconds: number, work: Promise<T> | undefined): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), milliseconds);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

function isLoopback(url: URL): boolean {
  return /^(?:localhost|.+\.localhost|127(?:\.\d+){3}|\[::1\])$/u.test(url.hostname);
}

/** A dev server that has stopped cannot serve the page again, so the tab keeps what it has. */
function serverAnswers(url: URL): Promise<boolean> {
  return new Promise((resolve) => {
    const port = Number(url.port) || (url.protocol === "https:" ? 443 : 80);
    const socket = connect({ host: url.hostname.replace(/^\[|\]$/gu, ""), port, timeout: 1_000 });
    const finish = (answers: boolean) => {
      socket.destroy();
      resolve(answers);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.once("timeout", () => finish(false));
  });
}

/** Stands in for a parked tab's view, so the manager can place, show, and list the tab as before. */
function emptyView(url: string, title: string): BrowserViewLike {
  const nothing = () => undefined;
  return {
    webContents: {
      getURL: () => url,
      getTitle: () => title,
      loadURL: async () => undefined,
      canGoBack: () => false,
      canGoForward: () => false,
      goBack: nothing,
      goForward: nothing,
      reload: nothing,
      reloadIgnoringCache: nothing,
      stop: nothing,
      on: nothing,
      isDestroyed: () => false,
    },
    setBounds: nothing,
    setVisible: nothing,
  };
}
