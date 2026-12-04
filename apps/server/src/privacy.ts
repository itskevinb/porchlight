import { createHash } from "node:crypto";
import type { Zone } from "./zones.js";

// Privacy masks (zones of kind "privacy", 2026-12): areas of a camera's picture that are none of our business (a
// neighbour's window). The detector leaves them out like an ignore area and fills them black in every picture it
// writes; here they are burnt into the clips and frames the app cuts from the recordings (clips.ts). The recordings
// on disk, the RTSP restream, HomeKit and go2rtc's own API are NOT masked: see deploy/README.md, "Privacy masks".

export type Polygon = [number, number][];

/** A camera's privacy polygons (normalised 0..1 frame fractions, x then y). Empty = nothing to mask. */
export function privacyPolygons(zones: Zone[]): Polygon[] {
  return zones.filter((z) => z.kind === "privacy" && z.points.length >= 3).map((z) => z.points.map(([x, y]) => [x, y] as [number, number]));
}

/** Short stable key of a polygon set: part of a masked clip's cache name, so a changed mask never serves an old cut. */
export function maskKey(polys: Polygon[]): string {
  return createHash("sha256").update(JSON.stringify(polys)).digest("hex").slice(0, 10);
}

/** Which pixels of a w×h frame are covered: a pixel is inside when its centre is (even-odd rule), and every polygon
 * is grown by one pixel so the edge never shows a sliver. Row-major, 1 = black it out. */
export function coverage(w: number, h: number, polys: Polygon[]): Uint8Array {
  const out = new Uint8Array(w * h);
  for (const poly of polys) {
    const pts = poly.map(([x, y]) => [x * w, y * h] as const);
    for (let row = 0; row < h; row++) {
      const cy = row + 0.5;
      const xs: number[] = [];
      for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
        const [xi, yi] = pts[i];
        const [xj, yj] = pts[j];
        if (yi > cy !== yj > cy) xs.push(xi + ((cy - yi) * (xj - xi)) / (yj - yi));
      }
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        // pixels whose centre lies between the crossings, plus one either side
        const from = Math.max(0, Math.ceil(xs[k] - 0.5) - 1);
        const to = Math.min(w - 1, Math.floor(xs[k + 1] - 0.5) + 1);
        if (to < from) continue;
        out.fill(1, row * w + from, row * w + to + 1);
      }
    }
  }
  // one pixel taller too: each covered pixel covers the ones above and below it
  const grown = out.slice();
  for (let i = 0; i < out.length; i++)
    if (out[i]) {
      if (i >= w) grown[i - w] = 1;
      if (i + w < out.length) grown[i + w] = 1;
    }
  return grown;
}

/** The mask as a PAM image (grey + alpha) ffmpeg overlays on the video: black, opaque where covered, clear elsewhere. */
export function maskPam(w: number, h: number, polys: Polygon[]): Buffer {
  const cov = coverage(w, h, polys);
  const head = Buffer.from(`P7\nWIDTH ${w}\nHEIGHT ${h}\nDEPTH 2\nMAXVAL 255\nTUPLTYPE GRAYSCALE_ALPHA\nENDHDR\n`, "ascii");
  const px = Buffer.alloc(w * h * 2); // grey 0 everywhere; alpha 255 where covered
  for (let i = 0; i < cov.length; i++) if (cov[i]) px[i * 2 + 1] = 255;
  return Buffer.concat([head, px]);
}
