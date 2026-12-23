import type { ThreadActivityKind } from "@zli-v2/contracts";
import { useLayoutEffect, useRef } from "react";

import "./WorkingMatrix.css";

/** What ZLI can know about an agent. "working" is the honest one when no step is reported, as in a terminal. */
export type MatrixState =
  | "idle"
  | "starting"
  | "working"
  | "thinking"
  | "reading"
  | "writing"
  | "command"
  | "waiting"
  | "done"
  | "failed"
  | "stopped";

const stepStates: Record<ThreadActivityKind, MatrixState> = {
  reasoning: "thinking",
  "file-read": "reading",
  search: "reading",
  web: "reading",
  "file-edit": "writing",
  command: "command",
  tool: "working",
};

/** The state for the step a working agent is on, or for a working agent between steps. */
export function stepState(kind: ThreadActivityKind | undefined): MatrixState {
  return kind ? stepStates[kind] : "working";
}

const SIDE = 4;
const DOTS = 8;
/** One beat of the clock every mark shares, so all of them move in the same drawn frame. */
const BEAT_MS = 140;
/** A row still on the same step after this many beats (ten seconds) moves only every third beat, with the others. */
const CALM_AFTER = 70;
const CALM_BEATS = 3;
/** The dots' trip to a new state. WorkingMatrix.css holds the matching transition. */
const MOVE_MS = 270;
/** Some steps last a few milliseconds. A working pattern stays at least this long, so quick steps do not flicker. */
const HOLD_MS = 600;

type Light = { cell: number; level: number };
/** `still` is the frame that reads best without motion. A state with one frame holds still by itself. */
type Pattern = { frames: readonly (readonly Light[])[]; beats: number; still: number };

/**
 * Four rows of four cells: a dot is dark, 1 to 9 is how bright. At most eight are lit, one for each dot. The curve
 * lifts the low steps, which would sink into a dark theme.
 */
function pattern(frames: readonly string[], { beats = 1, still = 0 } = {}): Pattern {
  const lights = frames.map((frame) =>
    [...frame.replaceAll(/\s/gu, "")].flatMap((mark, cell) =>
      mark === "." ? [] : [{ cell, level: (Number(mark) / 9) ** 0.65 }],
    ),
  );
  return { frames: lights, beats, still };
}

export const patterns: Record<MatrixState, Pattern> = {
  idle: pattern([".99. 9..9 9..9 .99."]),
  // A light comes on in the middle and spreads.
  starting: pattern([".... .99. .99. ....", ".77. 7..7 7..7 .77.", ".33. 3..3 3..3 .33.", ".... .33. .33. ...."], {
    beats: 2,
  }),
  // Four bars with a wave passing through: busy, and nothing more is known.
  working: pattern([".... ..9. .959 9555", ".... .9.. 959. 5559", ".... 9... 59.9 5595", ".... ...9 9.95 5955"], {
    beats: 2,
  }),
  // A thought going round.
  thinking: pattern([
    ".97. 2..5 2..4 .23.",
    ".29. 2..7 2..5 .34.",
    ".22. 2..9 3..7 .45.",
    ".22. 3..2 4..9 .57.",
    ".22. 4..2 5..2 .79.",
    ".32. 5..2 7..2 .92.",
    ".43. 7..2 9..2 .22.",
    ".54. 9..3 2..2 .22.",
  ]),
  // A bright line passes down a page.
  reading: pattern(
    ["9999 .... .... ....", "3333 9999 .... ....", ".... 3333 9999 ....", ".... .... 3333 9999", ".... .... .... 3333"],
    { still: 1 },
  ),
  // Lines being typed, the newest dot brightest.
  writing: pattern(
    [
      "9... .... .... ....",
      "59.. .... .... ....",
      "559. .... .... ....",
      "5559 .... .... ....",
      "5555 9... .... ....",
      "5555 59.. .... ....",
      "5555 559. .... ....",
      "5555 555. 9... ....",
      "3333 333. 3... ....",
    ],
    { still: 7 },
  ),
  // A prompt with its cursor blinking.
  command: pattern(["9... .9.. 9... ..99", "9... .9.. 9... ...."], { beats: 3 }),
  // An exclamation mark.
  waiting: pattern([".99. .99. .... .99."]),
  done: pattern(["...9 9.99 999. .9.."]),
  failed: pattern(["9..9 .99. .99. 9..9"]),
  stopped: pattern([".... .99. .99. ...."]),
};

const loops = (state: MatrixState) => patterns[state].frames.length > 1;

/** Pixels between cells, of a dot, and of the whole mark. WorkingMatrix.css draws the dots to the same sizes. */
const sizes = {
  sm: { pitch: 3, dot: 2, box: 12, top: 1 },
  md: { pitch: 5, dot: 3, box: 18, top: 0 },
};
type Size = keyof typeof sizes;

