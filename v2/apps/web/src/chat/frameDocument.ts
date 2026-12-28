import { VISUAL_FRAME_URL } from "@zli-v2/contracts";
import { useExternalStore } from "../runtime/useExternalStore.js";

/**
 * Pages shown in sandboxed frames. A frame never gets allow-same-origin, so its page runs in an opaque
 * origin and cannot reach the app; it talks to the chat only through postMessage, and the chat takes
 * nothing from it but a height.
 *
 * "shown": a page an agent asked to show with show_html. Its scripts run; it may load fonts and files
 *   from a few CDNs, and nothing else goes over the network.
 * "reply": an ```html block in a reply. The agent did not ask for it to run, so only ZLI's own sizing
 *   script runs there, by nonce.
 */
export type FrameMode = "shown" | "reply";

const CDNS = "https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com";

export function framePolicy(mode: FrameMode, nonce: string): string {
  const scripts = mode === "shown" ? `'unsafe-inline' ${CDNS}` : `'nonce-${nonce}'`;
  const styles = mode === "shown" ? `'unsafe-inline' https://fonts.googleapis.com ${CDNS}` : "'unsafe-inline'";
  const fonts = mode === "shown" ? `data: https://fonts.gstatic.com ${CDNS}` : "data:";
  return [
    "default-src 'none'",
    `script-src ${scripts}`,
    `style-src ${styles}`,
    `font-src ${fonts}`,
    "img-src data: blob:",
    "media-src data: blob:",
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");
}

/** The names show_html's description promises, each from one of ZLI's theme tokens. */
const THEME_VARIABLES: ReadonlyArray<readonly [string, string]> = [
  ["--background", "--zli-surface"],
  ["--foreground", "--zli-text"],
  ["--muted", "--zli-raised"],
  ["--muted-foreground", "--zli-muted"],
  ["--card", "--zli-card"],
  ["--card-foreground", "--zli-text"],
  ["--border", "--zli-border-strong"],
  ["--primary", "--zli-primary"],
  ["--primary-foreground", "--zli-primary-ink"],
  ["--accent", "--zli-accent"],
  ["--accent-foreground", "--zli-accent-ink"],
  ["--green", "--zli-green"],
  ["--red", "--zli-red"],
  ["--amber", "--zli-amber"],
  ["--blue", "--zli-blue"],
  ["--font-sans", "--zli-font"],
  ["--font-mono", "--zli-mono"],
  ["--radius", "--zli-radius-md"],
];

/** The theme as a :root rule for a frame, read from what the app's root element shows now. */
export function readFrameTheme(root: HTMLElement = document.documentElement): string {
  const style = getComputedStyle(root);
  const scheme = style.getPropertyValue("--zli-scheme").trim() === "dark" ? "dark" : "light";
  const declarations = THEME_VARIABLES.flatMap(([name, token]) => {
    const value = style.getPropertyValue(token).trim();
    // A value cannot close the rule it sits in.
    return value && !/[{}<]/u.test(value) ? [`${name}: ${value};`] : [];
  });
  return `:root { color-scheme: ${scheme}; ${declarations.join(" ")} }`;
}

let theme: string | undefined;
const listeners = new Set<() => void>();
let observer: MutationObserver | undefined;

function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  if (!observer && typeof MutationObserver !== "undefined") {
    // Themes are applied as properties on the root element, so a change to its attributes is a theme change.
    observer = new MutationObserver(() => {
      const next = readFrameTheme();
      if (next === theme) return;
      theme = next;
      for (const each of listeners) each();
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["style", "class", "data-theme"] });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      observer?.disconnect();
      observer = undefined;
      theme = undefined;
    }
  };
}

function currentTheme(): string {
  theme ??= readFrameTheme();
  return theme;
}

/** The frame theme, updated whenever the app's theme changes. */
export function useFrameTheme(): string {
  return useExternalStore(subscribeTheme, currentTheme, currentTheme);
}

/**
 * Sends the page's height to the chat as it changes, and takes theme updates from the chat, so a theme
 * change does not reload the page and lose what the person clicked.
 */
const FRAME_SCRIPT = `(() => {
  let queued = false;
  const send = () => {
    queued = false;
    const body = document.body;
    const height = Math.ceil(Math.max(document.documentElement.getBoundingClientRect().height, body ? body.scrollHeight : 0));
    parent.postMessage({ zli: "height", height }, "*");
  };
  const queue = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(send);
  };
  new ResizeObserver(queue).observe(document.documentElement);
  addEventListener("DOMContentLoaded", () => document.body && new ResizeObserver(queue).observe(document.body));
  addEventListener("load", queue);
  addEventListener("message", (event) => {
    const data = event.data;
    if (event.source !== parent || !data || data.zli !== "theme" || typeof data.css !== "string") return;
    const style = document.getElementById("zli-theme");
    if (style) style.textContent = data.css;
  });
})();`;

/** Shown pages sit on the chat itself; reply blocks keep the white page they were most likely written for. */
const BASE_STYLE: Record<FrameMode, string> = {
  shown:
    "html { background: transparent; color: var(--foreground); font-family: var(--font-sans); font-size: 14px; line-height: 1.5; } body { margin: 0; }",
  reply: "html { background: #fff; color: #111; color-scheme: light; } body { margin: 8px; }",
};

/** The whole document a frame loads: policy first, so it holds before any of the page is parsed. */
export function frameDocument(html: string, mode: FrameMode, theme: string, nonce: string): string {
  return [
    '<!doctype html><html><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${framePolicy(mode, nonce)}">`,
    `<style id="zli-theme">${theme.replaceAll("<", "")}</style>`,
    `<style>${BASE_STYLE[mode]}</style>`,
    `<script nonce="${nonce}">${FRAME_SCRIPT}</script>`,
    "</head>",
    html,
  ].join("");
}

/**
 * In the desktop app, a frame written into the app's own page would inherit the app's policy, which keeps
 * inline scripts off. There, frames load an empty page the app serves with its own policy, and the chat
 * hands it the document once it says it is ready. Elsewhere the document goes in srcdoc.
 */
export function frameHostUrl(): string | undefined {
  return typeof location !== "undefined" && location.protocol === "zli-v2:" ? VISUAL_FRAME_URL : undefined;
}

export function newNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** What a frame may tell the chat. Anything else from it is ignored. */
export function frameMessage(data: unknown): { kind: "ready" } | { kind: "height"; height: number } | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const message = data as { zli?: unknown; height?: unknown };
  if (message.zli === "ready") return { kind: "ready" };
  if (message.zli === "height" && typeof message.height === "number" && Number.isFinite(message.height))
    return { kind: "height", height: message.height };
  return undefined;
}
