import { BUDDY_LOOKS, type BuddyLook } from "@zli-v2/contracts";

/**
 * The buddies' pixel bodies. Each is a small grid: B body, L light, D shade, S screen, A accent, G and K leaf,
 * W wisp, . empty. The eyes are drawn over it for each mood at the body's eye spots, so every body has the
 * same moods: idle, working (eyes on the work), thinking (eyes up), waiting (wide), done (happy), failed.
 */
type Body = {
  label: string;
  grid: readonly string[];
  /** The grid after a failure, for a body that changes shape (the sprout droops). */
  failed?: readonly string[];
  eyes: { left: number; right: number; y: number; ink: string };
  /** Its parts are a little see-through. */
  alpha?: number;
};

const DARK = "#16151a";

export const BODIES: Record<BuddyLook, Body> = {
  bot: {
    label: "Bot",
    grid: [
      "......AA......",
      "......DD......",
      "..BBBBBBBBBB..",
      ".BLLBBBBBBBBB.",
      ".BLSSSSSSSSSB.",
      "BBSSSSSSSSSSBB",
      "DBSSSSSSSSSSBD",
      "DBSSSSSSSSSSBD",
      ".BSSSSSSSSSSB.",
      ".BBSSSSSSSSBB.",
      ".BBBBBBBBBBBB.",
      "..DDDDDDDDDD..",
    ],
    eyes: { left: 5, right: 8, y: 6, ink: "#eafff4" },
  },
  blob: {
    label: "Blob",
    grid: [
      "....BBBBBB....",
      "..BBLLBBBBBB..",
      ".BLLBBBBBBBBB.",
      ".BLBBBBBBBBBB.",
      "BBBBBBBBBBBBBB",
      "BBBBBBBBBBBBBB",
      "BBBBBBBBBBBBBB",
      "BBBBBBBBBBBBDB",
      "BBBBBBBBBBBDDB",
      ".BBBBBBBBBBBB.",
      "..DDD....DDD..",
    ],
    eyes: { left: 5, right: 8, y: 5, ink: DARK },
  },
  critter: {
    label: "Critter",
    grid: [
      ".BB......BB.",
      ".BLB....BBB.",
      ".BBBBBBBBBB.",
      "BBLLBBBBBBBB",
      "BLBBBBBBBBBB",
      "BBBBBBBBBBBB",
      "BBBBBBBBBBBB",
      "BAABBBBBBAAB",
      "BBBBBBBBBBBB",
      "BBBBBBBBBBDB",
      ".BBBBBBBBDD.",
      "..DDDDDDDD..",
    ],
    eyes: { left: 4, right: 7, y: 5, ink: DARK },
  },
  ghost: {
    label: "Ghost",
    grid: [
      "...BBBBBB...",
      ".BBLLBBBBBB.",
      ".BLBBBBBBBB.",
      "BBBBBBBBBBBB",
      "BBBBBBBBBBBB",
      "BBBBBBBBBBBB",
      "BBBBBBBBBBBB",
      "BBBBBBBBBBBB",
      "BBBBBBBBBBDB",
      "BBBBBBBBBBDB",
      "BBBBBBBBBBDB",
      ".BBB.BBB.BB.",
    ],
    eyes: { left: 4, right: 7, y: 4, ink: DARK },
  },
  sprout: {
    label: "Sprout",
    grid: [
      "...GG..GG...",
      "..GGKGGKGG..",
      "....GKKG....",
      ".....KK.....",
      "..BBBBBBBB..",
      ".BLLBBBBBBB.",
      "BLLBBBBBBBBB",
      "BLBBBBBBBBBB",
      "BBBBBBBBBBBB",
      "BBBBBBBBBBBB",
      "BBBBBBBBBBBB",
      "BBBBBBBBBBDB",
      ".BBBBBBBBDD.",
      "..DDDDDDDD..",
    ],
    failed: ["............", "..GG....GG..", "..GKG..GKG..", "....GKKG...."],
    eyes: { left: 4, right: 7, y: 8, ink: DARK },
  },
  jelly: {
    label: "Jelly",
    grid: [
      "....BBBBBB....",
      "..BBLLBBBBBB..",
      ".BLLBBBBBBBBB.",
      ".BLBBBBBBBBBB.",
      "BBBBBBBBBBBBBB",
      "BBBBBBBBBBBBBB",
      "BBBBBBBBBBBBBB",
      "DBDDBDDBDDBDDB",
      ".W..W..W..W...",
      ".W...W.W...W..",
      "..W..W..W..W..",
      "..W...W.W...W.",
    ],
    eyes: { left: 5, right: 8, y: 4, ink: DARK },
    alpha: 0.92,
  },
};

