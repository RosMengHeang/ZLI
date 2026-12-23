import type { BuddyLook } from "@zli-v2/contracts";

import { type Cast, createMotion, type Motion } from "./buddyMotion.js";
import { BODIES, BOX, bodyCells, bodyFrame, type Cell, EYES_FOR, FLOOR, mix, STANCE, widthAt } from "./pixelBuddies.js";

/**
 * Plays every moving buddy on the page, on one clock, one pointer listener and one visibility observer. The clock
 * sleeps until the next buddy needs a frame, so a page of resting buddies costs nothing, and so does a hidden window
 * or a buddy scrolled out of view.
 *
 * There are two ways to be on stage. A large buddy is drawn in full, on a small canvas over its still SVG: ears,
 * leaves, wisps, soft sides, shadow. A small one moves its SVG and the eyes in it with transforms, which the
 * compositor does without painting anything again. A crowd of large ones moves that way too, because a canvas each is
 * what costs.
 */
export type StageCast = Cast & { color: string; size: number; image?: string | undefined };
export type StagePart = { recast(next: StageCast): void; leave(): void };

type Entry = {
  host: HTMLElement;
  cast: StageCast;
  motion: Motion;
  canvas?: HTMLCanvasElement | undefined;
  context?: CanvasRenderingContext2D | undefined;
  /** Device pixels per box unit, and the room kept around the box for hops. */
  unit: number;
  pad: number;
  ratio: number;
  visible: boolean;
  /** Drawn on a canvas, as large buddies are unless there is a crowd of them. */
  full: boolean;
  last: number;
  due: number;
  drawn: number[];
  picture?: { live: Sprite; drained: Sprite } | undefined;
};
type Sprite = { image: HTMLCanvasElement; x: number; y: number };
type PartName = "body" | "a" | "b" | "c" | "w0" | "w1" | "w2" | "w3";
type Sheet = Partial<Record<PartName, { live: Sprite; drained: Sprite }>>;

/** Room around the 32-unit box, in its units: the highest hop with a stretched body. */
const ROOM = 7;
const FRAME = 1000 / 61;
/** Slower buddies all step on the same beats, so thirty of them still wake the page once a beat, not thirty times. */
const BEAT = 1000 / 30;
const GLINT_SIZE = 56;
/**
 * More large buddies in view than this are a crowd. A buddy's page has ten at most: the list's primary, the header,
 * an empty chat, and the look editor with its six bodies.
 */
const MAX_FULL = 10;

const entries = new Set<Entry>();
const byHost = new WeakMap<Element, Entry>();
let observer: IntersectionObserver | undefined;
let frame = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let timerDue = 0;
let pointer: { x: number; y: number } | undefined;
let pointerMoved = false;
let watching = false;
let seeds = 0;
let scratch: HTMLCanvasElement | undefined;

export function canPlay(): boolean {
  return typeof IntersectionObserver !== "undefined" && typeof requestAnimationFrame !== "undefined";
}

const isResting = (cast: Cast) =>
  !cast.awake && (cast.mood === "idle" || cast.mood === "done" || cast.mood === "failed" || cast.mood === "stopped");

/** Puts a buddy on the stage. It waits there without a canvas until it has something to show. */
export function joinStage(host: HTMLElement, cast: StageCast): StagePart {
  const entry: Entry = {
    host,
    cast,
    motion: createMotion(cast, seeds++),
    unit: 0,
    pad: 0,
    ratio: 0,
    visible: false,
    full: cast.large,
    last: 0,
    due: 0,
    drawn: [],
  };
  if (!isResting(cast)) wake(entry);
  return {
    recast(next) {
      const was = entry.cast;
      entry.cast = next;
      entry.motion.recast({ ...next, large: next.large && entry.full });
      if (next.image !== was.image) entry.picture = undefined;
      const changed =
        next.mood !== was.mood || next.look !== was.look || next.color !== was.color || next.size !== was.size;
      if (!entries.has(entry)) {
        if (next.mood !== was.mood || !isResting(next)) wake(entry);
        return;
      }
      if (next.large !== was.large) castParts();
      if (next.size !== was.size) entry.ratio = 0;
      if (changed || next.image !== was.image || next.attentive !== was.attentive) {
        entry.drawn = [];
        entry.due = 0;
        schedule();
      }
    },
    leave() {
      sleep(entry);
      castParts();
      schedule();
    },
  };
}

