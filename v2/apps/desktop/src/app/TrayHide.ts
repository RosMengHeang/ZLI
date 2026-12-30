/** Long enough for the window to draw once more without the page. */
const REDRAW_MS = 50;

type HideableWindow = { hide(): void; isDestroyed(): boolean };

/**
 * Hides the window to the tray. Chromium keeps drawing a page at full speed when it was in the window's last
 * picture, so the page is taken off screen first and the window follows once it has drawn without it.
 */
export class TrayHide {
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly window: HideableWindow,
    private readonly showPages: (shown: boolean) => void,
  ) {}

  start(): void {
    this.showPages(false);
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      if (!this.window.isDestroyed()) this.window.hide();
    }, REDRAW_MS);
  }

  /** The window is wanted again, possibly before it was gone. */
  cancel(): void {
    clearTimeout(this.#timer);
    this.showPages(true);
  }
}
