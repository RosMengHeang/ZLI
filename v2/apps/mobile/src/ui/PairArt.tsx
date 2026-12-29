import Svg, { G, Path, Rect } from "react-native-svg";

import { usePalette } from "../theme.js";

const MODULES = 21;

/** Looks like a QR code but carries nothing, so a scanner pointed at it finds no code. */
const QR_DOTS = (() => {
  let path = "";
  for (let y = 0; y < MODULES; y++) {
    for (let x = 0; x < MODULES; x++) {
      const inFinder = (x < 8 && y < 8) || (x > 12 && y < 8) || (x < 8 && y > 12);
      if (!inFinder && (x * 7 + y * 13 + x * y * 3) % 5 < 2) path += `M${x} ${y}h1v1h-1z`;
    }
  }
  return path;
})();

const QR_FINDERS = [
  [0, 0],
  [14, 0],
  [0, 14],
] as const;

function Qr({ x, y, size }: { x: number; y: number; size: number }) {
  return (
    <G transform={`translate(${x} ${y}) scale(${size / MODULES})`}>
      <Path d={QR_DOTS} fill="#161616" />
      {QR_FINDERS.map(([fx, fy]) => (
        <G key={`${fx}-${fy}`}>
          <Rect x={fx + 0.5} y={fy + 0.5} width={6} height={6} rx={1} fill="none" stroke="#161616" strokeWidth={1} />
          <Rect x={fx + 2} y={fy + 2} width={3} height={3} rx={0.5} fill="#161616" />
        </G>
      ))}
    </G>
  );
}

/** The four corners of a scanner's frame, drawn inside a square of `size`. */
export function ViewfinderCorners({
  size,
  color,
  strokeWidth = 4,
}: {
  size: number;
  color: string;
  strokeWidth?: number;
}) {
  return (
    <Svg width={size} height={size} viewBox="0 0 100 100" pointerEvents="none">
      <Path
        d="M3 24V13A10 10 0 0 1 13 3H24M76 3H87A10 10 0 0 1 97 13V24M97 76V87A10 10 0 0 1 87 97H76M24 97H13A10 10 0 0 1 3 87V76"
        fill="none"
        stroke={color}
        strokeWidth={(strokeWidth * 100) / size}
        strokeLinecap="round"
      />
    </Svg>
  );
}

/** The desktop's Phone access page showing its code, with a phone in front of it scanning the same code. */
export function PairArt({ width, height }: { width: number; height: number }) {
  const palette = usePalette();
  const line = palette.overlay;
  return (
    <Svg width={width} height={height} viewBox="0 0 320 196" pointerEvents="none">
      <Rect x={13} y={5} width={256} height={170} rx={14} fill={palette.surface} stroke={palette.borderStrong} />
      <Path d="M81 5V175" stroke={palette.border} />
      <Rect x={25} y={22} width={34} height={6} rx={3} fill={line} />
      <Rect x={25} y={40} width={42} height={6} rx={3} fill={line} />
      <Rect x={19} y={53} width={56} height={18} rx={6} fill={palette.raised} stroke={palette.border} />
      <Rect x={26} y={59} width={38} height={6} rx={3} fill={palette.muted} />
      <Rect x={25} y={78} width={30} height={6} rx={3} fill={line} />
      <Rect x={25} y={96} width={40} height={6} rx={3} fill={line} />

      <Rect x={97} y={22} width={62} height={7} rx={3.5} fill={palette.muted} />
      <Rect x={97} y={45} width={104} height={104} rx={10} fill="#ffffff" stroke={palette.border} />
      <Qr x={107} y={55} size={84} />

      <Rect x={212} y={43} width={92} height={150} rx={18} fill={palette.canvas} />
      <Rect x={216} y={47} width={84} height={142} rx={15} fill={palette.raised} stroke={palette.borderStrong} />
      <Rect x={246} y={54} width={24} height={5} rx={2.5} fill={line} />
      <Rect x={234} y={86} width={48} height={48} rx={5} fill="#ffffff" />
      <Qr x={239} y={91} size={38} />
      <Path
        d="M227 91V85A6 6 0 0 1 233 79H239M277 79H283A6 6 0 0 1 289 85V91M289 129V135A6 6 0 0 1 283 141H277M239 141H233A6 6 0 0 1 227 135V129"
        fill="none"
        stroke={palette.accent}
        strokeWidth={2.5}
        strokeLinecap="round"
      />
      <Rect x={230} y={163} width={56} height={14} rx={7} fill={palette.primary} />
    </Svg>
  );
}
