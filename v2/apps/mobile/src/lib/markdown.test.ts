import { describe, expect, it } from "vitest";

import { parseInlineTokens, parseMarkdownBlocks } from "./markdown.js";

describe("mobile markdown parser", () => {
  it("parses headings, paragraphs, lists, and fenced code blocks", () => {
    const sample = [
      "# Summary",
      "",
      "Updated the **server** handler.",
      "",
      "- Checked `FileService.ts`",
      "- Added tests",
      "",
      "```ts",
      "export const ok = true;",
      "```",
    ].join("\n");

    expect(parseMarkdownBlocks(sample)).toEqual([
      { kind: "heading", level: 1, text: "Summary" },
      { kind: "paragraph", text: "Updated the **server** handler." },
      { kind: "list", ordered: false, start: 1, items: ["Checked `FileService.ts`", "Added tests"] },
      { kind: "code", language: "ts", code: "export const ok = true;" },
    ]);
  });

  it("handles unclosed code fences and extended info strings", () => {
    expect(parseMarkdownBlocks('Working:\n```json\n{"ok": true}')).toEqual([
      { kind: "paragraph", text: "Working:" },
      { kind: "code", language: "json", code: '{"ok": true}' },
    ]);
    expect(parseMarkdownBlocks('```c++ title="demo"\nint x = 1;\n```')).toEqual([
      { kind: "code", language: "c++", code: "int x = 1;" },
    ]);
  });

  it("parses ordered lists and preserves start numbers", () => {
    expect(parseMarkdownBlocks("3. Third\n4. Fourth")).toEqual([
      { kind: "list", ordered: true, start: 3, items: ["Third", "Fourth"] },
    ]);
  });

  it("parses inline code, bold, italic, and safe http(s) links", () => {
    const tokens = parseInlineTokens(
      "Use `pnpm test` for **fast** *checks* at [docs](https://example.com) and ignore [bad](javascript:alert(1)).",
    );
    expect(tokens).toEqual([
      { kind: "text", text: "Use " },
      { kind: "code", text: "pnpm test" },
      { kind: "text", text: " for " },
      { kind: "bold", text: "fast" },
      { kind: "text", text: " " },
      { kind: "italic", text: "checks" },
      { kind: "text", text: " at " },
      { kind: "link", label: "docs", url: "https://example.com" },
      { kind: "text", text: " and ignore [bad](javascript:alert(1))." },
    ]);
  });
});
