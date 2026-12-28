import { describe, expect, it } from "vitest";

import {
  blockGap,
  mentionedMedia,
  type ParsedPieces,
  parseGrowing,
  parseInline,
  parseMarkdown,
  plainText,
  previewText,
} from "./markdown.js";

describe("blockGap", () => {
  const gaps = (source: string) => {
    const blocks = parseMarkdown(source);
    return blocks.map((block, index) => blockGap(blocks[index - 1], block));
  };

  it("keeps a heading close to its own text and away from what came before", () => {
    expect(gaps("Intro\n\n## Changes\n\n- one\n- two\n\n## Next\n\nText")).toEqual([0, 22, 8, 22, 8]);
  });

  it("puts no space above the first block, and the same around a rule on both sides", () => {
    expect(gaps("## Title\n\nText\n\n---\n\nMore\n\nEnd")).toEqual([0, 8, 16, 16, 12]);
  });
});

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
        children: [{ kind: "text", text: "PR #3" }],
      },
      { kind: "text", text: "." },
    ]);
  });
});

describe("videos", () => {
  it("reads a video tag or a video file in image syntax", () => {
    expect(parseMarkdown('<video src="out/demo.mp4" controls></video>')).toEqual([
      { kind: "video", src: "out/demo.mp4" },
    ]);
    expect(parseMarkdown("![Demo](out/demo.webm)")).toEqual([{ kind: "video", src: "out/demo.webm", title: "Demo" }]);
    expect(parseMarkdown("![Demo](out/demo.png)")).toEqual([{ kind: "image", alt: "Demo", src: "out/demo.png" }]);
  });
});

describe("parseGrowing", () => {
  const PARTS = [
    "# Title",
    "Some **bold** words",
    "- one",
    "  - nested",
    "1. first",
    "> quote",
    "```ts",
    "```",
    "~~~",
    "| a | b |",
    "| - | - |",
    "---",
    "  indented words",
    "![x](y.png)",
    "",
    "",
    "",
  ];

  /** The same sequence each run, so a failure can be repeated. */
  function random(seed: number) {
    let state = seed;
    return () => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return state / 2_147_483_648;
    };
  }

  it("reads the same blocks as parseMarkdown at every point of a growing reply", () => {
    for (let seed = 1; seed <= 300; seed += 1) {
      const next = random(seed);
      const lines = Array.from({ length: 14 }, () => PARTS[Math.floor(next() * PARTS.length)] ?? "");
      let pieces: ParsedPieces = new Map();
      for (let count = 1; count <= lines.length; count += 1) {
        const source = lines.slice(0, count).join("\n");
        const grown = parseGrowing(source, pieces);
        pieces = grown.pieces;
        expect(grown.blocks, source).toEqual(parseMarkdown(source));
      }
    }
  });

  it("keeps the blocks that did not change", () => {
    const first = parseGrowing("# Title\n\nDone.\n\nNow", new Map());
    const second = parseGrowing("# Title\n\nDone.\n\nNow the tests", first.pieces);
    expect(second.blocks[0]).toBe(first.blocks[0]);
    expect(second.blocks[1]).toBe(first.blocks[1]);
    expect(second.blocks[2]).not.toBe(first.blocks[2]);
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

  it("filters out bare extensions/globs and deduplicates normalized paths in mentionedMedia", () => {
    const blocks = parseMarkdown(
      [
        "Files like `.png` or `*.svg` are ignored, while `./assets/a.png` deduplicates with ![A](assets\\a.png).",
        "Keep `assets/b.ico`.",
      ].join("\n"),
    );
    expect(mentionedMedia(blocks)).toEqual(["assets/b.ico"]);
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
    expect(mentionedMedia(blocks)).toEqual(["assets/out.png", "D:/tmp/shot.jpg"]);
  });
});
