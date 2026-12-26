import type { BuddyProjection } from "@zli-v2/contracts";
import { Image, StyleSheet, Text, View } from "react-native";

import { BUDDY_HEX } from "../lib/buddies.js";
import type { Tone } from "../lib/views.js";
import { usePalette } from "../theme.js";
import { Icon } from "./Icon.js";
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

/**
 * A group in one square, as the desktop draws it: one face in the middle, two on the diagonal, three in a pyramid, four
 * in a grid, and past that three faces and how many more.
 */
export function GroupMark({
  members,
  size = 46,
}: {
  members: readonly Pick<BuddyProjection, "buddyId" | "color" | "image" | "look">[];
  size?: number;
}) {
  const palette = usePalette();
  const count = members.length;
  const shown = members.slice(0, count > 4 ? 3 : 4);
  const place = Math.round(size * (count === 1 ? 0.56 : 0.37));
  const gap = Math.round(size * 0.06);
  const near = (size - place * 2 - gap) / 2;
  const far = near + place + gap;
  const middle = (size - place) / 2;
  const spots =
    count === 1
      ? [{ left: middle, top: middle }]
      : count === 2
        ? [
            { left: near, top: near },
            { left: far, top: far },
          ]
        : count === 3
          ? [
              { left: middle, top: near },
              { left: near, top: far },
              { left: far, top: far },
            ]
          : [
              { left: near, top: near },
              { left: far, top: near },
              { left: near, top: far },
              { left: far, top: far },
            ];
  return (
    <View
      style={[
        local.group,
        {
          width: size,
          height: size,
          borderRadius: size * 0.28,
          backgroundColor: palette.raised,
          borderColor: palette.border,
        },
      ]}
    >
      {count === 0 ? <Icon name="users" size={size * 0.44} color={palette.dim} /> : null}
      {shown.map((buddy, index) => (
        <View key={buddy.buddyId} style={[local.spot, spots[index]]}>
          <BuddyFace buddy={buddy} size={place} />
        </View>
      ))}
      {count > 4 ? (
        <View style={[local.spot, local.more, spots[3], { width: place, height: place }]}>
          <Text style={[local.moreText, { color: palette.muted }]} numberOfLines={1} allowFontScaling={false}>
            {`+${count - 3}`}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

const local = StyleSheet.create({
  group: { alignItems: "center", justifyContent: "center", borderWidth: StyleSheet.hairlineWidth },
  spot: { position: "absolute" },
  more: { alignItems: "center", justifyContent: "center" },
  moreText: { fontSize: 11, lineHeight: 14, fontWeight: "600" },
  tile: { alignItems: "center", justifyContent: "center" },
  eyes: { flexDirection: "row", alignItems: "center" },
  eye: { backgroundColor: "#16151a" },
  flag: { position: "absolute", top: -2, right: -2, borderWidth: 2 },
});
