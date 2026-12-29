import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "../src");

/** Files that may write their own text size, and why. */
const OWN_SIZES: Record<string, string> = {
  "screens/DiffScreen.tsx": "Lines are a fixed height so long diffs scroll fast",
  "screens/TerminalScreen.tsx": "The grid is measured from this size",
  "screens/PairScreen.tsx": "The approval code is read from across a desk",
  "screens/TabBar.tsx": "The count on a tab icon",
  "ui/PullBadge.tsx": "The count on a pull request chip",
  "ui/Markdown.tsx": "A spacer line above and below code",
};

const files = (["screens", "ui"] as const).flatMap((folder) =>
  readdirSync(join(SRC, folder))
    .filter((name) => name.endsWith(".tsx"))
    .map((name) => join(SRC, folder, name)),
);

describe("the rules in DESIGN.md", () => {
  it("takes text sizes from the type scale", () => {
    const own = files
      .filter((file) => /fontSize: \d/u.test(readFileSync(file, "utf8")))
      .map((file) => relative(SRC, file).replaceAll("\\", "/"));
    expect(own.sort()).toEqual(Object.keys(OWN_SIZES).sort());
  });
});