function wake(entry: Entry): void {
  observer ??= new IntersectionObserver((changes) => {
    for (const change of changes) {
      const seen = byHost.get(change.target);
      if (!seen) continue;
      seen.visible = change.isIntersecting;
      seen.last = performance.now();
      seen.due = 0;
    }
    castParts();
    schedule();
  });
  entries.add(entry);
  byHost.set(entry.host, entry);
  entry.visible = false;
  observer.observe(entry.host);
  if (entries.size === 1) document.addEventListener("visibilitychange", onVisibility);
  watchPointer();
}

function sleep(entry: Entry): void {
  if (!entries.delete(entry)) return;
  observer?.unobserve(entry.host);
  byHost.delete(entry.host);
  strike(entry);
  entry.visible = false;
  if (entries.size === 0) {
    document.removeEventListener("visibilitychange", onVisibility);
    stop();
  }
  watchPointer();
}

/** Large buddies are drawn in full, or, once there is a crowd of them in view, all of them the light way. */
function castParts(): void {
  let large = 0;
  for (const entry of entries) if (entry.visible && entry.cast.large) large += 1;
  for (const entry of entries) {
    const full = entry.cast.large && large <= MAX_FULL;
    if (full === entry.full) continue;
    strike(entry);
    entry.full = full;
    entry.motion.recast({ ...entry.cast, large: full });
    entry.due = 0;
  }
}

/** Takes a buddy's canvas or transforms away, which leaves its still SVG. */
function strike(entry: Entry): void {
  entry.canvas?.remove();
  entry.canvas = undefined;
  entry.context = undefined;
  entry.ratio = 0;
  delete entry.host.dataset.live;
  for (const moved of entry.host.querySelectorAll<HTMLElement | SVGElement>(`${ART}, .buddy-eyes`))
    moved.style.removeProperty("transform");
}

/** The pointer matters only to large buddies, so nothing listens while there are none. */
function watchPointer(): void {
  let wanted = false;
  for (const entry of entries) wanted ||= entry.cast.large;
  if (wanted === watching) return;
  watching = wanted;
  const change = wanted ? window.addEventListener : window.removeEventListener;
  change("pointermove", onPointer as EventListener, { passive: true });
  change("pointerdown", onPress as EventListener, { passive: true });
  document.documentElement[wanted ? "addEventListener" : "removeEventListener"]("pointerleave", onPointerGone);
}

function onPointer(event: PointerEvent): void {
  pointer = { x: event.clientX, y: event.clientY };
  if (pointerMoved) return;
  pointerMoved = true;
  schedule();
}

function onPointerGone(): void {
  pointer = undefined;
  pointerMoved = true;
  schedule();
}

function onPress(event: PointerEvent): void {
  for (const entry of entries) {
    if (!entry.full || !entry.visible) continue;
    const box = entry.host.getBoundingClientRect();
    const { clientX: x, clientY: y } = event;
    if (x < box.left || x > box.right || y < box.top || y > box.bottom) continue;
    // Something may lie over it, such as a menu; the edit pencil on its own button does not count.
    const target = event.target as Element | null;
    if (!target?.contains(entry.host) && !entry.host.parentElement?.contains(target)) continue;
    entry.motion.poke();
    entry.due = 0;
    schedule();
  }
}

function onVisibility(): void {
  if (document.hidden) {
    stop();
    return;
  }
  const now = performance.now();
  for (const entry of entries) {
    entry.last = now;
    entry.due = 0;
  }
  schedule();
}

