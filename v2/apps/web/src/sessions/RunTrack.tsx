import { useEffect, useState } from "react";

import type { RunTrackData } from "./raceTrack.js";
import "./raceTrack.css";

export const TRACK_SLOTS = 72;

/** The time now, refreshed each second while something is running. */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function countText(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

export function trackText({ steps, edits, failed }: RunTrackData): string {
  if (steps === 0) return "No steps yet";
  return [countText(steps, "step"), countText(edits, "edit"), ...(failed > 0 ? [`${failed} failed`] : [])].join(", ");
}

/** A run's steps drawn as ticks along the time all runs of the group share. */
export function RunTrack({ track, running }: { track: RunTrackData; running: boolean }) {
  const text = trackText(track);
  const last = track.slots.findLastIndex((slot) => slot !== "after");
  return (
    <span className="run-track" role="img" aria-label={text} title={text}>
      {track.slots.map((slot, index) => (
        <span
          // biome-ignore lint/suspicious/noArrayIndexKey: a slot is its place on the time axis.
          key={index}
          className={`run-track-slot is-${running && index === last ? "now" : slot}`}
        />
      ))}
    </span>
  );
}

/** What the tick colors mean. */
export function RunTrackLegend() {
  return (
    <ul className="run-track-legend" aria-label="What the ticks mean">
      <li>
        <span className="run-track-slot is-step" /> Step
      </li>
      <li>
        <span className="run-track-slot is-edit" /> Edit
      </li>
      <li>
        <span className="run-track-slot is-passed" /> Check passed
      </li>
      <li>
        <span className="run-track-slot is-failed" /> Failed
      </li>
    </ul>
  );
}
