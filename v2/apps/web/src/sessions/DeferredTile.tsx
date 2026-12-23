import { type ReactNode, useEffect, useState } from "react";

const waiting: (() => void)[] = [];
let timer: number | undefined;

function openNext(): void {
  timer = undefined;
  waiting.shift()?.();
  schedule();
}

function schedule(): void {
  // A timer rather than an animation frame, which a hidden window never runs.
  if (timer === undefined && waiting.length > 0) timer = window.setTimeout(openNext, 16);
}

/** Runs `open` when its turn comes, one per frame. Returns a way to leave the line. */
function waitTurn(open: () => void): () => void {
  waiting.push(open);
  schedule();
  return () => {
    const index = waiting.indexOf(open);
    if (index >= 0) waiting.splice(index, 1);
  };
}

/**
 * A place on the board whose transcript or terminal opens in turn. Opening one is heavy enough that a whole
 * board in a single render froze the window. `now` skips the line, for the tile the person is looking at.
 */
export function DeferredTile({
  sessionId,
  title,
  tall,
  corners,
  now,
  children,
}: {
  sessionId: string;
  title: string;
  tall: boolean;
  corners: { left: boolean; right: boolean };
  now: boolean;
  children: () => ReactNode;
}) {
  const [opened, setOpened] = useState(now);
  // Once open, a tile stays open when the focus moves on.
  if (now && !opened) setOpened(true);
  useEffect(() => (opened ? undefined : waitTurn(() => setOpened(true))), [opened]);
  if (opened || now) return children();
  return (
    <section
      className={`agent-tile is-waiting${tall ? " is-tall" : ""}${corners.left ? " is-top-left" : ""}${corners.right ? " is-top-right" : ""}`}
      data-session-id={sessionId}
      aria-label={title}
      aria-busy="true"
    >
      <header className="tile-header">
        <span className="tile-title">{title}</span>
      </header>
    </section>
  );
}
