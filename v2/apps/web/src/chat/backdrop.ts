/**
 * The chat background. Four drawn looks share one color (the theme accent unless the person picks one):
 * topographic lines (Contour), an ordered-dither glow (Dither), a tick ring in the corner (Dial), and a
 * halftone wave (Wave). Each keeps the reading column clear. A fifth look shows the person's own picture as
 * a photo, blurred, dithered, in halftone, or in ASCII characters. The canvas stays transparent outside its
 * marks, so the theme's surface shows through.
 *
 * The drawn looks can move while the agent works. Every movement is a function of `phase`, which runs from
 * 0 to 2π and loops, and every look at phase 0 is its still frame, so motion can come to rest on it. A
 * picture in ASCII ripples around the pointer instead (`paintAsciiRipple`).
 */

export type BackdropStyle = "contour" | "dither" | "dial" | "wave" | "image" | "off";
export type ImageEffect = "photo" | "blur" | "dither" | "halftone" | "ascii";

export const BACKDROP_STYLES: readonly BackdropStyle[] = ["contour", "dither", "dial", "wave", "image", "off"];
export const IMAGE_EFFECTS: readonly ImageEffect[] = ["photo", "blur", "dither", "halftone", "ascii"];
export const DEFAULT_BACKDROP_STYLE: BackdropStyle = "off";
export const DEFAULT_IMAGE_EFFECT: ImageEffect = "photo";
export const DEFAULT_BACKDROP_INTENSITY = 60;

export const BACKDROP_NAMES: Record<BackdropStyle, string> = {
  contour: "Contour",
  dither: "Dither",
  dial: "Dial",
  wave: "Wave",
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
  glow: "contour",
  aurora: "contour",
  mesh: "contour",
  silk: "contour",
  dots: "wave",
  halftone: "wave",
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

/** One full turn in 2° steps, shared by every contour ring. */
const RING_STEPS = 180;
const RING_COS = Float64Array.from({ length: RING_STEPS + 1 }, (_, i) => Math.cos((i * TAU) / RING_STEPS));
const RING_SIN = Float64Array.from({ length: RING_STEPS + 1 }, (_, i) => Math.sin((i * TAU) / RING_STEPS));

/** Contour: topographic lines rising from the bottom right, and a few in the top left. They flow outward. */
function drawContour(paint: Paint) {
  const { ctx, width: w, height: h, color, gain, phase } = paint;
  const cx = w * 1.02;
  const cy = h * 1.08;
  for (let k = 0; k < 34; k++) {
    const r0 = 30 + k * 17 + 5 * (Math.sin(phase - k * 0.25) - Math.sin(-k * 0.25));
    ctx.beginPath();
    for (let i = 0; i <= RING_STEPS; i++) {
      const t = (i * TAU) / RING_STEPS;
      const r =
        r0 +
        Math.sin(t * 3 + k * 0.35 + phase) * 9 +
        Math.sin(t * 7 - k * 0.2 - phase) * 4 +
        Math.cos(t * 2 + k * 0.6 + phase) * k * 0.6;
      const x = cx + (RING_COS[i] ?? 0) * r * 1.25;
      const y = cy + (RING_SIN[i] ?? 0) * r;
      if (i) ctx.lineTo(x, y);
      else ctx.moveTo(x, y);
    }
    const major = k % 5 === 0;
    ctx.strokeStyle = rgba(color, (major ? 0.55 : 0.3) * (1 - k / 40) * gain);
    ctx.lineWidth = major ? 1.4 : 0.9;
    ctx.stroke();
  }
  ctx.lineWidth = 0.9;
  for (let k = 0; k < 12; k++) {
    const r0 = 20 + k * 15;
    ctx.beginPath();
    for (let i = 0; i <= RING_STEPS; i += 2) {
      const t = (i * TAU) / RING_STEPS;
      const r = r0 + Math.sin(t * 4 + k + phase) * 6;
      const x = -10 + (RING_COS[i] ?? 0) * r * 1.3;
      const y = -20 + (RING_SIN[i] ?? 0) * r;
      if (i) ctx.lineTo(x, y);
      else ctx.moveTo(x, y);
    }
    ctx.strokeStyle = rgba(color, 0.22 * (1 - k / 14) * gain);
    ctx.stroke();
  }
  keepCenterClear(paint, 0.12, 0.66);
}

/**
 * How strong the Dither glow is at a point, before its curve: a dome rising from the bottom middle and a
 * smaller glow tucked into the top-right corner, well right of the reading column. The phase makes both
 * breathe a little.
 */
export function ditherField(nx: number, ny: number, phase = 0): number {
  const { main, side } = ditherShape(phase);
  const m = Math.max(0, 1 - Math.hypot((nx - main.x) / main.rx, (ny - main.y) / main.ry));
  const s = Math.max(0, 1 - Math.hypot((nx - side.x) / side.rx, (ny - side.y) / side.ry)) * 0.7;
  return Math.min(1, m * 1.25 + s);
}

function ditherShape(phase: number) {
  const a = Math.sin(phase);
  const b = Math.sin(2 * phase);
  return {
    main: { x: 0.5 + 0.03 * a, y: 1.12 - 0.035 * a, rx: 0.75 * (1 + 0.05 * b), ry: 0.5 * (1 + 0.06 * b) },
    side: { x: 1.08, y: -0.04 + 0.03 * b, rx: 0.34 * (1 + 0.05 * a), ry: 0.5 * (1 + 0.05 * a) },
  };
}

/** The dither threshold for a cell, already through the inverse of the glow's curve (v ** 1.15 > t). */
const DITHER_THRESHOLDS = BAYER8.map((t) => t ** (1 / 1.15));
/** Raw field above this is past 0.62 after the curve, where the lighter tone can start. */
const DITHER_STRONG_FROM = 0.62 ** (1 / 1.15);

type DitherBuffers = {
  cols: number;
  rows: number;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  image: ImageData;
  pixels: Uint32Array;
  colTerms: Float32Array;
  sideColTerms: Float32Array;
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
    colTerms: new Float32Array(cols),
    sideColTerms: new Float32Array(cols),
  };
  return ditherBuffers;
}

