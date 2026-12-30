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

export type PreviewKind = "html" | "svg";

/** For SVG previews: scripts, forms, and every network fetch stay off; inline styles and data: images still render. */
const PREVIEW_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";

/** A block taller than this opens folded, so one long file does not push the rest of the reply away. */
export const FOLD_LINES = 28;

export function previewKind(lang: string, text: string): PreviewKind | undefined {
  const language = lang.toLowerCase();
  const trimmed = text.trimStart();
  if (language === "svg" || (language === "xml" && /^<svg[\s>]/iu.test(trimmed))) return "svg";
  if (language === "html" || language === "htm") return "html";
  return undefined;
}

/** A whole page or a drawing opens as a preview; an HTML fragment shown as code opens as code. */
export function opensAsPreview(kind: PreviewKind, text: string): boolean {
  if (kind === "svg") return true;
  return /^\s*(<!doctype html|<html[\s>])/iu.test(text);
}

/** An SVG drawing centered on a white page. HTML blocks show in a VisualFrame instead. */
export function previewDocument(text: string): string {
  const head = `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PREVIEW_POLICY}">`;
  return `<!doctype html><html><head>${head}<style>html,body{height:100%;margin:0;background:#fff}body{display:grid;place-items:center}svg{max-width:100%;max-height:100%}</style></head><body>${text}</body></html>`;
}
