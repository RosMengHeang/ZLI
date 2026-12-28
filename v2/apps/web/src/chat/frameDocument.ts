import { VISUAL_FRAME_URL } from "@zli-v2/contracts";
import { useExternalStore } from "../runtime/useExternalStore.js";

export { type FrameMode, frameDocument, framePolicy } from "@zli-v2/client-runtime";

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
