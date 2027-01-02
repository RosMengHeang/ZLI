import { describe, expect, it } from "vitest";

import { GAP, PIECE_HEIGHT, TAB_HEIGHT } from "./dockShape.js";

/** The web package has no Node types, and Vitest hands CSS imports over empty. */
const nodeImport = (name: string) => import(/* @vite-ignore */ name);

describe("slanted card tokens", () => {
  it("match the sizes the shapes are drawn with", async () => {
    const fs = (await nodeImport("node:fs")) as { readFileSync(path: URL, encoding: string): string };
    const tokens = fs.readFileSync(new URL("../../../../packages/ui/src/tokens.css", import.meta.url), "utf8");
    const size = (name: string) => new RegExp(`${name}: (\\d+)px;`, "u").exec(tokens)?.[1];
    expect(size("--zli-slant-gap")).toBe(String(GAP));
    expect(size("--zli-slant-row")).toBe(String(TAB_HEIGHT));
    expect(size("--zli-slant-piece-height")).toBe(String(PIECE_HEIGHT));
  });
});
