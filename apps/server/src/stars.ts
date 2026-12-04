import express, { type Request, type Router } from "express";
import type { Authed } from "./auth.js";
import { loadJson, saveJson } from "./jsonfile.js";
import type { Moment } from "./moments.js";

// Starred moments (docs/features-2026-12.md): anyone who sees a moment's camera can star it, for the whole house.
// A star only marks the moment; with "offsite": {"important": {"starred": true}} its clip also goes off-site
// (offsite.ts). Unstarring never deletes a copy already made: it ages out by keepDays. stateDir/stars.json.

export interface Star {
  at: number;
  by: string; // who starred it (user id; "admin" with sign-in off)
  camera: string; // the moment's camera and start, so off-site copies can pick starred moments without reading them
  start: number;
}

/** Stars are dropped this long after their moment. The moments are gone after 14 days, but off-site copies keep a
 * starred clip for offsite.starredKeepDays (at most 365) by checking its star: a shorter keep here hid a 90-day
 * copy at day 61 (review 2026-12). */
export const STAR_KEEP_SECONDS = 400 * 86400;
const KEEP_SECONDS = STAR_KEEP_SECONDS;

export class StarStore {
  private map = new Map<string, Star>();

  constructor(private file: string | null) {
    if (!file) return;
    for (const [id, s] of Object.entries(loadJson<Record<string, Star>>(file) ?? {})) this.map.set(id, s);
  }

  has(id: string): boolean {
    return this.map.has(id);
  }

  get(id: string): Star | undefined {
    return this.map.get(id);
  }

  entries(): [string, Star][] {
    return [...this.map];
  }

  add(id: string, s: Omit<Star, "at">, now = Date.now() / 1000): void {
    if (this.map.has(id)) return;
    this.map.set(id, { at: now, ...s });
    this.save(now);
  }

  /** False when it wasn't starred. */
  remove(id: string, now = Date.now() / 1000): boolean {
    if (!this.map.delete(id)) return false;
    this.save(now);
    return true;
  }

  private save(now: number): void {
    for (const [id, s] of this.map) if (s.start < now - KEEP_SECONDS) this.map.delete(id);
    if (this.file) saveJson(this.file, Object.fromEntries(this.map));
  }
}

/**
 * POST / DELETE /:id/star, mounted at /api/moments. Anyone signed in who sees the moment's camera (`get` resolves only
 * those; 404 for the rest, like every moment route). The Origin check for non-GET requests is the app's (origin.ts).
 */
export function starRoutes(store: StarStore, get: (req: Request, id: string) => Promise<Moment | null>): Router {
  const r = express.Router();
  r.post("/:id/star", async (req, res, next) => {
    try {
      const m = await get(req, String(req.params.id));
      if (!m) return res.status(404).json({ error: "not found" });
      store.add(m.id, { by: (req as Authed).user?.id ?? "admin", camera: m.cameraId, start: m.start });
      res.json({ starred: true });
    } catch (err) {
      next(err);
    }
  });
  r.delete("/:id/star", async (req, res, next) => {
    try {
      const m = await get(req, String(req.params.id));
      if (!m) return res.status(404).json({ error: "not found" });
      store.remove(m.id);
      res.json({ starred: false });
    } catch (err) {
      next(err);
    }
  });
  return r;
}
