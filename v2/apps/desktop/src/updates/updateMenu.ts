import type { Menu, MenuItem, MenuItemConstructorOptions } from "electron";

export const CHECK_FOR_UPDATES = "Check for Updates…";

type Menus = Pick<typeof Menu, "getApplicationMenu" | "setApplicationMenu">;

/**
 * Puts "Check for Updates…" under About in the macOS menu bar, where Mac apps keep it. The rest of Electron's own menu
 * stays as it is. Windows and Linux show no menu bar, so the tray menu has the item on every system.
 */
export function addUpdateMenuItem(
  menus: Menus,
  Item: new (options: MenuItemConstructorOptions) => MenuItem,
  check: () => void,
): void {
  const menu = menus.getApplicationMenu();
  const appMenu = menu?.items[0]?.submenu;
  if (!menu || !appMenu) return;
  appMenu.insert(1, new Item({ label: CHECK_FOR_UPDATES, click: check }));
  menus.setApplicationMenu(menu);
}
