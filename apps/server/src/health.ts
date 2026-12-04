import { readFileSync } from "node:fs";
import path from "node:path";
import express, { type Request } from "express";
import { camerasFor, type AuthStore, type Authed } from "./auth.js";
import { describe as describeAim, readAim, type AimCamera } from "./aim.js";
import type { CameraConfig } from "./config.js";
import { metrics } from "./metrics.js";
import type { NotifyPayload } from "./notifier.js";
import { STALE_S as PAUSE_STALE_S, type PauseFile } from "./pause.js";
import { listSegments } from "./recordings.js";

// Camera health (docs/features-2026-12.md, "Camera health"): one row per camera from what Porchlight already
// measures, worst check first. Nothing new talks to a camera (rule 1): the stream check reads go2rtc's own
// /api/streams counters (bytes received per stream, as the Prometheus collector does), the recording check the newest
// segment on disk (the /api/health outcome), and aim + sharpness come from services/aim's aim.json. Health is the
// outcome (rule 5): bytes arriving, footage written, a picture that still lines up and is still sharp.
//
// Pushes for offline and blurry go to admins only when the config says `"health": {"alerts": true}` (off by default);
// moved / covered / lost keep their existing pushes in aim.ts.
//
// Offline means Porchlight can't use the camera: a stream it records or detects from is down, or no stream of the
// camera brings video. A stalled live-view-only stream while the others flow (the 4K `yard_cam` or Apple Home's
// `yard_cam_720` while `yard_cam_sub` records) is `partial`: shown on the page, never offline, never pushed.

export type StreamCheck = "ok" | "partial" | "down" | "unknown";
export type RecordingCheck = "ok" | "stale" | "off" | "events-only";
export type AimCheck = "ok" | "moved" | "covered" | "dark" | "lost" | "learning" | "off" | "unknown";
export type SharpCheck = "ok" | "blurry" | "unknown";
export type HealthState = "ok" | "offline" | "covered" | "dark" | "blurry" | "moved" | "lost" | "unknown";

export interface Health {
  id: string;
  name: string;
  state: HealthState;
  since: number;
  detail: string;
  checks: { stream: StreamCheck; recording: RecordingCheck; aim: AimCheck; sharp: SharpCheck };
  newestSegmentAge: number | null;
}

export const STATES: HealthState[] = ["ok", "offline", "covered", "dark", "blurry", "moved", "lost", "unknown"];
/** Worst first: what state a camera shows when several checks are bad at once. */
const WORST: HealthState[] = ["offline", "covered", "moved", "lost", "blurry", "dark"];
/** Recording: the same bar as /api/health and PorchlightRecordingStale. */
export const RECORDING_STALE_S = 120;
/** Stream: readers attached but go2rtc's byte count hasn't moved for this long (PorchlightStreamStalled waits 3 min). */
export const STREAM_DOWN_S = 90;
/** The aim service checks every 5 min; older than this and its view of the camera doesn't count. */
export const AIM_STALE_S = 30 * 60;
/** Pushes: the state must be seen on this many passes in a row, and the same state isn't pushed again for a while. */
const CONFIRM_PASSES = 2;
const REPEAT_S = 30 * 60;
/** A push that didn't go out is tried again after 30 s, then 1, 2, 4, 8 min (about 10 tries in the hour it may take). */
const RETRY_FIRST_S = 30;
const RETRY_MAX_S = 8 * 60;

export type Go2rtcStreams = Record<string, { producers?: { bytes_recv?: number }[] | null; consumers?: unknown[] | null } | null>;

/** go2rtc's received-byte counters between polls: a stream is ok when they grow, down when readers wait and they don't. */
export class StreamWatch {
  private seen = new Map<string, { bytes: number; grewAt: number; readersSince: number | null }>();
  private answered = false;

  observe(streams: Go2rtcStreams | null, t: number) {
    this.answered = !!streams;
    if (!streams) return;
    for (const [name, s] of Object.entries(streams)) {
      const bytes = (s?.producers ?? []).reduce((n, p) => n + Number(p?.bytes_recv ?? 0), 0);
      const readers = (s?.consumers ?? []).length;
      const prev = this.seen.get(name);
      // bytes_recv starts again from 0 when go2rtc reconnects: any change with bytes in it is new video
      const grew = prev ? bytes > 0 && bytes !== prev.bytes : false;
      this.seen.set(name, {
        bytes,
        grewAt: grew ? t : prev?.grewAt ?? (bytes > 0 ? t : 0),
        readersSince: readers ? prev?.readersSince ?? t : null,
      });
    }
    for (const name of [...this.seen.keys()]) if (!(name in streams)) this.seen.delete(name);
  }