export { BUDDY_LOOKS };

/** A body for a buddy made before bodies: the same one every time, and spread across the team. */
export function defaultLook(buddyId: string): BuddyLook {
  let hash = 0;
  for (const character of buddyId) hash = (hash * 31 + (character.codePointAt(0) ?? 0)) >>> 0;
  return BUDDY_LOOKS[hash % BUDDY_LOOKS.length] as BuddyLook;
}

/** The buddy's body: the one it picked, or its default. */
export function lookOf(buddy: { buddyId: string; look?: BuddyLook | undefined }): BuddyLook {
  return buddy.look ?? defaultLook(buddy.buddyId);
}

export type PixelMood = "idle" | "ack" | "working" | "thinking" | "waiting" | "done" | "failed" | "stopped";

/**
 * An eye is five pixels that slide between shapes, so a moving buddy turns one expression into the next. Each is
 * placed from the eye's own spot: x outward from the nose, so the two eyes mirror, and y down.
 */
export type EyeShape = readonly (readonly [out: number, down: number])[];
const eyeShape = (...pixels: [number, number][]): EyeShape => pixels;
export const EYES = {
  open: eyeShape([0, 0], [0, 0], [0, 1], [0, 1], [0, 1]),
  narrow: eyeShape([0, 0], [0, 0], [0, 0], [0, 0], [0, 0]),
  wide: eyeShape([0, -1], [0, -1], [0, 0], [0, 1], [0, 1]),
  happy: eyeShape([1, 0], [1, 0], [1, 0], [0, 1], [2, 1]),
  cross: eyeShape([0, -1], [2, -1], [1, 0], [0, 1], [2, 1]),
  shut: eyeShape([0, 1], [0, 1], [0, 1], [1, 1], [1, 1]),
};
/** Each mood's eyes, and where they look when nothing else decides it: at the work, or up in thought. */
export const EYES_FOR: Record<PixelMood, { shape: EyeShape; look: readonly [x: number, y: number] }> = {
  idle: { shape: EYES.open, look: [0, 0] },
  ack: { shape: EYES.open, look: [0, 0] },
  working: { shape: EYES.open, look: [1, 0] },
  thinking: { shape: EYES.narrow, look: [1, -1] },
  waiting: { shape: EYES.wide, look: [0, 0] },
  done: { shape: EYES.happy, look: [0, 0] },
  failed: { shape: EYES.cross, look: [0, 0] },
  stopped: { shape: EYES.shut, look: [0, 0] },
};

/** The eye pixels of a mood's still pose, each cell once. */
function eyePixels(eyes: Body["eyes"], mood: PixelMood): [number, number][] {
  const { shape, look } = EYES_FOR[mood];
  const pixels = new Map<string, [number, number]>();
  for (const [x, side] of [
    [eyes.left, -1],
    [eyes.right, 1],
  ] as const) {
    for (const [out, down] of shape) {
      const at: [number, number] = [x + side * out + look[0], eyes.y + down + look[1]];
      pixels.set(at.join(), at);
    }
  }
  return [...pixels.values()];
}

export function mix(hex: string, amount: number): string {
  const value = Number.parseInt(hex.slice(1), 16);
  const channel = (c: number) =>
    Math.max(0, Math.min(255, Math.round(amount < 0 ? c * (1 + amount) : c + (255 - c) * amount)));
  return `#${[value >> 16, (value >> 8) & 255, value & 255]
    .map((c) => channel(c).toString(16).padStart(2, "0"))
    .join("")}`;
}

