import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import express, { type Request, type Router } from "express";
import { z } from "zod";
import { camerasFor, type Authed } from "./auth.js";
import { claudeMaySee, type CameraConfig } from "./config.js";
import { forCamera, type ByCamera } from "./claudemodel.js";
import { isTransient, type Matcher } from "./describer.js";
import { isHeard, type Moment } from "./moments.js";
import type { NotifyPayload } from "./notifier.js";
import type { SearchFn, Spread } from "./search.js";
import type { MomentSource } from "./source.js";

// Alerts described in words (2026-10-18), like UniFi Protect's Alarm Manager text triggers: each person writes what they
// want to hear about ("a person carrying a box", "the white pickup"), on which cameras, how strict, and when.
//
// How a match is found: every new detection close-up is scored against the phrases by the CLIP service (in the house).
// Raw scores mean little on their own (the same phrase sits at 0.20 on the porch and 0.09 in the back yard), so a close-up
// matches when it stands out from that camera's usual score for the phrase (mean + z × spread over 14 days, measured
// per camera) and clears a floor. On cameras Claude checks (outdoor), Claude then looks at the frame and confirms before
// the push (on the porch only about half of CLIP's top "person carrying a box" picks really carried one); indoor cameras
// push on CLIP alone (their frames never leave the house). Matches are kept 14 days and shown on the moment.

export type Level = "strict" | "normal" | "loose";
export const LEVELS: Level[] = ["strict", "normal", "loose"];
/** How far above the camera's usual score (in spreads) a close-up must be. Measured on the reference install 2026-10-18. */
export const LEVEL_Z: Record<Level, number> = { strict: 3, normal: 2.5, loose: 2 };
/** Below this a close-up never matches, however unusual it is for its camera (a yard with no pickups still has a "best" one). */
export const FLOOR = 0.22;

export type When = "always" | "away" | "nobody";
export const WHENS: When[] = ["always", "away", "nobody"];

export interface Watch {
  id: string;
  userId: string;
  text: string;
  cameras: string[]; // empty = every camera the person can see
  level: Level;
  when: When;
  on: boolean;
  created: number;
}

export interface WatchMatch {
  watch: string;
  userId: string;
  text: string;
  track: string;
  score: number;
  status: "confirmed" | "rejected" | "detected"; // detected = CLIP alone (a camera Claude doesn't check)
  description?: string;
  at: number;
  pushed?: boolean;
}

interface WatchData {
  watches: Watch[];
  matches: Record<string, WatchMatch[]>; // moment id -> matches
}

const KEEP = 14 * 86400;
export const MAX_PER_PERSON = 20;

export class WatchStore {
  data: WatchData;
  constructor(private file: string | null) {
    try {
      this.data = JSON.parse(readFileSync(file ?? "", "utf8")) as WatchData;
    } catch {
      this.data = { watches: [], matches: {} };
    }
    this.data.watches ??= [];
    this.data.matches ??= {};
  }
  save() {
    if (!this.file) return;
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.data, null, 1), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }
  prune(now: number) {
    let changed = false;
    for (const [id, ms] of Object.entries(this.data.matches)) {
      if (ms.every((x) => x.at < now - KEEP)) {
        delete this.data.matches[id];
        changed = true;
      }
    }
    if (changed) this.save();
  }
}

/** The score a close-up needs on this camera: `level` spreads above the camera's mean, never under the floor. */
export function threshold(level: Level, spread: Spread | undefined): number {
  if (!spread || spread.n < 30) return FLOOR + 0.05; // too few close-ups to know the camera's usual: be careful
  return Math.max(FLOOR, spread.mean + LEVEL_Z[level] * spread.sd);
}

/** The strictest level a score reaches on this camera, or null. */
export function levelOf(score: number, spread: Spread | undefined): Level | null {
  for (const l of LEVELS) if (score >= threshold(l, spread)) return l;
  return null;
}

export interface WatcherOptions {
  store: WatchStore;
  cameras: CameraConfig[];
  source: MomentSource;
  search: SearchFn;
  /** Cameras each person can see (accounts). */
  visible: (userId: string) => Set<string>;
  /** Claude's confirmation, on cameras with `describe` (outdoor). Absent: CLIP alone everywhere. */
  matcher?: ByCamera<Matcher>; // per camera: claudemodel.ts
  maxChecksPerHour?: number;
  /** Push to one person's devices if their quiet hours and `when` allow it. Resolves false when nothing was sent. */
  deliver: (userId: string, p: NotifyPayload, when: When) => Promise<boolean>;
  publicUrl?: string; // absent = relative links (the service worker opens them on its own address)
  cooldownSeconds?: number; // per watch
  now?: () => number;
  log?: (msg: string) => void;
}

