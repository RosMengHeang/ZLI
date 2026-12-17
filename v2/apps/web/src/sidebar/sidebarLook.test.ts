import { contrastRatio, mixHex, THEMES } from "@zli-v2/ui/themes";
import { describe, expect, it } from "vitest";

import { DEFAULT_SIDEBAR_LOOK, parseSidebarLook } from "../settings/appSettings.js";
import { sidebarLookClass, sidebarLookStyle } from "./sidebarLook.js";

describe("sidebar look", () => {
  it("reads back a saved look and falls back for anything unknown", () => {
    expect(parseSidebarLook(undefined)).toEqual(DEFAULT_SIDEBAR_LOOK);
    expect(parseSidebarLook({ background: "neon", layout: "side", density: "tiny", strength: "x" })).toEqual(
      DEFAULT_SIDEBAR_LOOK,
    );
    expect(parseSidebarLook({ background: "tint", color: "#AABBCC", strength: 90, density: "compact" })).toEqual({
      background: "tint",
      color: "#aabbcc",
      strength: 40,
      density: "compact",
    });
    expect(parseSidebarLook({ background: "tint", color: "red", strength: 1 })).toEqual({
      ...DEFAULT_SIDEBAR_LOOK,
      background: "tint",
      strength: 4,
    });
  });

  it("turns the look into classes and a sidebar color", () => {
    expect(sidebarLookClass(DEFAULT_SIDEBAR_LOOK, "classic")).toBe(" is-floating");
    expect(sidebarLookClass(DEFAULT_SIDEBAR_LOOK, "columns")).toBe("");
    expect(sidebarLookClass({ ...DEFAULT_SIDEBAR_LOOK, density: "compact" }, "classic")).toBe(" is-floating is-dense");
    expect(sidebarLookStyle(DEFAULT_SIDEBAR_LOOK)).toBeUndefined();
    expect(sidebarLookStyle({ ...DEFAULT_SIDEBAR_LOOK, background: "surface" })).toEqual({
      "--zli-sidebar": "var(--zli-surface)",
    });
    expect(sidebarLookStyle({ ...DEFAULT_SIDEBAR_LOOK, background: "tint", strength: 20 })).toEqual({
      "--zli-sidebar": "color-mix(in srgb, var(--zli-accent) 20%, var(--zli-sidebar-base))",
    });
    expect(sidebarLookStyle({ ...DEFAULT_SIDEBAR_LOOK, background: "tint", color: "#112233", strength: 8 })).toEqual({
      "--zli-sidebar": "color-mix(in srgb, #112233 8%, var(--zli-sidebar-base))",
    });
  });
});

describe("text on a tint", () => {
  const look = { ...DEFAULT_SIDEBAR_LOOK, background: "tint" as const };

  it("stays readable on every theme, whatever color and strength is picked", () => {
    for (const theme of Object.values(THEMES))
      for (const color of ["#000000", "#ffffff", "#4a6fdc", "#b7791f", "#ff0000", "#00ff00"])
        for (const strength of [4, 20, 40]) {
          const style = sidebarLookStyle({ ...look, color, strength }, theme) as Record<string, string>;
          const ground = mixHex(theme.base.sidebar, color, strength / 100);
          // The open chat's grey, as sidebar.css mixes it.
          const open = style["--zli-row-open"] ?? mixHex(ground, style["--zli-text"] ?? theme.base.text, 0.13);
          for (const name of ["--zli-text", "--zli-muted", "--zli-dim", "--zli-amber", "--zli-red", "--zli-working"])
            for (const under of [ground, open, theme.base.surface])
              expect(
                contrastRatio(style[name] ?? (theme.tokens[name] as string), under),
                `${theme.id} ${color} ${strength}% ${name}`,
              ).toBeGreaterThanOrEqual(4.5);
        }
  });

  it("leaves the theme's own colors alone without a tint", () => {
    expect(sidebarLookStyle(DEFAULT_SIDEBAR_LOOK, THEMES.daylight)).toBeUndefined();
  });
});
