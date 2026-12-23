/**
 * The chat background. Four drawn looks share one color (the theme accent unless the person picks one):
 * a moon over dark water (Sea), ordered-dither ridges (Dither), a tick ring in the corner (Dial), and a
 * ringed planet among stars (Orbit). Dial keeps the reading column clear; the others cover the whole panel
 * and only grow quieter there. A fifth look shows the person's own picture as a photo, blurred, dithered, in
 * halftone, or in ASCII characters. The canvas stays transparent outside its marks, so the theme's surface
 * shows through.
 *
 * The drawn looks can move while the agent works. Every movement is a function of `phase`, which runs from
 * 0 to 2π and loops, and every look at phase 0 is its still frame, so motion can come to rest on it. A
 * picture in ASCII ripples around the pointer instead (`paintAsciiRipple`).
 */

export type BackdropStyle = "sea" | "dither" | "dial" | "orbit" | "image" | "off";
export type ImageEffect = "photo" | "blur" | "dither" | "halftone" | "ascii";

export const BACKDROP_STYLES: readonly BackdropStyle[] = ["sea", "dither", "dial", "orbit", "image", "off"];
export const IMAGE_EFFECTS: readonly ImageEffect[] = ["photo", "blur", "dither", "halftone", "ascii"];
export const DEFAULT_BACKDROP_STYLE: BackdropStyle = "off";
export const DEFAULT_IMAGE_EFFECT: ImageEffect = "photo";
export const DEFAULT_BACKDROP_INTENSITY = 60;

export const BACKDROP_NAMES: Record<BackdropStyle, string> = {
  sea: "Sea",
  dither: "Dither",
  dial: "Dial",
  orbit: "Orbit",
  image: "Image",
  off: "Off",
};

export const IMAGE_EFFECT_NAMES: Record<ImageEffect, string> = {
  photo: "Photo",
  blur: "Blur",
  dither: "Dither",
  halftone: "Halftone",
  ascii: "ASCII",
};

/** Colors offered next to "Theme" in Settings. Each reads on both dark and light surfaces. */
export const BACKDROP_SWATCHES: readonly { name: string; hex: string }[] = [
  { name: "Blue", hex: "#4a6fdc" },
  { name: "Violet", hex: "#8b5cf6" },
  { name: "Teal", hex: "#14b8a6" },
  { name: "Green", hex: "#22c55e" },
  { name: "Amber", hex: "#f59e0b" },
  { name: "Rose", hex: "#f43f5e" },
  { name: "Silver", hex: "#c8c8d0" },
];

export type Rgb = readonly [number, number, number];

export function isBackdropStyle(value: unknown): value is BackdropStyle {
  return BACKDROP_STYLES.includes(value as BackdropStyle);
}

/** Looks that were replaced, and the new look closest to each. */
const RENAMED_STYLES: Readonly<Record<string, BackdropStyle>> = {
  contour: "sea",
  glow: "sea",
  aurora: "sea",
  mesh: "sea",
  silk: "sea",
  dots: "orbit",
  halftone: "orbit",
  wave: "orbit",
};

/** A saved style, with the looks that were replaced mapped to their closest new look. */
export function migrateBackdropStyle(value: unknown): BackdropStyle {
  if (isBackdropStyle(value)) return value;
  if (typeof value === "string" && Object.hasOwn(RENAMED_STYLES, value)) {
    return RENAMED_STYLES[value] ?? DEFAULT_BACKDROP_STYLE;
  }
  return DEFAULT_BACKDROP_STYLE;
}

export function isImageEffect(value: unknown): value is ImageEffect {
  return IMAGE_EFFECTS.includes(value as ImageEffect);
}

export function clampIntensity(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_BACKDROP_INTENSITY;
  return Math.round(Math.min(100, Math.max(0, value)));
}

/** A `#rrggbb` color, lower-cased, or undefined for anything else. */
export function normalizeHex(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^#?([0-9a-f]{6})$/iu.exec(value.trim());
  return match?.[1] ? `#${match[1].toLowerCase()}` : undefined;
}

