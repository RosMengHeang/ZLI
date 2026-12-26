import type { MoveArrival } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { FrameArrivals } from "./frameArrivals.js";

const draft = (text: string) => ({ machineId: "m1", show: { draft: { worktreeId: "w1", text } } }) as MoveArrival;
const chat = (threadId: string) => ({ machineId: "m1", show: { threadId } }) as MoveArrival;

describe("FrameArrivals", () => {
  it("gives a draft to the next page when the first one closed before showing it", () => {
    const arrivals = new FrameArrivals();
    arrivals.add("m1", draft("typed"));
    expect(arrivals.take("m1")).toEqual(draft("typed"));
    expect(arrivals.take("m1")).toBeUndefined();
    arrivals.pageClosed("m1");
    expect(arrivals.take("m1")).toEqual(draft("typed"));
    arrivals.arrived("m1", draft("typed").show);
    arrivals.pageClosed("m1");
    expect(arrivals.take("m1")).toBeUndefined();
  });

  it("keeps every draft, and only the last chat asked for", () => {
    const arrivals = new FrameArrivals();
    for (const next of [draft("one"), chat("a"), draft("two"), chat("b")]) arrivals.add("m1", next);
    expect(arrivals.take("m2")).toBeUndefined();
    expect([1, 2, 3, 4].map(() => arrivals.take("m1"))).toEqual([draft("one"), draft("two"), chat("b"), undefined]);
  });

  it("does not bring a chat back that was already shown", () => {
    const arrivals = new FrameArrivals();
    arrivals.add("m1", chat("a"));
    arrivals.take("m1");
    arrivals.pageClosed("m1");
    expect(arrivals.take("m1")).toBeUndefined();
  });
});
