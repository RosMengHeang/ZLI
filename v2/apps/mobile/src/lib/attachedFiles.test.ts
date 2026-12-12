import { describe, expect, it } from "vitest";

import { fileName, splitAttachedFiles } from "./attachedFiles.js";

describe("splitAttachedFiles", () => {
  it("separates the typed words from the listed files", () => {
    expect(splitAttachedFiles("Look\n\nAttached files:\n- `C:\\a\\b.jpg`\n- `/x/y.png`")).toEqual({
      text: "Look",
      paths: ["C:\\a\\b.jpg", "/x/y.png"],
    });
  });

  it("leaves a message without files alone", () => {
    expect(splitAttachedFiles("Just words")).toEqual({ text: "Just words", paths: [] });
  });

  it("names a file by the end of its path on either system", () => {
    expect(fileName("C:\\a\\b.jpg")).toBe("b.jpg");
    expect(fileName("/x/y.png")).toBe("y.png");
  });
});
