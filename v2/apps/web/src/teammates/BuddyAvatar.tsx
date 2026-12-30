import type { BuddyLook } from "@zli-v2/contracts";
import { type CSSProperties, type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useExternalStore } from "../runtime/useExternalStore.js";
import { useAppSettings } from "../settings/appSettings.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { type Buddy, buddyHex } from "./buddies.js";
import type { BuddyActivity } from "./buddyMotion.js";
import { canPlay, joinStage, type StageCast, type StagePart } from "./buddyStage.js";
import { BOX, FLOOR, PixelBody, STANCE, widthAt } from "./pixelBuddies.js";
import "./buddy.css";

/**
 * What the buddy shows. The eyes carry it and the body acts it out: a start when a task arrives, eyes on the work
 * while a step runs, eyes up while it thinks, wide eyes and hops when it needs the person, a happy hop when a turn
 * ends, a slump when it fails. buddyMotion.ts has the acting, buddyStage.ts plays it.
 */
export type AvatarMood = "idle" | "ack" | "working" | "thinking" | "waiting" | "done" | "failed" | "stopped";

/** At this size and up a resting buddy breathes and looks around; smaller ones rest still in lists. */
const LARGE = 40;

const ACK_MS = 600;
const DONE_MS = 2_400;

/** The mood for an agent's status. A task arriving gets a hop, and a turn that just ended looks happy for a moment. */
export function useAvatarMood(status: string | undefined, stepRunning: boolean): AvatarMood {
  const busy = status === "working" || status === "starting";
  const [flash, setFlash] = useState<"ack" | "done">();
  const wasBusy = useRef(busy);
  useEffect(() => {
    const was = wasBusy.current;
    wasBusy.current = busy;
    const next = !was && busy ? "ack" : was && !busy && status === "idle" ? "done" : undefined;
    if (!next) return undefined;
    setFlash(next);
    const timer = setTimeout(() => setFlash(undefined), next === "ack" ? ACK_MS : DONE_MS);
    return () => clearTimeout(timer);
  }, [busy, status]);
  if (status === "waiting") return "waiting";
  if (status === "failed") return "failed";
  if (status === "stopped") return "stopped";
  if (busy) return flash === "ack" ? "ack" : stepRunning ? "working" : "thinking";
  return flash === "done" ? "done" : "idle";
}

const moodText: Record<AvatarMood, string> = {
  idle: "ready",
  ack: "starting",
  working: "working",
  thinking: "thinking",
  waiting: "needs you",
  done: "done",
  failed: "failed",
  stopped: "stopped",
};

/**
 * The corner flag. Needing the person is the only one with a mark in it, and the largest, so it is found by its shape
 * and not only its color; a turn that ended is a green dot and a failure a red one.
 */
const flagFor: Partial<Record<AvatarMood, string>> = { waiting: "is-waiting", done: "is-done", failed: "is-failed" };
/** A picture has no eyes to show that it is busy, so the flag says that too. */
const pictureFlagFor: Partial<Record<AvatarMood, string>> = {
  ...flagFor,
  ack: "is-busy",
  working: "is-busy",
  thinking: "is-busy",
};

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";
const reducedMotion = () => typeof window.matchMedia === "function" && window.matchMedia(REDUCED_MOTION).matches;
function onReducedMotion(listener: () => void): () => void {
  if (typeof window.matchMedia !== "function") return () => undefined;
  const query = window.matchMedia(REDUCED_MOTION);
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
}

/** Hands the buddy to the stage while motion is on. Without it the still SVG stays, in the mood's settled pose. */
function useBuddyMotion(host: RefObject<HTMLElement | null>, cast: StageCast, moves: boolean) {
  const part = useRef<StagePart>(undefined);
  const latest = useRef(cast);
  latest.current = cast;
  useLayoutEffect(() => {
    if (!moves || !host.current || !canPlay()) return undefined;
    const joined = joinStage(host.current, latest.current);
    part.current = joined;
    return () => {
      part.current = undefined;
      joined.leave();
    };
  }, [host, moves]);
  const { look, mood, large, awake, activity, attentive, color, size, image } = cast;
  useLayoutEffect(() => {
    part.current?.recast({ look, mood, large, awake, activity, attentive, color, size, image });
  }, [look, mood, large, awake, activity, attentive, color, size, image]);
}

