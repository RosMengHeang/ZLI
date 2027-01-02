import { GAP, PIECE_HEIGHT } from "./dockShape.js";
import { roundedPath } from "./roundedPath.js";

const MARK_TOP_WIDTH = 52;
const MARK_BOTTOM_WIDTH = 67;

/**
 * The two pieces of a warning dialog: the body, with its bottom left corner cut away, and the piece that fills the
 * cut and holds the icon. The gap between them is the same width along the top, the curve and the slant.
 */
export function warningShape(width: number, height: number): { body: string; mark: string } {
  const top = height - PIECE_HEIGHT;
  const lean = (MARK_BOTTOM_WIDTH - MARK_TOP_WIDTH) / PIECE_HEIGHT;
  // Moving a slanted edge sideways by this much puts it GAP away, measured straight across the gap.
  const shift = GAP * Math.hypot(1, lean);
  return {
    mark: roundedPath([
      { x: 0, y: top, radius: 10 },
      { x: MARK_TOP_WIDTH, y: top, radius: 10 },
      { x: MARK_BOTTOM_WIDTH, y: height, radius: 5 },
      { x: 0, y: height, radius: 12 },
    ]),
    body: roundedPath([
      { x: 0, y: 0, radius: 14 },
      { x: width, y: 0, radius: 14 },
      { x: width, y: height, radius: 14 },
      { x: MARK_BOTTOM_WIDTH + shift, y: height, radius: 11 },
      { x: MARK_TOP_WIDTH + shift - GAP * lean, y: top - GAP, radius: 10 + GAP },
      { x: 0, y: top - GAP, radius: 12 },
    ]),
  };
}
