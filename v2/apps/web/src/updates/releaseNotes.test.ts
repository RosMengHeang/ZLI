// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

import { readReleaseNotes } from "./releaseNotes.js";

const pull = (number: number) => `https://github.com/RosMengHeang/ZLI/pull/${number}`;

describe("readReleaseNotes", () => {
  it("splits GitHub's generated Markdown into improvements and fixes", () => {
    const notes = readReleaseNotes(
      [
        "## What's Changed",
        `* Open \`file://\` links in chat by @Eavheang in ${pull(1)}`,
        `* perf(desktop): share tool hosts by @RosMengHeang in ${pull(2)}`,
        `* fix: speed up startup by @RosMengHeang in ${pull(3)}`,
        `* Fix the picker by @dependabot[bot] in ${pull(4)}`,
        "",
        "**Full Changelog**: https://github.com/RosMengHeang/ZLI/compare/v0.1.0...v0.1.1",
      ].join("\n"),
    );
    expect(notes).toEqual({
      improvements: [
        {
          html: "Open <code>file://</code> links in chat",
          pullRequest: { number: "1", url: pull(1), author: "Eavheang" },
        },
        { html: "Share tool hosts", pullRequest: { number: "2", url: pull(2), author: "RosMengHeang" } },
      ],
      fixes: [
        { html: "Speed up startup", pullRequest: { number: "3", url: pull(3), author: "RosMengHeang" } },
        { html: "Fix the picker", pullRequest: { number: "4", url: pull(4), author: "dependabot[bot]" } },
      ],
      rest: "",
    });
  });

  it("reads the HTML GitHub's releases feed sends", () => {
    const notes = readReleaseNotes(
      `<h2>What's Changed</h2>\n<ul>\n<li>Switch agents in one click by <a class="user-mention" href="https://github.com/RosMengHeang">@RosMengHeang</a> in <a class="issue-link" href="${pull(269)}">#269</a></li>\n</ul>\n<p><strong>Full Changelog</strong>: <a href="https://github.com/x">v1...v2</a></p>`,
    );
    expect(notes.improvements).toEqual([
      { html: "Switch agents in one click", pullRequest: { number: "269", url: pull(269), author: "RosMengHeang" } },
    ]);
    expect(notes.rest).toBe("");
  });

  it("keeps notes written by hand, and changes with no pull request", () => {
    const notes = readReleaseNotes("Hello.\n\n## What's Changed\n\n- Faster startup\n\n## Known issues\n\n- One");
    expect(notes.improvements).toEqual([{ html: "Faster startup" }]);
    expect(notes.rest).toContain("Hello.");
    expect(notes.rest).toContain("Known issues");
    expect(notes.rest).toContain("One");
  });

  it("drops scripts from the notes", () => {
    const notes = readReleaseNotes("## What's Changed\n\n- Safe <img src=x onerror=alert(1)><script>alert(1)</script>");
    expect(notes.improvements[0]?.html).not.toMatch(/onerror|script/u);
  });
});