export function hexToRgb(hex: string): Rgb | undefined {
  const normalized = normalizeHex(hex);
  if (!normalized) return undefined;
  const n = Number.parseInt(normalized.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Reads any CSS color the canvas understands into red, green, and blue. */
export function parseColor(ctx: CanvasRenderingContext2D, color: string, fallback: Rgb): Rgb {
  const hex = hexToRgb(color);
  if (hex) return hex;
  ctx.fillStyle = "#000";
  ctx.fillStyle = color;
  const normalized = String(ctx.fillStyle);
  const fromCanvas = hexToRgb(normalized);
  if (fromCanvas) return fromCanvas;
  const rgb = /rgba?\((\d+),\s*(\d+),\s*(\d+)/u.exec(normalized);
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  return fallback;
}

const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];
const TAU = Math.PI * 2;

/** `color` moved `amount` of the way toward `toward`. */
function mix(color: Rgb, toward: Rgb, amount: number): Rgb {
  return [
    Math.round(color[0] + (toward[0] - color[0]) * amount),
    Math.round(color[1] + (toward[1] - color[1]) * amount),
    Math.round(color[2] + (toward[2] - color[2]) * amount),
  ];
}

function rgba([r, g, b]: Rgb, alpha: number): string {
  return `rgba(${r},${g},${b},${Math.max(0, Math.min(1, alpha)).toFixed(3)})`;
}

/** 4x4 Bayer thresholds, for a dithered picture. */
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16);

/** 8x8 Bayer thresholds, so the Dither look reads as fine and even rather than blotchy. */
const BAYER8 = [
  0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36, 14, 46, 6, 38, 60, 28, 52, 20, 62, 30, 54,
  22, 3, 35, 11, 43, 1, 33, 9, 41, 51, 19, 59, 27, 49, 17, 57, 25, 15, 47, 7, 39, 13, 45, 5, 37, 63, 31, 55, 23, 61, 29,
  53, 21,
].map((v) => (v + 0.5) / 64);

/**
 * The strength the looks were tuned at (the default intensity of 60). Every alpha is scaled by
 * `strength / TUNED_STRENGTH`, so the slider makes the marks fainter or stronger from there.
 */
const TUNED_STRENGTH = 0.25 + 0.6 * 1.1;

type Paint = {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  color: Rgb;
  /** Alpha multiplier from the strength slider, 1 at the default. */
  gain: number;
  /** The surface under the canvas is dark. */
  dark: boolean;
  /** Where the motion is, 0 to 2π; 0 is the still frame. */
  phase: number;
};

/*
 * Gradients and scratch buffers are made once per canvas and reused across frames while nothing but the
 * phase changes, so a moving look allocates almost nothing per frame.
 */
type Scratch = { key: string; gradients: Map<string, CanvasGradient> };
const scratch = new WeakMap<CanvasRenderingContext2D, Scratch>();

function scratchFor(ctx: CanvasRenderingContext2D, key: string): Scratch {
  let entry = scratch.get(ctx);
  if (!entry || entry.key !== key) {
    entry = { key, gradients: new Map() };
    scratch.set(ctx, entry);
  }
  return entry;
}

function cachedGradient(paint: Paint, id: string, make: () => CanvasGradient): CanvasGradient {
  const { gradients } = scratchFor(paint.ctx, sceneKey(paint));
  let gradient = gradients.get(id);
  if (!gradient) {
    gradient = make();
    gradients.set(id, gradient);
  }
  return gradient;
}

function sceneKey({ width, height, color, gain, dark }: Paint): string {
  return `${width}x${height}|${color.join(",")}|${gain}|${dark ? 1 : 0}`;
}

/** The widest stretch of the chat the reading column's clear area is shaped for (a 720px column at 62%). */
const COLUMN_FRAME = 1160;

/**
 * The clear area around the reading column: a circle centered a little above the middle, so the column
 * and the top of the message box stay calm. It is sized from the column's stretch of the chat, not the
 * whole width, so a wide chat still clears just the column.
 */
export function clearArea(width: number, height: number, inner: number, outer: number) {
  const frame = Math.min(width, COLUMN_FRAME);
  return {
    x: width / 2,
    y: height * 0.42,
    inner: Math.min(frame, height) * inner,
    outer: Math.max(frame, height) * outer,
  };
}

/** How much of a look shows at a point: 0.08 inside the clear area, rising to all of it at the outer edge. */
export function clearAlpha(x: number, y: number, width: number, height: number, inner = 0.18, outer = 0.62): number {
  const area = clearArea(width, height, inner, outer);
  const distance = Math.hypot(x - area.x, y - area.y);
  if (distance <= area.inner) return 0.08;
  if (distance >= area.outer) return 1;
  return 0.08 + (0.92 * (distance - area.inner)) / (area.outer - area.inner);
}

/** Fades whatever was drawn toward the reading column, following `clearAlpha`. */
function keepCenterClear(paint: Paint, inner: number, outer: number) {
  const { ctx, width, height } = paint;
  const mask = cachedGradient(paint, `clear${inner},${outer}`, () => {
    const area = clearArea(width, height, inner, outer);
    const gradient = ctx.createRadialGradient(area.x, area.y, area.inner, area.x, area.y, area.outer);
    gradient.addColorStop(0, "rgba(0,0,0,.08)");
    gradient.addColorStop(1, "rgba(0,0,0,1)");
    return gradient;
  });
  ctx.globalCompositeOperation = "destination-in";
  ctx.fillStyle = mask;
  ctx.fillRect(0, 0, width, height);
  ctx.globalCompositeOperation = "source-over";
}

/** Ridge heights are worked out every this many cells and blended between, since the slopes are long and smooth. */
const RIDGE_STEP = 8;
/** The share of each slope, just past its crest, that falls back to the sparse dots. */
const RIDGE_FALL = 0.035;
/** The least a slope shows, so every part of the panel keeps some dots. */
const RIDGE_FLOOR = 0.09;

/** The length one unit of the ridges covers, so a small tile still shows a few and a wide chat is not crowded. */
function ridgeUnit(width: number, height: number): number {
  return Math.max(520, Math.min(1100, Math.sqrt(width * height)));
}

/** The height of the Dither landscape at a point. Each whole number crossed is one ridge; the phase sways them. */
export function ditherHeight(x: number, y: number, phase = 0): number {
  const sway = Math.sin(phase);
  const across = Math.sin(x * 2.4 + 1.1 * Math.sin(y * 2.1 + 0.4 * sway));
  const down = Math.sin(y * 2.9 + 1.2 * Math.sin(x * 1.7 + 1));
  return 10 + 1.7 * (across + down + 0.4 * Math.sin(x * 5 + y * 4)) + 0.12 * sway;
}

/** How dense the dots are at a height, 0 to 1: sparse at the foot of a slope, densest at its crest. */
export function ditherShade(height: number): number {
  const along = height - Math.floor(height);
  const rise = along < RIDGE_FALL ? 1 - along / RIDGE_FALL : along * along * (0.4 + 0.6 * along);
  return RIDGE_FLOOR + 0.79 * rise;
}

type DitherBuffers = {
  cols: number;
  rows: number;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  image: ImageData;
  pixels: Uint32Array;
  /** Ridge heights along the top and bottom of the band of rows being filled. */
  above: Float32Array;
  below: Float32Array;
};
let ditherBuffers: DitherBuffers | undefined;

function ditherBuffersFor(cols: number, rows: number): DitherBuffers | undefined {
  if (ditherBuffers && ditherBuffers.cols === cols && ditherBuffers.rows === rows) return ditherBuffers;
  if (typeof document === "undefined") return undefined;
  const canvas = document.createElement("canvas");
  canvas.width = cols;
  canvas.height = rows;
  const ctx = canvas.getContext("2d");
  if (!ctx) return undefined;
  const image = ctx.createImageData(cols, rows);
  ditherBuffers = {
    cols,
    rows,
    canvas,
    ctx,
    image,
    pixels: new Uint32Array(image.data.buffer),
    above: new Float32Array(Math.ceil(cols / RIDGE_STEP) + 1),
    below: new Float32Array(Math.ceil(cols / RIDGE_STEP) + 1),
  };
  return ditherBuffers;
}

/** A color and alpha packed the way ImageData stores a pixel on a little-endian machine. */
function packPixel([r, g, b]: Rgb, alpha: number): number {
  const a = Math.round(255 * Math.max(0, Math.min(1, alpha)));
  return ((a << 24) | (b << 16) | (g << 8) | r) >>> 0;
}

/**
 * Writes one pixel per dither cell into a small canvas, draws it up without smoothing, and cuts any
 * gaps between cells, so it looks like separate squares without a fill call per square.
 */
function paintDitherCells(paint: Paint, cell: number, fill: (buffers: DitherBuffers) => void, gap = 0.6): void {
  const { ctx, width, height } = paint;
  const cols = Math.ceil(width / cell);
  const rows = Math.ceil(height / cell);
  const buffers = ditherBuffersFor(cols, rows);
  if (!buffers) return;
  buffers.pixels.fill(0);
  fill(buffers);
  buffers.ctx.putImageData(buffers.image, 0, 0);
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(buffers.canvas, 0, 0, cols * cell, rows * cell);
  if (gap > 0) {
    ctx.globalCompositeOperation = "destination-out";
    ctx.fillStyle = "#000";
    ctx.beginPath();
    for (let col = 1; col <= cols; col++) ctx.rect(col * cell - gap, 0, gap, height);
    for (let row = 1; row <= rows; row++) ctx.rect(0, row * cell - gap, width, gap);
    ctx.fill();
  }
  ctx.restore();
}

/** Fills the panel with ridges in ordered-dither pixels of two tones. */
function drawRidges(paint: Paint) {
  const { width, height, color, dark, gain, phase } = paint;
  const cell = 3;
  const unit = ridgeUnit(width, height) / cell;
  const base = packPixel(color, 0.42 * gain);
  const strong = packPixel(mix(color, WHITE, dark ? 0.35 : 0.15), 0.8 * gain);
  paintDitherCells(paint, cell, ({ cols, rows, pixels, above, below }) => {
    const measureRow = (into: Float32Array, row: number) => {
      for (let i = 0; i < into.length; i++) into[i] = ditherHeight((i * RIDGE_STEP) / unit, row / unit, phase);
    };
    for (let row = 0; row < rows; row++) {
      const down = (row % RIDGE_STEP) / RIDGE_STEP;
      if (down === 0) {
        if (row === 0) measureRow(above, 0);
        else above.set(below);
        measureRow(below, row + RIDGE_STEP);
      }
      const bayerRow = (row % 8) * 8;
      let left = 0;
      let slope = 0;
      for (let col = 0; col < cols; col++) {
        const across = col % RIDGE_STEP;
        if (across === 0) {
          const i = col / RIDGE_STEP;
          const a = above[i] ?? 0;
          const b = above[i + 1] ?? a;
          left = a + ((below[i] ?? a) - a) * down;
          slope = (b + ((below[i + 1] ?? b) - b) * down - left) / RIDGE_STEP;
        }
        const shade = ditherShade(left + slope * across);
        const threshold = BAYER8[bayerRow + (col % 8)] ?? 1;
        if (shade <= threshold) continue;
        pixels[row * cols + col] = shade - 0.62 > threshold * 0.38 ? strong : base;
      }
    }
  });
}

/** Half the reading column, and how far past it a full-panel look takes to reach full strength. */
const COLUMN_HALF = 360;
const COLUMN_FADE = 200;

/** Fades a full-panel look to `quiet` of its strength behind the reading column. */
function quietColumn(paint: Paint, quiet: number) {
  const { ctx, width, height } = paint;
  const mask = cachedGradient(paint, `column${quiet}`, () => {
    const reach = COLUMN_HALF + COLUMN_FADE;
    const gradient = ctx.createLinearGradient(width / 2 - reach, 0, width / 2 + reach, 0);
    const fade = COLUMN_FADE / (2 * reach);
    gradient.addColorStop(0, "#000");
    gradient.addColorStop(fade, rgba(BLACK, quiet));
    gradient.addColorStop(1 - fade, rgba(BLACK, quiet));
    gradient.addColorStop(1, "#000");
    return gradient;
  });
  ctx.globalCompositeOperation = "destination-in";
  ctx.fillStyle = mask;
  ctx.fillRect(0, 0, width, height);
  ctx.globalCompositeOperation = "source-over";
}

/** How much of the ridges shows behind the reading column. */
const DITHER_QUIET = 0.3;

/** Dither: ridges over the whole chat, quieter behind the reading column but never cut away. */
function drawDither(paint: Paint) {
  drawRidges(paint);
  quietColumn(paint, DITHER_QUIET);
}

/** Ticks on the Dial ring, a quarter turn from the bottom edge up to the right edge. */
const DIAL_TICKS = 120;
/** The first tick drawn. Earlier ones lie almost flat along the bottom edge and read as a stray cluster. */
export const DIAL_FIRST_TICK = 9;

/** The angle of a Dial tick, from π (pointing left along the bottom edge) to 1.5π (straight up). */
export function dialTickAngle(index: number, count = DIAL_TICKS): number {
  return Math.PI + (index / count) * Math.PI * 0.5;
}

/** Dial: a large tick ring from the reasoning knob, half out of frame in the corner, part of it lit. A bright head runs along it. */
function drawDial(paint: Paint) {
  const { ctx, width: w, height: h, color, dark, gain, phase } = paint;
  const cx = w;
  const cy = h;
  const radius = h * 0.62;
  const ink = dark ? WHITE : BLACK;
  const glow = cachedGradient(paint, "dial", () => {
    const gradient = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius * 1.1);
    gradient.addColorStop(0, rgba(color, (dark ? 0.2 : 0.12) * gain));
    gradient.addColorStop(1, rgba(color, 0));
    return gradient;
  });
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, w, h);
  // The lit arc grows and shrinks a little, and a head sweeps the ring twice per loop.
  const litUntil = 64 + Math.round(10 * Math.sin(phase));
  const sweep = ((phase / TAU) * 2) % 1;
  const head = DIAL_FIRST_TICK - 12 + sweep * (DIAL_TICKS - DIAL_FIRST_TICK + 24);
  const headStrength = Math.sin(Math.PI * sweep);
  ctx.lineCap = "round";
  const tick = (i: number, inner: number, outer: number) => {
    const t = dialTickAngle(i);
    const c = Math.cos(t);
    const s = Math.sin(t);
    ctx.moveTo(cx + c * inner, cy + s * inner);
    ctx.lineTo(cx + c * outer, cy + s * outer);
  };
  // Four batches: lit or not, major or minor.
  for (const lit of [false, true]) {
    for (const major of [false, true]) {
      ctx.beginPath();
      for (let i = DIAL_FIRST_TICK; i < DIAL_TICKS; i++) {
        if (i < litUntil !== lit || (i % 10 === 0) !== major) continue;
        tick(i, radius - (major ? 34 : 18), radius);
      }
      ctx.strokeStyle = lit ? rgba(color, (major ? 0.95 : 0.75) * gain) : rgba(ink, (major ? 0.28 : 0.16) * gain);
      ctx.lineWidth = major ? 2.4 : 1.4;
      ctx.stroke();
    }
  }
  if (headStrength > 0.01) {
    const bright = mix(color, WHITE, dark ? 0.35 : 0.15);
    for (let i = Math.max(DIAL_FIRST_TICK, Math.floor(head - 12)); i < Math.min(DIAL_TICKS, head + 12); i++) {
      const near = 1 - Math.abs(i - head) / 12;
      if (near <= 0) continue;
      const major = i % 10 === 0;
      ctx.beginPath();
      tick(i, radius - (major ? 34 : 18), radius);
      ctx.strokeStyle = rgba(bright, near * headStrength * 0.7 * gain);
      ctx.lineWidth = major ? 2.4 : 1.4;
      ctx.stroke();
    }
  }
  const innerRadius = radius * 0.74;
  ctx.beginPath();
  for (let i = Math.ceil(DIAL_FIRST_TICK / 2); i < 60; i++) {
    const t = dialTickAngle(i, 60);
    ctx.moveTo(cx + Math.cos(t) * (innerRadius - 8), cy + Math.sin(t) * (innerRadius - 8));
    ctx.lineTo(cx + Math.cos(t) * innerRadius, cy + Math.sin(t) * innerRadius);
  }
  ctx.strokeStyle = rgba(ink, 0.07 * gain);
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.lineCap = "butt";
  keepCenterClear(paint, 0.08, 0.55);
}

