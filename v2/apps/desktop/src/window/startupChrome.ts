import { THEMES, type Theme } from "@zli-v2/ui/themes";

import { parseWindowChrome, type WindowChrome } from "./ElectronWindow.js";

const chromeOf = ({ tokens }: Theme): WindowChrome => ({
  background: tokens["--zli-canvas"] ?? "",
  symbols: tokens["--zli-muted"] ?? "",
  controls: tokens["--zli-surface"] ?? "",
});

/** The two themes "Match system" switches between, which is also what a first start uses. */
const LIGHT = chromeOf(THEMES.daylight);
const DARK = chromeOf(THEMES.onyx);

/**
 * The colors the window opens in, from what the last launch saved. `certain` is false when the page may choose
 * another theme: nothing usable was saved, or the saved one is the system theme for the other mode, so "Match system"
 * may have picked it before the system changed between light and dark.
 */
export function startupChrome(saved: unknown, systemDark: boolean): { chrome: WindowChrome; certain: boolean } {
  const chrome = parseWindowChrome(saved);
  if (!chrome) return { chrome: systemDark ? DARK : LIGHT, certain: false };
  return { chrome, certain: chrome.background !== (systemDark ? LIGHT : DARK).background };
}

/** The app's page in the window's color, for the moments between its styles loading and its theme being applied. */
export function pageInColor(html: string, chrome: WindowChrome): string {
  return html.replace("<html", `<html style="--zli-canvas: ${chrome.background}"`);
}
