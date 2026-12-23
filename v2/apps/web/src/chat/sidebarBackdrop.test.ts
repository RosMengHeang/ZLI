import { describe, expect, it } from "vitest";

import { sidebarClearAlpha } from "./backdrop.js";

describe("the sidebar's own backgrounds", () => {
  it("keeps the top left, where the names sit, clear", () => {
    expect(sidebarClearAlpha(0.1, 0.1)).toBe(0);
    expect(sidebarClearAlpha(0, 0.4)).toBe(0);
  });

  it("gathers at the bottom and along the edge that meets the chat", () => {
    expect(sidebarClearAlpha(0.5, 1)).toBe(1);
    expect(sidebarClearAlpha(1, 0.6)).toBeGreaterThan(sidebarClearAlpha(0, 0.6));
  });
});
