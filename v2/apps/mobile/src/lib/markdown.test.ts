import { describe, expect, it } from "vitest";

import { mentionedImages, parseInline, parseMarkdown, plainText, previewText } from "./markdown.js";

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
    expect(previewText("![Collapsed](D:/Side-Proj/znotch/target/idle.png)")).toBe("Collapsed");
  });

  it("parses standalone markdown images as image blocks", () => {
    expect(parseMarkdown("![Collapsed](D:/Side-Proj/znotch/target/idle.png)")).toEqual([
      { kind: "image", alt: "Collapsed", src: "D:/Side-Proj/znotch/target/idle.png" },
    ]);
  });

  it("parses nested lists and keeps numbered items separated by blank lines in one list", () => {
    const blocks = parseMarkdown("1. First\n  - Sub A\n  - Sub B\n\n2. Second");
    expect(blocks).toHaveLength(1);
    const list = blocks[0];
    expect(list?.kind).toBe("list");
    if (list?.kind === "list") {
      expect(list.ordered).toBe(true);
      expect(list.items).toHaveLength(2);
      expect(list.items[0]?.children?.[0]?.items).toHaveLength(2);
      expect(plainText(list.items[1]?.inline ?? [])).toBe("Second");
    }
  });

  it("keeps pipes inside inline code in table cells and parses alignment", () => {
    const [table] = parseMarkdown("| Type | Align |\n|:---|---:|\n| `string | number` | 42 |\n| short |");
    expect(table?.kind).toBe("table");
    if (table?.kind === "table") {
      expect(table.align).toEqual(["left", "right"]);
      expect(table.rows[0]?.[0]).toEqual([{ kind: "code", text: "string | number" }]);
      expect(table.rows[1]).toHaveLength(2);
    }
  });

  it("does not close a 4-backtick code fence on an inner 3-backtick line", () => {
    const [code] = parseMarkdown("````md\n```ts\nconst x = 1;\n```\n````");
    expect(code).toEqual({ kind: "code", language: "md", text: "```ts\nconst x = 1;\n```" });
  });

  it("parses inline images, balanced parens in bare URLs, non-http links, and double backticks", () => {
    expect(parseInline("See ![shot](assets/a.png) and https://en.wikipedia.org/wiki/React_(software).")).toEqual([
      { kind: "text", text: "See " },
      { kind: "image", alt: "shot", src: "assets/a.png" },
      { kind: "text", text: " and " },
      {
        kind: "link",
        url: "https://en.wikipedia.org/wiki/React_(software)",
        children: [{ kind: "text", text: "https://en.wikipedia.org/wiki/React_(software)" }],
      },
      { kind: "text", text: "." },
    ]);
    expect(parseInline("[ChatLog.tsx](src/screens/ChatLog.tsx) and `` `x` ``")).toEqual([
      { kind: "link", url: "src/screens/ChatLog.tsx", children: [{ kind: "text", text: "ChatLog.tsx" }] },
      { kind: "text", text: " and " },
      { kind: "code", text: "`x`" },
    ]);
  });

  it("preserves trailing # in headings like C# and parses linked images, titles, and parens in targets", () => {
    const [heading] = parseMarkdown("## C# Guide");
    expect(heading?.kind === "heading" ? plainText(heading.inline) : "").toBe("C# Guide");
    const [h2] = parseMarkdown("## C#");
    expect(h2?.kind === "heading" ? plainText(h2.inline) : "").toBe("C#");
    expect(parseMarkdown('![Shot](C:/Program Files (x86)/shot.png "title")')).toEqual([
      { kind: "image", alt: "Shot", src: "C:/Program Files (x86)/shot.png" },
    ]);
    expect(parseInline("[![Build](badge.svg)](https://ci.example.com/run)")).toEqual([
      {
        kind: "link",
        url: "https://ci.example.com/run",
        children: [{ kind: "image", alt: "Build", src: "badge.svg" }],
      },
    ]);
  });

  it("filters out bare extensions/globs and deduplicates normalized paths in mentionedImages", () => {
    const blocks = parseMarkdown(
      [
        "Files like `.png` or `*.svg` are ignored, while `./assets/a.png` deduplicates with ![A](assets\\a.png).",
        "Keep `assets/b.ico`.",
      ].join("\n"),
    );
    expect(mentionedImages(blocks)).toEqual(["assets/b.ico"]);
  });

  it("collects mentioned image paths from inline code while skipping embedded images and code blocks", () => {
    const blocks = parseMarkdown(
      [
        "Saved to `assets/out.png` and `D:/tmp/shot.jpg`.",
        "![Already shown](assets/embedded.png)",
        "```sh",
        "cp assets/ignored.png out/",
        "```",
      ].join("\n"),
    );
    expect(mentionedImages(blocks)).toEqual(["assets/out.png", "D:/tmp/shot.jpg"]);
  });
});
