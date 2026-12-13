import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import express, { type Request } from "express";
import { adminOnly, isAdmin } from "./admin.js";
import type { Authed, AuthStore } from "./auth.js";
import type { CameraConfig } from "./config.js";
import type { TrackLog } from "./eventlog.js";
import type { Track } from "./grouping.js";
import type { NotifyPayload } from "./notifier.js";
import type { Verdict } from "./verdicts.js";
import type { Zone, ZoneStore } from "./zones.js";

// Ignore-area suggestions (2026-10-30, the owner: "when multiple fake detections are noticed, it creates a new blocked area
// on its own and lets me confirm it or ignore it"). On 2026-10-29/30 two porch decorations (a tall pumpkin by the steps
// at night, a seated skeleton by the door) came back as "person" 129 times in a day, each one a Claude check that
// hushed it. Here: every 10 min, hushed detections on one camera are grouped by place (same label, boxes overlapping
// IoU ≥ 0.5); 5 or more in a day make a suggested ignore area around them, and the admins are pushed once. Nothing
// changes until an admin adds it (a mask in zones.json, which the detector drops before Claude is asked) or ignores it.
// Safety: no suggestion where Claude verified a real one of that label in the last 14 days (a mask drops anything
// ≥ 80% inside it, services/detect masked_fraction), and none where an ignore area already is. A hush Claude gave
// because the thing is real but of another kind (is_real true, a dog checked as a person: the verdict's `otherKind`)
// is not a false detection: it never counts toward a suggestion and holds one back like a verified one (the mask
// would hide everything there). A plain "not real" hush (is_real false, whatever `actual` says) counts as before.

export const MIN_REPEATS = 5;
export const WINDOW = 86400;
export const REAL_LOOKBACK = 14 * 86400;
const SAME_PLACE = 0.5; // IoU between a group's first box and a new one
const PAD = 0.15; // of the box's width / height, each side
const DROPPED = 0.8; // the detector drops a detection this much inside a mask
const DISMISS_KEEP = 30 * 86400; // an ignored suggestion holds its spot this long
const ONE_VISIT_S = 30; // the app's moment gap: tracks this close in time are one visit (config momentGapSeconds)

/**
 * One count per visit for a person's own checks (verifier.ts `extra`, PR 88): every person track the moment's verdict
 * doesn't cover is checked now, so a decoration tracked several times in one moment would add up to 3 hushes where it
 * added 1. An extra counts only when no other kept hush of its group is within ONE_VISIT_S of it; the moments' own
 * verdicts count as before.
 */
export function oncePerVisit(tracks: Track[], isExtra: (t: Track) => boolean): Track[] {
  const kept = tracks.filter((t) => !isExtra(t));
  for (const t of tracks.filter(isExtra).sort((a, b) => a.start - b.start)) {
    if (!kept.some((k) => Math.abs(k.start - t.start) <= ONE_VISIT_S)) kept.push(t);
  }
  return kept.sort((a, b) => a.start - b.start);
}

type Box = [number, number, number, number];

export interface Suggestion {
  id: string;
  camera: string;
  label: string;
  box: Box; // the proposed ignore area (normalised x0, y0, x1, y1)
  count: number; // hushed detections there in the last day when suggested (updated while pending)
  first: number;
  last: number;
  sample: { track: string; snapshot?: string; description: string };
  status: "pending" | "added" | "dismissed";
  at: number; // suggested
  decided?: number;
  by?: string;
  zone?: string; // the mask's id once added
}

export class SuggestionStore {
  list: Suggestion[] = [];
  constructor(private file: string | null) {
    try {
      this.list = (JSON.parse(readFileSync(file ?? "", "utf8")) as { suggestions: Suggestion[] }).suggestions ?? [];
    } catch {
      this.list = [];
    }
  }
  save() {
    if (!this.file) return;
    writeFileSync(`${this.file}.tmp`, JSON.stringify({ suggestions: this.list }, null, 1));
    renameSync(`${this.file}.tmp`, this.file);
  }
}

