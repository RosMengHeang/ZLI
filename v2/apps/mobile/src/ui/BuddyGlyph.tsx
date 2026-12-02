import Svg, { Rect } from "react-native-svg";

/**
 * The buddy as a tab icon: the desktop's small buddy face (a rounded tile with two bar eyes) drawn as a line icon
 * in the tab's color, so the Buddies tab shows a buddy rather than a generic people glyph. Filled when selected.
 */
export function BuddyGlyph({
  size = 22,
  color,
  eyes,
  filled = false,
}: {
  size?: number;
  color: string;
  /** The eyes' color on the filled face: the ground the bar sits on. */
  eyes: string;
  filled?: boolean;
}) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" pointerEvents="none">
      <Rect
        x={3.25}
        y={4.25}
        width={17.5}
        height={15.5}
        rx={5.5}
        fill={filled ? color : "none"}
        stroke={color}
        strokeWidth={filled ? 2.25 : 1.75}
      />
      <Rect x={8.1} y={9.2} width={2.2} height={4.6} rx={1} fill={filled ? eyes : color} />
      <Rect x={13.7} y={9.2} width={2.2} height={4.6} rx={1} fill={filled ? eyes : color} />
    </Svg>
  );
}
