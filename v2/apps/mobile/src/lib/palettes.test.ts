import { describe, expect, it } from "vitest";

import { PALETTES, type Palette } from "./palettes.js";

function channel(value: number): number {
  const scaled = value / 255;
  return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const parts = hex.match(/^#(..)(..)(..)$/u);
  if (!parts) throw new Error(`Not an opaque hex color: ${hex}`);
  const [r, g, b] = parts.slice(1).map((part) => channel(Number.parseInt(part, 16)));
  return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
}

function contrast(foreground: string, background: string): number {
  const [high, low] = [luminance(foreground), luminance(background)].sort((left, right) => right - left);
  return ((high ?? 0) + 0.05) / ((low ?? 0) + 0.05);
}

describe.each(Object.entries(PALETTES) as [string, Palette][])("the %s palette", (_, palette) => {
  const grounds = [
    palette.canvas,
    palette.surface,
    palette.attention,
    palette.sheet,
    palette.thumb,
    palette.raised,
    palette.well,
  ];

  it("keeps every text step at WCAG AA on every ground", () => {
    for (const ground of grounds) {
      for (const text of [palette.text, palette.muted, palette.dim]) {
        expect(contrast(text, ground)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("keeps state colors readable as text on the page and on boxes", () => {
    for (const tone of Object.values(palette.tones)) {
      for (const ground of [palette.canvas, palette.surface, palette.attention]) {
        expect(contrast(tone.ink, ground)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("keeps button labels readable", () => {
    expect(contrast(palette.primaryInk, palette.primary)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(palette.accentInk, palette.accent)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(palette.dangerInk, palette.danger)).toBeGreaterThanOrEqual(4.5);
  });
});
