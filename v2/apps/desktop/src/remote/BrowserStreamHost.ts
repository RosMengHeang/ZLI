import type { BrowserTabId, BrowserTabProjection, BrowserViewport } from "@zli-v2/contracts";
import type { BrowserInputEvent, ServerControl } from "@zli-v2/remote-protocol";

import type { CdpClientLike } from "../browser/BrowserAutomation.js";

export type BrowserHostBackend = {
  list(worktreeId?: string): BrowserTabProjection[];
  subscribe(listener: (tab: BrowserTabProjection) => void): () => void;
  create(input: { worktreeId: string; profileId: string; url: string }): Promise<BrowserTabProjection>;
  close(browserTabId: string): void | Promise<void>;
  navigate(input: { browserTabId: string; url: string }): Promise<BrowserTabProjection>;
  back(browserTabId: string): unknown;
  forward(browserTabId: string): unknown;
  reload(browserTabId: string, hard?: boolean): unknown;
  stop(browserTabId: string): unknown;
  cdpFor(browserTabId: string): CdpClientLike | undefined;
  /** Loads a tab that was put to sleep, which has no page to stream. */
  wake(browserTabId: string): Promise<void>;
  /** Makes a page draw while the desktop does not show it. Every new page needs it again. */
  draw(browserTabId: string): Promise<void>;
  phoneInput(browserTabId: string, event: BrowserInputEvent): Promise<void>;
  setViewport(browserTabId: string, viewport: BrowserViewport | null): Promise<unknown>;
  /** How much a device-sized page is shrunk to fit its pane on the desktop. */
  drawnScale(browserTabId: string): number;
};

export type BrowserViewerSink = (message: ServerControl) => void;
type BrowserFrame = Extract<ServerControl, { type: "gateway.browser.frame" }>;

/** Chromium puts a new page in place just after it says so. Woken before that, the page stays still. */
const NEW_PAGE_MS = 30;

type ViewerSubscription = {
  readonly id: number;
  readonly frames: FrameSender;
  readonly maxWidth: number;
  readonly maxHeight: number;
  readonly quality: number;
};

type ActiveScreencast = {
  readonly cdp: CdpClientLike;
  readonly viewers: Map<number, ViewerSubscription>;
  unsubscribeCdp: () => void;
  seq: number;
  width: number;
  height: number;
};

const DEFAULT_PROFILE_ID = "00000000-0000-4000-8000-000000000000";
const DEFAULT_WIDTH = 900;
const DEFAULT_HEIGHT = 1400;
const DEFAULT_QUALITY = 70;
const MIN_FRAME_INTERVAL_MS = 45;
/** A phone that answers for every frame slows the stream down by itself, so it may go faster. */
const PACED_FRAME_INTERVAL_MS = 30;
/** How long a page gets to move its focus after a tap. */
const FOCUS_SETTLE_MS = 60;
/** More than anyone types before a page answers. Past it the page is stuck, and the rest is dropped. */
const MAX_WAITING_INPUTS = 500;

/** One frame being shown and two on their way: smooth over a distant connection, without a queue building up. */
const MAX_FRAMES_ON_THE_WAY = 3;

/**
 * Sends frames as fast as one phone takes them. While it is behind only the newest frame is kept, and it goes out once
 * there is room, so the phone ends on what the page looks like even when nothing repaints after it.
 *
 * A phone reads its socket long before it has decrypted and drawn what came in, so an empty socket here does not mean
 * the phone has kept up. A paced phone says when it has read a frame, and only that makes room for the next.
 */
class FrameSender {
  #newest: BrowserFrame | undefined;
  #retry: ReturnType<typeof setTimeout> | undefined;
  #sentAt = Number.NEGATIVE_INFINITY;
  #onTheWay = 0;

  constructor(
    private readonly send: BrowserViewerSink,
    private readonly congested: () => boolean,
    private readonly paced: boolean,
  ) {}

  /** True once this phone was given any frame, so an older still picture must not replace it. */
  get started(): boolean {
    return this.#newest !== undefined || this.#sentAt !== Number.NEGATIVE_INFINITY;
  }

