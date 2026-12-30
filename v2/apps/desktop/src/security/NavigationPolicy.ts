import { VISUAL_FRAME_URL } from "@zli-v2/contracts";

const SAFE_BROWSER_PERMISSIONS = new Set(["clipboard-sanitized-write"]);

/**
 * The Content Security Policy for every page the app window loads. The window can reach the preload API, so a script
 * that got into a page through agent output or a pull request would act with the app's full power. Only the app's
 * own scripts run. Images may come from the web (site icons, pictures in Markdown the reader allowed). Inline styles
 * stay, since components set them.
 */
export const RENDERER_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https: http:",
  // Videos in the worktree; see videoResponse.
  "media-src 'self' data: blob: zli-v2://media",
  "font-src 'self' data:",
  "connect-src 'self' data: blob:",
  "worker-src 'self' blob:",
  // The empty page show_html frames load; see VISUAL_FRAME_POLICY.
  "frame-src 'self' zli-v2://frame",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  // The window frames its own page to show another machine beside this computer's chats.
  "frame-ancestors 'self'",
].join("; ");

/** The response with the app's policy added, so it holds before any markup in the page is parsed. */
export function withRendererPolicy(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("Content-Security-Policy", RENDERER_CONTENT_SECURITY_POLICY);
  headers.set("X-Content-Type-Options", "nosniff");
  // Lets the freeze log read what a stuck page is running.
  headers.set("Document-Policy", "include-js-call-stacks-in-crash-reports");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * The policy of the page show_html frames load. Frames are sandboxed without allow-same-origin, so a page runs in
 * an opaque origin with no preload API and no way into the app. Its inline scripts run; it may load fonts and files
 * from a few CDNs, and nothing can be sent anywhere.
 */
export const VISUAL_FRAME_POLICY = [
  "default-src 'none'",
  "script-src 'unsafe-inline' https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com",
  "style-src 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com",
  "font-src data: https://fonts.gstatic.com https://cdn.jsdelivr.net https://unpkg.com https://cdnjs.cloudflare.com",
  "img-src data: blob:",
  "media-src data: blob:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

/**
 * Takes one document from the chat, which is the frame's parent, writes it, and is gone: writing the page
 * clears this listener, so nothing can write the frame again.
 */
const VISUAL_FRAME_PAGE = `<!doctype html><html><head><meta charset="utf-8"><script>
addEventListener("message", (event) => {
  const data = event.data;
  if (event.source !== parent || !data || data.zli !== "render" || typeof data.html !== "string") return;
  document.open();
  document.write(data.html);
  document.close();
});
parent.postMessage({ zli: "ready" }, "*");
</script></head><body></body></html>`;

/** The page at VISUAL_FRAME_URL, or undefined for any other address. */
export function visualFrameResponse(candidate: string): Response | undefined {
  if (candidate !== VISUAL_FRAME_URL) return undefined;
  return new Response(VISUAL_FRAME_PAGE, {
    status: 200,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "Content-Security-Policy": VISUAL_FRAME_POLICY,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export function isAllowedMainNavigation(candidate: string, appOrigin: string): boolean {
  const url = parse(candidate);
  const origin = parse(appOrigin);
  return url !== undefined && origin !== undefined && url.origin === origin.origin && url.protocol === origin.protocol;
}

/** Frames inside the app window: inline documents, the page show_html frames start from, and the app's own page, which the window frames to show another machine beside this computer's chats. */
export function isAllowedSubframeNavigation(candidate: string, appOrigin: string): boolean {
  if (candidate === "about:srcdoc" || candidate === "about:blank" || candidate === VISUAL_FRAME_URL) return true;
  const url = parse(candidate);
  const origin = parse(appOrigin);
  // Only the app's own entry page, with query parameters such as ?machine=<id>. Custom scheme origins read as
  // "null", so the host is compared itself.
  return (
    url !== undefined &&
    origin !== undefined &&
    url.protocol === origin.protocol &&
    url.host === origin.host &&
    url.pathname === "/index.html"
  );
}

export function isAllowedBrowserNavigation(candidate: string): boolean {
  const url = parse(candidate);
  return (
    url?.protocol === "http:" ||
    url?.protocol === "https:" ||
    (url?.protocol === "about:" && url.href === "about:blank")
  );
}

export function shouldOpenExternal(candidate: string): boolean {
  return isAllowedBrowserNavigation(candidate);
}

export function isPermissionAllowed(permission: string): boolean {
  return SAFE_BROWSER_PERMISSIONS.has(permission);
}

/** What the app window's session allows. Only the app's own pages may fill the screen, for videos in chats and Files. */
export function isAppPermissionAllowed(permission: string, requestingUrl: string | undefined, appUrl: string): boolean {
  if (isPermissionAllowed(permission)) return true;
  if (permission !== "fullscreen" || !requestingUrl) return false;
  const url = parse(requestingUrl);
  const app = parse(appUrl);
  // Custom scheme origins read as "null", so the host is compared itself.
  return url !== undefined && app !== undefined && url.protocol === app.protocol && url.host === app.host;
}

function parse(candidate: string): URL | undefined {
  try {
    const url = new URL(candidate);
    if (url.username || url.password) return undefined;
    return url;
  } catch {
    return undefined;
  }
}