/** A repeatable random number from 0 to 1 for a pair of whole numbers. */
function hash(i: number, j: number): number {
  let n = (Math.imul(i, 374761393) + Math.imul(j, 668265263)) | 0;
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

const smooth = (t: number) => t * t * (3 - 2 * t);

/** Smooth noise from 0 to 1. Across, it repeats every `period`, so a turning planet has no seam. */
function noise(x: number, y: number, period: number): number {
  const i = Math.floor(x);
  const j = Math.floor(y);
  const u = smooth(x - i);
  const v = smooth(y - j);
  const a = ((i % period) + period) % period;
  const b = (a + 1) % period;
  const top = hash(a, j) * (1 - u) + hash(b, j) * u;
  const bottom = hash(a, j + 1) * (1 - u) + hash(b, j + 1) * u;
  return top * (1 - v) + bottom * v;
}

/** The pixel looks' squares: smaller than Dither's and without gaps, so edges stay sharp. */
const PIXEL_CELL = 2;

/** The square size and colors the pixel looks (Orbit and Sea) share. */
function pixelTones({ ctx, color, dark, gain }: Paint) {
  // Whole device pixels per square, so a fractional display scale draws them all the same size.
  const scale = ctx.getTransform().a || 1;
  return {
    cell: Math.max(1, Math.round(PIXEL_CELL * scale)) / scale,
    base: packPixel(mix(color, WHITE, dark ? 0.08 : 0), 0.5 * gain),
    strong: packPixel(mix(color, WHITE, dark ? 0.45 : 0.08), 0.85 * gain),
    star: mix(color, WHITE, dark ? 0.6 : 0.1),
  };
}

/** Cells along each side of the blocks that hold one star each. */
const STAR_BLOCK = 24;

type Star = { cell: number; alpha: number; offset: number };

/** One star in most blocks of cells, so they spread evenly and stay put while the panel resizes. */
function scatterStars(cols: number, rows: number, gain: number, isSky: (col: number, row: number) => boolean): Star[] {
  const stars: Star[] = [];
  for (let blockRow = 0; blockRow * STAR_BLOCK < rows; blockRow++) {
    for (let blockCol = 0; blockCol * STAR_BLOCK < cols; blockCol++) {
      if (hash(blockCol, blockRow) < 0.2) continue;
      const col = Math.floor((blockCol + hash(blockCol, blockRow + 501)) * STAR_BLOCK);
      const row = Math.floor((blockRow + hash(blockCol + 501, blockRow)) * STAR_BLOCK);
      if (col >= cols || row >= rows || !isSky(col, row)) continue;
      const alpha = (0.2 + 0.7 * hash(blockCol + 77, blockRow) ** 2) * gain;
      stars.push({ cell: row * cols + col, alpha, offset: hash(blockCol, blockRow + 77) * TAU });
    }
  }
  return stars;
}

function twinkle(pixels: Uint32Array, stars: readonly Star[], color: Rgb, phase: number): void {
  for (const star of stars) {
    pixels[star.cell] = packPixel(color, star.alpha * (0.6 + 0.4 * Math.sin(phase * 3 + star.offset)));
  }
}

/** How much of the planet and rings shows behind the reading column. */
const ORBIT_QUIET = 0.26;
/** The rings: their tilt, how flat they lie, and where they start and end in planet radiuses. */
const RING_COS_TILT = Math.cos(-0.42);
const RING_SIN_TILT = Math.sin(-0.42);
const RING_FLATNESS = 0.2;
const RING_FROM = 1.35;
const RING_TO = 5.2;
/** Where the light comes from: the upper right, so the planet's night side faces the text. */
const LIGHT = [0.6, -0.5, 0.62] as const;

const CLOUD_COLS = 256;
const CLOUD_ROWS = 128;
/** The cloud map goes this many times around the planet, so one loop of the motion is a slow third of a turn. */
const CLOUD_REPEAT = 3;
let cloudMap: Float32Array | undefined;

/** The planet's clouds, 0 to 1: bands along its turn, bent and broken up. */
function clouds(): Float32Array {
  if (cloudMap) return cloudMap;
  cloudMap = new Float32Array(CLOUD_COLS * CLOUD_ROWS);
  for (let row = 0; row < CLOUD_ROWS; row++) {
    const y = row / CLOUD_ROWS;
    for (let col = 0; col < CLOUD_COLS; col++) {
      const x = col / CLOUD_COLS;
      const bend = noise(x * 4, y * 6, 4);
      const bands = noise(x * 2, y * 17 + bend * 1.8, 2);
      const wisps = noise(x * 9, y * 44 + bend * 5, 9);
      cloudMap[row * CLOUD_COLS + col] = 0.7 * bands + 0.3 * wisps;
    }
  }
  return cloudMap;
}

/** Where the planet sits: whole, against the right edge, clear of the reading column once the chat is wide enough. */
export function orbitPlanet(width: number, height: number) {
  const radius = Math.max(84, Math.min(height * 0.27, width * 0.15));
  return { x: width - radius * 1.14, y: height * 0.36, radius };
}

/** How dense the rings are at a distance from the planet's center, in planet radiuses. 0 outside them. */
export function ringDensity(distance: number): number {
  if (distance <= RING_FROM || distance >= RING_TO) return 0;
  // The dark gap that splits the inner rings from the outer ones.
  if (distance > 2.18 && distance < 2.34) return 0;
  const out = (distance - RING_FROM) / (RING_TO - RING_FROM);
  const wide = 0.25 + 0.75 * noise(distance * 7, 3, 64);
  const fine = 0.35 + 0.65 * noise(distance * 26, 8, 256);
  return 0.85 * wide * fine * (1 - out) ** 0.8;
}

const RING_STEPS_OUT = 1024;
let ringTable: Float32Array | undefined;

/** `ringDensity` at even steps out to the rings' edge, since a resize looks it up for every cell. */
function ringDensities(): Float32Array {
  ringTable ??= Float32Array.from({ length: RING_STEPS_OUT }, (_, i) => ringDensity((i * RING_TO) / RING_STEPS_OUT));
  return ringTable;
}

type OrbitScene = {
  key: string;
  /** Everything that never moves: the rings and the planet's thin air. */
  still: Uint32Array;
  /** The planet's cells, and for each its light, its outline, its place on the cloud map, and the ring in front of it. */
  cells: Uint32Array;
  light: Float32Array;
  rim: Float32Array;
  around: Float32Array;
  cloudRow: Uint16Array;
  ring: Float32Array;
  stars: Star[];
};
const orbitScenes = new WeakMap<CanvasRenderingContext2D, OrbitScene>();

/** Works out the parts of Orbit that stay the same from frame to frame. */
function orbitScene(paint: Paint, cell: number, cols: number, rows: number, base: number, strong: number): OrbitScene {
  const { ctx, width, height, gain } = paint;
  const key = `${sceneKey(paint)}|${cell}`;
  const known = orbitScenes.get(ctx);
  if (known?.key === key) return known;
  const planet = orbitPlanet(width, height);
  const still = new Uint32Array(cols * rows);
  const side = Math.ceil((2 * planet.radius) / cell) + 2;
  const most = side * side;
  const cells = new Uint32Array(most);
  const light = new Float32Array(most);
  const rim = new Float32Array(most);
  const around = new Float32Array(most);
  const cloudRow = new Uint16Array(most);
  const ring = new Float32Array(most);
  let count = 0;
  const densities = ringDensities();
  for (let row = 0; row < rows; row++) {
    const dy = (row * cell - planet.y) / planet.radius;
    for (let col = 0; col < cols; col++) {
      const dx = (col * cell - planet.x) / planet.radius;
      const index = row * cols + col;
      const along = dx * RING_COS_TILT + dy * RING_SIN_TILT;
      const across = dy * RING_COS_TILT - dx * RING_SIN_TILT;
      const flat = across / RING_FLATNESS;
      const density = densities[Math.floor((Math.sqrt(along * along + flat * flat) / RING_TO) * RING_STEPS_OUT)] ?? 0;
      const distance = Math.sqrt(dx * dx + dy * dy);
      if (distance < 1) {
        const dz = Math.sqrt(1 - distance * distance);
        cells[count] = index;
        light[count] = Math.max(0, dx * LIGHT[0] + dy * LIGHT[1] + dz * LIGHT[2]) ** 1.2;
        // A thin outline all the way around, so the night side still reads as part of a globe.
        rim[count] = 0.05 + 0.4 * Math.max(0, (distance - 0.95) / 0.05);
        around[count] = (Math.atan2(along, dz) / TAU) * CLOUD_REPEAT * CLOUD_COLS + CLOUD_COLS * 4;
        cloudRow[count] = Math.min(CLOUD_ROWS - 1, Math.floor(((across + 1) / 2) * CLOUD_ROWS));
        // Only the near half of the rings passes in front.
        ring[count] = across > 0 ? density : 0;
        count++;
        continue;
      }
      // The rings stop just short of the planet they pass behind, which keeps its edge crisp.
      let shade = across < 0 && distance < 1.05 ? 0 : density;
      if (distance < 1.3) {
        const facing = Math.max(0, (dx * LIGHT[0] + dy * LIGHT[1]) / distance);
        shade = Math.max(shade, 0.3 * facing * Math.exp((1 - distance) * 20));
      }
      const threshold = BAYER8[(row % 8) * 8 + (col % 8)] ?? 1;
      if (shade > threshold) still[index] = shade > 0.62 ? strong : base;
    }
  }
  const stars = scatterStars(cols, rows, gain, (col, row) => {
    const away = Math.hypot(col * cell - planet.x, row * cell - planet.y);
    return away >= planet.radius && !still[row * cols + col];
  });
  const scene: OrbitScene = {
    key,
    still,
    cells: cells.slice(0, count),
    light: light.slice(0, count),
    rim: rim.slice(0, count),
    around: around.slice(0, count),
    cloudRow: cloudRow.slice(0, count),
    ring: ring.slice(0, count),
    stars,
  };
  orbitScenes.set(ctx, scene);
  return scene;
}

/** Orbit: a ringed planet beside the chat, its rings sweeping across the whole panel, among stars. */
function drawOrbit(paint: Paint) {
  const { phase } = paint;
  const { cell, base, strong, star } = pixelTones(paint);
  const map = clouds();
  const turn = (phase / TAU) * CLOUD_COLS;
  paintDitherCells(
    paint,
    cell,
    ({ cols, rows, pixels }) => {
      const scene = orbitScene(paint, cell, cols, rows, base, strong);
      pixels.set(scene.still);
      const { cells, light, rim, around, cloudRow, ring } = scene;
      for (let i = 0; i < cells.length; i++) {
        const index = cells[i] ?? 0;
        const col = index % cols;
        const row = (index - col) / cols;
        const threshold = BAYER8[(row % 8) * 8 + (col % 8)] ?? 1;
        const cloud = map[(cloudRow[i] ?? 0) * CLOUD_COLS + (Math.floor((around[i] ?? 0) - turn) % CLOUD_COLS)] ?? 0;
        const front = ring[i] ?? 0;
        const surface = (rim[i] ?? 0) + (light[i] ?? 0) * (0.42 + 0.62 * cloud);
        const shade = front > 0 ? Math.max(front, surface * 0.45) : surface;
        if (shade > threshold) pixels[index] = shade - 0.5 > threshold * 0.5 ? strong : base;
      }
      twinkle(pixels, scene.stars, star, phase);
    },
    0,
  );
  quietColumn(paint, ORBIT_QUIET);
}

/** How much of the sea shows behind the reading column. */
const SEA_QUIET = 0.23;
/** Where the water meets the sky, as a share of the height. */
const SEA_HORIZON = 0.46;
/** Height of one row of waves in pixels: at the horizon, and how much taller it is by the bottom edge. */
const WAVE_FAR = 4;
const WAVE_GROWS = 17;
/** One loop of the motion rolls the light down the water this many times. */
const SEA_ROLLS = 3;
const SINE = Float32Array.from({ length: 256 }, (_, i) => Math.sin((i * TAU) / 256));

/** Smooth noise along one line, 0 to 1. Each `line` is a different one. */
function lineNoise(x: number, line: number): number {
  const i = Math.floor(x);
  const t = smooth(x - i);
  return hash(i, line) * (1 - t) + hash(i + 1, line) * t;
}

/** Where the moon hangs: in the upper right, clear of the reading column once the chat is wide enough. */
export function seaMoon(width: number, height: number) {
  const radius = Math.max(34, Math.min(height * 0.12, width * 0.078));
  return { x: width - radius * 1.75, y: height * SEA_HORIZON * 0.5, radius };
}

/** Which row of waves a depth falls in, counting from the horizon; the fraction is the place within the row. */
export function waveRow(depth: number, waterHeight: number): number {
  return (waterHeight / WAVE_GROWS) * Math.log(1 + (WAVE_GROWS / WAVE_FAR) * depth);
}

type SeaScene = {
  key: string;
  /** Everything that never moves: the moon, its glow, and the clouds. */
  still: Uint32Array;
  /** For every water cell from `firstRow` down: how high the wave stands, how much light it can catch, its turn. */
  firstRow: number;
  crest: Float32Array;
  catches: Float32Array;
  turn: Uint8Array;
  stars: Star[];
};
const seaScenes = new WeakMap<CanvasRenderingContext2D, SeaScene>();

/** The moon's face, 0 to 1: bright, with a few soft dark seas and a slightly darker edge. */
function moonFace(dx: number, dy: number): number {
  const wide = noise(dx * 1.6 + 21, dy * 1.6 + 8, 64);
  const seas = 0.5 * wide + 0.3 * noise(dx * 4 + 9, dy * 4 + 1, 64) + 0.2 * noise(dx * 10 + 30, dy * 10 + 4, 64);
  const dark = smooth(Math.max(0, Math.min(1, (seas - 0.4) / 0.3)));
  return 0.97 - 0.4 * dark - 0.22 * (dx * dx + dy * dy) ** 2;
}

/** Works out the parts of the sea that stay the same from frame to frame. */
function seaScene(paint: Paint, cell: number, cols: number, rows: number, base: number, strong: number): SeaScene {
  const { ctx, width, height, gain } = paint;
  const key = `${sceneKey(paint)}|${cell}`;
  const known = seaScenes.get(ctx);
  if (known?.key === key) return known;
  const moon = seaMoon(width, height);
  const horizon = height * SEA_HORIZON;
  const firstRow = Math.min(rows, Math.ceil(horizon / cell));
  const still = new Uint32Array(cols * rows);
  for (let row = 0; row < firstRow; row++) {
    const y = row * cell;
    const dy = (y - moon.y) / moon.radius;
    let from = 0;
    let to = 0;
    for (let col = 0; col < cols; col++) {
      const x = col * cell;
      // Clouds are long and soft, so they are worked out every eighth cell and blended between.
      if (col % 8 === 0) {
        const cloudAt = (at: number) => {
          const drift = (at - width) * 0.0042;
          const cloud = 0.6 * noise(drift, y * 0.021 + 5, 1024) + 0.4 * noise(drift * 2.7, y * 0.06, 1024);
          return Math.max(0, (cloud - 0.5) * 1.5);
        };
        from = col ? to : cloudAt(x);
        to = cloudAt(x + 8 * cell);
      }
      const cloud = from + ((to - from) * (col % 8)) / 8;
      const dx = (x - moon.x) / moon.radius;
      const distance = Math.sqrt(dx * dx + dy * dy);
      const glow = 0.4 * Math.exp((1 - distance) * 0.8);
      const shade = distance < 1 ? moonFace(dx, dy) : Math.max(glow, cloud * (0.35 + 1.5 * glow));
      const threshold = BAYER8[(row % 8) * 8 + (col % 8)] ?? 1;
      if (shade > threshold) still[row * cols + col] = shade - 0.5 > threshold * 0.5 ? strong : base;
    }
  }

  const water = Math.max(0, rows - firstRow) * cols;
  const crest = new Float32Array(water);
  const catches = new Float32Array(water);
  const turn = new Uint8Array(water);
  const waterHeight = height - horizon;
  // Each column's rows bend a little, so the waves are not ruled lines.
  const bend = Float32Array.from({ length: cols }, (_, col) => 1.5 * lineNoise((col * cell - width) / 170, 7000));
  for (let row = firstRow; row < rows; row++) {
    const depth = (row * cell - horizon) / waterHeight;
    const along = waveRow(depth, waterHeight);
    const length = 16 + 88 * depth;
    const path = moon.radius * (0.55 + 2.1 * depth);
    for (let col = 0; col < cols; col++) {
      const index = (row - firstRow) * cols + col;
      const x = col * cell - width;
      const at = along + (bend[col] ?? 0) * Math.min(1, depth * 6);
      const line = Math.floor(at);
      const place = at - line;
      const shift = hash(line, 9001) * 50;
      const swell = 0.62 * lineNoise(x / length + shift, line) + 0.38 * lineNoise((x / length) * 2.6, line + 4000);
      crest[index] = swell * (0.45 + 0.55 * 4 * place * (1 - place));
      const aside = (x + width - moon.x) / path;
      const wide = (x + width - moon.x) / (width * 0.4);
      catches[index] = 0.2 + 0.16 * depth + 0.85 * Math.exp(-aside * aside) + 0.14 * Math.exp(-wide * wide);
      // The light rolls toward the viewer, a little out of step along each wave.
      turn[index] = Math.floor((8 - ((at * 0.17) % 8) + lineNoise(x / 130, line + 8000) * 0.5) * 256) & 255;
    }
  }
  const stars = scatterStars(cols, firstRow, gain, (col, row) => {
    const away = Math.hypot(col * cell - moon.x, row * cell - moon.y);
    return away > moon.radius * 1.6 && !still[row * cols + col];
  });
  const scene: SeaScene = { key, still, firstRow, crest, catches, turn, stars };
  seaScenes.set(ctx, scene);
  return scene;
}

/** Sea: a moon over dark water, its light broken up by rows of waves that fill the panel below the horizon. */
function drawSea(paint: Paint) {
  const { phase } = paint;
  const { cell, base, strong, star } = pixelTones(paint);
  const roll = Math.round((phase / TAU) * 256 * SEA_ROLLS);
  paintDitherCells(
    paint,
    cell,
    ({ cols, rows, pixels }) => {
      const scene = seaScene(paint, cell, cols, rows, base, strong);
      pixels.set(scene.still);
      const { firstRow, crest, catches, turn } = scene;
      let index = 0;
      for (let row = firstRow; row < rows; row++) {
        const bayerRow = (row % 8) * 8;
        for (let col = 0; col < cols; col++, index++) {
          const lift = (crest[index] ?? 0) + 0.075 * (SINE[((turn[index] ?? 0) + roll) & 255] ?? 0);
          const lit = Math.max(0, Math.min(1, (lift - 0.4) * 4.5));
          const shade = 0.04 + lit * (catches[index] ?? 0);
          const threshold = BAYER8[bayerRow + (col % 8)] ?? 1;
          if (shade > threshold) pixels[row * cols + col] = shade - 0.5 > threshold * 0.5 ? strong : base;
        }
      }
      twinkle(pixels, scene.stars, star, phase);
    },
    0,
  );
  quietColumn(paint, SEA_QUIET);
}

/** Where a picture lands so it covers the whole area without stretching, centered. */
export function coverRect(imageWidth: number, imageHeight: number, width: number, height: number) {
  const scale = Math.max(width / imageWidth, height / imageHeight);
  const w = imageWidth * scale;
  const h = imageHeight * scale;
  return { x: (width - w) / 2, y: (height - h) / 2, w, h };
}

/** The picture shrunk to one pixel per cell, read back so each cell knows its color and brightness. */
function sample(
  image: CanvasImageSource & { width: number; height: number },
  width: number,
  height: number,
  cell: number,
  cellHeight = cell,
) {
  const cols = Math.max(1, Math.ceil(width / cell));
  const rows = Math.max(1, Math.ceil(height / cellHeight));
  const small = document.createElement("canvas");
  small.width = cols;
  small.height = rows;
  const ctx = small.getContext("2d", { willReadFrequently: true });
  if (!ctx) return undefined;
  ctx.imageSmoothingQuality = "high";
  const rect = coverRect(image.width, image.height, cols * cell, rows * cellHeight);
  ctx.drawImage(image, rect.x / cell, rect.y / cellHeight, rect.w / cell, rect.h / cellHeight);
  return { cols, rows, data: ctx.getImageData(0, 0, cols, rows).data };
}

/**
 * How much of a picture shows at a point, 0 to 1: all of the top half, thinning toward the bottom and the
 * side edges, so the picture dissolves into the surface instead of ending on a hard line.
 */
export function imageFade(nx: number, ny: number): number {
  const down = ny < 0.45 ? 1 : Math.max(0, 1 - ((ny - 0.45) / 0.55) ** 1.4);
  const side = Math.min(1, Math.min(nx, 1 - nx) / 0.12);
  return down * (0.35 + 0.65 * side);
}

/** Brighter shadows and a little more contrast, so a dark photo still leaves enough marks to read. */
function tone(light: number): number {
  return Math.min(1, Math.max(0, (light ** 0.6 - 0.06) / 0.86));
}

/** The color scaled up to the brightness its mark stands for, so dark parts of a photo do not turn to mud. */
function brighten([r, g, b]: Rgb, light: number): Rgb {
  const scale = Math.min(2.4, Math.max(1, tone(light) / Math.max(0.04, light)));
  return [
    Math.min(255, Math.round(r * scale)),
    Math.min(255, Math.round(g * scale)),
    Math.min(255, Math.round(b * scale)),
  ];
}

/** A color pushed away from its own gray, so small marks keep the picture's color. */
function saturate([r, g, b]: Rgb, amount = 1.35): Rgb {
  const gray = (r + g + b) / 3;
  const push = (v: number) => Math.round(Math.min(255, Math.max(0, gray + (v - gray) * amount)));
  return [push(r), push(g), push(b)];
}

/** Masks what is already drawn with `imageFade`, for the photo and the blur. */
function fadeEdges(ctx: CanvasRenderingContext2D, width: number, height: number) {
  ctx.save();
  ctx.globalCompositeOperation = "destination-in";
  const down = ctx.createLinearGradient(0, 0, 0, height);
  for (const stop of [0, 0.45, 0.6, 0.75, 0.9, 1]) down.addColorStop(stop, `rgba(0,0,0,${imageFade(0.5, stop)})`);
  ctx.fillStyle = down;
  ctx.fillRect(0, 0, width, height);
  const side = ctx.createLinearGradient(0, 0, width, 0);
  for (const stop of [0, 0.06, 0.12, 0.88, 0.94, 1]) side.addColorStop(stop, `rgba(0,0,0,${imageFade(stop, 0)})`);
  ctx.fillStyle = side;
  ctx.fillRect(0, 0, width, height);
  ctx.restore();
}

/**
 * Dither: a fine grid of 2px squares in the picture's own colors. A square shows where the toned
 * brightness beats its Bayer threshold, and the darks keep a faint square, so the shape reads even in
 * shadow. Written as pixels into a small canvas, then drawn up without smoothing.
 */
function drawDitheredImage(
  ctx: CanvasRenderingContext2D,
  sampled: { cols: number; rows: number; data: Uint8ClampedArray },
  cell: number,
  opacity: number,
) {
  const { cols, rows, data } = sampled;
  const out = document.createElement("canvas");
  out.width = cols * cell;
  out.height = rows * cell;
  const outCtx = out.getContext("2d");
  if (!outCtx) return;
  const pixels = outCtx.createImageData(out.width, out.height);
  const dot = cell - 1;
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const i = (row * cols + col) * 4;
      const color: Rgb = [data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0];
      const fade = imageFade(col / cols, row / rows);
      const light = (0.2126 * color[0] + 0.7152 * color[1] + 0.0722 * color[2]) / 255;
      const level = tone(light) * fade;
      const threshold = BAYER[(row % 4) * 4 + (col % 4)] ?? 0.5;
      const on = level > threshold;
      if (!on && level < 0.03) continue;
      const [r, g, b] = on ? saturate(brighten(color, light)) : color;
      const alpha = Math.round(255 * Math.min(1, on ? opacity : opacity * 0.16 * fade));
      for (let y = 0; y < dot; y++) {
        let p = ((row * cell + y) * out.width + col * cell) * 4;
        for (let x = 0; x < dot; x++, p += 4) {
          pixels.data[p] = r;
          pixels.data[p + 1] = g;
          pixels.data[p + 2] = b;
          pixels.data[p + 3] = alpha;
        }
      }
    }
  }
  outCtx.putImageData(pixels, 0, 0);
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(out, 0, 0);
  ctx.restore();
}

