import Svg, { Circle, Path, Rect } from "react-native-svg";

import { HUGEICONS, type IconPart } from "./hugeicons.js";

export type IconName = keyof typeof HUGEICONS;

/** The desktop's icons (Hugeicons, as apps/web/src/ui/Icon.tsx uses them), so both apps draw the same glyphs. */
export function Icon({
  name,
  size = 20,
  color,
  strokeWidth = 1.5,
}: {
  name: IconName;
  size?: number;
  color: string;
  strokeWidth?: number;
}) {
  const parts: readonly IconPart[] = HUGEICONS[name];
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" pointerEvents="none">
      {parts.map(([tag, attrs], index) => {
        const { filled, ...shape } = attrs;
        const paint = filled
          ? { fill: color }
          : { stroke: color, strokeWidth, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
        // biome-ignore lint/suspicious/noArrayIndexKey: an icon's parts are fixed and never reorder.
        const key = index;
        if (tag === "circle") return <Circle key={key} {...shape} {...paint} />;
        if (tag === "rect") return <Rect key={key} {...shape} {...paint} />;
        return <Path key={key} d={String(shape.d ?? "")} {...paint} />;
      })}
    </Svg>
  );
}
