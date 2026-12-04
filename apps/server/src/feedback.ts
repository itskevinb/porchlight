import { readFileSync, renameSync, writeFileSync } from "node:fs";
import express, { type Request, type Router } from "express";
import { adminOnly } from "./admin.js";
import type { Authed } from "./auth.js";
import type { Track } from "./grouping.js";
import type { Moment } from "./moments.js";
import type { SearchFn } from "./search.js";
import type { MomentSource } from "./source.js";

// Mark incorrect (2026-10-18, the owner's choice: hush it and learn). An admin marks a moment's detection as wrong: the
// moment is hushed (dimmed, never deleted: rule 6), and later detections that look like it are hushed too and don't
// push. "Looks like" = same camera, same detected label, about the same place (box centre within 0.12 of the frame)
// and a CLIP close-up similarity of 0.90 or more. Measured on the porch (2026-10-18, Claude's hushed decorations vs
// verified people): a false detection's nearest other false one scored ≥ 0.90, a real person's nearest false one
// ≤ 0.68. In the back yard (small sub-stream crops) real people reached 0.89, so there it rarely matches: safety first.
// Both are undone from the moment: "Not incorrect" forgets a mark (and what it hushed), "This one is real" keeps one
// look-alike from being hushed.

export const LOOKALIKE = 0.9;
export const NEAR = 0.12;

interface Mark {
  moment: string;
  camera: string;
  label: string;
  track: string;
  center: [number, number];
  vec: number[];
  by: string;
  at: number;
}

interface FeedbackData {
  marks: Mark[];
  auto: Record<string, { mark: string; score: number; at: number }>; // moment → the mark it looked like
  real: Record<string, number>; // moments kept real by hand (never auto-hushed)
}

const KEEP = 14 * 86400; // auto/real entries outlive the moments they're about by little; marks are kept until undone

export class FeedbackStore {
  data: FeedbackData;
  constructor(private file: string | null) {
    try {
      this.data = JSON.parse(readFileSync(file ?? "", "utf8")) as FeedbackData;
    } catch {
      this.data = { marks: [], auto: {}, real: {} };
    }
    this.data.marks ??= [];
    this.data.auto ??= {};
    this.data.real ??= {};
  }
  save() {
    if (!this.file) return;
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.data));
    renameSync(`${this.file}.tmp`, this.file);
  }
}

export type Hush = { why: "marked" | "lookalike"; score?: number } | null;

const center = (t: Track): [number, number] => [(t.box[0] + t.box[2]) / 2, (t.box[1] + t.box[3]) / 2];
const dot = (a: number[], b: number[]) => a.reduce((s, v, i) => s + v * (b[i] ?? 0), 0);

export interface FeedbackOptions {
  store: FeedbackStore;
  source: MomentSource;
  search: SearchFn;
  now?: () => number;
  log?: (msg: string) => void;
}

