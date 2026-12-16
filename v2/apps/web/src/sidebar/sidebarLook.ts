import { contrastRatio, mixHex, type Theme } from "@zli-v2/ui/themes";
import type { CSSProperties } from "react";

import type { SidebarLook, WindowLayout } from "../settings/appSettings.js";

/**
 * The classes the sidebar takes: a box of its own in the Classic layout (Columns keeps it flush with the
 * window edge), compact rows, and the chat's background.
 */
export function sidebarLookClass(look: SidebarLook, layout: WindowLayout): string {
  return `${layout === "classic" ? " is-floating" : ""}${look.density === "compact" ? " is-dense" : ""}${
    look.background === "surface" ? " has-backdrop" : ""
  }`;
}

/** Small text must reach this contrast on the tint. */
const READABLE = 4.5;

/** `color` moved toward black or white, only as far as it takes to read on every ground. */
function readableOn(color: string, grounds: readonly string[]): string {
  const least = (text: string) => Math.min(...grounds.map((ground) => contrastRatio(text, ground)));
  if (least(color) >= READABLE) return color;
  const end = least("#000000") >= least("#ffffff") ? "#000000" : "#ffffff";
  for (let share = 0.05; share < 1; share += 0.05) {
    const next = mixHex(color, end, share);
    if (least(next) >= READABLE) return next;
  }
  return end;
}

/** The theme's text and state colors where the tint makes them hard to read, changed until they read again. */
function tintedText(look: SidebarLook, theme: Theme): Record<string, string> {
  const { base } = theme;
  const ink = base.scheme === "dark" ? "#ffffff" : "#000000";
  const ground = mixHex(base.sidebar, look.color ?? base.accent, look.strength / 100);
  // The sidebar itself, a row under the pointer, and the cards on it.
  const plain = [ground, mixHex(ground, ink, 0.06), base.surface];
  // The open chat leans toward the text color, as in sidebar.css, or away from it on a tint too close to the text.
  const text = readableOn(base.text, plain);
  const toward = mixHex(ground, text, 0.13);
  const away = contrastRatio(text, toward) < READABLE;
  const open = away ? mixHex(ground, contrastRatio(text, "#000000") > READABLE ? "#000000" : "#ffffff", 0.2) : toward;
  const grounds = [...plain, open];
  const colors: Record<string, string> = {
    "--zli-text": base.text,
    "--zli-muted": base.muted,
    "--zli-dim": base.dim,
    "--zli-working": base.accent,
    "--zli-blue": base.blue,
    "--zli-green": base.green,
    "--zli-amber": base.amber,
    "--zli-red": base.red,
  };
  const changed: Record<string, string> = away ? { "--zli-row-open": open } : {};
  for (const [name, color] of Object.entries(colors)) {
    // A state's label sits on a soft fill of its own color.
    const soft = ["--zli-text", "--zli-muted", "--zli-dim"].includes(name)
      ? []
      : grounds.map((under) => mixHex(under, color, 0.16));
    const next = readableOn(color, [...grounds, ...soft]);
    if (next !== color) changed[name] = next;
  }
  return changed;
}

/**
 * The sidebar's color, set on the sidebar itself so every ring and mask that reads `--zli-sidebar` follows it.
 * The theme's color sets nothing. With the theme given, a tint also keeps the text on it readable.
 */
export function sidebarLookStyle(look: SidebarLook, theme?: Theme): CSSProperties | undefined {
  if (look.background === "surface") return { "--zli-sidebar": "var(--zli-surface)" } as CSSProperties;
  if (look.background === "tint") {
    const color = look.color ?? "var(--zli-accent)";
    // The theme's sidebar is read from the root, since this element redefines the same name.
    return {
      "--zli-sidebar": `color-mix(in srgb, ${color} ${look.strength}%, var(--zli-sidebar-base))`,
      ...(theme ? tintedText(look, theme) : {}),
    } as CSSProperties;
  }
  return undefined;
}