/** ASCII: the characters a cell can show, from no ink to the most. */
const ASCII_RAMP = " .:-=+*#%@";
/** One character's cell in CSS pixels, about the shape of a monospace character. */
const ASCII_CELL_WIDTH = 7;
const ASCII_CELL_HEIGHT = 12;
/** How far from the pointer characters ripple, in CSS pixels. */
export const RIPPLE_RADIUS = 150;

/** What the last full drawing worked out, kept so a ripple repaints a few cells without reading the picture again. */
type AsciiScene = {
  cols: number;
  rows: number;
  /** A cell in whole device pixels, so characters stay sharp and cells meet without seams. */
  cellWidth: number;
  cellHeight: number;
  /** Device pixels per CSS pixel. */
  scale: number;
  opacity: number;
  /** How much ink each cell holds at rest, 0 to 1. */
  levels: Float32Array;
  /** Every character of the ramp in a row, used as a stencil. */
  glyphs: HTMLCanvasElement;
  /** One pixel per cell, in the cell's color and as clear as the picture is there. */
  colors: HTMLCanvasElement;
};
const asciiScenes = new WeakMap<CanvasRenderingContext2D, AsciiScene>();

export type Point = { x: number; y: number };
/** Rings of heavier and lighter characters around a point, in CSS pixels. `strength` runs from 0 to 1. */
export type Ripple = Point & { time: number; strength: number };