  /** ok / down for one go2rtc stream, and since when its bytes last grew. Idle (nobody reading): unknown. */
  check(name: string, t: number): { check: StreamCheck; grewAt: number | null } {
    const s = this.seen.get(name);
    if (!this.answered || !s) return { check: "unknown", grewAt: null };
    if (s.grewAt && t - s.grewAt < STREAM_DOWN_S) return { check: "ok", grewAt: s.grewAt };
    if (s.readersSince !== null && t - s.readersSince >= STREAM_DOWN_S) return { check: "down", grewAt: s.grewAt || s.readersSince };
    return { check: "unknown", grewAt: s.grewAt || null };
  }
}

/** The go2rtc streams a camera's health is judged on: the ones Porchlight itself keeps open come first. */
export function streamsOf(c: CameraConfig): string[] {
  return [...new Set([c.record?.stream, c.detect?.stream, c.live.tile, c.live.full].filter((s): s is string => !!s))];
}

export interface StalledStream {
  stream: string;
  since: number | null;
}

/**
 * The camera's stream check from each of its streams. Down when a stream Porchlight records or detects from is down,
 * or when none brings video; partial when only live-view streams are down while another flows; else ok / unknown.
 */
export function cameraStream(c: CameraConfig, check: (stream: string) => { check: StreamCheck; grewAt: number | null }): Inputs["stream"] {
  const own = new Set([c.record?.stream, c.detect?.stream].filter((s): s is string => !!s));
  const all = streamsOf(c).map((stream) => ({ stream, own: own.has(stream), ...check(stream) }));
  const down = all.filter((x) => x.check === "down");
  const ok = all.find((x) => x.check === "ok");
  const ownDown = down.find((x) => x.own);
  if (ownDown || (down.length && !ok)) return { check: "down", grewAt: (ownDown ?? down[0]).grewAt };
  if (ok && down.length) return { check: "partial", grewAt: ok.grewAt, stalled: down.map((x) => ({ stream: x.stream, since: x.grewAt })) };
  if (ok) return { check: "ok", grewAt: ok.grewAt };
  return { check: "unknown", grewAt: null };
}

export function readPause(file: string | undefined, now: number): Set<string> {
  if (!file) return new Set();
  try {
    const p = JSON.parse(readFileSync(file, "utf8")) as PauseFile;
    return now - p.at < PAUSE_STALE_S ? new Set(Object.keys(p.paused ?? {})) : new Set(); // stale = nothing paused (pause.ts)
  } catch {
    return new Set();
  }
}

export interface Inputs {
  now: number;
  stream: { check: StreamCheck; grewAt: number | null; stalled?: StalledStream[] };
  newestSegment: number | null; // end of the newest recorded second, or null (none in the last 10 min)
  aim: AimCamera | undefined;
  paused: boolean;
}

const mins = (s: number) => (s < 90 ? `${Math.max(1, Math.round(s))} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} h`);

