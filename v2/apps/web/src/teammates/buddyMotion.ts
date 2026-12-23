import type { BuddyLook } from "@zli-v2/contracts";

import { EYES, EYES_FOR, type PixelMood, STANCE } from "./pixelBuddies.js";

/**
 * How a buddy moves, with no drawing in it. Every value a buddy shows is a spring (or a body in the air) chasing a
 * target, and a mood only moves the targets. So a mood can change halfway through anything and the buddy carries on
 * from where it is, at the speed it had: nothing starts over from a first frame.
 *
 * Distances are in the 32-unit box, gaze and eye pixels in the body's own cells, angles in radians, time in seconds.
 */
export type MotionLook = BuddyLook | "picture";
/** What a working buddy is busy with. Without it, it types. */
export type BuddyActivity = "typing" | "reading" | "browsing";
export type Cast = {
  look: MotionLook;
  mood: PixelMood;
  /** Shown in full: it breathes, follows the pointer, answers a click, and all its parts move. */
  large: boolean;
  /** Big enough to look around and blink while it rests, even where it is not shown in full. */
  awake: boolean;
  activity?: BuddyActivity | undefined;
  /** The person is typing to it. */
  attentive?: boolean | undefined;
};

type Spring = { p: number; v: number };
type Spark = { x: number; y: number; vx: number; vy: number; age: number; tone: number };

type Character = {
  /** Ground bodies jump and land; floating ones swoop and drift back. */
  floats: boolean;
  /** Pull back to the ground: a light body is quick, a heavy one hangs and lands hard. */
  gravity: number;
  hop: number;
  /** How the body gives: seconds per wobble, how fast it dies down, and how much a landing squashes it. */
  squash: readonly [response: number, damping: number, give: number];
  /** The same for what hangs off it: ears, leaves, antenna, wisps, or the top half of a soft body. */
  loose: readonly [response: number, damping: number];
  lean: number;
};

const CHARACTERS: Record<MotionLook, Character> = {
  bot: { floats: false, gravity: 420, hop: 3.8, squash: [0.2, 0.62, 0.45], loose: [0.26, 0.16], lean: 0.7 },
  blob: { floats: false, gravity: 230, hop: 4.4, squash: [0.4, 0.29, 1.25], loose: [0.5, 0.22], lean: 1.2 },
  critter: { floats: false, gravity: 400, hop: 4.8, squash: [0.24, 0.42, 0.8], loose: [0.2, 0.3], lean: 1 },
  ghost: { floats: true, gravity: 0, hop: 4.4, squash: [0.6, 0.5, 0.5], loose: [0.7, 0.4], lean: 1.5 },
  sprout: { floats: false, gravity: 300, hop: 3.6, squash: [0.22, 0.6, 0.4], loose: [0.48, 0.2], lean: 1.1 },
  jelly: { floats: true, gravity: 0, hop: 4, squash: [0.55, 0.36, 1], loose: [0.34, 0.5], lean: 1.2 },
  picture: { floats: false, gravity: 320, hop: 3.8, squash: [0.24, 0.6, 0.5], loose: [0.3, 0.5], lean: 0.8 },
};

/** How far ears, leaves and antenna fold: up when it calls, down when it failed or sleeps. */
const DROOP: Partial<Record<PixelMood, number>> = { waiting: -0.16, done: -0.08, failed: 0.62, stopped: 0.34 };

const BUSY: ReadonlySet<PixelMood> = new Set(["ack", "working", "thinking"]);
const RESTING: ReadonlySet<PixelMood> = new Set(["idle", "done", "failed", "stopped"]);

const BLINK = 0.17;
const TAU = Math.PI * 2;

const still = (p = 0): Spring => ({ p, v: 0 });

export type Motion = ReturnType<typeof createMotion>;