function stop(): void {
  cancelAnimationFrame(frame);
  clearTimeout(timer);
  frame = 0;
  timer = undefined;
}

/** The one clock: a display frame while something moves fast, one timer up to the next moment otherwise. */
function schedule(): void {
  if (frame || document.hidden) return;
  let next = pointerMoved ? 0 : Number.POSITIVE_INFINITY;
  for (const entry of entries) if (entry.visible) next = Math.min(next, entry.due);
  if (next === Number.POSITIVE_INFINITY) {
    clearTimeout(timer);
    timer = undefined;
    return;
  }
  const wait = next - performance.now();
  if (wait <= FRAME) {
    clearTimeout(timer);
    timer = undefined;
    frame = requestAnimationFrame(tick);
    return;
  }
  if (timer !== undefined && Math.abs(timerDue - next) < 1) return;
  clearTimeout(timer);
  timerDue = next;
  timer = setTimeout(() => {
    timer = undefined;
    tick(performance.now());
  }, wait);
}

function tick(now: number): void {
  frame = 0;
  if (pointerMoved) aim();
  for (const entry of entries) {
    // A quarter of a frame early is on time; more would double the rate on a 120 Hz display.
    if (!entry.visible || entry.due > now + FRAME / 4) continue;
    entry.motion.step(Math.max(0, now - entry.last) / 1000);
    entry.last = now;
    if (entry.full) draw(entry);
    else move(entry);
    const rest = entry.motion.rest();
    if (rest === Number.POSITIVE_INFINITY) sleep(entry);
    else entry.due = rest === 0 ? now + FRAME * 0.98 : onBeat(now + rest * 1000, rest * 1000);
  }
  schedule();
}

function onBeat(time: number, wait: number): number {
  const beat = BEAT * Math.min(7, Math.max(1, Math.round(wait / BEAT)));
  return Math.ceil(time / beat) * beat;
}

/** Tells each large buddy where the pointer is. Reads every box before anything draws. */
function aim(): void {
  pointerMoved = false;
  for (const entry of entries) {
    if (!entry.full || !entry.visible) continue;
    if (!pointer) {
      entry.motion.look(undefined);
      continue;
    }
    const box = entry.host.getBoundingClientRect();
    const x = pointer.x - (box.left + box.width / 2);
    const y = pointer.y - (box.top + box.height / 2);
    const far = Math.hypot(x, y);
    const reach = Math.max(170, box.width * 2.4);
    if (far >= reach) {
      entry.motion.look(undefined);
      continue;
    }
    const pull = Math.min(1, far / (box.width * 0.8)) / (far || 1);
    entry.motion.look({ x: x * pull * 1.6, y: y * pull * 1.15 });
  }
}

/* ---------- The light way: transforms on the still SVG ---------- */

const ART = ".buddy-avatar-art, .buddy-avatar-image";

function move(entry: Entry): void {
  const { host, cast, motion } = entry;
  const { pose } = motion;
  const art = host.querySelector<HTMLElement | SVGElement>(ART);
  if (!art) return;
  host.dataset.live = "light";
  const unit = cast.size / BOX;
  // The SVG already stands the way its mood does, so only the difference is left to add.
  const rest = STANCE[cast.mood];
  const height = 1 + pose.squash.p;
  const shift = `${(pose.x.p * unit).toFixed(2)}px, ${(pose.y.p * unit).toFixed(2)}px`;
  const size = `${(widthAt(height) / widthAt(rest)).toFixed(3)}, ${(height / rest).toFixed(3)}`;
  set(art, `translate(${shift}) rotate(${pose.lean.p.toFixed(3)}rad) scale(${size})`);
  const eyes = art.querySelector<SVGElement>(".buddy-eyes");
  const [lookX, lookY] = EYES_FOR[cast.mood].look;
  // Inside the body a pixel is one of its cells.
  if (eyes) set(eyes, `translate(${pose.gazeX.p - lookX}px, ${pose.gazeY.p - lookY}px) scaleY(${pose.lid})`);
}