  push(frame: BrowserFrame): void {
    this.#newest = frame;
    if (!this.#retry) this.#flush();
  }

  received(): void {
    this.#onTheWay = Math.max(0, this.#onTheWay - 1);
    if (!this.#retry) this.#flush();
  }

  stop(): void {
    clearTimeout(this.#retry);
    this.#retry = undefined;
    this.#newest = undefined;
  }

  #flush(): void {
    this.#retry = undefined;
    if (!this.#newest) return;
    // The phone's next answer flushes again, so this needs no timer.
    if (this.paced && this.#onTheWay >= MAX_FRAMES_ON_THE_WAY) return;
    const interval = this.paced ? PACED_FRAME_INTERVAL_MS : MIN_FRAME_INTERVAL_MS;
    const wait = this.congested() ? MIN_FRAME_INTERVAL_MS : this.#sentAt + interval - Date.now();
    if (wait > 0) {
      this.#retry = setTimeout(() => this.#flush(), wait);
      return;
    }
    const frame = this.#newest;
    this.#newest = undefined;
    this.#sentAt = Date.now();
    this.#onTheWay += 1;
    this.send(frame);
  }
}

/**
 * Shares one CDP screencast per browser tab across any number of watching phones, so closing one
 * viewer never stops another viewer's frames, and captures an initial still frame for idle tabs.
 */
export class BrowserStreamHost {
  readonly #backend: () => BrowserHostBackend | undefined;
  readonly #casts = new Map<string, ActiveScreencast>();
  readonly #tabWatchers = new Map<number, { send: BrowserViewerSink; worktreeId?: string }>();
  /** The pages laid out for phones: the size each had before the first one, and the size each phone asked for. */
  readonly #fits = new Map<string, { before: BrowserViewport | null; sizes: Map<number, BrowserViewport> }>();
  #nextId = 1;
  #unsubscribeBackend: (() => void) | undefined;

  constructor(backend: () => BrowserHostBackend | undefined) {
    this.#backend = backend;
  }

  get available(): boolean {
    return this.#backend() !== undefined;
  }

  /** Creates a viewer handle scoped to one phone connection. Disposing it cleans up all streams. */
  createSession(send: BrowserViewerSink, congested: () => boolean = () => false): BrowserStreamSession {
    const viewerId = this.#nextId++;
    const subscribedTabs = new Set<string>();
    const inputs = new Map<string, InputQueue>();
    let paced = false;
    let disposed = false;

    const ensureBackendSub = () => {
      if (this.#unsubscribeBackend) return;
      const backend = this.#backend();
      if (!backend) return;
      this.#unsubscribeBackend = backend.subscribe(() => {
        this.#broadcastTabs();
      });
    };

    const sendTabs = (worktreeId?: string) => {
      const backend = this.#backend();
      if (!backend) {
        send({ type: "gateway.browser.tabs", tabs: [] });
        return;
      }
      send({ type: "gateway.browser.tabs", tabs: backend.list(worktreeId) });
    };

    const fail = (message: string, browserTabId?: BrowserTabId) => {
      send({ type: "gateway.browser.error", ...(browserTabId ? { browserTabId } : {}), message });
    };

    return {
      list: (worktreeId?: string) => {
        this.#tabWatchers.set(viewerId, { send, ...(worktreeId ? { worktreeId } : {}) });
        ensureBackendSub();
        sendTabs(worktreeId);
      },

      open: async (input) => {
        const backend = this.#backend();
        if (!backend) return fail("The desktop browser is not ready yet.");
        try {
          await backend.create({
            worktreeId: input.worktreeId,
            profileId: input.profileId ?? DEFAULT_PROFILE_ID,
            url: input.url ?? "about:blank",
          });
          this.#broadcastTabs();
        } catch (error) {
          fail(error instanceof Error ? error.message : String(error));
        }
      },

      closeTab: async (browserTabId) => {
        const backend = this.#backend();
        if (!backend) return;
        this.#detachViewer(browserTabId, viewerId);
        subscribedTabs.delete(browserTabId);
        try {
          await backend.close(browserTabId);
          this.#broadcastTabs();
        } catch (error) {
          fail(error instanceof Error ? error.message : String(error), browserTabId);
        }
      },

      navigate: async (browserTabId, url) => {
        const backend = this.#backend();
        if (!backend) return fail("The desktop browser is not ready yet.", browserTabId);
        try {
          await backend.navigate({ browserTabId, url });
          this.#broadcastTabs();
        } catch (error) {
          fail(error instanceof Error ? error.message : String(error), browserTabId);
        }
      },

      nav: async (browserTabId, action) => {
        const backend = this.#backend();
        if (!backend) return fail("The desktop browser is not ready yet.", browserTabId);
        try {
          switch (action) {
            case "back":
              await backend.back(browserTabId);
              break;
            case "forward":
              await backend.forward(browserTabId);
              break;
            case "reload":
              await backend.reload(browserTabId);
              break;
            case "stop":
              await backend.stop(browserTabId);
              break;
          }
          this.#broadcastTabs();
        } catch (error) {
          fail(error instanceof Error ? error.message : String(error), browserTabId);
        }
      },

      subscribe: async (browserTabId, opts) => {
        const backend = this.#backend();
        if (!backend) return fail("The desktop browser is not ready yet.", browserTabId);
        // Before anything is awaited: the phone's next message may already fit the page.
        subscribedTabs.add(browserTabId);
        paced = opts?.paced ?? false;
        try {
          await backend.wake(browserTabId);
        } catch {
          return fail("This tab was closed on the desktop.", browserTabId);
        }
        if (disposed || !subscribedTabs.has(browserTabId)) return;
        const cdp = backend.cdpFor(browserTabId);
        if (!cdp) return fail("This tab cannot be streamed yet.", browserTabId);
        await this.#attachViewer(browserTabId, cdp, {
          id: viewerId,
          frames: new FrameSender(send, congested, opts?.paced ?? false),
          maxWidth: opts?.maxWidth ?? DEFAULT_WIDTH,
          maxHeight: opts?.maxHeight ?? DEFAULT_HEIGHT,
          quality: opts?.quality ?? DEFAULT_QUALITY,
        });
      },

      received: (browserTabId) => {
        this.#casts.get(browserTabId)?.viewers.get(viewerId)?.frames.received();
      },

      unsubscribe: (browserTabId) => {
        subscribedTabs.delete(browserTabId);
        this.#detachViewer(browserTabId, viewerId);
        void this.#unfit(browserTabId, viewerId).catch(() => undefined);
      },

      fit: async (browserTabId, viewport) => {
        const backend = this.#backend();
        if (!backend || !subscribedTabs.has(browserTabId)) return;
        const tab = backend.list().find((candidate) => candidate.browserTabId === browserTabId);
        if (!tab) return;
        try {
          if (!viewport) return await this.#unfit(browserTabId, viewerId);
          const fit = this.#fits.get(browserTabId) ?? { before: tab.viewport ?? null, sizes: new Map() };
          this.#fits.set(browserTabId, fit);
          // Deleted first, so the newest size is the last one.
          fit.sizes.delete(viewerId);
          fit.sizes.set(viewerId, viewport);
          await backend.setViewport(browserTabId, viewport);
        } catch (error) {
          fail(error instanceof Error ? error.message : String(error), browserTabId);
        }
      },

      input: (browserTabId, event) => {
        let queue = inputs.get(browserTabId);
        if (!queue) {
          queue = new InputQueue(async (next) => {
            const backend = this.#backend();
            await backend?.phoneInput(browserTabId, next);
            if (next.kind !== "mouseUp" || !paced) return;
            await new Promise((resolve) => setTimeout(resolve, FOCUS_SETTLE_MS));
            const cdp = backend?.cdpFor(browserTabId);
            if (cdp) send({ type: "gateway.browser.focus", browserTabId, ...(await focusedField(cdp)) });
          });
          inputs.set(browserTabId, queue);
        }
        return queue.push(event);
      },

      dispose: () => {
        this.#tabWatchers.delete(viewerId);
        disposed = true;
        for (const tabId of subscribedTabs) this.#detachViewer(tabId, viewerId);
        subscribedTabs.clear();
        for (const tabId of [...this.#fits.keys()]) void this.#unfit(tabId, viewerId).catch(() => undefined);
        if (this.#tabWatchers.size === 0 && this.#unsubscribeBackend) {
          this.#unsubscribeBackend();
          this.#unsubscribeBackend = undefined;
        }
      },
    };
  }

  /** Ends one phone's layout of a page, which goes back to another phone's, or to the size it had before them. */
  async #unfit(browserTabId: string, viewerId: number): Promise<void> {
    const fit = this.#fits.get(browserTabId);
    if (!fit?.sizes.delete(viewerId)) return;
    const left = [...fit.sizes.values()].at(-1);
    if (!left) this.#fits.delete(browserTabId);
    await this.#backend()?.setViewport(browserTabId, left ?? fit.before);
  }

  #broadcastTabs(): void {
    const backend = this.#backend();
    if (!backend) return;
    for (const watcher of this.#tabWatchers.values()) {
      watcher.send({ type: "gateway.browser.tabs", tabs: backend.list(watcher.worktreeId) });
    }
  }

  async #attachViewer(browserTabId: BrowserTabId, cdp: CdpClientLike, viewer: ViewerSubscription): Promise<void> {
    let cast = this.#casts.get(browserTabId);
    if (!cast || cast.cdp !== cdp) {
      if (cast) this.#stopCast(browserTabId, cast);
      const viewers = new Map<number, ViewerSubscription>([[viewer.id, viewer]]);
      const created: ActiveScreencast = {
        cdp,
        viewers,
        unsubscribeCdp: () => undefined,
        seq: 0,
        width: viewer.maxWidth,
        height: viewer.maxHeight,
      };
      created.unsubscribeCdp = cdp.onMessage((method, params) => {
        if (method === "Page.frameNavigated" && !(params as { frame?: { parentId?: string } }).frame?.parentId) {
          setTimeout(() => {
            if (this.#casts.get(browserTabId) === created) this.#draw(browserTabId);
          }, NEW_PAGE_MS);
        }
        if (method !== "Page.screencastFrame") return;
        const payload = params as {
          data?: string;
          sessionId?: number;
          metadata?: { deviceWidth?: number; deviceHeight?: number };
        };
        if (typeof payload.sessionId === "number") {
          void cdp.send("Page.screencastFrameAck", { sessionId: payload.sessionId }).catch(() => undefined);
        }
        if (typeof payload.data !== "string" || payload.data.length === 0) return;
        const width = Math.max(1, Math.round(payload.metadata?.deviceWidth ?? created.width));
        const height = Math.max(1, Math.round(payload.metadata?.deviceHeight ?? created.height));
        created.width = width;
        created.height = height;
        const scale = this.#backend()?.drawnScale(browserTabId) ?? 1;
        const seq = ++created.seq;
        for (const sub of created.viewers.values()) {
          sub.frames.push({
            type: "gateway.browser.frame",
            browserTabId,
            data: payload.data,
            mimeType: "image/jpeg",
            width,
            height,
            ...(scale < 1 ? { filled: scale } : {}),
            seq,
          });
        }
      });
      cast = created;
      this.#casts.set(browserTabId, cast);
      await cdp.send("Page.enable").catch(() => undefined);
      await cdp
        .send("Page.startScreencast", {
          format: "jpeg",
          quality: viewer.quality,
          maxWidth: viewer.maxWidth,
          maxHeight: viewer.maxHeight,
          everyNthFrame: 1,
        })
        .catch(() => undefined);
      this.#draw(browserTabId);
    } else {
      cast.viewers.get(viewer.id)?.frames.stop();
      cast.viewers.set(viewer.id, viewer);
    }

    // Idle pages do not emit a screencast frame until something repaints, so send one still frame immediately.
    void captureInitialFrame(cdp, viewer.quality)
      .then((still) => {
        const current = this.#casts.get(browserTabId);
        if (!still || current?.viewers.get(viewer.id) !== viewer || viewer.frames.started) return;
        const seq = ++current.seq;
        viewer.frames.push({
          type: "gateway.browser.frame",
          browserTabId,
          data: still.data,
          mimeType: "image/jpeg",
          width: still.width,
          height: still.height,
          seq,
        });
      })
      .catch(() => undefined);
  }

  /** A page the desktop does not show stays still for the phone until it is made to draw. */
  #draw(browserTabId: string): void {
    void this.#backend()
      ?.draw(browserTabId)
      .catch(() => undefined);
  }