export function createMotion(cast: Cast, seed: number) {
  // Mulberry32: each buddy has its own dice, so no two blink, glance or hop together.
  let dice = Math.imul(seed + 1, 0x9e3779b1) >>> 0;
  const random = () => {
    dice = (dice + 0x6d2b79f5) >>> 0;
    let n = Math.imul(dice ^ (dice >>> 15), 1 | dice);
    n = (n + Math.imul(n ^ (n >>> 7), 61 | n)) ^ n;
    return ((n ^ (n >>> 14)) >>> 0) / 4_294_967_296;
  };
  const between = (low: number, high: number) => low + (high - low) * random();
  const flip = () => (random() < 0.5 ? -1 : 1);

  const droop = DROOP[cast.mood] ?? 0;
  const pose = {
    x: still(),
    y: still(),
    /** Height over its rest, minus one. Width gives the other way, so the body keeps its volume. */
    squash: still(STANCE[cast.mood] - 1),
    lean: still(),
    gazeX: still(EYES_FOR[cast.mood].look[0]),
    gazeY: still(EYES_FOR[cast.mood].look[1]),
    /** The two loose parts: left and right ear or leaf; antenna; the top of a soft body. */
    looseA: still(droop),
    looseB: still(droop),
    /** Four wisps, each trailing the one above. */
    trail: [still(), still(), still(), still()] as const,
    eyes: EYES_FOR[cast.mood].shape.map(([x, y]) => [x, y] as [number, number]),
    lid: 1,
    drained: cast.mood === "failed" ? 1 : 0,
    blush: 0,
    /** A working bot types a line on its screen; a calling one lights its antenna. */
    line: 0,
    glow: 0,
    breath: between(0, TAU),
    sparks: [] as Spark[],
  };

  let now = 0;
  let since = 0;
  let crouch = 0;
  let queued: number[] = [];
  let airborne = false;
  let blinkAt = Number.NEGATIVE_INFINITY;
  let nextBlink = between(0.6, 5);
  let nextLook = between(0.4, 4);
  let nextQuirk = between(3, 12);
  let nextCall = between(0.1, 1.6);
  let nextTap = between(0, 0.5);
  let calls = 0;
  let column = 1;
  let row = 0;
  let startled = 0;
  let joy = 0;
  let aimX = pose.gazeX.p;
  let aimY = pose.gazeY.p;
  let tilt = 0;
  let pointer: { x: number; y: number } | undefined;
  let hot = true;
  let fast = true;
  /** Seconds the springs move at a time: fine for a full one, coarse for one a few pixels tall. */
  let tick = 1 / 120;

  const character = () => CHARACTERS[cast.look];

  const hop = (...strengths: number[]) => {
    queued = strengths;
    if (!airborne && crouch <= 0) crouch = 0.09;
  };

  const spark = () => {
    if (!cast.large) return;
    for (let index = 0; index < 9; index += 1) {
      const angle = -Math.PI / 2 + ((index - 4) / 4) * 1.25 + between(-0.12, 0.12);
      const speed = between(26, 40);
      pose.sparks.push({
        x: 16 + Math.cos(angle) * 11,
        y: 16 + Math.sin(angle) * 11,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        age: between(-0.06, 0),
        tone: index % 3,
      });
    }
  };

  /** New work, a call, an end: each opens with one gesture, then the mood's own motion carries on. */
  const enter = (from: PixelMood, to: PixelMood) => {
    since = now;
    hot = true;
    // A small typist may be up on its toes; it comes down from there.
    if (pose.y.p < 0 && !character().floats) airborne = true;
    if (BUSY.has(to) && !BUSY.has(from)) {
      startled = now + 0.42;
      hop(0.7);
    }
    if (to === "working") {
      column = -1;
      row = 0;
      nextTap = now + (BUSY.has(from) ? 0 : 0.5);
    }
    if (to === "thinking") {
      aimX = 1;
      aimY = -1;
      nextLook = now + between(0.9, 1.6);
    }
    if (to === "waiting") {
      calls = 0;
      nextCall = now + 0.05;
    }
    if (to === "done") {
      hop(1.15);
      spark();
    }
    if (to === "failed" || to === "stopped") {
      queued = [];
      crouch = 0;
    }
    if (to === "failed") pose.x.v += flip() * 85;
    if (to === "idle") nextLook = now + between(0.5, 1.4);
    if (RESTING.has(to) || to === "waiting") {
      aimX = 0;
      aimY = 0;
      tilt = 0;
    }
  };

  /** Where it looks and which way it tips, decided a moment at a time rather than on a loop. */
  const decide = () => {
    const { mood, large } = cast;
    if (mood === "waiting" && now >= nextCall) {
      hop(1, 0.55);
      calls += 1;
      // Eager at first, then patient: it keeps asking without nagging.
      nextCall = now + Math.min(5, 2 + calls * 0.4) * between(0.9, 1.15);
      tilt = large ? flip() * 0.05 : 0;
    }
    if (mood === "thinking" && now >= nextLook) {
      const side = aimX > 0 ? -1 : 1;
      aimX = random() < 0.25 ? 0 : side;
      aimY = -1;
      tilt = large ? side * 0.075 : 0;
      nextLook = now + between(0.9, 2.3);
    }
    if (mood === "working" && now >= nextTap) work();
    if (!cast.awake) return;
    if (!large) pose.lid = 1;
    if (now >= nextBlink && mood !== "failed" && mood !== "stopped" && mood !== "done") {
      if (large) blinkAt = now;
      else pose.lid = 0.15;
      nextBlink = now + (random() < 0.16 ? 0.4 : between(1.9, 6.2));
    }
    if ((mood === "idle" || mood === "ack") && now >= nextLook) {
      const away = random() < 0.55;
      aimX = away ? flip() * between(0.7, 1.4) : 0;
      aimY = away ? between(-0.7, 0.3) : 0;
      tilt = away ? Math.sign(aimX) * between(0, 0.035) : 0;
      nextLook = now + (away ? between(0.7, 2) : between(2, 5.5));
    }
    if (large && now >= nextQuirk && (mood === "idle" || mood === "done")) {
      quirk();
      nextQuirk = now + between(5, 14);
    }
  };

  const work = () => {
    const { activity = "typing", large } = cast;
    if (activity === "browsing") {
      aimX = between(-1.5, 1.5);
      aimY = between(-1, 0.7);
      tilt = large ? aimX * 0.045 : 0;
      nextTap = now + between(0.45, 1.1);
      return;
    }
    const last = activity === "reading" ? 1.4 : 1;
    const back = column >= last;
    if (back) {
      row = (row + 1) % 3;
      column = -1;
    } else column += large ? (activity === "reading" ? 0.4 : 0.34) : 1;
    aimX = column;
    aimY = activity === "reading" ? (large ? row * 0.6 - 0.6 : 0) : large ? 0.3 : 0;
    tilt = large ? column * 0.018 : 0;
    // Small, it works like a sprite: the eyes step along the line and the body bobs at the end of it.
    if (!large) pose.y.p = back ? -2 : 0;
    else if (activity === "typing" && !back) {
      // Each key lands in the body: a small dip, never the same twice.
      pose.squash.v -= between(0.35, 0.8);
      pose.looseA.v += between(0.6, 2) * flip();
      pose.looseB.v += between(0.6, 2) * flip();
    }
    const pace = large ? 1 : 2.5;
    nextTap = now + (back ? 0.42 : activity === "reading" ? 0.15 : between(0.09, 0.24)) * pace;
  };

  /** The small thing only this body does when nothing is going on. */
  const quirk = () => {
    if (cast.look === "critter") (random() < 0.5 ? pose.looseA : pose.looseB).v += 9;
    else if (cast.look === "sprout") {
      pose.looseA.v += 3.4;
      pose.looseB.v -= 2.6;
    } else if (cast.look === "bot") pose.looseA.v += flip() * 9;
    else if (cast.look === "blob") pose.squash.v -= 1.3;
    else if (cast.look === "jelly") {
      pose.squash.v -= 1.5;
      pose.y.v -= 12;
    } else if (cast.look === "ghost") pose.y.v -= 14;
  };

  const chase = (spring: Spring, target: number, response: number, damping: number) => {
    const omega = TAU / response;
    spring.v += (omega * omega * (target - spring.p) - 2 * damping * omega * spring.v) * tick;
    spring.p += spring.v * tick;
  };

  const advance = () => {
    const { mood, large, attentive } = cast;
    const body = character();
    const [response, damping, give] = body.squash;
    const listening = attentive === true && (mood === "idle" || mood === "done");
    const down = mood === "failed" || mood === "stopped";

    pose.breath += (tick * TAU) / (mood === "stopped" ? 5.4 : BUSY.has(mood) ? 2.7 : 3.9);
    const breath = large ? Math.sin(pose.breath) : 0;

    if (crouch > 0) {
      crouch -= tick;
      if (crouch <= 0) {
        const strength = queued.shift() ?? 1;
        const rise = body.hop * strength * (large ? 1 : 1.15);
        airborne = !body.floats;
        pose.y.v = body.floats ? -rise * 9 : -Math.sqrt(2 * body.gravity * rise);
        pose.squash.v += 2.2 * give;
        if (body.floats && queued.length > 0) crouch = 0.5;
      }
    }
    if (body.floats) {
      const hover = large && !down ? -1.5 + breath * 0.8 : 0;
      chase(pose.y, hover, 0.85, 0.5);
    } else if (airborne) {
      pose.y.v += body.gravity * tick;
      pose.y.p += pose.y.v * tick;
      if (pose.y.p >= 0) {
        // The landing's speed goes into the body, which is what gives it weight.
        pose.squash.v -= pose.y.v * 0.062 * give;
        pose.y.p = 0;
        pose.y.v = 0;
        airborne = false;
        if (queued.length > 0) crouch = 0.07;
      }
    }

    const stance = STANCE[mood] - 1 + (listening ? 0.03 : 0) + (crouch > 0 && crouch < 0.1 ? -0.11 * give : 0);
    const stretch = body.floats ? -pose.y.v * 0.0016 : airborne ? Math.abs(pose.y.v) * 0.0011 * give : 0;
    chase(pose.squash, stance + stretch + breath * (mood === "stopped" ? 0.022 : 0.014), response, damping);
    // Soft enough to wobble, never enough to fold in on itself.
    pose.squash.p = Math.max(-0.26, Math.min(0.2, pose.squash.p));
    chase(pose.x, 0, 0.14, 0.17);

    // Its eyes go to the person when they are near, unless it is busy with the work.
    const watching = pointer && !BUSY.has(mood) && !down ? pointer : undefined;
    const gazeX = startled > now ? 0 : (watching?.x ?? (listening ? Math.sin(now * 2.1) * 0.35 : aimX));
    const gazeY = startled > now ? -0.2 : listening ? 0.85 : (watching?.y ?? aimY);
    if (large) {
      chase(pose.gazeX, gazeX, 0.17, 0.86);
      chase(pose.gazeY, gazeY, 0.17, 0.86);
    } else {
      // An eye two pixels tall steps from cell to cell, as pixels do.
      pose.gazeX.p = Math.round(gazeX);
      pose.gazeY.p = Math.round(gazeY);
    }
    const leaning = (down ? 0 : watching ? watching.x * 0.035 : tilt) + (mood === "failed" && large ? 0.05 : 0);
    chase(pose.lean, leaning * body.lean, 0.55, 0.62);

    const fold = DROOP[mood] ?? 0;
    const [slack, settle] = body.loose;
    const perk = listening ? -0.14 : 0;
    const drift = large && !down ? Math.sin(pose.breath * 0.7) * 0.05 : 0;
    const lag = -pose.y.v * 0.006;
    const cocked = mood === "thinking" && large ? tilt * 4 : 0;
    const swing = pose.x.v * 0.004 + pose.lean.v * 0.5;
    chase(pose.looseA, fold + perk + lag + drift + Math.max(0, cocked) - swing, slack, settle);
    chase(pose.looseB, fold + perk + lag - drift * 0.8 + Math.max(0, -cocked) + swing, slack * 1.08, settle);

    const ease = (from: number, to: number, seconds: number) => from + (to - from) * (1 - Math.exp(-tick / seconds));
    const shapeNow = startled > now ? EYES.wide : joy > now ? EYES.happy : EYES_FOR[mood].shape;
    pose.eyes.forEach((pixel, index) => {
      const [x, y] = shapeNow[index] ?? [0, 0];
      pixel[0] = ease(pixel[0], x, 0.045);
      pixel[1] = ease(pixel[1], y, 0.045);
    });
    now += tick;
    // The rest only shows on a buddy drawn in full.
    if (!large) return;

    // Each wisp chases the one above it, so a move at the bell runs down them late.
    let above = pose.x.p + pose.lean.p * 14;
    pose.trail.forEach((wisp, index) => {
      const wave = large && !down ? Math.sin(pose.breath * 1.6 - index * 0.9) * 0.22 * (index + 1) : 0;
      chase(wisp, above + wave, 0.3 + index * 0.05, 0.42);
      above = wisp.p;
    });

    const blink = (now - blinkAt) / BLINK;
    pose.lid = blink >= 0 && blink < 1 ? 1 - Math.sin(blink * Math.PI) ** 0.7 : 1;
    pose.drained = ease(pose.drained, mood === "failed" ? 1 : 0, 0.16);
    pose.blush = ease(pose.blush, large && (mood === "done" || joy > now) ? 1 : 0, 0.18);
    pose.line = ease(pose.line, large && mood === "working" ? 1 : 0, 0.12);
    const pulse = mood === "waiting" ? 1 : mood === "thinking" ? 0.5 + 0.5 * Math.sin(pose.breath * 2) : 0;
    pose.glow = ease(pose.glow, large ? pulse : 0, 0.1);

    for (const each of pose.sparks) {
      each.age += tick;
      if (each.age < 0) continue;
      each.vx *= 1 - 3.2 * tick;
      each.vy = each.vy * (1 - 3.2 * tick) + 60 * tick;
      each.x += each.vx * tick;
      each.y += each.vy * tick;
    }
  };

  /** Something quick enough to need every frame: a hop, a click, eyes on the pointer. */
  const quick = () =>
    airborne ||
    crouch > 0 ||
    pose.sparks.length > 0 ||
    startled > now ||
    joy > now ||
    now - since < 0.5 ||
    Math.abs(pose.x.v) > 1.2 ||
    Math.abs(pose.y.v) > 7 ||
    (pointer !== undefined && Math.abs(pose.gazeX.v) + Math.abs(pose.gazeY.v) > 0.7);
  /** Something still settling. */
  const settling = () =>
    now - blinkAt < BLINK ||
    Math.abs(pose.squash.v) > (cast.large ? 0.14 : 0.4) ||
    Math.abs(pose.y.v) > (cast.large ? 5 : 1.5) ||
    (cast.large &&
      (Math.abs(pose.gazeX.v) + Math.abs(pose.gazeY.v) > 0.7 ||
        Math.abs(pose.looseA.v) + Math.abs(pose.looseB.v) > 0.6));

  return {
    pose,
    /** Where the pointer is from its face, in gaze cells, or nothing when it is far away. */
    look(at: { x: number; y: number } | undefined) {
      pointer = at;
    },
    /** A click: it gives under the finger and enjoys it. */
    poke() {
      hot = true;
      pose.squash.v -= 2.4;
      pose.looseA.v += 5;
      pose.looseB.v += 5;
      if (cast.mood === "idle" || cast.mood === "done") {
        joy = now + 0.75;
        hop(0.45);
      }
    },
    recast(next: Cast) {
      const { mood, look } = cast;
      const typing = cast.attentive;
      cast = next;
      if (next.mood !== mood) enter(mood, next.mood);
      // Only a buddy drawn in full plays its confetti out.
      if (!next.large) pose.sparks = [];
      if (next.look !== look) {
        // A new body arrives with a bounce, which also covers the change of shape.
        pose.squash.v -= 3;
        hot = true;
      }
      if (next.attentive && !typing) nextBlink = now + 0.15;
    },
    /** Moves on by this many seconds. */
    step(seconds: number) {
      if (!cast.large && cast.mood === "working" && !hot) {
        // Between keys a small buddy holds its pose, so there is nothing to work out.
        now += seconds;
        decide();
        pose.gazeX.p = Math.round(aimX);
        pose.gazeY.p = Math.round(aimY);
        return;
      }
      // Nothing was moving through a long gap, so only the last of it needs working out.
      const played = Math.min(seconds, 0.1);
      now += seconds - played;
      tick = cast.large ? 1 / 120 : 1 / 60;
      decide();
      for (let left = played; left > tick / 2; left -= tick) advance();
      pose.sparks = pose.sparks.filter((each) => each.age < 0.7);
      fast = quick();
      hot = fast || settling();
    },
    /** Seconds until it needs another step: 0 for every frame, Infinity when it has come to rest for good. */
    rest(): number {
      const { mood, large, awake } = cast;
      if (large) return fast ? 0 : hot ? 1 / 30 : 1 / 10;
      if (hot) return 1 / 30;
      let next =
        mood === "waiting" ? nextCall : mood === "working" ? nextTap : mood === "thinking" ? nextLook : Infinity;
      if (awake && mood === "idle") next = Math.min(nextLook, nextBlink);
      // Eyes that shut have to open again.
      if (pose.lid < 1) next = now + 0.13;
      return mood === "ack" ? 0.25 : Math.max(1 / 30, next - now);
    },
  };
}