function set(element: HTMLElement | SVGElement, transform: string): void {
  if (element.style.transform !== transform) element.style.transform = transform;
}

/* ---------- The full way: a canvas ---------- */

function open(entry: Entry): CanvasRenderingContext2D | undefined {
  const ratio = window.devicePixelRatio || 1;
  if (entry.context && entry.ratio === ratio) return entry.context;
  const { host, cast } = entry;
  const canvas = entry.canvas ?? document.createElement("canvas");
  const context = entry.context ?? canvas.getContext("2d");
  if (!context) return undefined;
  entry.ratio = ratio;
  entry.unit = (cast.size * ratio) / BOX;
  entry.pad = Math.ceil(entry.unit * ROOM);
  const side = Math.round(cast.size * ratio) + entry.pad * 2;
  canvas.width = side;
  canvas.height = side;
  canvas.className = "buddy-avatar-canvas";
  canvas.style.width = canvas.style.height = `${side / ratio}px`;
  canvas.style.left = canvas.style.top = `${-entry.pad / ratio}px`;
  entry.drawn = [];
  entry.picture = undefined;
  entry.context = context;
  if (!entry.canvas) {
    entry.canvas = canvas;
    canvas.setAttribute("aria-hidden", "true");
    host.prepend(canvas);
  }
  return context;
}

/** Everything the picture depends on, scaled so a change under half a device pixel does not count. */
function measure(entry: Entry): number[] {
  const { pose } = entry.motion;
  const px = entry.unit * 2;
  const cell = px * 2.2;
  const tall = px * 28;
  const list = [
    pose.x.p * px,
    pose.y.p * px,
    pose.squash.p * tall,
    pose.lean.p * tall,
    pose.gazeX.p * cell,
    pose.gazeY.p * cell,
    pose.looseA.p * cell * 3,
    pose.looseB.p * cell * 3,
    pose.trail[1].p * px,
    pose.trail[3].p * px,
    pose.lid * cell,
    pose.drained * 60,
    pose.blush * 40,
    pose.line * 40,
    pose.glow * 24,
  ];
  for (const [x, y] of pose.eyes) list.push(x * cell, y * cell);
  return list;
}

function draw(entry: Entry): void {
  const context = open(entry);
  if (!context) return;
  const { cast, motion, unit, pad } = entry;
  const { pose } = motion;
  const next = measure(entry);
  const { drawn } = entry;
  if (pose.sparks.length === 0 && drawn.length > 0 && next.every((value, at) => Math.abs(value - (drawn[at] ?? 0)) < 1))
    return;
  entry.drawn = pose.sparks.length > 0 ? [] : next;

  const side = context.canvas.width;
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.clearRect(0, 0, side, side);
  const at = (value: number) => pad + value * unit;

  if (cast.look === "picture") {
    entry.picture ??= pictureSprite(entry);
    // Not loaded yet: the page's own picture stays up until the next frame that has one.
    if (!entry.picture) {
      entry.drawn = [];
      return;
    }
  }
  if (cast.large) shadow(context, entry, at);
  if (pose.sparks.length > 0) confetti(context, entry, at);

  const settled =
    Math.abs(pose.x.p) + Math.abs(pose.y.p) < 0.02 && Math.abs(pose.squash.p) < 0.002 && Math.abs(pose.lean.p) < 0.002;
  if (!settled) {
    context.translate(at(16 + pose.x.p), at(FLOOR + pose.y.p));
    if (cast.look === "jelly") context.transform(1, 0, -pose.lean.p, 1, 0, 0);
    else if (!curls(cast)) context.rotate(pose.lean.p);
    context.scale(widthAt(1 + pose.squash.p), 1 + pose.squash.p);
    context.translate(-at(16), -at(FLOOR));
  }
  if (cast.look === "picture") {
    if (entry.picture) stamp(context, entry.picture, pose.drained);
  } else body(context, entry, cast.look);
  if (entry.host.dataset.live === undefined) entry.host.dataset.live = "";
}