  #detachViewer(browserTabId: string, viewerId: number): void {
    const cast = this.#casts.get(browserTabId);
    if (!cast) return;
    cast.viewers.get(viewerId)?.frames.stop();
    cast.viewers.delete(viewerId);
    if (cast.viewers.size === 0) this.#stopCast(browserTabId, cast);
  }

  #stopCast(browserTabId: string, cast: ActiveScreencast): void {
    this.#casts.delete(browserTabId);
    for (const viewer of cast.viewers.values()) viewer.frames.stop();
    cast.unsubscribeCdp();
    void cast.cdp.send("Page.stopScreencast").catch(() => undefined);
  }
}

export type BrowserStreamSession = {
  list(worktreeId?: string): void;
  open(input: { worktreeId: string; url?: string; profileId?: string }): Promise<void>;
  closeTab(browserTabId: BrowserTabId): Promise<void>;
  navigate(browserTabId: BrowserTabId, url: string): Promise<void>;
  nav(browserTabId: BrowserTabId, action: "back" | "forward" | "reload" | "stop"): Promise<void>;
  subscribe(
    browserTabId: BrowserTabId,
    opts?: { maxWidth?: number; maxHeight?: number; quality?: number; paced?: boolean },
  ): Promise<void>;
  /** A paced phone read one frame. */
  received(browserTabId: BrowserTabId): void;
  unsubscribe(browserTabId: BrowserTabId): void;
  /** Lays the page out for the phone, until it stops watching. */
  fit(browserTabId: BrowserTabId, viewport: BrowserViewport | null): Promise<void>;
  input(browserTabId: BrowserTabId, event: BrowserInputEvent): Promise<void>;
  dispose(): void;
};

