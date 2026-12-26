import type { Palette } from "./palettes.js";

/** The theme as the variables pages are written against, the same names the desktop gives them. */
export function frameTheme(palette: Palette): string {
  const values: Record<string, string> = {
    "--background": palette.surface,
    "--foreground": palette.text,
    "--muted": palette.raised,
    "--muted-foreground": palette.muted,
    "--card": palette.surface,
    "--card-foreground": palette.text,
    "--border": palette.borderStrong,
    "--primary": palette.primary,
    "--primary-foreground": palette.primaryInk,
    "--accent": palette.accent,
    "--accent-foreground": palette.accentInk,
    "--green": palette.tones.green.ink,
    "--red": palette.tones.red.ink,
    "--amber": palette.tones.amber.ink,
    "--blue": palette.tones.blue.ink,
    "--font-sans": "system-ui, sans-serif",
    "--font-mono": "ui-monospace, Menlo, monospace",
    "--radius": "10px",
  };
  const declarations = Object.entries(values).map(([name, value]) => `${name}: ${value};`);
  return `:root { color-scheme: ${palette.scheme}; ${declarations.join(" ")} }`;
}

function attribute(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * The document the web view loads: one frame around the page. The frame has an opaque origin, as on the desktop, and
 * the script here hands on nothing but its height.
 */
export function framePage(document: string, scripts: boolean): string {
  return [
    '<!doctype html><html><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    "<style>html,body{height:100%;margin:0;background:transparent}iframe{display:block;width:100%;height:100%;border:0}</style>",
    `</head><body><iframe sandbox="${scripts ? "allow-scripts" : ""}" referrerpolicy="no-referrer" srcdoc="${attribute(document)}"></iframe>`,
    `<script>addEventListener("message",(event)=>{const frame=document.querySelector("iframe");const data=event.data;`,
    `if(event.source===frame.contentWindow&&data&&data.zli==="height"&&Number.isFinite(data.height))`,
    `ReactNativeWebView.postMessage(String(Math.ceil(data.height)))})</script></body></html>`,
  ].join("");
}

/** A page's height from a message. A page could send anything, so only a sensible number counts. */
export function readHeight(message: string): number | undefined {
  if (!/^\d{1,6}$/u.test(message)) return undefined;
  return Math.max(40, Number(message));
}