/** One camera's row from what was measured (pure: the tests drive it directly). */
export function judge(c: CameraConfig, i: Inputs): Omit<Health, "since"> & { since: number | null } {
  const age = i.newestSegment === null ? null : Math.max(0, Math.round(i.now - i.newestSegment));
  const recording: RecordingCheck = !c.record
    ? "off"
    : c.record.eventsOnly
      ? "events-only" // records only around activity: a quiet camera isn't a broken one
      : age !== null && age < RECORDING_STALE_S
        ? "ok"
        : i.paused
          ? "off" // paused while home: nothing is kept on purpose
          : "stale";
  const aimOn = !!c.detect?.stream && c.aim !== false;
  const a = i.aim && i.now - (i.aim.checked || 0) < AIM_STALE_S ? i.aim : undefined;
  const aim: AimCheck = !aimOn ? "off" : !a ? "unknown" : a.status === "unknown" ? "unknown" : a.status;
  const sharpStatus = aimOn && a ? a.sharp?.status : undefined;
  const sharp: SharpCheck = sharpStatus === "blurry" ? "blurry" : sharpStatus === "ok" ? "ok" : "unknown";
  const stream = i.stream.check;
  const checks = { stream, recording, aim, sharp };

  const bad: { state: HealthState; since: number | null; detail: string }[] = [];
  if (stream === "down" || recording === "stale") {
    const from = [stream === "down" ? i.stream.grewAt : null, recording === "stale" ? i.newestSegment : null].filter((x): x is number => !!x);
    const since = from.length ? Math.min(...from) : null;
    const gone = since === null ? "" : ` for ${mins(i.now - since)}`;
    bad.push({
      state: "offline",
      since,
      detail: stream === "down"
        ? `No video from the camera${gone}: it may be unplugged, off the network or stuck`
        : stream === "ok" || stream === "partial"
          ? `Video arrives but nothing has been recorded${gone}: the recorder has stopped`
          : `Nothing recorded${gone}: the camera may be unplugged, off the network or stuck`,
    });
  }
  if (a && aim === "covered") bad.push({ state: "covered", since: a.since, detail: "Almost no detail in the picture: something may be over the lens" });
  if (a && aim === "moved") bad.push({ state: "moved", since: a.since, detail: `${describeAim(a)}: its zones no longer line up` });
  if (a && aim === "lost") bad.push({ state: "lost", since: a.since, detail: "Doesn't match its usual view: it may have been turned a long way" });
  if (a && sharp === "blurry") {
    const pct = a.sharp?.ratio ? ` (${Math.round(a.sharp.ratio * 100)}% of its usual sharpness)` : "";
    bad.push({ state: "blurry", since: a.sharp?.since ?? null, detail: `The picture is blurrier than usual${pct}: the lens may be dirty, wet or fogged` });
  }
  if (a && aim === "dark") bad.push({ state: "dark", since: a.since, detail: "Too dark to see: the lights are off and this camera has no night vision" });
  bad.sort((x, y) => WORST.indexOf(x.state) - WORST.indexOf(y.state));
  const base = { id: c.id, name: c.name, checks, newestSegmentAge: age };
  if (bad.length) return { ...base, state: bad[0].state, since: bad[0].since, detail: bad[0].detail };

  const good: string[] = [];
  if (stream === "ok" || stream === "partial") good.push("video arriving");
  if (recording === "ok") good.push("recording");
  if (recording === "events-only") good.push("records around activity");
  if (aim === "ok") good.push("in place");
  if (sharp === "ok") good.push("sharp");
  if (i.paused) good.push("paused while home");
  // ok needs something that says so; events-only or paused alone are no evidence either way
  const known = stream === "ok" || stream === "partial" || recording === "ok" || aim === "ok" || sharp === "ok";
  const stalled = stream === "partial" ? (i.stream.stalled ?? []).map((s) => stalledPhrase(c, s, i.now)) : [];
  const sentence = [good.join(", "), ...stalled].filter(Boolean).join("; ").replace(/^./, (x) => x.toUpperCase());
  if (known) return { ...base, state: "ok", since: null, detail: sentence };
  const why = aim === "learning" ? "Getting to know this camera" : stream === "unknown" && aim === "off" ? "Nothing reads this camera right now, so there's nothing to check" : "Not enough to go on yet";
  return { ...base, state: "unknown", since: null, detail: sentence ? `${why} (${sentence.toLowerCase()})` : why };
}

/** "its full-screen live stream (yard_cam) has had no video for 6 min" */
function stalledPhrase(c: CameraConfig, s: StalledStream, now: number): string {
  const use = s.stream === c.live.full && s.stream === c.live.tile ? "live" : s.stream === c.live.full ? "full-screen live" : s.stream === c.live.tile ? "live tile" : "other";
  return `its ${use} stream (${s.stream}) has had no video${s.since ? ` for ${mins(now - s.since)}` : ""}`;
}

export interface HealthOptions {
  cameras: CameraConfig[];
  recordingsDir: string;
  aimDir: string;
  pauseFile?: string;
  /** go2rtc's /api/streams (localhost), or null when it doesn't answer. */
  streams: () => Promise<Go2rtcStreams | null>;
  alerts?: boolean; // health.alerts: push admins on offline and blurry (default off)
  auth?: AuthStore;
  notify?: (userId: string, p: NotifyPayload) => Promise<unknown>;
  publicUrl?: string;
  now?: () => number;
  log?: (msg: string) => void;
}

