import { expect, it } from "vitest";

import { storedOrder } from "./bidi.js";

it("forces the stored order on each line with right-to-left names in it, and leaves other text alone", () => {
  expect(storedOrder("cp a b")).toBe("cp a b");
  expect(storedOrder("cp \u05D0 \u05D1\nls")).toBe("\u202Dcp \u05D0 \u05D1\u202C\n\u202Dls\u202C");
});