/** Soft bodies curl over and swell at the sides, where there is room to see it; the others rock on their feet. */
const curls = (cast: Cast) => cast.large && (cast.look === "blob" || cast.look === "ghost");
/** How far a curl has got at a height: none at the feet, all of it at the top. */
const curlAt = (depth: number) => (1 - depth) ** 1.5;

/** Its shadow stays on the ground and shrinks as it leaves it, which is what makes a hop read as height. */
function shadow(context: CanvasRenderingContext2D, entry: Entry, at: (value: number) => number): void {
  const { pose } = entry.motion;
  const lift = Math.min(1, Math.max(0, -pose.y.p) / 9);
  const wide = 9.5 * (1 - pose.squash.p * 0.8) * (1 - lift * 0.45);
  const middle = 16 + pose.x.p * 0.8;
  const thick = Math.max(1, Math.round(entry.unit * 1.1));
  context.fillStyle = `rgb(0 0 0 / ${0.2 * (1 - lift * 0.6)})`;
  const top = Math.round(at(FLOOR));
  context.fillRect(Math.round(at(middle - wide)), top, Math.round(wide * 2 * entry.unit), thick);
  context.fillRect(Math.round(at(middle - wide * 0.7)), top + thick, Math.round(wide * 1.4 * entry.unit), thick);
}

/** A few pixels of its own color, thrown out from behind it when a turn ends well. */
function confetti(context: CanvasRenderingContext2D, entry: Entry, at: (value: number) => number): void {
  const { cast, motion, unit } = entry;
  const tones = [cast.color, mix(cast.color, 0.45), "#f2cf5b"];
  for (const spark of motion.pose.sparks) {
    if (spark.age < 0) continue;
    const left = 1 - spark.age / 0.7;
    const edge = Math.max(1, Math.round(unit * 1.7 * Math.min(1, left * 1.6)));
    context.globalAlpha = Math.max(0, Math.min(1, left * 2.2));
    context.fillStyle = tones[spark.tone] ?? cast.color;
    context.fillRect(Math.round(at(spark.x) - edge / 2), Math.round(at(spark.y) - edge / 2), edge, edge);
  }
  context.globalAlpha = 1;
}

/** One sprite partway between its live and drained colors, for a body that is then drawn in slices. */
function blend(sprites: { live: Sprite; drained: Sprite }, drained: number): Sprite {
  if (drained <= 0.01) return sprites.live;
  if (drained >= 0.99) return sprites.drained;
  const { image, x, y } = sprites.live;
  scratch ??= document.createElement("canvas");
  scratch.width = image.width;
  scratch.height = image.height;
  const context = scratch.getContext("2d");
  if (context) stamp(context, { live: { image, x: 0, y: 0 }, drained: { ...sprites.drained, x: 0, y: 0 } }, drained);
  return { image: scratch, x, y };
}

function stamp(context: CanvasRenderingContext2D, sprites: { live: Sprite; drained: Sprite }, drained: number): void {
  const { live, drained: gray } = sprites;
  context.drawImage(live.image, live.x, live.y);
  if (drained <= 0.01) return;
  context.globalAlpha = drained;
  context.drawImage(gray.image, gray.x, gray.y);
  context.globalAlpha = 1;
}

