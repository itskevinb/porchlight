import express, { type Request, type Router } from "express";
import { z } from "zod";
import { camerasFor, type Authed } from "./auth.js";
import type { CameraConfig } from "./config.js";
import { loadJson, saveJson } from "./jsonfile.js";
import { HEARD_LABELS, isHeard, type Moment } from "./moments.js";
import type { Enricher, NotifyPayload } from "./notifier.js";

// Unusual for this time (batch A, 2026-12): a person in the back yard at 3 AM. For each camera and label: of the days
// in the last weeks it was seen there at all, on how many was it seen within about an hour of this time of day (house
// time, so DST and midnight are handled: 23:50 and 00:10 are neighbours)? On almost none = unusual. Only earlier days
// count, never the moment's own day, so a moment is judged by what came before it (the replay in
// docs/batch-a/unusual.md does the same). A label seen on fewer than MIN_DAYS days has no pattern yet: not judged.
// Learnt from history.db, rebuilt every 15 minutes on a plain interval (rule 3), kept in memory. On cameras Claude
// checks, only moments Claude checked as real count: the porch's unchecked night detections are mostly decorations.
// Day of week isn't used: six weeks give six samples per weekday-hour, too few to tell anything from.

export interface UnusualSettings {
  /** Days of history it learns from (rolling). */
  windowDays: number;
  /** A camera needs this many days of history before anything on it is called unusual. */
  minHistoryDays: number;
  /** Score from which a moment is unusual (0.75 = seen at this time on at most 1 in 16 of the days it was seen here). */
  minScore: number;
  /** Only these cameras (default all). */
  cameras?: string[];
}

/** Seen at this time on 1 in 4 of its days or more: an everyday thing, score 0. Never at this time: 1. */
export const NORMAL_SHARE = 0.25;
/** Days a label must have been seen on a camera before its hours mean anything. */
export const MIN_DAYS = 10;
const BIN_MINUTES = 15;
const BINS = 1440 / BIN_MINUTES;
/** About an hour either side of the moment's time (bins of 15 minutes). */
const REACH = 4;
export const REBUILD_MS = 15 * 60_000;

export interface Sighting {
  camera: string;
  start: number;
  objects: string[];
  /** Claude checked it as real (verified or unsure). */
  checked?: boolean;
}

export interface Judgement {
  score: number; // 0..1, how rare
  unusual: boolean;
  why: string; // "people are rare here around 3 AM"
  days: number; // days it was seen near this time
  of: number; // days it was seen at all (in the window, before the moment's day)
}

const norm = (label: string) => label.replace(/-verified$/, "");

/**
 * Local day number and minute of the day of an epoch time, in the house's time zone. Intl is slow (~60 µs a call), so
 * it is asked once per UTC hour (offsets change on hour boundaries) and the minutes are added on.
 */
export function localClock(timeZone: string): (t: number) => { day: number; minute: number } {
  const f = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const hours = new Map<number, { day: number; minute: number }>();
  const exact = (t: number) => {
    const p: Record<string, number> = {};
    for (const x of f.formatToParts(new Date(t * 1000))) if (x.type !== "literal") p[x.type] = Number(x.value);
    return { day: Math.round(Date.UTC(p.year, p.month - 1, p.day) / 86_400_000), minute: p.hour * 60 + p.minute };
  };
  return (t) => {
    const h = Math.floor(t / 3600);
    let base = hours.get(h);
    if (!base) {
      if (hours.size > 20_000) hours.clear();
      hours.set(h, (base = exact(h * 3600)));
    }
    const minute = base.minute + Math.floor((t - h * 3600) / 60);
    return minute >= 1440 ? { day: base.day + 1, minute: minute - 1440 } : { day: base.day, minute };
  };
}

const PLURAL: Record<string, string> = { person: "people", dog: "dogs", cat: "cats", car: "cars", package: "packages", animal: "animals" };
const plural = (label: string) => PLURAL[label] ?? `${label.replace(/_/g, " ")}s`;

/** "around 3 AM", "around midnight": the moment's time to the nearest hour. */
export function hourText(minute: number): string {
  const h = Math.round(minute / 60) % 24;
  return h === 0 ? "around midnight" : h === 12 ? "around noon" : `around ${h % 12} ${h < 12 ? "AM" : "PM"}`;
}

/** The label a moment is about: the camera's alert labels first (person before car), never a package or a sound. */
export function keyLabel(objects: string[], cam: Pick<CameraConfig, "notify" | "alerts">): string | null {
  const seen = new Set(objects.map(norm));
  const ok = (l: string) => l !== "package" && !HEARD_LABELS.has(l) && seen.has(l);
  return [...(cam.notify?.labels ?? []), ...(cam.alerts?.labels ?? []), ...seen].find(ok) ?? null;
}

