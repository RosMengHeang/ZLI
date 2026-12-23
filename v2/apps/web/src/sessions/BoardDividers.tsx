import type { KeyboardEvent, PointerEvent } from "react";

import { MIN_ROW_HEIGHT } from "./sessions.js";
import type { BoardSizes } from "./workbench.js";

/** A column dragged narrower than this would leave a message box too small to type in. */
const MIN_COLUMN_WIDTH = 280;
/** What the last column's header needs beside the window's own buttons, which float over it. */
const CORNER_HEADER_WIDTH = 130;
const STEP = 24;

type Axis = "columns" | "rows";

/** The grid's rows, in the shares the person chose, or equal ones. */
export function boardTracks(count: number, shares: readonly number[] | undefined, minimum: number): string {
  if (shares?.length !== count) return `repeat(${count}, minmax(${minimum}px, 1fr))`;
  return shares.map((share) => `minmax(${minimum}px, ${share}fr)`).join(" ");
}

/** The grid's columns. The last keeps room for its header beside the window's buttons, however wide those are. */
export function boardColumns(count: number, shares: readonly number[] | undefined): string {
  if (count === 1) return "minmax(0, 1fr)";
  const last = `max(${MIN_COLUMN_WIDTH}px, calc(var(--zli-topbar-width, 0px) + ${CORNER_HEADER_WIDTH}px))`;
  const sized = shares?.length === count ? shares : Array.from({ length: count }, () => 1);
  return sized.map((share, at) => `minmax(${at === count - 1 ? last : `${MIN_COLUMN_WIDTH}px`}, ${share}fr)`).join(" ");
}

/** Moves the line after track `index` by `delta` pixels. Only its two neighbours change, down to their minimums. */
export function moveLine(
  sizes: readonly number[],
  index: number,
  delta: number,
  minimum: number,
  afterMinimum = minimum,
): number[] {
  const before = sizes[index] ?? 0;
  const after = sizes[index + 1] ?? 0;
  // Neighbours already under the minimum, as in a small window, can only grow toward it.
  const moved = Math.min(after - Math.min(afterMinimum, after), Math.max(Math.min(minimum, before) - before, delta));
  return sizes.map((size, at) => (at === index ? size + moved : at === index + 1 ? size - moved : size));
}

/** The least size of the track after line `index`. */
function minimumAfter(grid: HTMLElement, axis: Axis, index: number, count: number): number {
  if (axis === "rows") return MIN_ROW_HEIGHT;
  if (index + 1 !== count - 1) return MIN_COLUMN_WIDTH;
  const bar = Number.parseFloat(getComputedStyle(grid).getPropertyValue("--zli-topbar-width")) || 0;
  return Math.max(MIN_COLUMN_WIDTH, bar + CORNER_HEADER_WIDTH);
}

function trackSizes(grid: HTMLElement, axis: Axis): number[] {
  const style = getComputedStyle(grid);
  return (axis === "columns" ? style.gridTemplateColumns : style.gridTemplateRows)
    .split(" ")
    .map((size) => Number.parseFloat(size) || 0);
}

/**
 * The lines between the chats on the board, which drag to resize them. A line belongs to a whole column or row.
 * Double-click makes that direction equal again.
 */
