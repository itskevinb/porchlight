import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

// Zones drawn in the app (Camera page → Zones). Stored in the app's state dir; the detector re-reads the same
// file and tags each event with the zones its object stood in (bottom-centre of the box).

export const Zone = z.object({
  id: z.string().regex(/^[a-z0-9_]{1,40}$/),
  // "mask" = ignore area: motion there never wakes the detector and objects mostly inside it are dropped
  // (swaying decorations, the camera's clock). Masks are never tagged, alerted on or sent to HA.
  // "privacy" = a mask that is also blacked out (a neighbour's window): left out of detection like "mask", filled black
  // in the detector's pictures and in the clips and frames the app cuts (privacy.ts, clips.ts). Not in the recordings.
  // "line" = two points A → B: the detector reports a track that crosses it (feet, as zones), and an alert line makes
  // that an alert. Only `labels`, `alert` and `direction` apply to a line. Detectors from before lines skip them.
  kind: z.enum(["zone", "mask", "privacy", "line"]).default("zone"),
  name: z.string().trim().min(1).max(40),
  // zones and masks: 3 or more corners; lines: exactly 2 points (checked below)
  points: z.array(z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)])).min(2).max(40),
  labels: z.array(z.string().regex(/^[a-z_]{1,20}$/)).max(10).default([]), // which objects count; empty = all
  alert: z.boolean().default(false), // objects in it make the moment an alert
  // Depth cue on a low camera: objects shorter than this fraction of the frame height don't count (far side of the street)
  minSize: z.number().min(0).max(1).default(0),
  // Alert zones only: the object must stay this long before it alerts (a car parking, not passing)
  dwellSeconds: z.number().min(0).max(600).default(0),
  // Zones only: objects here count at a lower detector score than the camera's bar (high = 0.15 lower, highest = 0.25,
  // never under 0.30; services/detect zone_bar). For a gate or a dark corner where a real person scores faint.
  sensitivity: z.enum(["normal", "high", "highest"]).default("normal"),
  // Lines only: which crossings count. "both", or "left" / "right" = ending up on that side of the line as seen walking
  // from its first point to its second on the picture (y grows downward: "left" of a line drawn left to right is the
  // upper side). Absent = both.
  direction: z.enum(["both", "left", "right"]).optional(),
}).superRefine((zone, ctx) => {
  if (zone.kind === "line" ? zone.points.length !== 2 : zone.points.length < 3)
    ctx.addIssue({ code: "custom", path: ["points"], message: zone.kind === "line" ? "a line has exactly 2 points" : "a zone needs at least 3 corners" });
});
export type Zone = z.infer<typeof Zone>;
/** A plain zone (not an ignore area, a privacy area or a line). */
const isZone = (z: Zone) => z.kind !== "mask" && z.kind !== "privacy" && z.kind !== "line";
export const CameraZones = z.array(Zone).max(20).refine((zs) => new Set(zs.map((x) => x.id)).size === zs.length, "zone ids must be unique");

export class ZoneStore {
  private data: Record<string, Zone[]> = {};
  // Cameras whose zones failed the schema at load (a hand edit, a newer version's field): kept as they were and written
  // back untouched on every save, so an edit of another camera doesn't erase them (FEAT-8). Replaced once that
  // camera's zones are set in the app.
  private unparsed: Record<string, unknown> = {};
  private listeners: (() => void)[] = [];

  /** Called after zones are saved (HA re-announces its zone sensors). */
  onChange(fn: () => void): void {
    this.listeners.push(fn);
  }

  constructor(private file: string | null) {
    if (!file) return;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as { cameras?: Record<string, unknown> };
      for (const [cam, zs] of Object.entries(raw.cameras ?? {})) {
        const p = CameraZones.safeParse(zs);
        if (p.success) this.data[cam] = p.data;
        else {
          this.unparsed[cam] = zs;
          console.error(`[zones] ${cam}: zones in ${file} don't pass the schema, ignored here and kept in the file as they are: ${p.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).slice(0, 3).join("; ")}`);
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  get(camera: string): Zone[] {
    return this.data[camera] ?? [];
  }

  set(camera: string, zones: Zone[]): void {
    this.data[camera] = zones;
    delete this.unparsed[camera];
    if (this.file) {
      mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify({ cameras: { ...this.unparsed, ...this.data } }, null, 1));
      renameSync(tmp, this.file); // atomic: the detector never reads half a file
    }
    for (const fn of this.listeners) fn();
  }

  /** zone id → display name, across cameras (moment titles: "Person in Trampoline"). */
  names(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const zs of Object.values(this.data)) for (const z of zs) out[z.id] = z.name;
    return out;
  }

  alertZones(camera: string): string[] {
    return this.get(camera).filter((z) => isZone(z) && z.alert).map((z) => z.id);
  }

  /** Alert zones that need the object to stay a while (zone id → seconds). */
  dwell(camera: string): Record<string, number> {
    return Object.fromEntries(this.get(camera).filter((z) => isZone(z) && z.alert && z.dwellSeconds > 0).map((z) => [z.id, z.dwellSeconds]));
  }

  /** Alert lines (line id → labels it counts, empty = all). */
  alertLines(camera: string): Record<string, string[]> {
    return Object.fromEntries(this.get(camera).filter((z) => z.kind === "line" && z.alert).map((z) => [z.id, z.labels]));
  }

  /** Every line on the camera (ids), alert or not. */
  lines(camera: string): Set<string> {
    return new Set(this.get(camera).filter((z) => z.kind === "line").map((z) => z.id));
  }
}
