import { describe, expect, it } from "vitest";

import { parseBuddy } from "./buddies.js";

describe("buddies", () => {
  it("reads every saved look as a color", () => {
    expect(parseBuddy("sky")).toBe("sky");
    // Looks saved while buddies had bodies keep their color.
    expect(parseBuddy("cloud")).toBe("sky");
    expect(parseBuddy("cloud/jade")).toBe("jade");
    expect(parseBuddy("squircle")).toBe("paper");
    // And looks saved while teammates were animals.
    expect(parseBuddy("owl")).toBe("paper");
    expect(parseBuddy("fox")).toBe("tangerine");
    expect(parseBuddy("dragon")).toBeUndefined();
    expect(parseBuddy("cloud/dragon")).toBe("sky");
    expect(parseBuddy(3)).toBeUndefined();
  });
});