export function BoardDividers({
  columns,
  rows,
  tall,
  scrolls,
  sizes: shares,
  onResize,
}: {
  columns: number;
  rows: number;
  tall: number;
  /** A board that scrolls keeps every row at its least height, so its rows have nothing to trade. */
  scrolls: boolean;
  sizes: BoardSizes | undefined;
  onResize(change: Partial<BoardSizes>): void;
}) {
  const handle = (axis: Axis, index: number) => {
    const upright = axis === "columns";
    const [before = 1, after = 1] = shares?.[axis]?.slice(index, index + 2) ?? [];
    const minimum = upright ? MIN_COLUMN_WIDTH : MIN_ROW_HEIGHT;
    const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
      const line = event.currentTarget;
      const grid = line.parentElement;
      if (!grid || event.button !== 0) return;
      event.preventDefault();
      const start = upright ? event.clientX : event.clientY;
      const sizes = trackSizes(grid, axis);
      const afterMinimum = minimumAfter(grid, axis, index, sizes.length);
      const property = upright ? "gridTemplateColumns" : "gridTemplateRows";
      const drawn = grid.style[property];
      let next: number[] | undefined;
      line.setPointerCapture(event.pointerId);
      line.classList.add("is-dragging");
      const position = (at: globalThis.PointerEvent) => (upright ? at.clientX : at.clientY);
      // Drawn straight on the grid while dragging, so the chats are not all rendered again for each pixel.
      const draw = (at: globalThis.PointerEvent) => {
        next = moveLine(sizes, index, position(at) - start, minimum, afterMinimum);
        grid.style[property] = upright
          ? boardColumns(sizes.length, next)
          : boardTracks(sizes.length, next, MIN_ROW_HEIGHT);
      };
      const finish = (keep: boolean) => {
        line.classList.remove("is-dragging");
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", onUp, true);
        window.removeEventListener("pointercancel", onCancel, true);
        if (keep && next) onResize({ [axis]: next });
        else grid.style[property] = drawn;
      };
      const onMove = (move: globalThis.PointerEvent) => {
        if (move.pointerId !== event.pointerId) return;
        // Let go where the window could not see it, so the drag ended at the last place it was drawn.
        if ((move.buttons & 1) === 0) finish(true);
        else draw(move);
      };
      const onUp = (up: globalThis.PointerEvent) => {
        if (up.pointerId !== event.pointerId) return;
        if (next || position(up) !== start) draw(up);
        finish(true);
      };
      const onCancel = (cancel: globalThis.PointerEvent) => {
        if (cancel.pointerId === event.pointerId) finish(false);
      };
      // The line can lose the pointer in the middle of a drag, as when another window comes to the front. The rest
      // of the drag then goes to whatever is under the pointer, so it is followed on the window, not on the line.
      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", onUp, true);
      window.addEventListener("pointercancel", onCancel, true);
    };
    const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
      const grid = event.currentTarget.parentElement;
      const delta =
        event.key === (upright ? "ArrowLeft" : "ArrowUp")
          ? -STEP
          : event.key === (upright ? "ArrowRight" : "ArrowDown")
            ? STEP
            : 0;
      if (!grid || delta === 0) return;
      event.preventDefault();
      const sizes = trackSizes(grid, axis);
      const afterMinimum = minimumAfter(grid, axis, index, sizes.length);
      onResize({ [axis]: moveLine(sizes, index, delta, minimum, afterMinimum) });
    };
    return (
      // biome-ignore lint/a11y/useSemanticElements: a focusable ARIA separator is the standard splitter pattern; <hr> cannot take focus or pointer drags.
      <div
        key={`${axis}-${index}`}
        className={`board-divider ${upright ? "is-upright" : "is-level"}`}
        style={
          upright
            ? { gridColumn: `${index + 1} / ${index + 2}`, gridRow: "1 / -1" }
            : // The tall tiles at the left span the first two rows, so the line between those starts after them.
              { gridRow: `${index + 1} / ${index + 2}`, gridColumn: `${index === 0 ? tall + 1 : 1} / -1` }
        }
        role="separator"
        aria-orientation={upright ? "vertical" : "horizontal"}
        aria-label={upright ? `Resize column ${index + 1}` : `Resize row ${index + 1}`}
        aria-valuenow={Math.round((100 * before) / (before + after))}
        title="Drag to resize. Double-click to make equal."
        tabIndex={0}
        onPointerDown={onPointerDown}
        onKeyDown={onKeyDown}
        onDoubleClick={() => onResize({ [axis]: undefined })}
      />
    );
  };
  return (
    <>
      {Array.from({ length: columns - 1 }, (_, index) => handle("columns", index))}
      {scrolls ? null : Array.from({ length: rows - 1 }, (_, index) => handle("rows", index))}
    </>
  );
}
