import type { BuddyProjection } from "@zli-v2/contracts";
import { Image, StyleSheet, View } from "react-native";

import { BUDDY_HEX } from "../lib/buddies.js";
import type { Tone } from "../lib/views.js";
import { usePalette } from "../theme.js";
import { lookOf, PixelBuddy, type PixelMood } from "./PixelBuddy.js";

/** The mood a buddy's eyes show for the status its row reads. */
export function moodFor(tone: Tone): PixelMood {
  if (tone === "amber") return "waiting";
  if (tone === "blue") return "working";
  if (tone === "red") return "failed";
  return "idle";
}

/**
 * A buddy as the desktop draws it: its pixel body in its color, eyes showing its mood, or the picture the person
 * gave it. A dot in the corner says it needs you.
 */
export function BuddyFace({
  buddy,
  size = 32,
  mood = "idle",
  body = false,
}: {
  buddy: Pick<BuddyProjection, "buddyId" | "color" | "image" | "look">;
  size?: number;
  mood?: PixelMood;
  /** Draws the whole pixel body even when small, where the buddy's own shape tells buddies apart. */
  body?: boolean;
}) {
  const palette = usePalette();
  const dot = Math.max(8, Math.round(size * 0.26));
  return (
    <View style={{ width: size, height: size }}>
      {buddy.image ? (
        <Image
          source={{ uri: buddy.image }}
          style={{ width: size, height: size, borderRadius: size * 0.28 }}
          accessibilityIgnoresInvertColors
        />
      ) : size < FULL_BODY && !body ? (
        <FaceTile color={BUDDY_HEX[buddy.color]} size={size} mood={mood} />
      ) : (
        <PixelBuddy look={lookOf(buddy)} color={BUDDY_HEX[buddy.color]} mood={mood} size={size} />
      )}
      {mood === "waiting" ? (
        <View
          style={[
            local.flag,
            {
              width: dot,
              height: dot,
              borderRadius: dot / 2,
              backgroundColor: palette.tones.amber.ink,
              borderColor: palette.surface,
            },
          ]}
        />
      ) : null}
    </View>
  );
}

/** Below this a whole body is mostly outline, so the desktop draws a face tile instead. */
const FULL_BODY = 40;

/** The desktop's small buddy: a rounded square in its color with chunky cursor eyes. */
function FaceTile({ color, size, mood }: { color: string; size: number; mood: PixelMood }) {
  const eyeWidth = Math.max(2, Math.round(size * 0.11));
  const eyeHeight = mood === "waiting" ? eyeWidth * 3 : mood === "stopped" ? eyeWidth : eyeWidth * 2.2;
  const shift = mood === "working" ? size * 0.06 : 0;
  return (
    <View
      style={[
        local.tile,
        {
          width: size,
          height: size,
          borderRadius: size * 0.28,
          backgroundColor: color,
          opacity: mood === "failed" ? 0.55 : 1,
        },
      ]}
    >
      <View style={[local.eyes, { gap: size * 0.18, transform: [{ translateX: shift }] }]}>
        <View style={[local.eye, { width: eyeWidth, height: eyeHeight, borderRadius: eyeWidth / 3 }]} />
        <View style={[local.eye, { width: eyeWidth, height: eyeHeight, borderRadius: eyeWidth / 3 }]} />
      </View>
    </View>
  );
}

const local = StyleSheet.create({
  tile: { alignItems: "center", justifyContent: "center" },
  eyes: { flexDirection: "row", alignItems: "center" },
  eye: { backgroundColor: "#16151a" },
  flag: { position: "absolute", top: -2, right: -2, borderWidth: 2 },
});
