import { useId } from "react";
import Svg, { Defs, G, LinearGradient, Path, Rect, Stop } from "react-native-svg";

/** The ZLI app icon (the white interlocking Z mark on an obsidian tile). Matches branding/zli-icon-square.svg. */
export function ZliLogo({ size = 40 }: { size?: number }) {
  const base = `zli-logo-${useId().replace(/[^a-zA-Z0-9]/gu, "")}`;
  const bgId = `${base}-bg`;
  const rimId = `${base}-rim`;
  return (
    <Svg width={size} height={size} viewBox="0 0 1024 1024" pointerEvents="none">
      <Defs>
        <LinearGradient id={bgId} x1="0" y1="0" x2="0.8" y2="1">
          <Stop offset="0" stopColor="#27272A" />
          <Stop offset="0.55" stopColor="#141416" />
          <Stop offset="1" stopColor="#0B0B0D" />
        </LinearGradient>
        <LinearGradient id={rimId} x1="0" y1="0" x2="0" y2="1">
          <Stop offset="0" stopColor="#FFFFFF" stopOpacity="0.16" />
          <Stop offset="0.4" stopColor="#FFFFFF" stopOpacity="0.03" />
          <Stop offset="1" stopColor="#FFFFFF" stopOpacity="0" />
        </LinearGradient>
      </Defs>
      <Rect width="1024" height="1024" rx="230" fill={`url(#${bgId})`} />
      <Rect x="6" y="6" width="1012" height="1012" rx="224" fill="none" stroke={`url(#${rimId})`} strokeWidth={12} />
      <G transform="translate(153.6 153.6) scale(7.168)" fill="#FFFFFF">
        <Path d="M 10 37 V 10 H 67 A 23 23 0 0 1 67 56 H 52.8 L 73.2 28 H 28 V 37 Z" />
        <Path d="M 90 63 V 90 H 33 A 23 23 0 0 1 33 44 H 47.2 L 26.8 72 H 72 V 63 Z" />
      </G>
    </Svg>
  );
}