function body(context: CanvasRenderingContext2D, entry: Entry, look: BuddyLook): void {
  const { cast, motion, unit, pad } = entry;
  const { pose } = motion;
  const sheet = sheetFor(look, cast.color, unit, pad);
  const { scale, left, top } = bodyFrame(look);
  const cell = scale * unit;
  const cellX = (x: number) => pad + (left + x * scale) * unit;
  const cellY = (y: number) => pad + (top + y * scale) * unit;

  /** Draws a part, moved about its own joint, fading between its live colors and its drained ones. */
  const part = (name: PartName, place?: () => void) => {
    const sprites = sheet[name];
    if (!sprites) return;
    if (place) {
      context.save();
      place();
    }
    stamp(context, sprites, pose.drained);
    if (place) context.restore();
  };
  const hinge = (x: number, y: number, turn: number, stretch = 1) => {
    context.translate(cellX(x), cellY(y));
    context.rotate(turn);
    context.scale(1, stretch);
    context.translate(-cellX(x), -cellY(y));
  };

  if (look === "critter") {
    const tall = (fold: number) => Math.max(0.55, Math.min(1.25, 1 - fold * 0.55));
    part("a", () => hinge(3, 2.4, -pose.looseA.p, tall(pose.looseA.p)));
    part("b", () => hinge(9, 2.4, pose.looseB.p, tall(pose.looseB.p)));
  } else if (look === "sprout") {
    part("a", () => hinge(6, 3.4, -pose.looseA.p));
    part("b", () => hinge(6, 3.4, pose.looseB.p));
  } else if (look === "bot") {
    part("a", () => hinge(7, 2.2, pose.looseA.p));
    if (pose.glow > 0.02) {
      context.save();
      hinge(7, 2.2, pose.looseA.p);
      context.globalAlpha = pose.glow;
      context.fillStyle = "#fff3c4";
      context.fillRect(cellX(6), cellY(0), cell * 2, cell);
      context.restore();
    }
  } else if (look === "ghost") {
    // The hem ripples, and swings behind the body as it leans.
    (["a", "b", "c"] as const).forEach((name, index) => {
      const ripple = cast.large ? Math.sin(pose.breath * 1.5 + index * 1.9) * 0.32 : 0;
      part(name, () => context.translate(-pose.looseA.p * cell * 0.9, (ripple - pose.y.v * 0.012) * cell));
    });
  } else if (look === "jelly") {
    const head = pose.x.p + pose.lean.p * 14;
    const reach = 1 + Math.max(-0.25, Math.min(0.5, -pose.y.v * 0.016 + pose.squash.p));
    (["w0", "w1", "w2", "w3"] as const).forEach((name, index) => {
      const lag = ((pose.trail[index]?.p ?? head) - head) * unit;
      part(name, () => {
        context.translate(lag, cellY(8));
        context.scale(1, reach);
        context.translate(0, -cellY(8));
      });
    });
  }

  const main = sheet.body;
  if (main && curls(cast)) {
    const swell = -pose.squash.p * 0.5;
    // The top arrives after the feet do, so a lean rolls up through the body.
    const curl = (pose.lean.p * 30 - pose.lean.v * 1.4 - pose.x.v * 0.02) * unit;
    slices(context, blend(main, pose.drained), cell, swell, curl);
    context.translate(curl * curlAt((BODIES[look].eyes.y + 1) / BODIES[look].grid.length), 0);
  } else part("body");

  face(context, entry, look, cellX, cellY);
}

/** A soft body drawn row by row, so its sides swell as it squashes and it can curl over. */
function slices(context: CanvasRenderingContext2D, sprite: Sprite, cell: number, swell: number, curl: number): void {
  const { image, x, y } = sprite;
  const rows = Math.max(1, Math.round(image.height / cell));
  for (let row = 0; row < rows; row += 1) {
    const from = Math.round((row * image.height) / rows);
    const to = Math.round(((row + 1) * image.height) / rows);
    const depth = (row + 0.5) / rows;
    const wide = 1 + swell * Math.sin(depth * Math.PI) * 0.9;
    const shift = curl * curlAt(depth);
    const width = image.width * wide;
    // One extra pixel row under each slice, so no seam shows between them while the body is scaled.
    const over = row < rows - 1 ? 1 : 0;
    const height = to - from + over;
    context.drawImage(
      image,
      0,
      from,
      image.width,
      height,
      x + (image.width - width) / 2 + shift,
      y + from,
      width,
      height,
    );
  }
}