/** First index in sorted `a` with a[i] >= x. */
function lowerBound(a: number[], x: number): number {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The days each camera saw each label, per 15 minutes of the day. */
export class UnusualModel {
  private bins = new Map<string, number[][]>(); // "camera label" → bin → sorted distinct days
  private anyTime = new Map<string, number[]>(); // "camera label" → sorted distinct days
  private first = new Map<string, number>(); // camera → first day it has history
  private clock: (t: number) => { day: number; minute: number };
  private cache = new Map<string, Judgement | null>();
  readonly sightings: number;

  /** `checkedOnly`: cameras where only moments Claude checked as real count (a camera's history days count them all). */
  constructor(sightings: Sighting[], private o: UnusualSettings & { timeZone: string; checkedOnly?: Set<string> }) {
    this.clock = localClock(o.timeZone);
    const sorted = [...sightings].sort((a, b) => a.start - b.start);
    this.sightings = sorted.length;
    for (const s of sorted) {
      const { day, minute } = this.clock(s.start);
      if (!this.first.has(s.camera)) this.first.set(s.camera, day);
      if (o.checkedOnly?.has(s.camera) && !s.checked) continue;
      for (const label of new Set(s.objects.map(norm))) {
        if (HEARD_LABELS.has(label)) continue;
        const k = `${s.camera} ${label}`;
        let bins = this.bins.get(k);
        if (!bins) this.bins.set(k, (bins = Array.from({ length: BINS }, () => [])));
        const bin = bins[Math.floor(minute / BIN_MINUTES)];
        if (bin.at(-1) !== day) bin.push(day);
        let all = this.anyTime.get(k);
        if (!all) this.anyTime.set(k, (all = []));
        if (all.at(-1) !== day) all.push(day);
      }
    }
  }

  /** How rare `label` is on `camera` at time `t`, from the days before t's. Null: the camera has too little history. */
  judge(camera: string, label: string, t: number): Judgement | null {
    const { day, minute } = this.clock(t);
    const bin = Math.floor(minute / BIN_MINUTES);
    const key = `${camera} ${label} ${day} ${bin}`;
    if (this.cache.has(key)) return this.cache.get(key)!;
    const j = this.compute(camera, label, day, minute, bin);
    if (this.cache.size > 50_000) this.cache.clear();
    this.cache.set(key, j);
    return j;
  }

  private compute(camera: string, label: string, day: number, minute: number, bin: number): Judgement | null {
    const first = this.first.get(camera);
    if (first === undefined) return null;
    const span = Math.min(this.o.windowDays, day - first);
    if (span < this.o.minHistoryDays) return null;
    const from = day - span; // days [from, day - 1]
    const k = `${camera} ${label}`;
    const all = this.anyTime.get(k) ?? [];
    const of = lowerBound(all, day) - lowerBound(all, from);
    if (of < MIN_DAYS) return null; // seen too seldom here to have a pattern (never silence on a guess)
    const bins = this.bins.get(k)!;
    const near = new Set<number>();
    for (let i = -REACH; i <= REACH; i++) {
      const a = bins[(bin + i + BINS) % BINS];
      for (let j = lowerBound(a, from); j < a.length && a[j] < day; j++) near.add(a[j]);
    }
    const s = Math.max(0, Math.min(1, 1 - near.size / of / NORMAL_SHARE));
    return { score: Math.round(s * 100) / 100, unusual: s >= this.o.minScore, why: `${plural(label)} are rare here ${hourText(minute)}`, days: near.size, of };
  }
}

interface StoreData {
  only: Record<string, string[]>; // userId → cameras where only unusual alerts reach them
}

/** Per-person "only unusual" cameras: <stateDir>/unusual.json. */
export class UnusualStore {
  data: StoreData;
  constructor(private file: string | null) {
    this.data = (file ? loadJson<StoreData>(file) : undefined) ?? { only: {} };
    this.data.only ??= {};
  }
  onlyUnusual(userId: string, camera: string): boolean {
    return !!this.data.only[userId]?.includes(camera);
  }
  set(userId: string, camera: string, on: boolean): string[] {
    const cur = new Set(this.data.only[userId] ?? []);
    if (on) cur.add(camera);
    else cur.delete(camera);
    if (cur.size) this.data.only[userId] = [...cur].sort();
    else delete this.data.only[userId];
    if (this.file) saveJson(this.file, this.data);
    return this.data.only[userId] ?? [];
  }
}

export interface UnusualOptions {
  settings: UnusualSettings;
  timeZone: string;
  cameras: CameraConfig[];
  /** Moments that weren't hushed since `after` (history.sightings). */
  sightings: (after: number) => Sighting[];
  store: UnusualStore;
  /** Cameras Claude checks: only the moments it checked as real teach the model there. */
  checkedOnly?: string[];
  now?: () => number;
  log?: (s: string) => void;
}

export function createUnusual(o: UnusualOptions) {
  const now = o.now ?? (() => Date.now() / 1000);
  const log = o.log ?? ((s: string) => console.log(`[unusual] ${s}`));
  const allIds = o.cameras.map((c) => c.id);
  const on = new Set(o.settings.cameras ?? allIds);
  const byId = new Map(o.cameras.filter((c) => on.has(c.id)).map((c) => [c.id, c]));
  let model: UnusualModel | null = null;

  /** A failed read keeps the model it had (and none at the start: nothing is called unusual). */
  function rebuild() {
    try {
      const t0 = performance.now();
      const rows = o.sightings(now() - (o.settings.windowDays + 2) * 86400);
      model = new UnusualModel(rows, { ...o.settings, timeZone: o.timeZone, checkedOnly: new Set(o.checkedOnly ?? []) });
      log(`model from ${rows.length} moments in ${(performance.now() - t0).toFixed(0)} ms`);
    } catch (err) {
      log(`rebuild failed, keeping the last model: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** The moment's judgement; null when it isn't judged (not an alert, hushed, an alarm, camera off or new). */
  function judgeMoment(m: Moment): Judgement | null {
    const cam = byId.get(m.cameraId);
    if (!model || !cam || m.severity !== "alert" || m.verdict?.status === "hushed" || isHeard(m)) return null;
    const label = keyLabel(m.objects, cam);
    return label ? model.judge(cam.id, label, m.keyStart ?? m.start) : null;
  }

  /** app.ts decorator: Moment.unusual on the unusual ones. */
  const decorate = (m: Moment): Moment => {
    const j = judgeMoment(m);
    return j?.unusual ? { ...m, unusual: { score: j.score, why: j.why } } : m;
  };

  /**
   * notifier enricher: facts.unusual (true / false; left out when it can't tell) and a note in the text. Packages and
   * other alert kinds (loitering, lines) are left alone: they are news at any hour.
   */
  const enrich: Enricher = (m, cam, p) => {
    if (!model || !byId.has(cam.id) || p.label === "package" || p.facts?.kind || isHeard(m)) return p;
    const j = model.judge(cam.id, norm(p.label), m.keyStart ?? m.start);
    if (!j) return p;
    const why = j.why.charAt(0).toUpperCase() + j.why.slice(1);
    return { ...p, facts: { ...p.facts, unusual: j.unusual }, ...(j.unusual ? { message: `${p.message} · ${why}.` } : {}) };
  };

  /** push.ts filter: a person on "only unusual" for this camera skips pushes known not to be unusual. */
  const filter = (userId: string, p: NotifyPayload): boolean => p.facts?.unusual !== false || !o.store.onlyUnusual(userId, p.camera);

  /** Settings → Notifications: GET / → { cameras, only }; POST / { camera, only } → { only }. Needs a session. */
  function router(): Router {
    const r = express.Router();
    const mine = (req: Request) => {
      const u = (req as Authed).user;
      return { u, cams: [...camerasFor(u, allIds)].filter((c) => byId.has(c)) };
    };
    r.get("/", (req, res) => {
      const { u, cams } = mine(req);
      if (!u) return res.status(401).json({ error: "sign in" });
      res.json({ cameras: cams, only: (o.store.data.only[u.id] ?? []).filter((c) => cams.includes(c)) });
    });
    const Body = z.object({ camera: z.string().max(64), only: z.boolean() });
    r.post("/", (req, res) => {
      const { u, cams } = mine(req);
      if (!u) return res.status(401).json({ error: "sign in" });
      const body = Body.safeParse(req.body);
      if (!body.success || !cams.includes(body.data.camera)) return res.status(400).json({ error: "camera (one you see) and only (true/false)" });
      const only = o.store.set(u.id, body.data.camera, body.data.only);
      log(`${u.name}: only unusual on ${body.data.camera} ${body.data.only ? "on" : "off"}`);
      res.json({ only: only.filter((c) => cams.includes(c)) });
    });
    return r;
  }

  function start(every = REBUILD_MS) {
    rebuild();
    setInterval(rebuild, every).unref();
  }

  return { rebuild, start, judgeMoment, decorate, enrich, filter, router, model: () => model };
}
