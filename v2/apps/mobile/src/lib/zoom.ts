export type Size = { width: number; height: number };
export type Point = { x: number; y: number };
/** How far a picture is moved from the middle of the screen, and how much it is enlarged. */
export type View = Point & { scale: number };

export const MAX_ZOOM = 5;
export const DOUBLE_TAP_ZOOM = 2.5;
export const RESTING: View = { scale: 1, x: 0, y: 0 };

/** The picture at its largest inside the screen. */
export function fit(picture: Size, screen: Size): Size {
  if (picture.width <= 0 || picture.height <= 0) return screen;
  const scale = Math.min(screen.width / picture.width, screen.height / picture.height);
  return { width: picture.width * scale, height: picture.height * scale };
}

/** Enlarges to `scale` with what is under `from` ending under `to`. Points count from the middle of the screen. */
export function zoomAt(view: View, scale: number, from: Point, to: Point = from): View {
  const ratio = scale / view.scale;
  return { scale, x: to.x - (from.x - view.x) * ratio, y: to.y - (from.y - view.y) * ratio };
}

/** The nearest place a picture may rest: no smaller than the screen fits it, and no gap where it could fill one. */
export function settle(view: View, fitted: Size, screen: Size): View {
  const scale = Math.min(MAX_ZOOM, Math.max(1, view.scale));
  // A pinch past the limit comes back around the middle of the screen, which it was already near.
  const { x, y } = scale === view.scale ? view : zoomAt(view, scale, { x: 0, y: 0 });
  const reach = (size: number, room: number) => Math.max(0, (size * scale - room) / 2);
  const reachX = reach(fitted.width, screen.width);
  const reachY = reach(fitted.height, screen.height);
  // `+ 0` turns -0 into 0.
  return {
    scale,
    x: Math.min(reachX, Math.max(-reachX, x)) + 0,
    y: Math.min(reachY, Math.max(-reachY, y)) + 0,
  };
}

/** A drawing's shape from its own markup, so it fills the viewer the way a picture does. */
export function drawingSize(svg: string): Size {
  const tag = /<svg\b[^>]*>/iu.exec(svg)?.[0] ?? "";
  const box = /viewBox\s*=\s*["']\s*[-\d.e]+[\s,]+[-\d.e]+[\s,]+([\d.e]+)[\s,]+([\d.e]+)/iu.exec(tag);
  const side = (name: string) =>
    Number(new RegExp(`\\s${name}\\s*=\\s*["']\\s*([\\d.]+)(?:px)?\\s*["']`, "iu").exec(tag)?.[1]);
  const width = box ? Number(box[1]) : side("width");
  const height = box ? Number(box[2]) : side("height");
  return width > 0 && height > 0 ? { width, height } : { width: 4, height: 3 };
}