const LOOKBACK = 15 * 60; // moments that started this recently are watched
const GIVE_UP = 5 * 60; // a close-up still not indexed this long after the moment started is skipped
const SPREAD_TTL = 6 * 3600;

export function createWatcher(o: WatcherOptions) {
  const now = o.now ?? (() => Date.now() / 1000);
  const log = o.log ?? ((m: string) => console.log(`[watches] ${m}`));
  const byId = new Map(o.cameras.map((c) => [c.id, c]));
  const scored = new Map<string, number>(); // track -> when it was scored (or given up on)
  const spreads = new Map<string, { at: number; byCam: Record<string, Spread> }>();
  const lastPushed = new Map<string, number>(); // watch id -> when
  const checks: number[] = [];

  const camsOf = (w: Watch): Set<string> => {
    const vis = o.visible(w.userId);
    return new Set(w.cameras.length ? w.cameras.filter((c) => vis.has(c)) : vis);
  };

  async function spreadFor(texts: string[]): Promise<void> {
    const stale = texts.filter((t) => (spreads.get(t)?.at ?? 0) < now() - SPREAD_TTL);
    if (!stale.length || !o.search.spread) return;
    const res = await o.search.spread(stale, now() - KEEP);
    stale.forEach((t, i) => spreads.set(t, { at: now(), byCam: res[i] ?? {} }));
  }

  function budgetLeft(): boolean {
    while (checks.length && checks[0] < now() - 3600) checks.shift();
    return checks.length < (o.maxChecksPerHour ?? 30);
  }

  async function handle(m: Moment, w: Watch, track: string, score: number): Promise<void> {
    const cam = byId.get(m.cameraId);
    if (!cam) return;
    let match: WatchMatch = { watch: w.id, userId: w.userId, text: w.text, track, score, status: "detected", at: now() };
    if (o.matcher && claudeMaySee(cam)) {
      if (!budgetLeft()) {
        log(`${cam.id} ${m.id}: watch ${w.id} waits (hourly check budget used)`);
        scored.delete(track); // try again next pass
        return;
      }
      const input = await o.source.verifyInput({ ...m, key: track });
      if (!input) {
        log(`${cam.id} ${m.id}: watch ${w.id}: no snapshot for track ${track} yet`);
        scored.delete(track); // its close-up may land a moment later: try again next pass, no budget spent
        return;
      }
      checks.push(now());
      try {
        const res = await forCamera(o.matcher, cam).match({ text: w.text, cameraNote: cam.note ?? cam.name.toLowerCase(), frame: input.frame, closeup: input.closeup });
        match = { ...match, status: res.matches ? "confirmed" : "rejected", description: res.description.trim() };
      } catch (err) {
        if (isTransient(err)) scored.delete(track); // retry next pass
        log(`${cam.id} ${m.id}: watch ${w.id} check failed: ${err instanceof Error ? err.message : err}`);
        return;
      }
    }
    const list = (o.store.data.matches[m.id] ??= []);
    list.push(match);
    log(`${cam.id} ${m.id}: watch ${w.id} ${match.status} (score ${score.toFixed(3)}, track ${track})`);
    if (match.status !== "rejected" && now() - m.start <= LOOKBACK && now() - (lastPushed.get(w.id) ?? 0) >= (o.cooldownSeconds ?? 600)) {
      const base = (o.publicUrl ?? "").replace(/\/$/, "");
      const payload: NotifyPayload = {
        moment_id: m.id,
        camera: cam.id,
        camera_name: cam.name,
        label: `watch:${w.id}`,
        status: match.status === "confirmed" ? "verified" : "detected",
        title: `${cam.name}: ${w.text}`,
        message: match.description || `Looks like "${w.text}"`,
        image: `${base}/api/moments/${encodeURIComponent(m.id)}/snapshot.jpg`,
        url: `${base}/moments/${encodeURIComponent(m.id)}`,
      };
      try {
        if (await o.deliver(w.userId, payload, w.when)) {
          lastPushed.set(w.id, now());
          match.pushed = true;
        }
      } catch (err) {
        log(`${cam.id} ${m.id}: watch ${w.id} push failed: ${err instanceof Error ? err.message : err}`);
      }
    }
    o.store.save();
  }

  /** One pass. Returns how many close-ups were scored. */
  async function tick(): Promise<number> {
    const watches = o.store.data.watches.filter((w) => w.on);
    if (!watches.length || !o.search.score) return 0;
    const t = now();
    for (const [k, at] of scored) if (at < t - 2 * LOOKBACK) scored.delete(k);
    const cams = new Set(watches.flatMap((w) => [...camsOf(w)]));
    const moments = await o.source.list({ cameras: o.cameras.filter((c) => cams.has(c.id)), after: t - LOOKBACK, limit: 500 });
    const todo: { m: Moment; tracks: string[]; ws: Watch[] }[] = [];
    for (const m of moments) {
      const ws = watches.filter((w) => camsOf(w).has(m.cameraId));
      const tracks = isHeard(m) ? [] : m.eventIds.filter((id) => !scored.has(id)); // heard sounds have no close-up
      if (ws.length && tracks.length) todo.push({ m, tracks, ws });
    }
    if (!todo.length) return 0;
    const texts = [...new Set(todo.flatMap((x) => x.ws.map((w) => w.text)))];
    await spreadFor(texts);
    const ids = [...new Set(todo.flatMap((x) => x.tracks))].slice(0, 500);
    const res = await o.search.score(texts, ids);
    const missing = new Set(res.missing);
    let done = 0;
    for (const { m, tracks, ws } of todo) {
      const ready = tracks.filter((id) => res.scores[id]);
      for (const id of tracks) if (res.scores[id] || (missing.has(id) && t - m.start > GIVE_UP)) scored.set(id, t);
      done += ready.length;
      for (const w of ws) {
        if (o.store.data.matches[m.id]?.some((x) => x.watch === w.id && x.status !== "rejected")) continue; // already told
        if ((o.store.data.matches[m.id]?.filter((x) => x.watch === w.id).length ?? 0) >= 2) continue; // two "no"s: enough
        const ti = texts.indexOf(w.text);
        const need = threshold(w.level, spreads.get(w.text)?.byCam[m.cameraId]);
        const best = ready.map((id) => ({ id, s: res.scores[id][ti] })).filter((x) => x.s >= need).sort((a, b) => b.s - a.s)[0];
        if (best) await handle(m, w, best.id, best.s);
      }
    }
    o.store.prune(t);
    return done;
  }

  function start(intervalMs = 10_000): () => void {
    let running = false;
    const timer = setInterval(() => {
      if (running) return;
      running = true;
      tick()
        .catch((err) => log(`pass failed: ${err instanceof Error ? err.message : err}`))
        .finally(() => (running = false));
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  /** Forget a watch's cached spread (its text changed). */
  const forget = (text: string) => spreads.delete(text);

  return { tick, start, forget, spreadFor, spreads };
}

export interface WatchRoutesOptions {
  store: WatchStore;
  cameras: CameraConfig[];
  source: MomentSource;
  search: SearchFn;
  /** Claude confirms on these cameras (outdoor, with a key). */
  confirmed: Set<string>;
  watcher?: ReturnType<typeof createWatcher>;
  decorate?: (m: Moment) => Moment;
  now?: () => number;
}

const Text = z.string().trim().min(2).max(100);
const Fields = {
  text: Text,
  cameras: z.array(z.string()).max(50),
  level: z.enum(LEVELS as [Level, ...Level[]]),
  when: z.enum(WHENS as [When, ...When[]]),
  on: z.boolean(),
};
const Body = z.object({
  ...Fields,
  cameras: Fields.cameras.default([]),
  level: Fields.level.default("normal"),
  when: Fields.when.default("always"),
  on: Fields.on.default(true),
});
// No defaults here: zod 4's .partial() still fills an inner .default() for a missing key, so { on } alone would reset
// cameras, level and when (FEAT-1). A change holds only the keys it was sent.
const Change = z.object(Fields).partial();

export function watchRoutes(o: WatchRoutesOptions): Router {
  const now = o.now ?? (() => Date.now() / 1000);
  const allIds = o.cameras.map((c) => c.id);
  const r = express.Router();
  const me = (req: Request) => (req as Authed).user!;
  const visible = (req: Request) => camerasFor(me(req), allIds);
  const mine = (req: Request) => o.store.data.watches.filter((w) => w.userId === me(req).id);

  r.get("/", (req, res) => {
    res.json({ watches: mine(req), confirmed: [...o.confirmed].filter((c) => visible(req).has(c)), max: MAX_PER_PERSON });
  });

  r.post("/", (req, res) => {
    const body = Body.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "text (2-100 characters) required" });
    if (mine(req).length >= MAX_PER_PERSON) return res.status(400).json({ error: `At most ${MAX_PER_PERSON} alerts each` });
    const vis = visible(req);
    const w: Watch = { id: randomUUID().slice(0, 12), userId: me(req).id, ...body.data, cameras: body.data.cameras.filter((c) => vis.has(c)), created: Math.floor(now()) };
    o.store.data.watches.push(w);
    o.store.save();
    res.json({ watch: w });
  });

  r.patch("/:id", (req, res) => {
    const w = mine(req).find((x) => x.id === req.params.id);
    if (!w) return res.status(404).json({ error: "not found" });
    const body = Change.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "bad change" });
    const vis = visible(req);
    if (body.data.text && body.data.text !== w.text) o.watcher?.forget(w.text);
    Object.assign(w, body.data, body.data.cameras ? { cameras: body.data.cameras.filter((c) => vis.has(c)) } : {});
    o.store.save();
    res.json({ watch: w });
  });

  r.delete("/:id", (req, res) => {
    const before = o.store.data.watches.length;
    o.store.data.watches = o.store.data.watches.filter((x) => !(x.id === req.params.id && x.userId === me(req).id));
    if (o.store.data.watches.length === before) return res.status(404).json({ error: "not found" });
    o.store.save();
    res.json({ ok: true });
  });

  // What this alert would have matched in the last 14 days, per level, before Claude's check: so a person can pick a
  // level by how often it would have gone off. Moments for the chosen level, best first.
  r.post("/preview", async (req, res, next) => {
    try {
      const body = z.object({ text: Text, cameras: z.array(z.string()).max(50).default([]), level: z.enum(LEVELS as [Level, ...Level[]]).default("normal") }).safeParse(req.body);
      if (!body.success) return res.status(400).json({ error: "text (2-100 characters) required" });
      if (!o.search.spread || !o.source.momentsForTracks) return res.status(503).json({ error: "Search is off" });
      const vis = visible(req);
      const cams = body.data.cameras.filter((c) => vis.has(c));
      const cameras = cams.length ? cams : [...vis];
      const t = now();
      const [hits, spread] = await Promise.all([
        o.search({ text: body.data.text, after: t - KEEP, before: t, cameras, k: 200 }),
        o.search.spread([body.data.text], t - KEEP, cameras),
      ]);
      const byCam = spread[0] ?? {};
      const leveled = hits.map((h) => ({ ...h, level: levelOf(h.score, byCam[h.camera]) })).filter((h) => h.level);
      const byTrack = await o.source.momentsForTracks(leveled);
      const counts: Record<Level, Set<string>> = { strict: new Set(), normal: new Set(), loose: new Set() };
      const shown = new Map<string, Moment & { score: number; level: Level }>();
      for (const h of leveled) {
        const m = byTrack.get(h.id);
        if (!m) continue;
        for (const l of LEVELS.slice(LEVELS.indexOf(h.level!))) counts[l].add(m.id);
        if (LEVELS.indexOf(h.level!) <= LEVELS.indexOf(body.data.level) && !shown.has(m.id)) shown.set(m.id, { ...(o.decorate ? o.decorate(m) : m), score: h.score, level: h.level! });
      }
      res.json({
        days: 14,
        counts: Object.fromEntries(LEVELS.map((l) => [l, counts[l].size])),
        capped: hits.length === 200 && leveled.length === 200, // more than the search returns: counts are a floor
        confirmed: cameras.filter((c) => o.confirmed.has(c)),
        moments: [...shown.values()].slice(0, 30),
      });
    } catch (err) {
      next(err);
    }
  });

  // This person's alerts that matched a moment (the Moment page).
  r.get("/moment/:id", (req, res) => {
    const ms = (o.store.data.matches[String(req.params.id)] ?? []).filter((x) => x.userId === me(req).id);
    res.json({ matches: ms.map(({ text, status, description, score, pushed }) => ({ text, status, description, score, pushed })) });
  });

  return r;
}