export function createFeedback(o: FeedbackOptions) {
  const now = o.now ?? (() => Date.now() / 1000);
  const log = o.log ?? ((m: string) => console.log(`[feedback] ${m}`));
  const checked = new Set<string>(); // tracks already compared (or given up on)
  const d = () => o.store.data;

  /** Is this moment hushed by a mark (its own, or a look-alike)? Sync: from the store only (for listing moments). */
  function hushOf(id: string): Hush {
    if (d().marks.some((m) => m.moment === id)) return { why: "marked" };
    const a = d().auto[id];
    if (a && !d().real[id] && d().marks.some((m) => m.moment === a.mark)) return { why: "lookalike", score: a.score };
    return null;
  }

  async function vectorsFor(tracks: Track[]): Promise<Record<string, number[]>> {
    if (!o.search.vectors || !tracks.length) return {};
    const crops = Object.fromEntries(tracks.filter((t) => t.snapshot).map((t) => [t.id, t.snapshot!]));
    return o.search.vectors(tracks.map((t) => t.id), crops);
  }

  /**
   * Compare a moment's new detections with the marks on its camera. Records and returns a look-alike hush. Used before
   * a push (notifier `suppress`) and by the background pass, so the moment is dimmed even when nothing would push.
   */
  async function check(m: Moment): Promise<Hush> {
    const already = hushOf(m.id);
    if (already || d().real[m.id]) return already;
    const marks = d().marks.filter((x) => x.camera === m.cameraId);
    if (!marks.length || !o.source.tracksOf) return null;
    const tracks = (await o.source.tracksOf(m)).filter((t) => !checked.has(t.id) && marks.some((x) => x.label === t.label));
    if (!tracks.length) return null;
    const vecs = await vectorsFor(tracks);
    let best: { mark: string; score: number } | null = null;
    for (const t of tracks) {
      const v = vecs[t.id];
      if (!v) continue; // no close-up yet: try again next time
      checked.add(t.id);
      const c = center(t);
      for (const x of marks) {
        if (x.label !== t.label || Math.hypot(c[0] - x.center[0], c[1] - x.center[1]) > NEAR) continue;
        const s = dot(v, x.vec);
        if (s >= LOOKALIKE && (!best || s > best.score)) best = { mark: x.moment, score: Math.round(s * 1000) / 1000 };
      }
    }
    if (!best) return null;
    d().auto[m.id] = { ...best, at: now() };
    o.store.save();
    log(`${m.cameraId} ${m.id}: hushed, looks like ${best.mark} (${best.score})`);
    return { why: "lookalike", score: best.score };
  }

  /** Background: moments of the last 15 min on cameras with marks. */
  async function tick(cameras: Parameters<MomentSource["list"]>[0]["cameras"]): Promise<number> {
    const withMarks = new Set(d().marks.map((x) => x.camera));
    const cams = cameras.filter((c) => withMarks.has(c.id));
    if (!cams.length) return 0;
    let n = 0;
    for (const m of await o.source.list({ cameras: cams, after: now() - 900, limit: 300 })) if ((await check(m))?.why === "lookalike") n++;
    if (checked.size > 20000) checked.clear();
    for (const [id, a] of Object.entries(d().auto)) if (a.at < now() - KEEP) delete d().auto[id];
    for (const [id, at] of Object.entries(d().real)) if (at < now() - KEEP) delete d().real[id];
    return n;
  }

  function start(cameras: Parameters<typeof tick>[0], intervalMs = 10_000): () => void {
    let running = false;
    const timer = setInterval(() => {
      if (running) return;
      running = true;
      tick(cameras)
        .catch((e) => log(`pass failed: ${e instanceof Error ? e.message : e}`))
        .finally(() => (running = false));
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  async function mark(m: Moment, by: string): Promise<void> {
    if (d().marks.some((x) => x.moment === m.id)) return;
    const tracks = o.source.tracksOf ? await o.source.tracksOf(m) : [];
    const key = tracks.find((t) => t.id === m.key) ?? tracks[0];
    if (!key) throw new Error("This moment has no detection to learn from");
    const vec = (await vectorsFor([key]))[key.id];
    if (!vec) throw new Error("Its close-up isn't ready yet: try again in a minute");
    d().marks.push({ moment: m.id, camera: m.cameraId, label: key.label, track: key.id, center: center(key), vec, by, at: now() });
    delete d().real[m.id];
    o.store.save();
    log(`${m.cameraId} ${m.id}: marked incorrect by ${by} (${key.label})`);
  }

  function unmark(id: string): boolean {
    const before = d().marks.length;
    d().marks = d().marks.filter((x) => x.moment !== id);
    for (const [k, a] of Object.entries(d().auto)) if (a.mark === id) delete d().auto[k];
    if (d().marks.length === before) return false;
    o.store.save();
    return true;
  }

  function keepReal(id: string) {
    d().real[id] = now();
    delete d().auto[id];
    o.store.save();
  }

  /** Routes (admins): mark / unmark / keep a look-alike real. `get` resolves a moment the person may see. */
  function router(get: (req: Request, id: string) => Promise<Moment | null>, isAdmin: (req: Request) => boolean): Router {
    const r = express.Router();
    // On the two routes only: this router is mounted at /api/moments, and a router-level `use` ran for every
    // /api/moments request, so non-admins got 403 on the list, moments, pictures and clips (FEEDBACK-403).
    const admin = adminOnly(isAdmin, "Only an admin can mark detections");
    r.post("/:id/incorrect", admin, async (req, res, next) => {
      try {
        const m = await get(req, String(req.params.id));
        if (!m) return res.status(404).json({ error: "not found" });
        await mark(m, (req as Authed).user?.name ?? "admin");
        res.json({ hush: hushOf(m.id) });
      } catch (err) {
        if (err instanceof Error && /close-up|detection/.test(err.message)) return res.status(409).json({ error: err.message });
        next(err);
      }
    });
    r.post("/:id/correct", admin, async (req, res) => {
      const id = String(req.params.id);
      if (!(await get(req, id))) return res.status(404).json({ error: "not found" });
      if (!unmark(id)) keepReal(id); // not a mark: a look-alike kept real
      res.json({ hush: hushOf(id) });
    });
    return r;
  }

  return { hushOf, check, tick, start, mark, unmark, keepReal, router, marks: () => d().marks };
}

export type Feedback = ReturnType<typeof createFeedback>;