/** The color with most of its life gone, for a failed buddy. A trace stays, so it is still that buddy. */
function drained(hex: string): string {
  const value = Number.parseInt(hex.slice(1), 16);
  const [r, g, b] = [value >> 16, (value >> 8) & 255, value & 255];
  const gray = 0.3 * r + 0.59 * g + 0.11 * b;
  return `#${[r, g, b]
    .map((c) =>
      Math.round((gray * 0.82 + c * 0.18) * 0.82)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

/** The grid size every body is drawn into: the same 32-unit box at every avatar size. */
export const BOX = 32;
/** The body's feet sit here in the box, where it squashes and leans from. */
export const FLOOR = 30;

/** How tall a body stands in a mood once it has settled. */
export const STANCE: Record<PixelMood, number> = {
  idle: 1,
  ack: 1,
  working: 1,
  thinking: 1,
  waiting: 1.05,
  done: 1,
  failed: 0.92,
  stopped: 0.95,
};
/** The width gives as the height takes, so a body keeps its size. */
export const widthAt = (height: number) => 1 - (height - 1) * 0.72;

export type Cell = { x: number; y: number; fill: string; opacity?: number | undefined };

/** Where a body's cells sit in the box, and the color of each. */
export function bodyCells(look: BuddyLook, color: string, failed: boolean, grid: readonly string[]): Cell[] {
  const tone = failed ? drained : (hex: string) => hex;
  const alpha = BODIES[look].alpha;
  const fill: Record<string, string> = {
    B: tone(color),
    H: tone(mix(color, 0.16)),
    E: tone(mix(color, -0.14)),
    L: tone(mix(color, 0.42)),
    D: tone(mix(color, -0.32)),
    W: tone(mix(color, 0.22)),
    S: "#17181c",
    A: tone(look === "bot" ? mix(color, 0.5) : "#ff9db8"),
    G: tone("#7ad66a"),
    K: tone("#3f9a45"),
  };
  const empty = (x: number, y: number) => (grid[y]?.[x] ?? ".") === ".";
  const cells: Cell[] = [];
  grid.forEach((row, y) => {
    [...row].forEach((c, x) => {
      if (c === ".") return;
      // The body is lit from the top left: its upper rim catches light, its right side turns away.
      const lit = c !== "B" ? c : empty(x + 1, y) ? "E" : y > 0 && empty(x, y - 1) ? "H" : c;
      cells.push({
        x,
        y,
        fill: fill[lit] ?? color,
        opacity: alpha && c !== "S" ? (c === "W" ? alpha - 0.25 : alpha) : undefined,
      });
    });
  });
  return cells;
}

/** The body's grid placed in the box: how big a cell is and where the top left one starts. */
export function bodyFrame(look: BuddyLook): { scale: number; left: number; top: number } {
  const { grid } = BODIES[look];
  const width = grid[0]?.length ?? 12;
  const scale = Math.min(28 / width, 28 / grid.length);
  return { scale, left: (BOX - width * scale) / 2, top: FLOOR - grid.length * scale };
}

/**
 * A buddy's pixel body in its color and mood, as SVG parts for a 32-unit box. Plain SVG with inline colors, so it
 * also draws outside the page (notification icons). This is the settled pose; buddyStage.ts draws the moving one.
 */
export function PixelBody({ look, color, mood }: { look: BuddyLook; color: string; mood: PixelMood }) {
  const body = BODIES[look];
  const failed = mood === "failed";
  const grid = failed && body.failed ? [...body.failed, ...body.grid.slice(body.failed.length)] : body.grid;
  const { scale, left, top } = bodyFrame(look);
  return (
    <g transform={`translate(${left} ${top}) scale(${scale})`} shapeRendering="crispEdges">
      {bodyCells(look, color, failed, grid).map(({ x, y, fill, opacity }) => (
        <rect key={`${x}-${y}`} x={x} y={y} width={1.02} height={1.02} fill={fill} fillOpacity={opacity} />
      ))}
      <g className="buddy-eyes">
        {eyePixels(body.eyes, mood).map(([x, y]) => (
          <rect key={`e${x}-${y}`} x={x} y={y} width={1.02} height={1.02} fill={body.eyes.ink} />
        ))}
      </g>
    </g>
  );
}
