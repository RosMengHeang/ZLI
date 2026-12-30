import { type ReactNode, useState } from "react";
import { StyleSheet, View } from "react-native";

import { space, usePalette } from "../theme.js";

/** Wraps the message box together with what comes next in the chat. It takes the attention ground when that waits on the person. */
export function NextFrame({ tone, children }: { tone: "none" | "quiet" | "ask"; children: ReactNode }) {
  const palette = usePalette();
  // The same views stay in every tone, so the message box keeps its focus and its unsent picks.
  return (
    <View
      style={
        tone === "none"
          ? null
          : [
              local.frame,
              {
                backgroundColor: tone === "ask" ? palette.attention : palette.raised,
                borderColor: tone === "ask" ? palette.borderStrong : palette.border,
              },
            ]
      }
    >
      {children}
    </View>
  );
}

/** How long a card ignores taps after it appears. */
export const SETTLE_MS = 600;

/** False until a card has been on screen for a moment, so a double tap cannot also answer the card that follows. */
export function useSettled(): () => boolean {
  const [shownAt] = useState(() => Date.now());
  return () => Date.now() - shownAt >= SETTLE_MS;
}

const local = StyleSheet.create({
  frame: { flexShrink: 1, borderRadius: 24, borderWidth: StyleSheet.hairlineWidth, padding: space.xxs },
});