function face(
  context: CanvasRenderingContext2D,
  entry: Entry,
  look: BuddyLook,
  cellX: (x: number) => number,
  cellY: (y: number) => number,
): void {
  const { cast } = entry;
  const { pose } = entry.motion;
  const { eyes } = BODIES[look];
  const box = (x: number, y: number, width: number, height: number) => {
    const fromX = Math.round(cellX(x));
    const fromY = Math.round(cellY(y));
    context.fillRect(
      fromX,
      fromY,
      Math.max(1, Math.round(cellX(x + width)) - fromX),
      Math.max(1, Math.round(cellY(y + height)) - fromY),
    );
  };
  if (pose.blush > 0.02) {
    context.globalAlpha = pose.blush * 0.6;
    context.fillStyle = "#ff7d9c";
    box(eyes.left - 2, eyes.y + 2, 1.5, 0.8);
    box(eyes.right + 1.5, eyes.y + 2, 1.5, 0.8);
    context.globalAlpha = 1;
  }
  if (look === "bot" && pose.line > 0.02) {
    // The line it is typing, on its own screen.
    context.globalAlpha = pose.line * 0.75;
    context.fillStyle = mix(cast.color, 0.35);
    const typed = 1.2 + Math.max(0, Math.min(1, (pose.gazeX.p + 1) / 2.1)) * 4.2;
    box(3.5, eyes.y + 2.6, typed, 0.6);
    context.globalAlpha = 1;
  }
  // The body cannot carry the eyes off its edge, wherever they look.
  const spread = 1.7 - Math.max(...pose.eyes.map(([out]) => out)) * 0.5;
  const lookX = Math.max(-spread, Math.min(spread, pose.gazeX.p));
  const lookY = Math.max(-1.3, Math.min(1.2, pose.gazeY.p));
  const middle = eyes.y + 1 + lookY;
  const lid = Math.max(0, pose.lid);
  // Smiling and shut eyes have nothing for the light to catch.
  const round = pose.eyes.every(([out]) => Math.abs(out) < 0.3);
  const glint = round && lid > 0.6 && cast.size >= GLINT_SIZE && look !== "bot";
  for (const [eye, side] of [
    [eyes.left, -1],
    [eyes.right, 1],
  ] as const) {
    context.fillStyle = eyes.ink;
    let top = Number.POSITIVE_INFINITY;
    for (const [out, down] of pose.eyes) {
      const y = eyes.y + down + lookY;
      const shown = middle + (y - middle) * lid;
      top = Math.min(top, shown);
      box(eye + side * out + lookX, shown, 1, Math.max(0.3, lid));
    }
    if (glint) {
      context.fillStyle = "rgb(255 255 255 / .9)";
      box(eye + lookX + 0.5, top + 0.18, 0.36, 0.36);
    }
  }
}

/* ---------- Sprites ---------- */

const sheets = new Map<string, Sheet>();
/** Bodies, colors and sizes on screen at once; past this the oldest go. */
const MAX_SHEETS = 80;

/** A body cut into the parts that move, painted once for each color and size. */
function sheetFor(look: BuddyLook, color: string, unit: number, pad: number): Sheet {
  const key = `${look}|${color}|${unit}`;
  const known = sheets.get(key);
  if (known) return known;
  const made: Sheet = {};
  const live = cut(look, bodyCells(look, color, false, BODIES[look].grid));
  const drained = cut(look, bodyCells(look, color, true, BODIES[look].grid));
  for (const [name, cells] of live)
    made[name] = {
      live: paint(look, cells, unit, pad),
      drained: paint(look, drained.get(name) ?? cells, unit, pad),
    };
  const oldest = sheets.size >= MAX_SHEETS ? sheets.keys().next().value : undefined;
  if (oldest !== undefined) sheets.delete(oldest);
  sheets.set(key, made);
  return made;
}

