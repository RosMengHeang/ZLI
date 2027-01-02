/** A corner of a shape: where its two edges would meet, and how round it is. */
export type Corner = { x: number; y: number; radius: number };

const round = (value: number) => Math.round(value * 100) / 100;

/** A closed SVG path through `corners`, each drawn as a true circular arc. */
export function roundedPath(corners: Corner[]): string {
  const segments = corners.map((corner, index) => {
    const before = corners.at(index - 1) ?? corner;
    const after = corners[(index + 1) % corners.length] ?? corner;
    const inX = before.x - corner.x;
    const inY = before.y - corner.y;
    const outX = after.x - corner.x;
    const outY = after.y - corner.y;
    const inLength = Math.hypot(inX, inY);
    const outLength = Math.hypot(outX, outY);
    const angle = Math.acos((inX * outX + inY * outY) / (inLength * outLength));
    const reach = corner.radius / Math.tan(angle / 2);
    const startX = round(corner.x + (inX / inLength) * reach);
    const startY = round(corner.y + (inY / inLength) * reach);
    const endX = round(corner.x + (outX / outLength) * reach);
    const endY = round(corner.y + (outY / outLength) * reach);
    const sweep = inX * outY - inY * outX < 0 ? 1 : 0;
    return `${index === 0 ? "M" : "L"}${startX} ${startY}A${corner.radius} ${corner.radius} 0 0 ${sweep} ${endX} ${endY}`;
  });
  return `${segments.join("")}Z`;
}
