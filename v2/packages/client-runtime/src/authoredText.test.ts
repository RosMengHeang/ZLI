import { describe, expect, it } from "vitest";

import { authoredText } from "./authoredText.js";

describe("what the person wrote", () => {
  it("leaves out fenced code, by Markdown's rules", () => {
    for (const code of [
      "```ts\n@Opus\n```",
      "  ```ts\n@Opus\n  ```",
      "````md\n```\n@Opus\n```\n@Opus\n````",
      "~~~\n```\n@Opus\n~~~",
      "```\r\n@Opus\r\n```\r",
    ])
      expect(authoredText(`Before\n${code}\nAfter @GPT`), code).toBe("Before\nAfter @GPT");
    expect(authoredText("Before\n```\n@Opus")).toBe("Before");
  });

  it("keeps text that only holds backticks", () => {
    for (const text of ["Use ```x``` with @Opus", "```x``` with @Opus", "    ```\n@Opus"])
      expect(authoredText(text)).toBe(text);
  });

  it("reads many unclosed fences in a straight line", () => {
    const text = "```ts\n".repeat(40_000);
    const start = performance.now();
    authoredText(text);
    expect(performance.now() - start).toBeLessThan(500);
  });
});