/** The place in the ramp for an amount of ink. Out of range values take the closest end. */
export function asciiIndex(level: number): number {
  return Math.round(Math.min(1, Math.max(0, level)) * (ASCII_RAMP.length - 1));
}

/** How much ink a ripple adds or takes away this far from the pointer, `time` seconds in. */
export function rippleLift(distance: number, time: number): number {
  if (distance >= RIPPLE_RADIUS) return 0;
  const falloff = (1 - (distance / RIPPLE_RADIUS) ** 2) ** 2;
  return falloff * (0.14 + 0.55 * Math.sin(distance * 0.1 - time * 5));
}

function asciiGlyphs(cellWidth: number, cellHeight: number): HTMLCanvasElement | undefined {
  const canvas = document.createElement("canvas");
  canvas.width = ASCII_RAMP.length * cellWidth;
  canvas.height = cellHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) return undefined;
  ctx.font = `${cellHeight * 0.92}px ui-monospace, Menlo, Consolas, monospace`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (let i = 0; i < ASCII_RAMP.length; i++) {
    ctx.fillText(ASCII_RAMP.charAt(i), (i + 0.5) * cellWidth, cellHeight / 2, cellWidth);
  }
  return canvas;
}

/**
 * The darkest and brightest a picture gets, leaving out the odd speck, so a dim or washed-out picture still
 * uses the whole ramp. A nearly flat picture keeps a minimum range, or its noise would be all that shows.
 */