export function BuddyAvatar({
  buddy,
  look = "blob",
  image,
  mood = "idle",
  size = 24,
  provider,
  name,
  className,
  activity,
  attentive,
}: {
  buddy: Buddy;
  /** Its pixel body. */
  look?: BuddyLook | undefined;
  /** A picture the person gave it, shown in place of the body. It moves the same way, and the flag shows its mood. */
  image?: string | undefined;
  mood?: AvatarMood;
  size?: number;
  /** Draws the agent's own mark in the corner, so the buddy never hides which agent it is. */
  provider?: string | undefined;
  /** Spoken with the mood, such as "Reviewer, working". Without it the buddy is decoration. */
  name?: string | undefined;
  className?: string | undefined;
  /** What it is busy with while it works: typing (the default), reading or browsing. */
  activity?: BuddyActivity | undefined;
  /** The person is typing to it: a resting buddy of 40px and up leans in and looks down at the words. */
  attentive?: boolean | undefined;
}) {
  const { animateTeammates } = useAppSettings();
  const reduced = useExternalStore(onReducedMotion, reducedMotion, () => true);
  const host = useRef<HTMLSpanElement>(null);
  useBuddyMotion(
    host,
    {
      look: image ? "picture" : look,
      mood,
      large: size >= LARGE,
      awake: size >= LARGE,
      activity,
      attentive,
      color: buddyHex(buddy),
      size,
      image,
    },
    animateTeammates && !reduced,
  );
  const classes = [
    "buddy-avatar",
    "is-tile",
    `is-${buddy}`,
    `is-${mood}`,
    size >= LARGE ? "is-large" : "",
    animateTeammates ? "" : "is-still",
    className ?? "",
  ].filter(Boolean);
  const flag = (image ? pictureFlagFor : flagFor)[mood];
  return (
    <span
      ref={host}
      className={classes.join(" ")}
      style={{ width: size, height: size }}
      {...(name ? { role: "img", "aria-label": `${name}, ${moodText[mood]}` } : { "aria-hidden": true })}
      title={name ? `${name}, ${moodText[mood]}` : undefined}
    >
      {image ? (
        <img className="buddy-avatar-image" src={image} alt="" width={size} height={size} draggable={false} />
      ) : (
        <TileArt buddy={buddy} look={look} mood={mood} size={size} />
      )}
      {flag ? <Flag kind={flag} size={size} /> : null}
      {provider && size >= 20 ? (
        <span className="buddy-avatar-mark" aria-hidden="true">
          <ProviderMark provider={provider} size={Math.max(9, Math.round(size * 0.38))} />
        </span>
      ) : null}
    </span>
  );
}

/** Pixels of the mark inside a flag: "!" when it needs the person, three dots while a picture is busy. */
const flagMarks: Record<string, readonly [x: number, y: number, height: number][]> = {
  "is-waiting": [
    [3, 1, 3],
    [3, 5, 1],
  ],
  "is-busy": [
    [1, 3, 1],
    [3, 3, 1],
    [5, 3, 1],
  ],
};

function Flag({ kind, size }: { kind: string; size: number }) {
  const marks = flagMarks[kind];
  const side = marks
    ? Math.min(26, Math.max(9, Math.round(size * 0.18 + 6)))
    : Math.min(14, Math.max(6, Math.round(size * 0.1 + 4)));
  return (
    <span className={`buddy-avatar-flag ${kind}`} style={{ "--flag": `${side}px` } as CSSProperties} aria-hidden="true">
      {marks ? (
        <svg viewBox="0 0 7 7" shapeRendering="crispEdges" aria-hidden="true">
          {marks.map(([x, y, height]) => (
            <rect key={`${x}-${y}`} x={x} y={y} width={1} height={height} fill="currentColor" />
          ))}
        </svg>
      ) : null}
    </span>
  );
}

/**
 * The buddy: its pixel body in its color, with eyes that carry the mood. Plain SVG with its colors inline, so it
 * also draws outside the page (notification icons).
 */
export function TileArt({
  buddy,
  look = "blob",
  mood = "idle",
  size,
}: {
  buddy: Buddy;
  look?: BuddyLook | undefined;
  mood?: AvatarMood;
  size: number;
}) {
  const height = STANCE[mood];
  const stance =
    height === 1
      ? undefined
      : `translate(${BOX / 2} ${FLOOR}) scale(${widthAt(height)} ${height}) translate(${-BOX / 2} ${-FLOOR})`;
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      className="buddy-avatar-art"
      viewBox="0 0 32 32"
      width={size}
      height={size}
      aria-hidden="true"
    >
      <g transform={stance}>
        <PixelBody look={look} color={buddyHex(buddy)} mood={mood} />
      </g>
    </svg>
  );
}