export function iou(a: Box, b: Box): number {
  const w = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
  const h = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const inter = w * h;
  const union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter;
  return union > 0 ? inter / union : 0;
}

/** How much of box `b` lies inside rectangle `r` (0..1). */
export function insideFraction(b: Box, r: Box): number {
  const w = Math.max(0, Math.min(b[2], r[2]) - Math.max(b[0], r[0]));
  const h = Math.max(0, Math.min(b[3], r[3]) - Math.max(b[1], r[1]));
  const area = (b[2] - b[0]) * (b[3] - b[1]);
  return area > 0 ? (w * h) / area : 0;
}

function pointInPolygon(x: number, y: number, pts: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** The members' extent, padded and kept inside the frame. */
export function areaAround(boxes: Box[]): Box {
  const x0 = Math.min(...boxes.map((b) => b[0]));
  const y0 = Math.min(...boxes.map((b) => b[1]));
  const x1 = Math.max(...boxes.map((b) => b[2]));
  const y1 = Math.max(...boxes.map((b) => b[3]));
  const px = (x1 - x0) * PAD;
  const py = (y1 - y0) * PAD;
  const r = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 1000) / 1000;
  return [r(x0 - px), r(y0 - py), r(x1 + px), r(y1 + py)];
}

export interface Group {
  camera: string;
  label: string;
  tracks: Track[];
}

/** Hushed tracks grouped by place: greedy, each group keyed on its first (oldest) box. */
export function groupByPlace(tracks: Track[]): Group[] {
  const groups: (Group & { seed: Box })[] = [];
  for (const t of [...tracks].sort((a, b) => a.start - b.start)) {
    const g = groups.find((x) => x.camera === t.camera && x.label === t.label && iou(x.seed, t.box) >= SAME_PLACE);
    if (g) g.tracks.push(t);
    else groups.push({ camera: t.camera, label: t.label, tracks: [t], seed: t.box });
  }
  return groups.map(({ camera, label, tracks }) => ({ camera, label, tracks }));
}

export interface SuggestOptions {
  store: SuggestionStore;
  log: TrackLog;
  verdicts: { entries(): Iterable<[string, Verdict]> };
  zones: ZoneStore;
  cameras: CameraConfig[];
  snapDir: string; // the detector's snapshots/ folder
  auth?: AuthStore;
  notify?: (userId: string, p: NotifyPayload) => Promise<unknown>;
  publicUrl?: string;
  timeZone?: string;
  now?: () => number;
  logLine?: (msg: string) => void;
}

