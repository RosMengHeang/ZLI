import { describe, expect, it } from "vitest";

import { parseInline, parseMarkdown, plainText, previewText } from "./markdown.js";

describe("parseMarkdown", () => {
  it("reads headings, paragraphs, and fenced code", () => {
    const blocks = parseMarkdown("## Fixed\nThe form submits once.\n\n```ts\nconst a = 1;\n```");
    expect(blocks.map((block) => block.kind)).toEqual(["heading", "paragraph", "code"]);
    expect(blocks[2]).toEqual({ kind: "code", language: "ts", text: "const a = 1;" });
  });

  it("keeps an unclosed fence as code to the end", () => {
    expect(parseMarkdown("```\nnpm test")).toEqual([{ kind: "code", language: undefined, text: "npm test" }]);
  });

  it("reads bullet, numbered, and task lists", () => {
    const [bullets, numbers] = parseMarkdown("- one\n- two\n  still two\n\n3. three\n4. four");
    expect(bullets).toMatchObject({ kind: "list", ordered: false, items: [{}, {}] });
    expect(plainText(bullets?.kind === "list" ? (bullets.items[1]?.inline ?? []) : [])).toBe("two\nstill two");
    expect(numbers).toMatchObject({ kind: "list", ordered: true, start: 3 });
    const [tasks] = parseMarkdown("- [x] done\n- [ ] not yet");
    expect(tasks).toMatchObject({ items: [{ checked: true }, { checked: false }] });
  });

  it("reads tables and quotes", () => {
    const [table, quote] = parseMarkdown("| File | Lines |\n|---|---:|\n| a.ts | 12 |\n\n> careful");
    expect(table).toMatchObject({ kind: "table", header: [[{ text: "File" }], [{ text: "Lines" }]] });
    expect(table?.kind === "table" ? table.rows.length : 0).toBe(1);
    expect(quote).toMatchObject({ kind: "quote", blocks: [{ kind: "paragraph" }] });
  });

  it("keeps single line breaks inside a paragraph", () => {
    const [paragraph] = parseMarkdown("first\nsecond");
    expect(paragraph?.kind === "paragraph" ? plainText(paragraph.inline) : "").toBe("first\nsecond");
  });
});

describe("parseInline", () => {
  it("reads code, bold, italic, strike, and links", () => {
    expect(parseInline("Run `npm test` **now**, *please* ~~not~~ [docs](https://zli.dev/a)")).toEqual([
      { kind: "text", text: "Run " },
      { kind: "code", text: "npm test" },
      { kind: "text", text: " " },
      { kind: "strong", children: [{ kind: "text", text: "now" }] },
      { kind: "text", text: ", " },
      { kind: "em", children: [{ kind: "text", text: "please" }] },
      { kind: "text", text: " " },
      { kind: "strike", children: [{ kind: "text", text: "not" }] },
      { kind: "text", text: " " },
      { kind: "link", url: "https://zli.dev/a", children: [{ kind: "text", text: "docs" }] },
    ]);
  });

  it("does not read markup inside inline code", () => {
    expect(parseInline("`a **b** c`")).toEqual([{ kind: "code", text: "a **b** c" }]);
  });

  it("leaves snake_case and lone stars alone", () => {
    expect(plainText(parseInline("use snake_case_name and 2 * 3"))).toBe("use snake_case_name and 2 * 3");
    expect(parseInline("use snake_case_name")).toHaveLength(1);
  });

  it("links bare URLs without trailing punctuation", () => {
    expect(parseInline("See https://github.com/a/b/pull/3.")).toEqual([
      { kind: "text", text: "See " },
      {
        kind: "link",
        url: "https://github.com/a/b/pull/3",
        children: [{ kind: "text", text: "https://github.com/a/b/pull/3" }],
      },
      { kind: "text", text: "." },
    ]);
  });
});

describe("previewText", () => {
  it("drops the markup and keeps the words on one line", () => {
    expect(previewText("On it. **Tess** adds tests.")).toBe("On it. Tess adds tests.");
    expect(previewText("Adding it now:\n\n- Enter sends one\n- Shift+Enter too")).toBe(
      "Adding it now: Enter sends one Shift+Enter too",
    );
    expect(previewText("Run `pnpm test`")).toBe("Run pnpm test");
  });
});
