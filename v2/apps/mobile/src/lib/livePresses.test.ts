import { describe, expect, it } from "vitest";

import { LivePresses } from "./livePresses.js";
import type { LiveStatus } from "./liveStatus.js";

const status = (...targets: string[]) =>
  ({ actions: targets.map((target) => ({ target, label: "x", kind: "approve" })) }) as unknown as LiveStatus;
const first = "respond/t1/r1/approve/ls";
const second = "respond/t2/r2/approve/rm";

describe("LivePresses", () => {
  it("ignores the second tap of a double tap, which lands on the next request's button", () => {
    const presses = new LivePresses();
    presses.show(status(first), 0);
    // The first status was there before the app woke, so its press counts at once.
    expect(presses.begin(first, 1)).toBe(true);
    presses.show(status(second), 200);
    expect(presses.begin(second, 400)).toBe(false);
    // Drawing the same buttons again does not start the wait over.
    presses.show(status(second), 900);
    expect(presses.begin(second, 1_250)).toBe(true);
  });

  it("waits just as long when nothing was shown in between", () => {
    const presses = new LivePresses();
    presses.show(status(first), 0);
    presses.show(undefined, 100);
    presses.show(status(second), 200);
    expect(presses.begin(second, 400)).toBe(false);
  });

  it("takes one answer to a request at a time", () => {
    const presses = new LivePresses();
    presses.show(status(first, "respond/t1/r1/reject"), 0);
    expect(presses.begin(first, 5_000)).toBe(true);
    expect(presses.begin(first, 6_000)).toBe(false);
    expect(presses.begin("respond/t1/r1/reject", 6_000)).toBe(false);
    presses.end(first);
    expect(presses.begin(first, 7_000)).toBe(true);
  });
});
