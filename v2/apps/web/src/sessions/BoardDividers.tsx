import type { KeyboardEvent, PointerEvent } from "react";

import { MIN_ROW_HEIGHT } from "./sessions.js";
import type { BoardSizes } from "./workbench.js";

/** A column dragged narrower than this would leave a message box too small to type in. */
const MIN_COLUMN_WIDTH = 280;
const STEP = 24;

type Axis = "columns" | "rows";

/** The grid's tracks for one direction, in the shares the person chose, or equal ones. */
export function boardTracks(count: number, shares: readonly number[] | undefined, minimum: number): string {
  if (shares?.length !== count) return `repeat(${count}, minmax(${minimum}px, 1fr))`;
  return shares.map((share) => `minmax(${minimum}px, ${share}fr)`).join(" ");
}

/** Moves the line after track `index` by `delta` pixels. Only its two neighbours change, down to the minimum. */
export function moveLine(sizes: readonly number[], index: number, delta: number, minimum: number): number[] {
  const before = sizes[index] ?? 0;
  const after = sizes[index + 1] ?? 0;
  // Neighbours already under the minimum, as in a small window, can only grow toward it.
  const least = Math.min(minimum, before, after);
  const moved = Math.min(after - least, Math.max(least - before, delta));
  return sizes.map((size, at) => (at === index ? size + moved : at === index + 1 ? size - moved : size));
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
      const property = upright ? "gridTemplateColumns" : "gridTemplateRows";
      const drawn = grid.style[property];
      let next: number[] | undefined;
      line.setPointerCapture(event.pointerId);
      line.classList.add("is-dragging");
      // Drawn straight on the grid while dragging, so the chats are not all rendered again for each pixel.
      const onMove = (move: globalThis.PointerEvent) => {
        next = moveLine(sizes, index, (upright ? move.clientX : move.clientY) - start, minimum);
        grid.style[property] = boardTracks(sizes.length, next, upright ? 0 : MIN_ROW_HEIGHT);
      };
      const finish = (end: globalThis.PointerEvent) => {
        line.classList.remove("is-dragging");
        line.removeEventListener("pointermove", onMove);
        line.removeEventListener("pointerup", finish);
        line.removeEventListener("pointercancel", finish);
        if (end.type === "pointerup" && next) onResize({ [axis]: next });
        else grid.style[property] = drawn;
      };
      line.addEventListener("pointermove", onMove);
      line.addEventListener("pointerup", finish);
      line.addEventListener("pointercancel", finish);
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
      onResize({ [axis]: moveLine(trackSizes(grid, axis), index, delta, minimum) });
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
