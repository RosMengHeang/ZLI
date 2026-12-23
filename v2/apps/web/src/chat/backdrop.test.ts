import { describe, expect, it } from "vitest";

import { parseAppSettings } from "../settings/appSettings.js";
import {
  BACKDROP_NAMES,
  BACKDROP_STYLES,
  clampIntensity,
  clearAlpha,
  DEFAULT_BACKDROP_INTENSITY,
  DIAL_FIRST_TICK,
  dialTickAngle,
  ditherHeight,
  ditherShade,
  isAnimatedStyle,
  isBackdropStyle,
  migrateBackdropStyle,
  orbitPlanet,
  ringDensity,
  seaMoon,
  waveRow,
} from "./backdrop.js";

describe("chat background", () => {
  it("offers the four drawn looks, then a picture and none, each with a name", () => {
    expect(BACKDROP_STYLES).toEqual(["sea", "dither", "dial", "orbit", "image", "off"]);
    for (const style of BACKDROP_STYLES) expect(BACKDROP_NAMES[style]).toBeTruthy();
    expect(BACKDROP_STYLES.filter(isAnimatedStyle)).toEqual(["sea", "dither", "dial", "orbit"]);
  });

  it("maps the looks that were replaced to the closest new one", () => {
    expect(migrateBackdropStyle("contour")).toBe("sea");
    expect(migrateBackdropStyle("glow")).toBe("sea");
    expect(migrateBackdropStyle("aurora")).toBe("sea");
    expect(migrateBackdropStyle("mesh")).toBe("sea");
    expect(migrateBackdropStyle("dots")).toBe("orbit");
    expect(migrateBackdropStyle("halftone")).toBe("orbit");
    expect(migrateBackdropStyle("wave")).toBe("orbit");
    expect(migrateBackdropStyle("dither")).toBe("dither");
    expect(migrateBackdropStyle("silk")).toBe("sea");
    expect(migrateBackdropStyle("toString")).toBe("off");
    expect(migrateBackdropStyle(7)).toBe("off");
  });

  it("keeps the reading column clear, even in a wide chat", () => {
    for (const [width, height] of [
      [640, 420],
      [1600, 1000],
      [2400, 900],
    ] as const) {
      expect(clearAlpha(width / 2, height * 0.42, width, height)).toBeCloseTo(0.08);
      expect(clearAlpha(0, 0, width, height)).toBeGreaterThan(0.85);
      expect(clearAlpha(width, height, width, height)).toBeGreaterThan(0.85);
    }
    // In a wide chat the clear area follows the column, so the sides show the look in full.
    expect(clearAlpha(150, 420, 2400, 900)).toBe(1);
  });

  it("covers the whole panel with Dither, with ridges in every part of it", () => {
    for (const [left, top] of [
      [0, 0],
      [0.8, 0],
      [0, 0.5],
      [0.8, 0.5],
    ] as const) {
      const shades: number[] = [];
      for (let x = 0; x < 0.8; x += 0.02) {
        for (let y = 0; y < 0.5; y += 0.02) shades.push(ditherShade(ditherHeight(left + x, top + y)));
      }
      expect(Math.min(...shades)).toBeGreaterThan(0.05);
      expect(Math.max(...shades)).toBeGreaterThan(0.6);
    }
  });

  it("stays between 0 and 1 everywhere, at every point of its motion", () => {
    for (const phase of [0, 1.3, 3.1, 5]) {
      for (let x = 0; x <= 1; x += 0.05) {
        for (let y = 0; y <= 1; y += 0.05) {
          const value = ditherShade(ditherHeight(x, y, phase));
          expect(value).toBeGreaterThanOrEqual(0);
          expect(value).toBeLessThanOrEqual(1);
        }
      }
    }
  });

  it("draws no Dial tick flat along the bottom edge", () => {
    const first = dialTickAngle(DIAL_FIRST_TICK);
    // The first tick's outer end sits clearly above the bottom edge.
    expect(Math.sin(first - Math.PI)).toBeGreaterThan(0.1);
    expect(dialTickAngle(120)).toBeCloseTo(Math.PI * 1.5);
  });

  it("rests every motion on the still frame", () => {
    expect(ditherHeight(0.4, 0.9, Math.PI * 2)).toBeCloseTo(ditherHeight(0.4, 0.9, 0));
  });

  it("keeps the Orbit planet beside the reading column, with rings that reach across it", () => {
    for (const [width, height] of [
      [1540, 1000],
      [2400, 1000],
    ] as const) {
      const planet = orbitPlanet(width, height);
      // The column is 720px wide and centered; the planet may only touch the edge where the look fades.
      expect(planet.x - planet.radius).toBeGreaterThan(width / 2 + 230);
      expect(planet.y - planet.radius).toBeGreaterThan(0);
      expect(planet.x - planet.radius * 4.5).toBeLessThan(width / 2 - 100);
    }
    expect(ringDensity(1)).toBe(0);
    expect(ringDensity(1.8)).toBeGreaterThan(0.05);
    expect(ringDensity(2.25)).toBe(0);
    expect(ringDensity(6)).toBe(0);
  });

  it("hangs the Sea moon beside the reading column and makes the waves taller toward the viewer", () => {
    for (const [width, height] of [
      [1412, 1000],
      [2400, 1000],
    ] as const) {
      const moon = seaMoon(width, height);
      expect(moon.x - moon.radius).toBeGreaterThan(width / 2 + 340);
      expect(moon.x + moon.radius).toBeLessThan(width);
    }
    const far = waveRow(0.05, 540) - waveRow(0, 540);
    const near = waveRow(1, 540) - waveRow(0.95, 540);
    expect(waveRow(0, 540)).toBe(0);
    expect(far).toBeGreaterThan(near * 2);
  });

  it("knows its styles and keeps strength in range", () => {
    expect(isBackdropStyle("dial")).toBe(true);
    expect(isBackdropStyle("aurora")).toBe(false);
    expect(clampIntensity(140)).toBe(100);
    expect(clampIntensity(-3)).toBe(0);
    expect(clampIntensity("loud")).toBe(DEFAULT_BACKDROP_INTENSITY);
  });

  it("is off by default, so chat sits on the plain card, and saved choices survive a reload", () => {
    expect(parseAppSettings(null).chatBackdrop).toEqual({
      style: "off",
      intensity: DEFAULT_BACKDROP_INTENSITY,
      imageEffect: "photo",
      animate: true,
    });
    expect(
      parseAppSettings(JSON.stringify({ chatBackdrop: { style: "sea", intensity: 35, animate: false } })).chatBackdrop,
    ).toEqual({ style: "sea", intensity: 35, imageEffect: "photo", animate: false });
    expect(parseAppSettings(JSON.stringify({ chatBackdrop: { style: "neon", intensity: 900 } })).chatBackdrop).toEqual({
      style: "off",
      intensity: 100,
      imageEffect: "photo",
      animate: true,
    });
  });

  it("moves a saved look that was replaced to its new look", () => {
    expect(parseAppSettings(JSON.stringify({ chatBackdrop: { style: "halftone" } })).chatBackdrop.style).toBe("orbit");
    expect(parseAppSettings(JSON.stringify({ chatBackdrop: { style: "aurora" } })).chatBackdrop.style).toBe("sea");
  });
});