export function createSuggestions(o: SuggestOptions) {
  const now = o.now ?? (() => Date.now() / 1000);
  const say = o.logLine ?? ((m: string) => console.log(`[suggest] ${m}`));
  const byId = new Map(o.cameras.map((c) => [c.id, c]));
  const s = () => o.store.list;

  /** Is this spot already handled: an ignore area over it, or a suggestion still pending, added (mask kept) or ignored lately? */
  function taken(camera: string, area: Box): boolean {
    const cx = (area[0] + area[2]) / 2;
    const cy = (area[1] + area[3]) / 2;
    if (o.zones.get(camera).some((z) => (z.kind === "mask" || z.kind === "privacy") && pointInPolygon(cx, cy, z.points))) return true;
    return s().some(
      (x) =>
        x.camera === camera &&
        iou(x.box, area) >= 0.3 &&
        (x.status === "pending" || (x.status === "added" && o.zones.get(camera).some((z) => z.id === x.zone)) || (x.status === "dismissed" && now() - (x.decided ?? x.at) < DISMISS_KEEP)),
    );
  }

  /** One pass: new suggestions (returned) and fresh counts on pending ones. */
  async function tick(): Promise<Suggestion[]> {
    const t = now();
    const byTrack = new Map<string, Verdict>();
    for (const [, v] of o.verdicts.entries()) if (v.track) byTrack.set(v.track, v);
    const recent = o.log.tracks(t - REAL_LOOKBACK, t).filter((x) => byId.has(x.camera) && x.kind !== "sound");
    const somethingReal = (v: Verdict | undefined) => !!v && v.status === "hushed" && !!v.otherKind;
    const hushed = recent.filter((x) => x.start >= t - WINDOW && byTrack.get(x.id)?.status === "hushed" && !somethingReal(byTrack.get(x.id)));
    const real = recent.filter((x) => byTrack.get(x.id)?.status === "verified" || somethingReal(byTrack.get(x.id)));
    const made: Suggestion[] = [];
    let changed = false;
    for (const g of groupByPlace(hushed).map((x) => ({ ...x, tracks: oncePerVisit(x.tracks, (t) => !!byTrack.get(t.id)?.extra) }))) {
      if (g.tracks.length < MIN_REPEATS) continue;
      const area = areaAround(g.tracks.map((x) => x.box));
      const pending = s().find((x) => x.status === "pending" && x.camera === g.camera && iou(x.box, area) >= 0.3);
      if (pending) {
        if (pending.count !== g.tracks.length) {
          pending.count = g.tracks.length;
          pending.last = g.tracks[g.tracks.length - 1].start;
          changed = true;
        }
        continue;
      }
      if (taken(g.camera, area)) continue;
      const blocker = real.find((x) => x.camera === g.camera && x.label === g.label && insideFraction(x.box, area) >= DROPPED);
      if (blocker) {
        say(`${g.camera}: ${g.tracks.length} hushed ${g.label}s at ${area.join(",")}, not suggested: a real one stood there (${blocker.id})`);
        continue;
      }
      const sample = [...g.tracks].reverse().find((x) => x.snapshot) ?? g.tracks[g.tracks.length - 1];
      const sug: Suggestion = {
        id: `${g.camera}-${Math.round(t).toString(36)}-${made.length}`,
        camera: g.camera,
        label: g.label,
        box: area,
        count: g.tracks.length,
        first: g.tracks[0].start,
        last: g.tracks[g.tracks.length - 1].start,
        sample: { track: sample.id, snapshot: sample.snapshot, description: byTrack.get(sample.id)?.description ?? "" },
        status: "pending",
        at: t,
      };
      s().push(sug);
      made.push(sug);
      changed = true;
      say(`${g.camera}: suggested ignore area ${area.join(",")} for ${g.tracks.length} hushed ${g.label}s`);
    }
    // Keep a month of decided ones; pending ones stay until decided
    const before = s().length;
    o.store.list = s().filter((x) => x.status === "pending" || x.status === "added" || t - (x.decided ?? x.at) < DISMISS_KEEP);
    if (changed || o.store.list.length !== before) o.store.save();
    for (const sug of made) await tell(sug);
    return made;
  }

  async function tell(sug: Suggestion) {
    if (!o.notify || !o.auth) return;
    const cam = byId.get(sug.camera);
    const base = (o.publicUrl ?? "").replace(/\/$/, "");
    const p: NotifyPayload = {
      moment_id: `suggest-${sug.id}`,
      camera: sug.camera,
      camera_name: cam?.name ?? sug.camera,
      label: "suggest:ignore",
      status: "detected",
      title: `${cam?.name ?? sug.camera}: ignore this spot?`,
      message: `Claude said "not a real ${sug.label}" ${sug.count} times in the same place today. Tap to add an ignore area or leave it.`,
      image: "",
      url: `${base}/settings/ignore/${encodeURIComponent(sug.id)}`,
    };
    for (const u of o.auth.users().filter((x) => x.admin)) {
      await Promise.resolve(o.notify(u.id, p)).catch((e) => say(`${sug.id}: push to ${u.name} failed: ${e}`));
    }
  }

  function start(intervalMs = 10 * 60_000): () => void {
    let running = false;
    const run = () => {
      if (running) return;
      running = true;
      tick()
        .catch((e) => say(`pass failed: ${e instanceof Error ? e.message : e}`))
        .finally(() => (running = false));
    };
    const first = setTimeout(run, 60_000); // after the event log's first read
    first.unref?.();
    const timer = setInterval(run, intervalMs);
    timer.unref?.();
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }

  const day = (t: number) =>
    new Intl.DateTimeFormat("en-CA", { month: "short", day: "numeric", timeZone: o.timeZone }).format(new Date(t * 1000));

  /** Add the suggestion as an ignore area (a rectangle mask) on its camera. */
  function add(id: string, by: string): Zone {
    const sug = s().find((x) => x.id === id);
    if (!sug) throw Object.assign(new Error("not found"), { status: 404 });
    if (sug.status !== "pending") throw Object.assign(new Error(sug.status === "added" ? "Already added" : "This one was ignored"), { status: 409 });
    const zs = o.zones.get(sug.camera);
    if (zs.length >= 20) throw Object.assign(new Error("This camera already has 20 zones and ignore areas: remove one first"), { status: 409 });
    let n = 1;
    while (zs.some((z) => z.id === `ignore_auto_${n}`)) n++;
    const [x0, y0, x1, y1] = sug.box;
    const mask: Zone = {
      id: `ignore_auto_${n}`,
      kind: "mask",
      name: `Not a ${sug.label} (${day(sug.at)})`.slice(0, 40),
      points: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]],
      labels: [],
      alert: false,
      minSize: 0,
      dwellSeconds: 0,
      sensitivity: "normal",
    };
    o.zones.set(sug.camera, [...zs, mask]);
    Object.assign(sug, { status: "added", decided: now(), by, zone: mask.id });
    o.store.save();
    say(`${sug.camera}: ${by} added ignore area ${mask.id} from ${sug.id}`);
    return mask;
  }

  function dismiss(id: string, by: string): void {
    const sug = s().find((x) => x.id === id);
    if (!sug) throw Object.assign(new Error("not found"), { status: 404 });
    if (sug.status !== "pending") throw Object.assign(new Error("Already decided"), { status: 409 });
    Object.assign(sug, { status: "dismissed", decided: now(), by });
    o.store.save();
    say(`${sug.camera}: ${by} ignored ${sug.id}`);
  }

  const view = (x: Suggestion) => ({ ...x, cameraName: byId.get(x.camera)?.name ?? x.camera });

  const r = express.Router();
  const who = (req: Request) => (req as Authed).user?.name ?? "admin";
  r.use(adminOnly((req) => isAdmin(o.auth, req), "Only an admin can see ignore suggestions"));
  r.get("/", (_req, res) => {
    res.json({ suggestions: [...s()].sort((a, b) => b.at - a.at).map(view) });
  });
  r.get("/:id/frame.jpg", (req, res) => {
    const sug = s().find((x) => x.id === String(req.params.id));
    const rel = sug?.sample.snapshot;
    if (!rel || !/^\d{4}-\d{2}-\d{2}\/[A-Za-z0-9_-]+\.jpg$/.test(rel)) return res.status(404).end();
    const f = path.join(o.snapDir, rel);
    if (!existsSync(f)) return res.status(404).end();
    res.setHeader("cache-control", "private, max-age=3600");
    res.sendFile(f);
  });
  const act = (fn: (id: string, by: string) => unknown) => (req: Request, res: express.Response) => {
    try {
      const out = fn(String(req.params.id), who(req));
      const sug = s().find((x) => x.id === String(req.params.id));
      res.json({ suggestion: sug && view(sug), zone: out ?? null });
    } catch (err) {
      const e = err as Error & { status?: number };
      res.status(e.status ?? 500).json({ error: e.message });
    }
  };
  r.post("/:id/add", act(add));
  r.post("/:id/dismiss", act(dismiss));

  return { router: r, tick, start, add, dismiss };
}
