import { type Corner, roundedPath } from "./roundedPath.js";

/** The height of the step row: --zli-slant-row. */
export const TAB_HEIGHT = 38;
/** How far a slanted side leans to each side of its column's edge, top to bottom. */
const LEAN = 8;
/** --zli-slant-gap */
export const GAP = 4;
const TILT = (2 * LEAN) / TAB_HEIGHT;
// Moving a slanted edge sideways by half of this on both sides leaves GAP between them, measured straight across.
const SHIFT = GAP * Math.hypot(1, TILT);
/** --zli-slant-piece-height */
export const PIECE_HEIGHT = TAB_HEIGHT - GAP;

export type DockRow = { grow?: number | undefined; tail?: number | undefined };

/**
 * The pieces of a card with steps, in the warning dialog's shape: the body, whose top edge rises into the picked step,
 * and one slanted piece for each other step. The gap around every piece is the same width. One step is a plain card.
 * The picked step is `grow` times as wide as the others. A `tail` cuts one more piece, that wide, from the end of the
 * row for the card's own buttons.
 */
export function dockShape(
  width: number,
  height: number,
  selected: number,
  count: number,
  { grow = 1, tail = 0 }: DockRow = {},
): { body: string; pieces: string[] } {
  const column = (width - tail) / (count - 1 + grow);
  const total = tail > 0 ? count + 1 : count;
  const start = (index: number) => (index > count ? width : column * (index > selected ? index + grow - 1 : index));
  /** Where the edge between step `index - 1` and step `index` is at height `y`, on its left (-1) or right (1) side. */
  const edge = (index: number, y: number, side: -1 | 1) => {
    const slant = LEAN - TILT * y;
    return start(index) + (index <= selected ? slant : -slant) + (side * SHIFT) / 2;
  };

  const body: Corner[] = [];
  if (selected === 0) body.push({ x: 0, y: 0, radius: 12 });
  else {
    body.push(
      { x: 0, y: TAB_HEIGHT, radius: 12 },
      { x: edge(selected, TAB_HEIGHT, 1), y: TAB_HEIGHT, radius: 8 + GAP },
      { x: edge(selected, 0, 1), y: 0, radius: 9 },
    );
  }
  if (selected === total - 1) body.push({ x: width, y: 0, radius: 12 });
  else {
    body.push(
      { x: edge(selected + 1, 0, -1), y: 0, radius: 9 },
      { x: edge(selected + 1, TAB_HEIGHT, -1), y: TAB_HEIGHT, radius: 8 + GAP },
      { x: width, y: TAB_HEIGHT, radius: 12 },
    );
  }
  body.push({ x: width, y: height, radius: 14 }, { x: 0, y: height, radius: 14 });

  const pieces = Array.from({ length: total }, (_, index) => {
    if (index === selected) return "";
    const first = index === 0;
    const last = index === total - 1;
    return roundedPath([
      { x: first ? 0 : edge(index, 0, 1), y: 0, radius: first ? 12 : 8 },
      { x: last ? width : edge(index + 1, 0, -1), y: 0, radius: last ? 12 : 8 },
      { x: last ? width : edge(index + 1, PIECE_HEIGHT, -1), y: PIECE_HEIGHT, radius: 8 },
      { x: first ? 0 : edge(index, PIECE_HEIGHT, 1), y: PIECE_HEIGHT, radius: 8 },
    ]);
  });
  return { body: roundedPath(body), pieces };
}
