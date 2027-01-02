import { describe, expect, it } from "vitest";

import { warningShape } from "./warningShape.js";

/** The start and end of every arc in a path, in order. */
function arcs(path: string) {
  return [...path.matchAll(/[ML](\S+) (\S+?)A\S+ \S+ 0 0 [01] (\S+) ([\d.-]+)/gu)].map(
    ([, startX, startY, endX, endY]) => ({
      start: { x: Number(startX), y: Number(startY) },
      end: { x: Number(endX), y: Number(endY) },
    }),
  );
}

describe("warningShape", () => {
  it("leaves an even 4px gap along the top, the curve and the slant", () => {
    const { body, mark } = warningShape(420, 140);
    const markCurve = arcs(mark)[1];
    const bodyCurve = arcs(body)[4];
    if (!markCurve || !bodyCurve) throw new Error("missing corner");
    // The two curves share a center, so both ends of one sit straight across from the other. The body runs the
    // opposite way round this corner.
    const gap = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);
    expect(gap(markCurve.start, bodyCurve.end)).toBeCloseTo(4, 1);
    expect(gap(markCurve.end, bodyCurve.start)).toBeCloseTo(4, 1);
  });

  it("keeps the icon's piece the same size and at the bottom as the dialog grows", () => {
    const small = arcs(warningShape(420, 140).mark);
    const tall = arcs(warningShape(380, 240).mark);
    expect(tall).toEqual(
      small.map(({ start, end }) => ({
        start: { x: start.x, y: expect.closeTo(start.y + 100, 1) },
        end: { x: end.x, y: expect.closeTo(end.y + 100, 1) },
      })),
    );
  });

  it("draws only finite numbers", () => {
    const { body, mark } = warningShape(260, 120);
    expect(body + mark).not.toMatch(/NaN|Infinity/u);
  });
});