/** A color and alpha packed the way ImageData stores a pixel on a little-endian machine. */
function packPixel([r, g, b]: Rgb, alpha: number): number {
  const a = Math.round(255 * Math.max(0, Math.min(1, alpha)));
  return ((a << 24) | (b << 16) | (g << 8) | r) >>> 0;
}

/**
 * Writes one pixel per dither cell into a small canvas, draws it up without smoothing, and cuts the thin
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
  ctx.globalCompositeOperation = "destination-out";
  ctx.fillStyle = "#000";
  ctx.beginPath();
  for (let col = 1; col <= cols; col++) ctx.rect(col * cell - gap, 0, gap, height);
  for (let row = 1; row <= rows; row++) ctx.rect(0, row * cell - gap, width, gap);
  ctx.fill();
  ctx.restore();
}

/** Dither: a glow rising from the bottom, and a smaller one in the top-right corner, in ordered-dither pixels of two tones. */
function drawDither(paint: Paint) {
  const { width: w, height: h, color, dark, gain, phase } = paint;
  const cell = 3;
  const { main, side } = ditherShape(phase);
  const base = packPixel(color, 0.42 * gain);
  const strong = packPixel(mix(color, WHITE, dark ? 0.35 : 0.15), 0.8 * gain);
  paintDitherCells(paint, cell, ({ cols, rows, pixels, colTerms, sideColTerms }) => {
    for (let col = 0; col < cols; col++) {
      const nx = (col * cell) / w;
      colTerms[col] = ((nx - main.x) / main.rx) ** 2;
      sideColTerms[col] = ((nx - side.x) / side.rx) ** 2;
    }
    for (let row = 0; row < rows; row++) {
      const ny = (row * cell) / h;
      const mainRow = ((ny - main.y) / main.ry) ** 2;
      const sideRow = ((ny - side.y) / side.ry) ** 2;
      if (mainRow >= 1 && sideRow >= 1) continue;
      const bayerRow = (row % 8) * 8;
      for (let col = 0; col < cols; col++) {
        const mainSq = mainRow + (colTerms[col] ?? 1);
        const sideSq = sideRow + (sideColTerms[col] ?? 1);
        if (mainSq >= 1 && sideSq >= 1) continue;
        const m = mainSq < 1 ? 1 - Math.sqrt(mainSq) : 0;
        const s = sideSq < 1 ? (1 - Math.sqrt(sideSq)) * 0.7 : 0;
        const raw = Math.min(1, m * 1.25 + s);
        const index = bayerRow + (col % 8);
        const threshold = DITHER_THRESHOLDS[index] ?? 1;
        if (raw <= threshold) continue;
        let lit = false;
        if (raw > DITHER_STRONG_FROM) {
          const v = raw ** 1.15;
          lit = v - 0.62 > (BAYER8[index] ?? 1) * 0.38;
        }
        pixels[row * cols + col] = lit ? strong : base;
      }
    }
  });
  keepCenterClear(paint, 0.14, 0.62);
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

/** Where the Wave's crest sits at a point across, as a fraction of the height. It travels right as the phase runs. */
export function waveCrest(nx: number, phase = 0): number {
  return 0.74 + Math.sin(nx * Math.PI * 2.2 + 0.6 - phase) * 0.07 + Math.sin(nx * Math.PI * 5.3 - 2 * phase) * 0.018;
}

/** Steps of dot strength. Dots are batched by step, one fill each, instead of one fill per dot. */
const WAVE_LEVELS = 16;
let waveCrests = new Float32Array(0);
let waveValues = new Float32Array(0);

/** Wave: a halftone wave along the bottom; the dots grow and shrink with the swell. */
function drawWave(paint: Paint) {
  const { ctx, width: w, height: h, color, dark, gain, phase } = paint;
  const step = 9;
  const cols = Math.ceil((w - step / 2) / step);
  const rows = Math.ceil((h - step / 2) / step);
  if (waveCrests.length < cols) waveCrests = new Float32Array(cols);
  if (waveValues.length < cols * rows) waveValues = new Float32Array(cols * rows);
  let highest = h;
  for (let col = 0; col < cols; col++) {
    const crest = waveCrest((step / 2 + col * step) / w, phase) * h;
    waveCrests[col] = crest;
    highest = Math.min(highest, crest);
  }
  // Dots start a quarter of the swell above the crest.
  const firstRow = Math.max(0, Math.floor((highest - h * 0.055 - step / 2) / step));
  for (let row = firstRow; row < rows; row++) {
    const y = step / 2 + row * step;
    for (let col = 0; col < cols; col++) {
      waveValues[row * cols + col] = Math.max(0, Math.min(1, (y - (waveCrests[col] ?? h)) / (h * 0.22) + 0.25));
    }
  }
  const crestColor = mix(color, WHITE, dark ? 0.25 : 0);
  for (let level = 0; level < WAVE_LEVELS; level++) {
    const low = level / WAVE_LEVELS;
    const high = (level + 1) / WAVE_LEVELS;
    const middle = (low + high) / 2;
    ctx.beginPath();
    let any = false;
    for (let row = firstRow; row < rows; row++) {
      const y = step / 2 + row * step;
      for (let col = 0; col < cols; col++) {
        const v = waveValues[row * cols + col] ?? 0;
        if (v <= low || v > high) continue;
        const x = step / 2 + col * step;
        const edge = Math.min(1, Math.min(x, w - x) / (w * 0.18));
        const r = 3 * v * (0.35 + 0.65 * edge);
        if (r < 0.35) continue;
        ctx.moveTo(x + r, y);
        ctx.arc(x, y, r, 0, TAU);
        any = true;
      }
    }
    if (!any) continue;
    ctx.fillStyle = rgba(middle > 0.85 ? crestColor : color, (0.18 + 0.42 * middle) * gain);
    ctx.fill();
  }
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

/** The drawn looks, which can move; the picture and Off cannot. */
export function isAnimatedStyle(style: BackdropStyle): boolean {
  return style !== "image" && style !== "off";
}

/*
 * The sidebar's versions. Each keeps its look's character but is drawn for a tall, narrow column with text
 * running edge to edge: the marks gather at the bottom and along the edge that meets the chat, then a mask
 * clears the top left, where the project and chat names start. They are drawn quieter than in the chat.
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

/** Contour: lines rising from the bottom-right corner. */
function drawSidebarContour(paint: Paint) {
  const { ctx, width: w, height: h, color, gain } = paint;
  const cx = w * 1.1;
  const cy = h * 1.03;
  for (let k = 0; k < 26; k++) {
    const r0 = 24 + k * 15;
    ctx.beginPath();
    for (let i = 0; i <= RING_STEPS; i++) {
      const t = (i * TAU) / RING_STEPS;
      const r =
        r0 + Math.sin(t * 3 + k * 0.35) * 8 + Math.sin(t * 7 - k * 0.2) * 3 + Math.cos(t * 2 + k * 0.6) * k * 0.5;
      const x = cx + (RING_COS[i] ?? 0) * r;
      const y = cy + (RING_SIN[i] ?? 0) * r * 1.3;
      if (i) ctx.lineTo(x, y);
      else ctx.moveTo(x, y);
    }
    const major = k % 5 === 0;
    ctx.strokeStyle = rgba(color, (major ? 0.42 : 0.24) * (1 - k / 30) * gain);
    ctx.lineWidth = major ? 1.2 : 0.8;
    ctx.stroke();
  }
}

/** How strong the sidebar's Dither glow is: rising from the bottom, with some up the edge that meets the chat. */
export function sidebarDitherField(nx: number, ny: number): number {
  const bottom = Math.max(0, (ny - 0.62) / 0.38);
  const edge = Math.max(0, (nx - 0.75) / 0.25) * Math.max(0, (ny - 0.3) / 0.7) * 0.5;
  return Math.min(0.85, bottom * 0.7 + edge);
}

function drawSidebarDither(paint: Paint) {
  const { width: w, height: h, color, dark, gain } = paint;
  const cell = 3;
  const base = packPixel(color, 0.34 * gain);
  const strong = packPixel(mix(color, WHITE, dark ? 0.35 : 0.15), 0.6 * gain);
  paintDitherCells(paint, cell, ({ cols, rows, pixels }) => {
    for (let row = Math.floor(rows * 0.3); row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const v = sidebarDitherField((col * cell) / w, (row * cell) / h) ** 1.15;
        const index = (row % 8) * 8 + (col % 8);
        const threshold = BAYER8[index] ?? 1;
        if (v <= threshold) continue;
        pixels[row * cols + col] = v > 0.62 && v - 0.62 > threshold * 0.38 ? strong : base;
      }
    }
  });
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

/** Wave: halftone dots along the bottom, growing with the swell. */
function drawSidebarWave(paint: Paint) {
  const { ctx, width: w, height: h, color, gain } = paint;
  const step = 8;
  const band = Math.min(140, h * 0.2);
  for (let y = step / 2; y < h; y += step) {
    for (let x = step / 2; x < w; x += step) {
      const crest = h - band * 0.75 + Math.sin((x / w) * Math.PI * 1.6 + 0.6) * band * 0.18;
      const v = Math.max(0, Math.min(1, (y - crest) / band + 0.25));
      const r = 2.6 * v;
      if (r < 0.35) continue;
      ctx.fillStyle = rgba(color, (0.14 + 0.36 * v) * gain);
      ctx.beginPath();
      ctx.arc(x, y, r, 0, TAU);
      ctx.fill();
    }
  }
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
  if (style === "contour") drawSidebarContour(quiet);
  else if (style === "dither") drawSidebarDither(quiet);
  else if (style === "dial") drawSidebarDial(quiet);
  else if (style === "wave") drawSidebarWave(quiet);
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
  if (style === "contour") drawContour(paint);
  else if (style === "dither") drawDither(paint);
  else if (style === "dial") drawDial(paint);
  else drawWave(paint);
}
