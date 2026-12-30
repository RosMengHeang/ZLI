import { Platform, useColorScheme } from "react-native";

import { PALETTES, type Palette } from "./lib/palettes.js";
import { CHAT_TEXT, resolveTheme } from "./lib/prefs.js";
import { usePrefs, useThemeChoice } from "./PrefsContext.js";

export type { Palette };

export function usePalette(): Palette {
  const system = useColorScheme();
  const choice = useThemeChoice();
  return PALETTES[resolveTheme(choice, system === "dark" ? "dark" : "light")];
}

/** Body text for chat messages at the size picked in Settings > Chat. */
export function useChatText(): { fontSize: number; lineHeight: number } {
  return CHAT_TEXT[usePrefs().prefs.chatText];
}

/** The desktop's 4px scale, with the half-step a dense phone row needs. */
export const space = { xxs: 2, xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 } as const;

/** The page's side margin. Rows reach past it to the screen's edges and pad their words back to it. */
export const GUTTER = space.lg;

/** Phone type runs larger than the desktop scale so it reads at arm's length. */
export const type = {
  micro: { fontSize: 11, lineHeight: 14 },
  caption: { fontSize: 12, lineHeight: 16 },
  meta: { fontSize: 13, lineHeight: 18 },
  footnote: { fontSize: 14, lineHeight: 19 },
  body: { fontSize: 16, lineHeight: 23 },
  headline: { fontSize: 17, lineHeight: 22 },
  title: { fontSize: 20, lineHeight: 26 },
  largeTitle: { fontSize: 24, lineHeight: 30 },
} as const;

/** The smallest touch target on both platforms' guidelines. */
export const TAP = 44;

/** The desktop's radii: 8 on controls, 10 on blocks, 14 on boxes, 18 on the composer. */
export const radius = { sm: 8, md: 10, island: 14, composer: 18, round: 999 } as const;

export const mono = Platform.select({ ios: "Menlo", default: "monospace" });