async function captureInitialFrame(
  cdp: CdpClientLike,
  quality: number,
): Promise<{ data: string; width: number; height: number } | undefined> {
  // The layout metrics give an emulated device's size in the wrong unit, so the page itself is asked. It is asked
  // first, because taking the picture resizes the page for a moment.
  const metrics = await cdp
    .send("Runtime.evaluate", { expression: "({ width: innerWidth, height: innerHeight })", returnByValue: true })
    .catch(() => undefined);
  const shot = await cdp.send("Page.captureScreenshot", { format: "jpeg", quality }).catch(() => undefined);
  const data = (shot as { data?: string } | undefined)?.data;
  if (typeof data !== "string" || data.length === 0) return undefined;
  const size = (metrics as { result?: { value?: { width?: number; height?: number } } } | undefined)?.result?.value;
  const width = Math.max(1, Math.round(size?.width || DEFAULT_WIDTH));
  const height = Math.max(1, Math.round(size?.height || DEFAULT_HEIGHT));
  return { data, width, height };
}

/** Whether the page has a field focused that takes text, looking through frames and shadow roots it can reach. */
const FOCUSED_FIELD = `(() => {
  let element = document.activeElement;
  for (let depth = 0; element && depth < 10; depth += 1) {
    let inner = element.shadowRoot?.activeElement;
    try { inner ??= element.contentDocument?.activeElement; } catch {}
    if (!inner) break;
    element = inner;
  }
  if (!element) return { editable: false, secret: false };
  const other = ["button", "checkbox", "color", "file", "image", "radio", "range", "reset", "submit"];
  const field = element.tagName === "TEXTAREA" || (element.tagName === "INPUT" && !other.includes(element.type));
  const editable = element.isContentEditable || (field && !element.disabled && !element.readOnly);
  return { editable, secret: editable && element.type === "password" };
})()`;