export function lightRange(lights: Float32Array): { low: number; range: number } {
  const sorted = lights.slice().sort();
  const low = sorted[Math.floor((sorted.length - 1) * 0.03)] ?? 0;
  const high = sorted[Math.floor((sorted.length - 1) * 0.97)] ?? 1;
  return { low, range: Math.max(0.2, high - low) };
}

/**
 * ASCII: the picture as characters in its own colors. On a dark surface bright parts get the heavy
 * characters; on a light surface dark parts do, in deeper colors, so the picture is never a negative.
 */
function drawAsciiImage(ctx: CanvasRenderingContext2D, image: HTMLImageElement, opacity: number, dark: boolean) {
  const scale = ctx.getTransform().a;
  const cellWidth = Math.max(1, Math.round(ASCII_CELL_WIDTH * scale));
  const cellHeight = Math.max(1, Math.round(ASCII_CELL_HEIGHT * scale));
  const sampled = sample(image, ctx.canvas.width, ctx.canvas.height, cellWidth, cellHeight);
  const glyphs = asciiGlyphs(cellWidth, cellHeight);
  const colors = document.createElement("canvas");
  const colorCtx = colors.getContext("2d");
  if (!sampled || !glyphs || !colorCtx) return;
  const { cols, rows, data } = sampled;
  colors.width = cols;
  colors.height = rows;
  const pixels = colorCtx.createImageData(cols, rows);
  const lights = new Float32Array(cols * rows);
  for (let cell = 0; cell < lights.length; cell++) {
    const i = cell * 4;
    lights[cell] = (0.2126 * (data[i] ?? 0) + 0.7152 * (data[i + 1] ?? 0) + 0.0722 * (data[i + 2] ?? 0)) / 255;
  }
  const { low, range } = lightRange(lights);
  const levels = new Float32Array(lights.length);
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const cell = row * cols + col;
      const i = cell * 4;
      const color: Rgb = [data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0];
      const light = lights[cell] ?? 0;
      const bright = Math.min(1, Math.max(0, (light - low) / range));
      // The heaviest character is left for the ripple, so it still has somewhere to go.
      levels[cell] = 0.88 * (dark ? bright ** 0.75 : 1 - bright);
      // A thin character covers little of its cell, so its color goes further from the surface than a dot's would.
      const ink = dark
        ? Math.min(6, Math.max(1, (130 + 125 * bright) / Math.max(1, ...color)))
        : Math.min(1, 0.42 / Math.max(light, 0.01));
      pixels.data.set(saturate([color[0] * ink, color[1] * ink, color[2] * ink]), i);
      pixels.data[i + 3] = 255 * imageFade(col / cols, row / rows);
    }
  }
  colorCtx.putImageData(pixels, 0, 0);
  const scene = { cols, rows, cellWidth, cellHeight, scale, opacity, levels, glyphs, colors };
  asciiScenes.set(ctx, scene);
  paintAsciiCells(ctx, scene, 0, 0, cols, rows);
}

