import { describe, expect, it } from "vitest";

import { pageInColor, startupChrome } from "./startupChrome.js";

const daylight = { background: "#ececeb", symbols: "#55554f" };
const onyx = { background: "#000000", symbols: "#a3a3a3" };

describe("startupChrome", () => {
  it("starts from the system's color when none was saved, and waits for the page's theme", () => {
    expect(startupChrome(undefined, true)).toMatchObject({ chrome: { background: "#000000" }, certain: false });
    expect(startupChrome({ background: "blue" }, false)).toMatchObject({
      chrome: { background: "#ececeb" },
      certain: false,
    });
  });

  it("opens in the saved theme, whatever the system uses", () => {
    const custom = { background: "#070b16", symbols: "#a7b3d6" };
    expect(startupChrome(custom, false)).toMatchObject({ chrome: custom, certain: true });
    expect(startupChrome(custom, true)).toMatchObject({ chrome: custom, certain: true });
  });

  it("is unsure when the system may have switched since the theme was saved", () => {
    expect(startupChrome(daylight, true).certain).toBe(false);
    expect(startupChrome(onyx, false).certain).toBe(false);
    expect(startupChrome(onyx, true).certain).toBe(true);
  });

  it("gives the page the window's color until its theme is applied", () => {
    expect(pageInColor('<!doctype html><html lang="en"><body></body></html>', onyx)).toBe(
      '<!doctype html><html style="--zli-canvas: #000000" lang="en"><body></body></html>',
    );
  });
});
