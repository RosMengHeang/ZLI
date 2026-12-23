import type { RuntimeProjection } from "@zli-v2/contracts";
import { describe, expect, it } from "vitest";

import { buddyPageOnScreen } from "./buddyPages.js";

const projection = (groups: string[]) =>
  ({
    buddies: [
      { buddyId: "b2", role: "buddy", order: 0 },
      { buddyId: "b1", role: "primary", order: 1 },
    ],
    buddyGroups: groups.map((groupId) => ({ groupId })),
  }) as unknown as RuntimeProjection;

describe("buddyPageOnScreen", () => {
  it("names the open buddy or group, and the one shown when none is picked", () => {
    const state = projection(["g1", "g2"]);
    expect(buddyPageOnScreen(state, "b2")).toEqual(["buddies:b2"]);
    expect(buddyPageOnScreen(state, "group:g2")).toEqual(["buddies:group:g2"]);
    expect(buddyPageOnScreen(state, "primary")).toEqual(["buddies:b1"]);
    expect(buddyPageOnScreen(state, "team")).toEqual(["buddies:group:g1"]);
    expect(buddyPageOnScreen(projection([]), "team")).toEqual(["buddies:b1"]);
    expect(buddyPageOnScreen(undefined, "team")).toEqual([]);
  });
});