export function createHealth(o: HealthOptions) {
  const now = o.now ?? (() => Date.now() / 1000);
  const log = o.log ?? ((m: string) => console.log(`[health] ${m}`));
  const watch = new StreamWatch();
  const since = new Map<string, { state: HealthState; since: number }>(); // states nothing measured a start for
  const passes = new Map<string, { state: HealthState; n: number }>();
  const told = new Map<string, number>(); // camera:state:admin -> when that admin was last pushed
  const settled = new Map<string, Set<string>>(); // camera -> admins done with its current state (told, or not news)
  const inFlight = new Set<string>(); // camera:state:admin pushes still awaited: passes can overlap (a push may take 10-20 s)
  const retry = new Map<string, { at: number; wait: number }>(); // camera:state:admin -> next try after a push that didn't go out
  let rows: Health[] = [];
  let checked = 0;
  for (const c of o.cameras) for (const s of STATES) metrics.cameraHealth.set({ camera: c.id, state: s }, 0);

  function evaluate(t: number): Health[] {
    const aim = readAim(o.aimDir);
    const paused = readPause(o.pauseFile, t);
    return o.cameras.map((c) => {
      const stream = cameraStream(c, (s) => watch.check(s, t));
      let newestSegment: number | null = null;
      if (c.record) {
        const segs = listSegments(path.join(o.recordingsDir, c.id), t - 7200, t + 60); // 2 h: an offline since stays right after a restart
        const last = segs[segs.length - 1];
        newestSegment = last ? last.start + last.duration : null;
      }
      const j = judge(c, { now: t, stream, newestSegment, aim: aim[c.id], paused: paused.has(c.id) });
      const prev = since.get(c.id);
      const from = prev?.state === j.state ? prev.since : t;
      since.set(c.id, { state: j.state, since: from });
      return { ...j, since: Math.floor(j.since ?? from) };
    });
  }

  /** One pass: go2rtc's counters, every camera's row, the metric, and (when on) the admins' pushes. */
  async function tick(): Promise<Health[]> {
    const t = now();
    watch.observe(await o.streams().catch(() => null), t);
    rows = evaluate(t);
    checked = Math.floor(t);
    for (const r of rows) for (const s of STATES) metrics.cameraHealth.set({ camera: r.id, state: s }, s === r.state ? 1 : 0);
    await pushes(t);
    return rows;
  }

  async function pushes(t: number) {
    const first = !passes.size;
    for (const r of rows) {
      const p = passes.get(r.id);
      const n = p?.state === r.state ? p.n + 1 : 1;
      passes.set(r.id, { state: r.state, n });
      if (n === 1) {
        // a new state: a new episode
        settled.delete(r.id);
        for (const k of retry.keys()) if (k.startsWith(`${r.id}:`)) retry.delete(k);
      }
      if (r.state !== "offline" && r.state !== "blurry") continue;
      const admins = o.auth?.users().filter((x) => x.admin) ?? [];
      const key = (u: string) => `${r.id}:${r.state}:${u}`;
      const done = settled.get(r.id) ?? new Set<string>();
      settled.set(r.id, done);
      if (first) {
        // already this way when the app started: told before the restart
        for (const u of admins) {
          told.set(key(u.id), t);
          done.add(u.id);
        }
      }
      if (!o.alerts || !o.notify || n < CONFIRM_PASSES) continue;
      const base = (o.publicUrl ?? "").replace(/\/$/, "");
      const msg: NotifyPayload = {
        moment_id: `health-${r.id}`,
        camera: r.id,
        camera_name: r.name,
        label: `health:${r.state}`,
        status: "detected",
        title: `${r.name}: camera ${r.state}`,
        message: `${r.detail}.`,
        image: "",
        url: `${base}/settings/health`,
      };
      for (const u of admins) {
        const k = key(u.id);
        if (done.has(u.id) || inFlight.has(k) || (retry.get(k)?.at ?? 0) > t) continue;
        const last = told.get(k);
        // once per state; a flapping camera once per 30 min; a state over an hour old (from before a restart, or every
        // try failed for an hour) isn't news any more
        if ((last !== undefined && t - last < REPEAT_S) || t - r.since > 3600) {
          done.add(u.id);
          continue;
        }
        // told only once a push went out: a throw, or false (nothing delivered: no device took it, quiet hours, a
        // snooze), leaves this admin to be tried again, backing off. In flight until it settles, so an overlapping pass
        // doesn't send the same push again.
        inFlight.add(k);
        const sent = await Promise.resolve(o.notify(u.id, msg))
          .then(
            (x) => x !== false,
            (e) => {
              log(`${r.id}: push to ${u.name} failed: ${e}`);
              return false;
            },
          )
          .finally(() => inFlight.delete(k));
        if (!sent) {
          const wait = Math.min(RETRY_MAX_S, retry.has(k) ? retry.get(k)!.wait * 2 : RETRY_FIRST_S);
          retry.set(k, { at: t + wait, wait });
          continue;
        }
        retry.delete(k);
        told.set(k, t);
        done.add(u.id);
        log(`${r.id}: ${r.state}, ${u.name} told`);
      }
    }
  }

  function start(intervalMs = 30_000): () => void {
    void tick().catch((e) => log(`pass failed: ${e}`));
    const timer = setInterval(() => void tick().catch((e) => log(`pass failed: ${e}`)), intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  const ids = o.cameras.map((c) => c.id);
  const seen = (req: Request) => camerasFor((req as Authed).user, ids);
  const r = express.Router();
  // Everyone signed in, for the cameras they see (requireSession runs before this router is mounted).
  r.get("/", (req, res) => {
    const allowed = seen(req);
    res.set("cache-control", "no-store").json({ checked, cameras: rows.filter((x) => allowed.has(x.id)) });
  });

  return { router: r, tick, start, rows: () => rows };
}
