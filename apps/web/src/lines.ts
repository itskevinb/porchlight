// Lines in the zone editor (zone kind "line"): two points A → B. A one-way line counts only crossings that end on its
// "left" or "right" side, as seen walking from A to B on the picture (y grows downward, as in services/detect
// line_side). The editor shows that as an arrow across the line's middle, pointing to the side that counts.

export type Direction = "both" | "left" | "right";
type Pt = [number, number];

/** Next direction for the Flip button: one way flips; both ways stays both. */
export function flip(d: Direction | undefined): Direction {
  return d === "left" ? "right" : d === "right" ? "left" : "both";
}

/** Which side a point is on: -1 left, 1 right, 0 on the line (screen coordinates, as the detector computes it). */
export function sideOf(p: Pt, a: Pt, b: Pt): -1 | 0 | 1 {
  const d = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
  return d < 0 ? -1 : d > 0 ? 1 : 0;
}

/**
 * The arrows to draw across a line, in the picture's normalised coordinates: one shaft per side that counts, from the
 * middle of the line out to that side, each `len` long as a share of the picture's height. `aspect` is the picture's
 * width / height, so the arrow looks square to the line on a 16:9 still drawn in a 0..1 × 0..1 SVG.
 */
export function arrows(a: Pt, b: Pt, direction: Direction | undefined, aspect: number, len = 0.09): { from: Pt; to: Pt; head: Pt[] }[] {
  const dx = (b[0] - a[0]) * aspect; // in units of the picture's height
  const dy = b[1] - a[1];
  const n = Math.hypot(dx, dy);
  if (n === 0) return [];
  const left: [number, number] = [dy / n, -dx / n]; // unit normal to the left of A → B (y down)
  const mid: Pt = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const sides = direction === "left" ? [-1] : direction === "right" ? [1] : [-1, 1];
  const toPic = (vx: number, vy: number): Pt => [vx / aspect, vy];
  return sides.map((s) => {
    // s = -1 → left normal, s = 1 → right normal
    const nx = s === -1 ? left[0] : -left[0];
    const ny = s === -1 ? left[1] : -left[1];
    const [ox, oy] = toPic(nx * len, ny * len);
    const to: Pt = [mid[0] + ox, mid[1] + oy];
    const h = len * 0.4; // arrowhead: back along the shaft and out to each side
    const [bx, by] = toPic(-nx * h, -ny * h);
    const [px, py] = toPic(-ny * h * 0.6, nx * h * 0.6);
    return { from: mid, to, head: [to, [to[0] + bx + px, to[1] + by + py], [to[0] + bx - px, to[1] + by - py]] };
  });
}
