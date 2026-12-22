import { BUDDY_LOOKS } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { type Cast, createMotion, type Motion } from "./buddyMotion.js";
import type { PixelMood } from "./pixelBuddies.js";

const FRAME = 1 / 60;
const large = (look: Cast["look"], mood: PixelMood): Cast => ({ look, mood, large: true, awake: true });
const small = (mood: PixelMood): Cast => ({ look: "blob", mood, large: false, awake: false });

function play(motion: Motion, seconds: number, each: () => void = () => undefined): void {
  for (let at = 0; at < seconds; at += FRAME) {
    motion.step(FRAME);
    each();
  }
}

describe("buddy motion", () => {
  it("carries on from where it is when the mood changes midway, for every body", () => {
    const moods: PixelMood[] = ["working", "waiting", "done", "thinking", "failed", "idle", "waiting", "stopped"];
    for (const look of BUDDY_LOOKS) {
      const motion = createMotion(large(look, "idle"), 7);
      const { pose } = motion;
      let before = [pose.y.p, pose.squash.p, pose.gazeX.p, pose.drained, pose.eyes[3]?.[0] ?? 0];
      for (const mood of moods) {
        motion.recast(large(look, mood));
        // Shorter than any of its gestures, so each change interrupts the one before.
        play(motion, 0.17, () => {
          const after = [pose.y.p, pose.squash.p, pose.gazeX.p, pose.drained, pose.eyes[3]?.[0] ?? 0];
          const jumps = after.map((value, index) => Math.abs(value - (before[index] ?? 0)));
          expect(jumps[0], `${look} ${mood} height`).toBeLessThan(1.6);
          expect(jumps[1], `${look} ${mood} squash`).toBeLessThan(0.12);
          expect(Math.max(jumps[2] ?? 0, jumps[3] ?? 0, jumps[4] ?? 0), `${look} ${mood} face`).toBeLessThan(0.5);
          before = after;
        });
      }
    }
  });

  it("never blinks in step with the buddy beside it", () => {
    const blinks = [1, 2].map((seed) => {
      const motion = createMotion(large("ghost", "idle"), seed);
      const at: number[] = [];
      let frame = 0;
      let shut = false;
      play(motion, 30, () => {
        frame += 1;
        if (motion.pose.lid < 0.5 && !shut) at.push(frame);
        shut = motion.pose.lid < 0.5;
      });
      return at;
    });
    expect(blinks[0]?.length).toBeGreaterThan(3);
    expect(blinks[0]?.filter((frame) => blinks[1]?.includes(frame))).toHaveLength(0);
  });

  it("asks for nothing more once a small buddy has come to rest", () => {
    for (const mood of ["idle", "done", "failed", "stopped"] as const) {
      const motion = createMotion(small("working"), 3);
      play(motion, 1);
      motion.recast(small(mood));
      motion.step(FRAME);
      expect(motion.rest(), mood).toBeLessThan(1);
      play(motion, 4);
      expect(motion.rest(), mood).toBe(Number.POSITIVE_INFINITY);
    }
  });

  it("never starts a hop once it has failed or stopped", () => {
    for (const mood of ["failed", "stopped"] as const) {
      const motion = createMotion(large("critter", "idle"), 5);
      motion.recast(large("critter", "waiting"));
      // Down in the crouch, with two hops still to come.
      play(motion, 0.1);
      expect(motion.pose.y.p, mood).toBe(0);
      motion.recast(large("critter", mood));
      let highest = 0;
      play(motion, 2, () => {
        highest = Math.min(highest, motion.pose.y.p);
      });
      expect(highest, mood).toBe(0);
    }
  });

  it("drops its confetti when it is no longer shown in full", () => {
    const motion = createMotion(large("blob", "working"), 5);
    motion.recast(large("blob", "done"));
    play(motion, 0.1);
    expect(motion.pose.sparks.length).toBeGreaterThan(0);
    motion.recast({ ...large("blob", "done"), large: false });
    play(motion, 4);
    expect(motion.rest()).toBe(Number.POSITIVE_INFINITY);
  });

  it("only leaves the ground again and again when it needs the person", () => {
    const hops = (mood: PixelMood) => {
      const motion = createMotion(large("critter", mood), 5);
      let count = 0;
      let up = false;
      play(motion, 12, () => {
        const now = motion.pose.y.p < -1;
        if (now && !up) count += 1;
        up = now;
      });
      return count;
    };
    expect(hops("waiting")).toBeGreaterThan(5);
    for (const mood of ["idle", "thinking", "working", "done", "failed", "stopped"] as const)
      expect(hops(mood)).toBe(0);
  });
});