const strips = new Map<string, string>();

/**
 * A loop's frames side by side as one mask. It is painted once and then only slides behind the mark, which costs
 * about a third of moving eight dots on every beat.
 */
function strip(state: MatrixState, size: Size): string {
  const key = `${state} ${size}`;
  let image = strips.get(key);
  if (!image) {
    const { pitch, dot, box, top } = sizes[size];
    const { frames } = patterns[state];
    const cells = frames.flatMap((frame, index) =>
      frame.map(
        ({ cell, level }) =>
          `<rect x="${index * box + (cell % SIDE) * pitch}" y="${top + Math.floor(cell / SIDE) * pitch}" width="${dot}" height="${dot}" fill-opacity="${level.toFixed(3)}"/>`,
      ),
    );
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${frames.length * box}" height="${box}">${cells.join("")}</svg>`;
    image = `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
    strips.set(key, image);
  }
  return image;
}

/** The marks whose loop is on screen. The clock runs only while there are any and the window can be seen. */
const running = new Set<Mark>();
let beat = 0;
let clock: ReturnType<typeof setInterval> | undefined;
let made = 0;

const reducedMotion =
  typeof window === "undefined" || typeof window.matchMedia !== "function"
    ? undefined
    : window.matchMedia("(prefers-reduced-motion: reduce)");
/** Without matchMedia (tests) nothing moves, as in Collapse. */
const holdsStill = () => reducedMotion?.matches ?? true;

function updateClock() {
  const wanted = running.size > 0 && !document.hidden && !holdsStill();
  if (wanted && clock === undefined) {
    clock = setInterval(() => {
      beat += 1;
      for (const mark of running) mark.advance();
    }, BEAT_MS);
  } else if (!wanted && clock !== undefined) {
    clearInterval(clock);
    clock = undefined;
  }
}

if (typeof document !== "undefined") document.addEventListener("visibilitychange", updateClock);
reducedMotion?.addEventListener("change", () => {
  updateClock();
  for (const mark of running) mark.draw();
});

const marks = new WeakMap<Element, Mark>();
const onScreen =
  typeof IntersectionObserver === "undefined"
    ? undefined
    : new IntersectionObserver((entries) => {
        for (const entry of entries) marks.get(entry.target)?.setVisible(entry.isIntersecting);
      });

/**
 * Drives one mark by hand, since a render for every beat of every mark would cost more than drawing them. The eight
 * dots draw the still shapes and the trip between two states; a loop is its strip.
 */
class Mark {
  private state: MatrixState | undefined;
  private visible = onScreen === undefined;
  private changedAt = 0;
  /** The frame its loop is on. Marks made together start apart, so a list of them is never in step. */
  private turn = made++ * 3;
  /** Beats since the state changed. */
  private age = 0;
  private readonly cells = new Array<number>(DOTS).fill(0);
  private readonly dots: readonly HTMLElement[];
  private readonly reel: HTMLElement;
  private hold: ReturnType<typeof setTimeout> | undefined;
  private move: ReturnType<typeof setTimeout> | undefined;
  private readonly size: Size;

  constructor(private readonly root: HTMLElement) {
    this.size = root.classList.contains("is-md") ? "md" : "sm";
    this.dots = [...root.querySelectorAll<HTMLElement>("i")];
    this.reel = root.querySelector("b") as HTMLElement;
    marks.set(root, this);
    onScreen?.observe(root);
  }

  show(next: MatrixState) {
    clearTimeout(this.hold);
    const wait = this.state && loops(this.state) && loops(next) ? this.changedAt + HOLD_MS - performance.now() : 0;
    if (wait > 0) this.hold = setTimeout(() => this.change(next), wait);
    else this.change(next);
  }

  setVisible(visible: boolean) {
    this.visible = visible;
    this.track();
    // The motion setting may have changed while it was out of sight.
    if (visible) this.draw();
  }

  advance() {
    if (!this.state || this.move !== undefined) return;
    this.age += 1;
    const calm = this.size === "sm" && this.age > CALM_AFTER;
    if (beat % (calm ? CALM_BEATS : patterns[this.state].beats) !== 0) return;
    this.turn += 1;
    this.slide();
  }

  /** Draws the state at rest: its loop's current frame, or its shape. */
  draw() {
    if (!this.state || this.move !== undefined) return;
    const { frames, still } = patterns[this.state];
    const looping = loops(this.state) && !holdsStill();
    this.root.toggleAttribute("data-looping", looping);
    if (!looping) {
      this.place(frames[still] ?? [], false);
      return;
    }
    this.reel.style.width = `${frames.length * sizes[this.size].box}px`;
    this.reel.style.setProperty("--strip", strip(this.state, this.size));
    this.slide();
  }

  dispose() {
    clearTimeout(this.hold);
    clearTimeout(this.move);
    onScreen?.unobserve(this.root);
    this.visible = false;
    this.track();
  }

  private slide() {
    this.reel.style.transform = `translateX(${-this.frame() * sizes[this.size].box}px)`;
  }

  private frame() {
    return this.state ? this.turn % patterns[this.state].frames.length : 0;
  }

  private change(next: MatrixState) {
    const last = this.state;
    if (next === last) return;
    const from = this.root.hasAttribute("data-looping") && last ? patterns[last].frames[this.frame()] : undefined;
    this.state = next;
    this.changedAt = performance.now();
    this.age = 0;
    this.track();
    clearTimeout(this.move);
    this.move = undefined;
    if (last === undefined || holdsStill()) {
      this.draw();
      return;
    }
    if (from) {
      // The dots take over where the strip is, and have to be drawn there before they can leave.
      this.place(from, false);
      this.root.removeAttribute("data-looping");
      this.root.getBoundingClientRect();
    }
    this.root.toggleAttribute("data-moving", true);
    this.place(patterns[next].frames[0] ?? [], true);
    this.move = setTimeout(() => {
      this.move = undefined;
      this.root.removeAttribute("data-moving");
      this.turn = 0;
      this.draw();
    }, MOVE_MS);
  }

  private track() {
    if (this.visible && this.state && loops(this.state)) running.add(this);
    else running.delete(this);
    updateClock();
  }

  /** Lights a frame. Every lit cell takes the nearest free dot, and dots left over go out, joining the shape on the way. */
  private place(frame: readonly Light[], travel: boolean) {
    const free = new Set(this.cells.keys());
    const taken = new Set<Light>();
    const put = (dot: number, cell: number, level: number) => {
      const style = this.dots[dot]?.style;
      if (!style) return;
      this.cells[dot] = cell;
      style.transform = `translate(calc(var(--pitch) * ${cell % SIDE}), calc(var(--pitch) * ${Math.floor(cell / SIDE)}))`;
      style.opacity = String(level);
    };
    const light = (dot: number, entry: Light) => {
      free.delete(dot);
      taken.add(entry);
      put(dot, entry.cell, entry.level);
    };
    for (const entry of frame) {
      const here = [...free].find((dot) => this.cells[dot] === entry.cell);
      if (here !== undefined) light(here, entry);
    }
    for (const entry of frame)
      if (!taken.has(entry))
        light(
          nearest(free, (dot) => this.distance(dot, entry.cell)),
          entry,
        );
    for (const dot of free) {
      const home = travel ? nearest(frame.keys(), (index) => this.distance(dot, frame[index]?.cell ?? 0)) : undefined;
      put(dot, home === undefined ? (this.cells[dot] ?? 0) : (frame[home]?.cell ?? 0), 0);
    }
  }

  private distance(dot: number, cell: number) {
    const at = this.cells[dot] ?? 0;
    return Math.hypot((at % SIDE) - (cell % SIDE), Math.floor(at / SIDE) - Math.floor(cell / SIDE));
  }
}

function nearest(from: Iterable<number>, distance: (index: number) => number): number {
  let best = 0;
  let least = Number.POSITIVE_INFINITY;
  for (const index of from) {
    const far = distance(index);
    if (far < least) [best, least] = [index, far];
  }
  return best;
}

/**
 * The mark for an agent at work: eight dots on a 4 by 4 grid whose pattern says what it is doing, and which
 * settle into a still shape when it stops. Only for agents; buttons and pages that load keep `.spinner`.
 * It is hidden from screen readers, so the text beside it has to say the state.
 */
export function WorkingMatrix({
  state,
  size = "sm",
  className,
}: {
  state: MatrixState;
  /** sm is 11px, for rows. md is 18px, for the line under a chat. */
  size?: Size;
  className?: string | undefined;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const mark = useRef<Mark>(undefined);
  useLayoutEffect(() => {
    if (!ref.current) return;
    const made = new Mark(ref.current);
    mark.current = made;
    return () => made.dispose();
  }, []);
  useLayoutEffect(() => mark.current?.show(state), [state]);
  return (
    <span
      ref={ref}
      className={`working-matrix is-${size} is-${state}${loops(state) ? " is-busy" : ""}${className ? ` ${className}` : ""}`}
      aria-hidden="true"
    >
      <i />
      <i />
      <i />
      <i />
      <i />
      <i />
      <i />
      <i />
      <b />
    </span>
  );
}
