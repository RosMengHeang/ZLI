import { describe, expect, it } from "vitest";

import { parseGrowing, parseMarkdown } from "./Markdown.js";

describe("parseGrowing", () => {
  const pieces = [
    "Some words",
    "\n",
    "\n\n",
    "\n\n\n",
    "# Title",
    "- item",
    "  - nested",
    "1. first",
    "2. second",
    "```ts",
    "```",
    "~~~",
    "| a | b |",
    "| --- | --- |",
    "> quote",
    "---",
    "  indented",
    "\r\n",
    "- [x] done",
    "``` | x",
    " ",
    "* star",
    "\t- tab",
  ];

  it("reads a growing reply exactly as reading it whole, whatever it holds and wherever it is cut", () => {
    let state = 7;
    const next = (limit: number) => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((state / 2_147_483_648) * limit);
    };
    for (let reply = 0; reply < 400; reply += 1) {
      let text = "";
      let settled = { text: "", blocks: [] } as Parameters<typeof parseGrowing>[1];
      for (let chunk = 0; chunk < 40; chunk += 1) {
        const piece = `${pieces[next(pieces.length)]}${next(3) > 0 ? "\n" : ""}`;
        text += piece.slice(0, 1 + next(piece.length));
        const parsed = parseGrowing(text, settled);
        settled = parsed.settled;
        expect(parsed.blocks, JSON.stringify(text)).toEqual(parseMarkdown(text));
      }
    }
  });

  it("keeps complete blocks the same objects while the last one grows", () => {
    const start = parseGrowing("One.\n\n```ts\nconst a = 1;\n```\n\nTwo.\n\nThr", { text: "", blocks: [] });
    const grown = parseGrowing("One.\n\n```ts\nconst a = 1;\n```\n\nTwo.\n\nThree", start.settled);
    expect(grown.blocks.slice(0, 2).map((block, index) => block === start.blocks[index])).toEqual([true, true]);
    expect(grown.blocks.at(-1)).toEqual({ kind: "paragraph", text: "Three" });
  });

  it("reads an edited reply whole when a list goes on where a paragraph used to start", () => {
    const before = parseGrowing("1. one\n\nConclusion.\n", { text: "", blocks: [] });
    const edited = "1. one\n\n2. two\n";
    expect(parseGrowing(edited, before.settled).blocks).toEqual(parseMarkdown(edited));
  });
});
