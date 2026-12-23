import { describe, expect, it } from "vitest";

import { parseAppSettings } from "../settings/appSettings.js";
import {
  asciiIndex,
  BACKDROP_NAMES,
  BACKDROP_STYLES,
  clampIntensity,
  clearAlpha,
  DEFAULT_BACKDROP_INTENSITY,
  DIAL_FIRST_TICK,
  dialTickAngle,
  ditherField,
  IMAGE_EFFECT_NAMES,
  IMAGE_EFFECTS,
  isAnimatedStyle,
  isBackdropStyle,
  lightRange,
  migrateBackdropStyle,
  RIPPLE_RADIUS,
  rippleLift,
  waveCrest,
} from "./backdrop.js";

describe("chat background", () => {
  it("offers the four drawn looks, then a picture and none, each with a name", () => {
    expect(BACKDROP_STYLES).toEqual(["contour", "dither", "dial", "wave", "image", "off"]);
    for (const style of BACKDROP_STYLES) expect(BACKDROP_NAMES[style]).toBeTruthy();
    expect(BACKDROP_STYLES.filter(isAnimatedStyle)).toEqual(["contour", "dither", "dial", "wave"]);
  });

  it("offers a picture in ASCII, and keeps that choice across a reload", () => {
    expect(IMAGE_EFFECTS).toEqual(["photo", "blur", "dither", "halftone", "ascii"]);
    for (const effect of IMAGE_EFFECTS) expect(IMAGE_EFFECT_NAMES[effect]).toBeTruthy();
    const saved = JSON.stringify({ chatBackdrop: { style: "image", imageEffect: "ascii", animate: false } });
    expect(parseAppSettings(saved).chatBackdrop).toMatchObject({ imageEffect: "ascii", animate: false });
  });

  it("picks a heavier character for more ink, and stays inside the ramp", () => {
    expect(asciiIndex(0)).toBe(0);
    expect(asciiIndex(-0.4)).toBe(0);
    expect(asciiIndex(1.7)).toBe(asciiIndex(1));
    for (let level = 0.1; level <= 1; level += 0.1) {
      expect(asciiIndex(level)).toBeGreaterThanOrEqual(asciiIndex(level - 0.1));
    }
  });

  it("stretches a dim picture over the whole ramp, but not the noise of a flat one", () => {
    const dim = lightRange(Float32Array.from({ length: 1000 }, (_, i) => 0.1 + (i / 999) * 0.3));
    expect(dim.low).toBeCloseTo(0.109, 2);
    expect(dim.range).toBeCloseTo(0.282, 2);
    expect(lightRange(new Float32Array(50).fill(0.5))).toEqual({ low: 0.5, range: 0.2 });
    expect(lightRange(new Float32Array(1)).range).toBeGreaterThan(0);
  });

  it("ripples near the pointer only, fading out before the edge of what is repainted", () => {
    expect(rippleLift(0, 0)).not.toBeCloseTo(rippleLift(0, 0.3));
    for (const time of [0, 0.4, 1.1, 60]) {
      expect(rippleLift(RIPPLE_RADIUS, time)).toBe(0);
      expect(rippleLift(RIPPLE_RADIUS * 3, time)).toBe(0);
      // Less than half a step of the ramp here, so no character is left changed when the ripple moves on.
      expect(Math.abs(rippleLift(RIPPLE_RADIUS - 6, time))).toBeLessThan(0.05);
    }
  });

  it("maps the looks that were replaced to the closest new one", () => {
    expect(migrateBackdropStyle("glow")).toBe("contour");
    expect(migrateBackdropStyle("aurora")).toBe("contour");
    expect(migrateBackdropStyle("mesh")).toBe("contour");
    expect(migrateBackdropStyle("dots")).toBe("wave");
    expect(migrateBackdropStyle("halftone")).toBe("wave");
    expect(migrateBackdropStyle("dither")).toBe("dither");
    expect(migrateBackdropStyle("silk")).toBe("contour");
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

  it("glows from the bottom and the top-right corner, never over the column's top", () => {
    expect(ditherField(0.5, 1)).toBeGreaterThan(0.9);
    expect(ditherField(1, 0.05)).toBeGreaterThan(0.3);
    expect(ditherField(0.5, 0.3)).toBe(0);
    // The corner glow stays right of where the column ends in a narrow chat.
    for (let ny = 0; ny <= 0.6; ny += 0.05) expect(ditherField(0.74, ny)).toBe(0);
    for (const phase of [0, 1, 2, 4, 6]) expect(ditherField(0.7, 0.2, phase)).toBe(0);
  });

  it("stays between 0 and 1 everywhere, at every point of its motion", () => {
    for (const phase of [0, 1.3, 3.1, 5]) {
      for (let x = 0; x <= 1; x += 0.05) {
        for (let y = 0; y <= 1; y += 0.05) {
          const value = ditherField(x, y, phase);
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
    expect(ditherField(0.4, 0.9, Math.PI * 2)).toBeCloseTo(ditherField(0.4, 0.9, 0));
    expect(waveCrest(0.3, Math.PI * 2)).toBeCloseTo(waveCrest(0.3, 0));
    expect(waveCrest(0.3, 1)).not.toBeCloseTo(waveCrest(0.3, 0));
    expect(waveCrest(0.5)).toBeGreaterThan(0.6);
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
      parseAppSettings(JSON.stringify({ chatBackdrop: { style: "contour", intensity: 35, animate: false } }))
        .chatBackdrop,
    ).toEqual({ style: "contour", intensity: 35, imageEffect: "photo", animate: false });
    expect(parseAppSettings(JSON.stringify({ chatBackdrop: { style: "neon", intensity: 900 } })).chatBackdrop).toEqual({
      style: "off",
      intensity: 100,
      imageEffect: "photo",
      animate: true,
    });
  });

  it("moves a saved look that was replaced to its new look", () => {
    expect(parseAppSettings(JSON.stringify({ chatBackdrop: { style: "halftone" } })).chatBackdrop.style).toBe("wave");
    expect(parseAppSettings(JSON.stringify({ chatBackdrop: { style: "aurora" } })).chatBackdrop.style).toBe("contour");
  });
});
