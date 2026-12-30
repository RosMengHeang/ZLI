import { describe, expect, it } from "vitest";

import {
  isAllowedBrowserNavigation,
  isAllowedMainNavigation,
  isAllowedSubframeNavigation,
  isAppPermissionAllowed,
  isPermissionAllowed,
  RENDERER_CONTENT_SECURITY_POLICY,
  shouldOpenExternal,
  VISUAL_FRAME_POLICY,
  visualFrameResponse,
  withRendererPolicy,
} from "./NavigationPolicy.js";

describe("NavigationPolicy", () => {
  it("keeps the application shell on its own origin", () => {
    expect(isAllowedMainNavigation("zli-v2://app/index.html", "zli-v2://app")).toBe(true);
    expect(isAllowedMainNavigation("https://example.com", "zli-v2://app")).toBe(false);
    expect(isAllowedMainNavigation("file:///etc/passwd", "zli-v2://app")).toBe(false);
  });

  it("allows Chromium browser pages but never script, file, or custom schemes", () => {
    expect(isAllowedBrowserNavigation("https://example.com/login")).toBe(true);
    expect(isAllowedBrowserNavigation("http://127.0.0.1:3000")).toBe(true);
    expect(isAllowedBrowserNavigation("about:blank")).toBe(true);
    expect(isAllowedBrowserNavigation("javascript:alert(1)")).toBe(false);
    expect(isAllowedBrowserNavigation("file:///tmp/index.html")).toBe(false);
    expect(shouldOpenExternal("https://example.com")).toBe(true);
    expect(shouldOpenExternal("mailto:test@example.com")).toBe(false);
  });

  it("denies sensitive permissions while allowing sanitized clipboard writes", () => {
    expect(isPermissionAllowed("clipboard-sanitized-write")).toBe(true);
    expect(isPermissionAllowed("clipboard-read")).toBe(false);
    expect(isPermissionAllowed("clipboard-write")).toBe(false);
    expect(isPermissionAllowed("notifications")).toBe(false);
    expect(isPermissionAllowed("geolocation")).toBe(false);
    expect(isPermissionAllowed("camera")).toBe(false);
    expect(isPermissionAllowed("microphone")).toBe(false);
    expect(isPermissionAllowed("midi")).toBe(false);
  });

  it("lets only the app's own pages fill the screen", () => {
    const app = "zli-v2://app/index.html";
    expect(isAppPermissionAllowed("fullscreen", app, app)).toBe(true);
    expect(isAppPermissionAllowed("fullscreen", `${app}?machine=1`, app)).toBe(true);
    expect(isAppPermissionAllowed("fullscreen", "zli-v2://frame/", app)).toBe(false);
    expect(isAppPermissionAllowed("fullscreen", "https://example.com/", app)).toBe(false);
    expect(isAppPermissionAllowed("fullscreen", undefined, app)).toBe(false);
    expect(isAppPermissionAllowed("camera", app, app)).toBe(false);
    expect(isAppPermissionAllowed("clipboard-sanitized-write", app, app)).toBe(true);
    expect(isPermissionAllowed("fullscreen")).toBe(false);
  });
});

describe("renderer content security policy", () => {
  it("runs only the app's own scripts and blocks plugins, base changes, and form posts", () => {
    const directives = new Map(
      RENDERER_CONTENT_SECURITY_POLICY.split("; ").map((entry) => {
        const [name = "", ...values] = entry.split(" ");
        return [name, values] as const;
      }),
    );
    expect(directives.get("script-src")).toEqual(["'self'"]);
    expect(directives.get("object-src")).toEqual(["'none'"]);
    expect(directives.get("base-uri")).toEqual(["'none'"]);
    expect(directives.get("form-action")).toEqual(["'none'"]);
    expect(RENDERER_CONTENT_SECURITY_POLICY).not.toContain("unsafe-eval");
  });

  it("adds the policy to a response and keeps its body and status", async () => {
    const response = withRendererPolicy(
      new Response("<p>hi</p>", { status: 200, headers: { "content-type": "text/html" } }),
    );
    expect(response.headers.get("Content-Security-Policy")).toBe(RENDERER_CONTENT_SECURITY_POLICY);
    expect(response.headers.get("content-type")).toBe("text/html");
    expect(await response.text()).toBe("<p>hi</p>");
  });
});

describe("show_html frames", () => {
  it("serves the frame page with its own policy, which runs inline scripts but sends nothing", async () => {
    const response = visualFrameResponse("zli-v2://frame/visual.html");
    const policy = response?.headers.get("Content-Security-Policy") ?? "";
    expect(policy).toBe(VISUAL_FRAME_POLICY);
    expect(policy).toContain("script-src 'unsafe-inline'");
    expect(policy).toContain("connect-src 'none'");
    expect(await response?.text()).toContain('data.zli !== "render"');
    expect(visualFrameResponse("zli-v2://frame/other.html")).toBeUndefined();
    expect(visualFrameResponse("zli-v2://app/index.html")).toBeUndefined();
  });

  it("lets app frames open inline documents, the frame page, and the app's own entry page", () => {
    expect(isAllowedSubframeNavigation("about:srcdoc", "zli-v2://app")).toBe(true);
    expect(isAllowedSubframeNavigation("zli-v2://frame/visual.html", "zli-v2://app")).toBe(true);
    expect(isAllowedSubframeNavigation("https://example.com", "zli-v2://app")).toBe(false);
    expect(isAllowedSubframeNavigation("zli-v2://app/index.html?machine=ssh%3Adevbox", "zli-v2://app")).toBe(true);
    expect(isAllowedSubframeNavigation("zli-v2://app/index.html", "zli-v2://app")).toBe(true);
    expect(isAllowedSubframeNavigation("zli-v2://evil/index.html", "zli-v2://app")).toBe(false);
    expect(isAllowedSubframeNavigation("zli-v2://app/settings.html", "zli-v2://app")).toBe(false);
    expect(RENDERER_CONTENT_SECURITY_POLICY).toContain("frame-src 'self' zli-v2://frame");
    expect(RENDERER_CONTENT_SECURITY_POLICY).toContain("frame-ancestors 'self'");
  });
});
