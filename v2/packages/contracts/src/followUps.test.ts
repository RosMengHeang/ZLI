import { describe, expect, it } from "vitest";

import { followUpsIn } from "./followUps.js";

describe("followUpsIn", () => {
  it("lists the items under a Next steps heading", () => {
    const reply = [
      "Done. The login page works.",
      "",
      "## Next steps",
      "",
      "- Add a **password reset** flow",
      "- Write tests for `login.ts`",
      "",
      "Let me know.",
    ].join("\n");
    expect(followUpsIn(reply)).toEqual(["Add a password reset flow", "Write tests for login.ts"]);
  });

  it("finds bold and numbered follow-ups and stops at four", () => {
    const reply =
      "**Follow-ups:**\n1. One thing to do\n2. Two thing to do\n3. Three thing\n4. Four thing\n5. Five thing";
    expect(followUpsIn(reply)).toHaveLength(4);
  });

  it("offers nothing without such a heading", () => {
    expect(followUpsIn("- just a list\n- of things")).toEqual([]);
  });
});
