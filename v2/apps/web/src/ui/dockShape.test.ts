import { describe, expect, it } from "vitest";

import { dockShape } from "./dockShape.js";
import { MAX_DOCK_TABS } from "./StepDock.js";

describe("dockShape", () => {
  it("raises the picked step out of the body and gives every other step its own piece", () => {
    for (const selected of [0, 1, 2, 3]) {
      const { body, pieces } = dockShape(400, 180, selected, 4);
      expect(body + pieces.join("")).not.toMatch(/NaN|Infinity/u);
      expect(pieces.map((piece) => piece === "")).toEqual([0, 1, 2, 3].map((index) => index === selected));
      const top = [...body.matchAll(/([\d.-]+) 0A/gu)].map(([, x]) => Number(x));
      expect(Math.min(...top)).toBeGreaterThanOrEqual(selected * 100);
      expect(Math.max(...top)).toBeLessThanOrEqual((selected + 1) * 100);
    }
  });

  it("widens the picked step, and cuts a piece for the card's buttons from the end of the row", () => {
    const wide = dockShape(400, 180, 1, 6, { grow: 3 });
    const top = [...wide.body.matchAll(/([\d.-]+) 0A/gu)].map(([, x]) => Number(x));
    expect(Math.max(...top)).toBeGreaterThan(150);
    expect(Math.max(...top)).toBeLessThanOrEqual(200);

    const alone = dockShape(400, 180, 0, 1, { tail: 40 });
    expect(alone.pieces).toHaveLength(2);
    expect(alone.pieces[0]).toBe("");
    const xs = [...(alone.pieces[1] ?? "").matchAll(/[ML]([\d.-]+) /gu)].map(([, x]) => Number(x));
    expect(Math.min(...xs)).toBeGreaterThan(350);
    expect(Math.max(...xs)).toBeLessThanOrEqual(400);
  });

  it("is a plain card with one step, and keeps every tab drawable in the narrowest tile", () => {
    const { body, pieces } = dockShape(300, 120, 0, 1);
    expect(pieces).toEqual([""]);
    expect(body.match(/A/gu)).toHaveLength(4);
    for (let selected = 0; selected < MAX_DOCK_TABS; selected += 1) {
      const narrow = dockShape(288, 120, selected, MAX_DOCK_TABS, { grow: 3 });
      const tops = [narrow.body, ...narrow.pieces].filter(Boolean).map((path) => {
        // The two ends of the flat top edge: where the first top corner's arc ends and the second's begins.
        const [, left = Number.NaN, right = Number.NaN] =
          /A[\d.]+ [\d.]+ 0 0 1 ([\d.-]+) 0L([\d.-]+) 0A/u.exec(path)?.map(Number) ?? [];
        return right - left;
      });
      expect(Math.min(...tops)).toBeGreaterThan(0);
    }
  });
});
