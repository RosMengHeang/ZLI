import { expect, it, vi } from "vitest";

import { macAppMenu } from "./appMenu.js";

it("says ZLI in every item that names the app, with Check for Updates under About", () => {
  const check = vi.fn();
  const menu = macAppMenu(check);
  const items = menu[0]?.submenu;
  if (!Array.isArray(items)) throw new Error("No app menu");
  expect(items.flatMap((item) => item.label ?? [])).toEqual([
    "About ZLI",
    "Check for Updates…",
    "Hide ZLI",
    "Quit ZLI",
  ]);
  const pick = items[1]?.click as (() => void) | undefined;
  pick?.();
  expect(check).toHaveBeenCalledOnce();
  expect(menu.slice(1).map((item) => item.role)).toEqual(["fileMenu", "editMenu", "viewMenu", "windowMenu", "help"]);
});
