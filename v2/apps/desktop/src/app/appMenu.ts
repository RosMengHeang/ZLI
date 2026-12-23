import type { MenuItemConstructorOptions } from "electron";

export const CHECK_FOR_UPDATES = "Check for Updates…";

/**
 * The macOS menu bar. It is Electron's own, with "Check for Updates…" under About, and with ZLI's name: Electron takes
 * the name from package.json, "@zli-v2/desktop". Renaming the app would move its data folder and its keychain entry,
 * so only these labels say ZLI. Windows and Linux show no menu bar and keep Electron's for its shortcuts.
 */
export function macAppMenu(checkForUpdates: () => void): MenuItemConstructorOptions[] {
  const separator = { type: "separator" } as const;
  return [
    {
      label: "ZLI",
      submenu: [
        { role: "about", label: "About ZLI" },
        { label: CHECK_FOR_UPDATES, click: checkForUpdates },
        separator,
        { role: "services" },
        separator,
        { role: "hide", label: "Hide ZLI" },
        { role: "hideOthers" },
        { role: "unhide" },
        separator,
        { role: "quit", label: "Quit ZLI" },
      ],
    },
    { role: "fileMenu" },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" },
    { role: "help", submenu: [] },
  ];
}