/** Which part each cell belongs to. A part keeps a row of the body it grows from, so no gap opens at the joint. */
function cut(look: BuddyLook, cells: readonly Cell[]): Map<PartName, Cell[]> {
  const parts = new Map<PartName, Cell[]>();
  const put = (name: PartName, cell: Cell) => {
    const list = parts.get(name);
    if (list) list.push(cell);
    else parts.set(name, [cell]);
  };
  for (const cell of cells) {
    const { x, y } = cell;
    if (look === "bot" && y < 2) put("a", cell);
    else if (look === "critter" && y < 3) {
      if (y < 2) put(x < 6 ? "a" : "b", cell);
      else {
        put("body", cell);
        if (x >= 1 && x <= 3) put("a", cell);
        if (x >= 8 && x <= 10) put("b", cell);
      }
    } else if (look === "sprout" && y < 3) put(x < 6 ? "a" : "b", cell);
    else if (look === "ghost" && y >= 10) {
      const leg = x <= 3 ? "a" : x <= 7 ? "b" : "c";
      if (y === 10) put("body", cell);
      if (y === 11 || (x !== 0 && x !== 4 && x !== 8 && x !== 11)) put(leg, cell);
    } else if (look === "jelly" && y >= 8) put(`w${y - 8}` as PartName, cell);
    else put("body", cell);
  }
  return parts;
}

/** Paints cells with edges on whole device pixels, where the still SVG's crisp edges fall too. */
function paint(look: BuddyLook, cells: readonly Cell[], unit: number, pad: number): Sprite {
  const { scale, left, top } = bodyFrame(look);
  const cellX = (x: number) => Math.round(pad + (left + x * scale) * unit);
  const cellY = (y: number) => Math.round(pad + (top + y * scale) * unit);
  const x = cellX(Math.min(...cells.map((cell) => cell.x)));
  const y = cellY(Math.min(...cells.map((cell) => cell.y)));
  const image = document.createElement("canvas");
  image.width = Math.max(1, cellX(Math.max(...cells.map((cell) => cell.x)) + 1) - x);
  image.height = Math.max(1, cellY(Math.max(...cells.map((cell) => cell.y)) + 1) - y);
  const context = image.getContext("2d");
  for (const cell of context ? cells : []) {
    if (!context) break;
    context.globalAlpha = cell.opacity ?? 1;
    context.fillStyle = cell.fill;
    const fromX = cellX(cell.x);
    const fromY = cellY(cell.y);
    context.fillRect(fromX - x, fromY - y, cellX(cell.x + 1) - fromX, cellY(cell.y + 1) - fromY);
  }
  return { image, x, y };
}

/** The person's own picture as a body: the same rounded tile the page shows, and a gray one for a failure. */
function pictureSprite(entry: Entry): { live: Sprite; drained: Sprite } | undefined {
  const source = entry.host.querySelector("img");
  if (!source?.complete || source.naturalWidth === 0) return undefined;
  const side = Math.round(entry.cast.size * entry.ratio);
  const tile = (filter: string): Sprite => {
    const image = document.createElement("canvas");
    image.width = side;
    image.height = side;
    const context = image.getContext("2d");
    if (context) {
      context.beginPath();
      context.roundRect(0, 0, side, side, side * 0.28);
      context.clip();
      context.filter = filter;
      const crop = Math.min(source.naturalWidth, source.naturalHeight);
      const x = (source.naturalWidth - crop) / 2;
      const y = (source.naturalHeight - crop) / 2;
      context.drawImage(source, x, y, crop, crop, 0, 0, side, side);
    }
    return { image, x: entry.pad, y: entry.pad };
  };
  return { live: tile("none"), drained: tile("grayscale(1) brightness(.8)") };
}
