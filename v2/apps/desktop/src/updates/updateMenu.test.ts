import type { Menu, MenuItem } from "electron";
import { expect, it, vi } from "vitest";

import { addUpdateMenuItem } from "./updateMenu.js";

it("puts Check for Updates under About in the app's own menu, and leaves the rest", () => {
  class Item {
    constructor(readonly options: { label: string; click?: () => void }) {}
  }
  const appMenu = [new Item({ label: "About ZLI" }), new Item({ label: "Quit ZLI" })];
  const menu = {
    items: [{ submenu: { insert: (at: number, item: Item) => appMenu.splice(at, 0, item) } }, { label: "Edit" }],
  };
  const setApplicationMenu = vi.fn();
  const check = vi.fn();
  const menus = { getApplicationMenu: () => menu as unknown as Menu, setApplicationMenu };
  addUpdateMenuItem(menus, Item as unknown as typeof MenuItem, check);

  expect(appMenu.map((item) => item.options.label)).toEqual(["About ZLI", "Check for Updates…", "Quit ZLI"]);
  expect(setApplicationMenu).toHaveBeenCalledWith(menu);
  appMenu[1]?.options.click?.();
  expect(check).toHaveBeenCalledOnce();
});
