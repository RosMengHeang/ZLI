import { describe, expect, it } from "vitest";

import { attachedText, splitAttachedContext } from "./attachedContext.js";

describe("splitAttachedContext", () => {
  it("returns plain messages unchanged", () => {
    expect(splitAttachedContext("Fix the login bug")).toEqual({
      body: "Fix the login bug",
      attachments: [],
      files: [],
      skills: [],
    });
  });

  it("extracts quote, diff, file mentions, and skills from trailing context sections", () => {
    const raw = [
      "Please check this change.",
      "",
      '<zli-context kind="quote" label="“const x = 1”" source="m1">',
      "### Context: Quoted from the assistant",
      "",
      "> const x = 1",
      "</zli-context>",
      "",
      '<zli-context kind="mentions" label="Mentions">',
      '@src/app.ts @"src/my file.ts" Use the review skill. $simplify',
      "</zli-context>",
    ].join("\n");

    const parsed = splitAttachedContext(raw);
    expect(parsed.body).toBe("Please check this change.");
    expect(parsed.files).toEqual(["src/app.ts", "src/my file.ts"]);
    expect(parsed.skills).toEqual(["review", "simplify"]);
    expect(parsed.attachments).toHaveLength(1);
    const first = parsed.attachments[0];
    expect(first?.kind).toBe("quote");
    expect(first?.source).toBe("m1");
    expect(first ? attachedText(first) : "").toBe("> const x = 1");
  });
});