/** Paints a block of cells: the characters as a stencil first, then their colors over all of them at once. */
function paintAsciiCells(
  ctx: CanvasRenderingContext2D,
  scene: AsciiScene,
  left: number,
  top: number,
  right: number,
  bottom: number,
  ripple?: Ripple,
) {
  if (right <= left || bottom <= top) return;
  const { cols, cellWidth, cellHeight, scale, levels, glyphs } = scene;
  const x = left * cellWidth;
  const y = top * cellHeight;
  const width = (right - left) * cellWidth;
  const height = (bottom - top) * cellHeight;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.beginPath();
  ctx.rect(x, y, width, height);
  ctx.clip();
  ctx.clearRect(x, y, width, height);
  for (let row = top; row < bottom; row++) {
    for (let col = left; col < right; col++) {
      const cell = row * cols + col;
      let level = levels[cell] ?? 0;
      if (ripple) {
        const dx = ((col + 0.5) * cellWidth) / scale - ripple.x;
        const dy = ((row + 0.5) * cellHeight) / scale - ripple.y;
        level += rippleLift(Math.hypot(dx, dy), ripple.time) * ripple.strength;
      }
      const index = asciiIndex(level);
      if (index === 0) continue;
      ctx.drawImage(
        glyphs,
        index * cellWidth,
        0,
        cellWidth,
        cellHeight,
        col * cellWidth,
        row * cellHeight,
        cellWidth,
        cellHeight,
      );
    }
  }
  ctx.globalCompositeOperation = "source-in";
  ctx.globalAlpha = scene.opacity;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(scene.colors, left, top, right - left, bottom - top, x, y, width, height);
  ctx.restore();
}

/**
 * One frame of a ripple over a picture already drawn in ASCII. Only the cells within reach of the pointer
 * are painted, and of where it was a frame ago, so a frame costs the same in a small chat and a large one.
 */
export function paintAsciiRipple(ctx: CanvasRenderingContext2D, ripple: Ripple, previous?: Point) {
  const scene = asciiScenes.get(ctx);
  if (!scene) return;
  const { cols, rows, cellWidth, cellHeight, scale } = scene;
  const around = ({ x, y }: Point) => {
    const cell = (at: number, size: number, count: number) =>
      Math.min(count, Math.max(0, Math.floor((at * scale) / size)));
    paintAsciiCells(
      ctx,
      scene,
      cell(x - RIPPLE_RADIUS, cellWidth, cols),
      cell(y - RIPPLE_RADIUS, cellHeight, rows),
      cell(x + RIPPLE_RADIUS + cellWidth / scale, cellWidth, cols),
      cell(y + RIPPLE_RADIUS + cellHeight / scale, cellHeight, rows),
      ripple,
    );
  };
  if (previous && (previous.x !== ripple.x || previous.y !== ripple.y)) around(previous);
  around(ripple);
}

