import { useState } from "react";
import { Image, StyleSheet, Text, View } from "react-native";

import { usePalette } from "../theme.js";
import { Icon, type IconName } from "./Icon.js";

export type AvatarStatus = "open" | "draft" | "merged" | "closed" | "failed";

const MONOGRAM_TONES = [
  { bg: "#e8f0fe", fg: "#1a56db" },
  { bg: "#fce8f3", fg: "#9d174d" },
  { bg: "#ecfdf5", fg: "#065f46" },
  { bg: "#fff7ed", fg: "#9a3412" },
  { bg: "#f3e8ff", fg: "#6b21a8" },
  { bg: "#e0f2fe", fg: "#075985" },
  { bg: "#fef9c3", fg: "#854d0e" },
] as const;

const DARK_MONOGRAM_TONES = [
  { bg: "#1e3a5f", fg: "#93c5fd" },
  { bg: "#4a1d34", fg: "#f9a8d4" },
  { bg: "#134e3a", fg: "#6ee7b7" },
  { bg: "#4d2511", fg: "#fdba74" },
  { bg: "#3b1d5a", fg: "#d8b4fe" },
  { bg: "#133b54", fg: "#7dd3fc" },
  { bg: "#453712", fg: "#fde047" },
] as const;

function hashLogin(login: string): number {
  let hash = 0;
  for (let i = 0; i < login.length; i += 1) {
    hash = (hash * 31 + login.charCodeAt(i)) >>> 0;
  }
  return hash;
}

function initials(login: string): string {
  const clean = login.replace(/\[bot\]$/iu, "").trim();
  if (!clean) return "?";
  const parts = clean.split(/[-_.\s]+/u).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]?.[0] ?? ""}${parts[1]?.[0] ?? ""}`.toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase();
}

function githubAvatarUri(login: string, size: number): string | undefined {
  const clean = login.trim();
  if (!clean || clean.includes("[bot]") || !/^[a-zA-Z0-9-]+$/u.test(clean)) return undefined;
  const px = Math.max(64, Math.round(size * 2));
  return `https://github.com/${encodeURIComponent(clean)}.png?size=${px}`;
}

/**
 * Circular author profile avatar: loads the GitHub profile photo when available,
 * falling back to a deterministic tinted monogram circle, with an optional status badge.
 */
export function AuthorAvatar({
  login,
  avatarUrl,
  size = 34,
  status,
  badgeBorderColor,
}: {
  login?: string | undefined;
  avatarUrl?: string | undefined;
  size?: number | undefined;
  status?: AvatarStatus | undefined;
  badgeBorderColor?: string | undefined;
}) {
  const palette = usePalette();
  const [failed, setFailed] = useState(false);
  const label = login?.trim() || "Unknown";
  const uri = !failed ? avatarUrl || githubAvatarUri(label, size) : undefined;
  const toneSet = palette.scheme === "dark" ? DARK_MONOGRAM_TONES : MONOGRAM_TONES;
  const tone = toneSet[hashLogin(label.toLowerCase()) % toneSet.length] ?? toneSet[0];
  const badgeSize = Math.max(14, Math.round(size * 0.44));

  const badgeSpec: { bg: string; icon: IconName; fg: string } | undefined =
    status === "merged"
      ? { bg: palette.tones.blue.ink, icon: "merge", fg: "#ffffff" }
      : status === "failed"
        ? { bg: palette.tones.red.ink, icon: "alert", fg: "#ffffff" }
        : status === "open"
          ? { bg: palette.tones.green.ink, icon: "pullRequest", fg: "#ffffff" }
          : status === "draft"
            ? { bg: palette.muted, icon: "pullRequest", fg: "#ffffff" }
            : status === "closed"
              ? { bg: palette.tones.red.ink, icon: "x", fg: "#ffffff" }
              : undefined;

  return (
    <View style={[local.wrap, { width: size, height: size }]}>
      <View
        style={[
          local.circle,
          {
            width: size,
            height: size,
            borderRadius: size / 2,
            backgroundColor: tone.bg,
            borderColor: palette.border,
          },
        ]}
      >
        {uri ? (
          <Image
            source={{ uri }}
            style={{ width: size, height: size, borderRadius: size / 2 }}
            onError={() => setFailed(true)}
            accessibilityIgnoresInvertColors
          />
        ) : (
          <Text
            style={[
              local.monogram,
              {
                color: tone.fg,
                fontSize: Math.max(10, Math.round(size * 0.36)),
                lineHeight: Math.max(13, Math.round(size * 0.44)),
              },
            ]}
          >
            {initials(label)}
          </Text>
        )}
      </View>
      {badgeSpec ? (
        <View
          style={[
            local.badge,
            {
              width: badgeSize,
              height: badgeSize,
              borderRadius: badgeSize / 2,
              backgroundColor: badgeSpec.bg,
              borderColor: badgeBorderColor ?? palette.surface,
            },
          ]}
        >
          <Icon name={badgeSpec.icon} size={Math.max(8, badgeSize - 6)} color={badgeSpec.fg} strokeWidth={2.3} />
        </View>
      ) : null}
    </View>
  );
}

const local = StyleSheet.create({
  wrap: { position: "relative", flexShrink: 0 },
  circle: {
    alignItems: "center",
    justifyContent: "center",
    overflow: "hidden",
    borderWidth: StyleSheet.hairlineWidth,
  },
  monogram: { fontWeight: "700", letterSpacing: -0.2 },
  badge: {
    position: "absolute",
    right: -2,
    bottom: -2,
    borderWidth: 2,
    alignItems: "center",
    justifyContent: "center",
  },
});