async function focusedField(cdp: CdpClientLike): Promise<{ editable: boolean; secret: boolean }> {
  const response = await cdp.send("Runtime.evaluate", { expression: FOCUSED_FIELD, returnByValue: true });
  const value = (response as { result?: { value?: { editable?: boolean; secret?: boolean } } } | undefined)?.result
    ?.value;
  return { editable: value?.editable === true, secret: value?.secret === true };
}

/**
 * Hands one phone's input to the page in order. A page answers slower than a finger moves, so scrolls that wait are
 * added together instead of playing out one by one after the finger has lifted.
 */
class InputQueue {
  readonly #waiting: BrowserInputEvent[] = [];
  #running: Promise<void> | undefined;

  constructor(private readonly handle: (event: BrowserInputEvent) => Promise<void>) {}

  push(event: BrowserInputEvent): Promise<void> {
    const last = this.#waiting.at(-1);
    if (event.kind === "wheel" && last?.kind === "wheel") {
      const deltaX = last.deltaX + event.deltaX;
      const deltaY = last.deltaY + event.deltaY;
      this.#waiting[this.#waiting.length - 1] = { ...event, deltaX, deltaY };
    } else if (this.#waiting.length < MAX_WAITING_INPUTS) this.#waiting.push(event);
    this.#running ??= this.#run().finally(() => {
      this.#running = undefined;
    });
    return this.#running;
  }

  async #run(): Promise<void> {
    for (let event = this.#waiting.shift(); event; event = this.#waiting.shift())
      await this.handle(event).catch(() => undefined);
  }
}
