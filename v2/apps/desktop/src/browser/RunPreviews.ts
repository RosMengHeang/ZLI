import { createServer, type Server } from "node:net";

import { type RunPreview, RunPreviewsInput } from "@zli-v2/contracts";

import { isAllowedBrowserNavigation, isPermissionAllowed } from "../security/NavigationPolicy.js";
import { toWindowPixels } from "./BrowserManager.js";
import type { BrowserSessionModule } from "./BrowserSession.js";

export type PreviewViewLike = {
  webContents: {
    loadURL(url: string): Promise<void>;
    reload(): void;
    setZoomFactor(factor: number): void;
    setWindowOpenHandler(handler: () => { action: "deny" }): void;
    on(event: string, listener: (...args: unknown[]) => void): void;
    isDestroyed(): boolean;
    close(): void;
  };
  setBounds(bounds: { x: number; y: number; width: number; height: number }): void;
  setVisible(visible: boolean): void;
};

export type RunPreviewsHost = {
  createView(session: unknown): PreviewViewLike;
  addView(view: PreviewViewLike): void;
  removeView(view: PreviewViewLike): void;
  sessionModule: BrowserSessionModule;
  zoomFactor(): number;
};

type Open = { view: PreviewViewLike; preview: RunPreview; retries: number; retry?: NodeJS.Timeout | undefined };

/** A dev server can print its address a moment before it answers. */
const MAX_RETRIES = 10;
const RETRY_MS = 1_000;
/** Chromium reports this when a newer load replaces one. */
const ERR_ABORTED = -3;
/** Electron takes zoom factors from here up. */
const MIN_ZOOM = 0.25;

/**
 * The apps of several runs side by side over the Compare window. Each page has its own in-memory session, so runs
 * on the same address do not share a login, and no preload script, so it cannot reach the app.
 */
export class RunPreviews {
  readonly #open = new Map<string, Open>();

  constructor(private readonly host: RunPreviewsHost) {}

  set(input: unknown): void {
    const { previews } = RunPreviewsInput.parse(input);
    const wanted = new Set<string>(previews.map((preview) => preview.worktreeId));
    for (const worktreeId of [...this.#open.keys()]) if (!wanted.has(worktreeId)) this.#close(worktreeId);
    for (const preview of previews) this.#show(preview);
  }

  reload(worktreeId: string): void {
    const open = this.#open.get(worktreeId);
    if (!open) return;
    open.retries = 0;
    this.#load(open);
  }

  closeAll(): void {
    for (const worktreeId of [...this.#open.keys()]) this.#close(worktreeId);
  }

  #show(preview: RunPreview): void {
    const known = this.#open.get(preview.worktreeId);
    const open = known ?? this.#create(preview);
    const moved = known !== undefined && known.preview.url !== preview.url;
    open.preview = preview;
    this.#layout(open);
    open.view.setVisible(preview.visible);
    if (known && !moved) return;
    open.retries = 0;
    this.#load(open);
  }

  #create(preview: RunPreview): Open {
    const session = this.host.sessionModule.fromPartition(`zli-run-preview-${preview.worktreeId}`);
    session.setPermissionRequestHandler((_contents, permission, callback) => callback(isPermissionAllowed(permission)));
    session.setPermissionCheckHandler((_contents, permission) => isPermissionAllowed(permission));
    const view = this.host.createView(session);
    const open: Open = { view, preview, retries: 0 };
    const contents = view.webContents;
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-navigate", (event, url) => {
      if (typeof url === "string" && !isAllowedBrowserNavigation(url))
        (event as { preventDefault(): void }).preventDefault();
    });
    // Chromium keeps zoom by site, so it is set again once a page from another address is in.
    contents.on("did-navigate", () => this.#layout(open));
    contents.on("did-fail-load", (_event, code, _description, _url, isMainFrame) => {
      if (isMainFrame !== true || code === ERR_ABORTED || open.retries >= MAX_RETRIES) return;
      open.retries += 1;
      clearTimeout(open.retry);
      open.retry = setTimeout(() => this.#load(open), RETRY_MS);
    });
    this.#open.set(preview.worktreeId, open);
    this.host.addView(view);
    return open;
  }

  #load(open: Open): void {
    clearTimeout(open.retry);
    if (open.view.webContents.isDestroyed()) return;
    // did-fail-load handles a failure; the promise only repeats it.
    void open.view.webContents.loadURL(open.preview.url).catch(() => undefined);
  }

  #layout({ view, preview }: Open): void {
    if (view.webContents.isDestroyed()) return;
    const factor = this.host.zoomFactor();
    const bounds = toWindowPixels(preview.bounds, Number.isFinite(factor) && factor > 0 ? factor : 1);
    view.setBounds(bounds);
    view.webContents.setZoomFactor(Math.max(MIN_ZOOM, bounds.width / preview.pageWidth));
  }

  #close(worktreeId: string): void {
    const open = this.#open.get(worktreeId);
    if (!open) return;
    this.#open.delete(worktreeId);
    clearTimeout(open.retry);
    this.host.removeView(open.view);
    if (!open.view.webContents.isDestroyed()) open.view.webContents.close();
  }
}

/** Ports nothing listens on right now. All are held until the last is found, so none repeats. */
export async function freePorts(count: number): Promise<number[]> {
  const servers: Server[] = [];
  try {
    const ports: number[] = [];
    for (let index = 0; index < count; index += 1) {
      const server = createServer();
      servers.push(server);
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      const address = server.address();
      if (address && typeof address === "object") ports.push(address.port);
    }
    return ports;
  } finally {
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  }
}