function drawImage(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  image: HTMLImageElement,
  effect: ImageEffect,
  strength: number,
  dark = true,
) {
  if (!image.complete || image.naturalWidth === 0) return;
  const opacity = Math.min(1, 0.3 + 0.7 * strength);
  if (effect === "ascii") {
    drawAsciiImage(ctx, image, opacity, dark);
    return;
  }
  if (effect === "photo" || effect === "blur") {
    const rect = coverRect(image.naturalWidth, image.naturalHeight, width, height);
    ctx.save();
    ctx.globalAlpha = opacity;
    if (effect === "blur") {
      // Drawn a little larger so the blur does not pull the dark edge in.
      ctx.filter = "blur(36px) saturate(1.5) brightness(1.3)";
      ctx.drawImage(image, rect.x - 60, rect.y - 60, rect.w + 120, rect.h + 120);
    } else {
      ctx.drawImage(image, rect.x, rect.y, rect.w, rect.h);
    }
    ctx.restore();
    if (effect === "blur") fadeEdges(ctx, width, height);
    return;
  }
  const cell = effect === "dither" ? 3 : 7;
  const sampled = sample(image, width, height, cell);
  if (!sampled) return;
  if (effect === "dither") {
    drawDitheredImage(ctx, sampled, cell, opacity);
    return;
  }
  // Halftone: round dots on a staggered grid, sized by the toned brightness, in the picture's colors.
  const { cols, rows, data } = sampled;
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const i = (row * cols + col) * 4;
      const color: Rgb = [data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0];
      const fade = imageFade(col / cols, row / rows);
      const light = (0.2126 * color[0] + 0.7152 * color[1] + 0.0722 * color[2]) / 255;
      const level = tone(light) * fade;
      const radius = Math.sqrt(level) * cell * 0.56;
      if (radius < 0.5) continue;
      const [r, g, b] = saturate(brighten(color, light));
      ctx.fillStyle = `rgba(${r},${g},${b},${opacity})`;
      ctx.beginPath();
      ctx.arc(col * cell + cell / 2 + (row % 2 ? cell / 2 : 0), row * cell + cell / 2, radius, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

export type BackdropDrawing = {
  style: BackdropStyle;
  color: Rgb;
  intensity: number;
  image?: HTMLImageElement | undefined;
  imageEffect?: ImageEffect;
  /** The sidebar draws its own version of each look, shaped for a tall, narrow column. */
  place?: BackdropPlace;
  /** The surface under the canvas is dark, so highlights lean lighter and neutral marks turn white. */
  dark?: boolean;
  /** Where the motion is, 0 to 2π. 0, the default, is the still frame. */
  phase?: number;
};

export type BackdropPlace = "chat" | "sidebar";

/** Looks that fill the chat from edge to edge. They belong to the chat alone, so the sidebar stays plain. */
export function fillsChat(style: BackdropStyle): boolean {
  return style === "sea" || style === "dither" || style === "orbit";
}

/** The drawn looks, which can move; the picture and Off cannot. */
export function isAnimatedStyle(style: BackdropStyle): boolean {
  return style !== "image" && style !== "off";
}

/*
 * The sidebar's versions. Each keeps its look's character but is drawn for a tall, narrow column with text
 * running edge to edge: the marks gather at the bottom and along the edge that meets the chat, then a mask
 * clears the top left, where the project and chat names start. They are drawn quieter than in the chat.
 * Sea, Dither and Orbit belong to the chat alone, so the sidebar stays plain with them.
 */

/**
 * How much of a sidebar look shows at a point: nothing near the top-left corner, rising toward the bottom
 * and the right edge. The distance is measured with the width squeezed, since the column is much taller
 * than wide.
 */
export function sidebarClearAlpha(nx: number, ny: number): number {
  const distance = Math.hypot(nx * SIDEBAR_SQUEEZE, ny);
  return Math.max(0, Math.min(1, (distance - SIDEBAR_CLEAR_INNER) / (SIDEBAR_CLEAR_OUTER - SIDEBAR_CLEAR_INNER)));
}

const SIDEBAR_SQUEEZE = 0.6;
const SIDEBAR_CLEAR_INNER = 0.45;
const SIDEBAR_CLEAR_OUTER = 0.95;

function keepSidebarNamesClear(paint: Paint) {
  const { ctx, width, height } = paint;
  ctx.save();
  // In this space the column is SIDEBAR_SQUEEZE wide and 1 tall, so a circle here is `sidebarClearAlpha`.
  ctx.scale(width / SIDEBAR_SQUEEZE, height);
  const mask = ctx.createRadialGradient(0, 0, SIDEBAR_CLEAR_INNER, 0, 0, SIDEBAR_CLEAR_OUTER);
  mask.addColorStop(0, "rgba(0,0,0,0)");
  mask.addColorStop(1, "rgba(0,0,0,1)");
  ctx.globalCompositeOperation = "destination-in";
  ctx.fillStyle = mask;
  ctx.fillRect(0, 0, SIDEBAR_SQUEEZE, 1);
  ctx.restore();
}

/** Dial: a quarter ring in the bottom-right corner, part of it lit. */
function drawSidebarDial(paint: Paint) {
  const { ctx, width: w, height: h, color, dark, gain } = paint;
  const radius = Math.min(w * 0.8, h * 0.3);
  const ink = dark ? WHITE : BLACK;
  const glow = ctx.createRadialGradient(w, h, 0, w, h, radius * 1.1);
  glow.addColorStop(0, rgba(color, (dark ? 0.16 : 0.1) * gain));
  glow.addColorStop(1, rgba(color, 0));
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, w, h);
  ctx.lineCap = "round";
  const count = 72;
  for (let i = Math.ceil((DIAL_FIRST_TICK / DIAL_TICKS) * count); i < count; i++) {
    const t = dialTickAngle(i, count);
    const major = i % 6 === 0;
    const inner = radius - (major ? 22 : 12);
    ctx.beginPath();
    ctx.moveTo(w + Math.cos(t) * inner, h + Math.sin(t) * inner);
    ctx.lineTo(w + Math.cos(t) * radius, h + Math.sin(t) * radius);
    ctx.strokeStyle = i < 40 ? rgba(color, (major ? 0.8 : 0.6) * gain) : rgba(ink, (major ? 0.22 : 0.12) * gain);
    ctx.lineWidth = major ? 2 : 1.2;
    ctx.stroke();
  }
  ctx.lineCap = "butt";
}

function drawSidebarBackdrop(paint: Paint, drawing: BackdropDrawing) {
  const { style } = drawing;
  if (style === "image") {
    // A picture is always blurred and kept quieter here, since the list sits over all of it.
    if (drawing.image)
      drawImage(paint.ctx, paint.width, paint.height, drawing.image, "blur", paint.gain * TUNED_STRENGTH * 0.6);
    return;
  }
  // Quieter than in the chat: the list runs over every part of it.
  const quiet = { ...paint, gain: paint.gain * 0.75 };
  if (style === "dial") drawSidebarDial(quiet);
  keepSidebarNamesClear(quiet);
}

/**
 * Draws the background onto a canvas already sized to `width` by `height` CSS pixels (the context carries
 * the device pixel scale).
 */
export function drawBackdrop(ctx: CanvasRenderingContext2D, width: number, height: number, drawing: BackdropDrawing) {
  ctx.clearRect(0, 0, width, height);
  asciiScenes.delete(ctx);
  const { style } = drawing;
  if (style === "off" || width <= 0 || height <= 0) return;
  const strength = 0.25 + (clampIntensity(drawing.intensity) / 100) * 1.1;
  const paint: Paint = {
    ctx,
    width,
    height,
    color: drawing.color,
    gain: strength / TUNED_STRENGTH,
    dark: drawing.dark === true,
    phase: drawing.phase ?? 0,
  };
  if (drawing.place === "sidebar") {
    drawSidebarBackdrop({ ...paint, phase: 0 }, drawing);
    return;
  }
  if (style === "image") {
    if (drawing.image) {
      const effect = drawing.imageEffect ?? DEFAULT_IMAGE_EFFECT;
      drawImage(ctx, width, height, drawing.image, effect, strength, paint.dark);
    }
    return;
  }
  if (style === "sea") drawSea(paint);
  else if (style === "dither") drawDither(paint);
  else if (style === "dial") drawDial(paint);
  else drawOrbit(paint);
}
