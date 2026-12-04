import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CameraConfig } from "./config.js";

// Cameras paused while someone is home (2026-10-22, the owner: "only do the music room when I'm not home"). A camera's
// `pauseWhenHome` lists sign-in names; while every one of them is home by their phone, the camera isn't watched or kept:
// the detector skips it and the recorder upkeep deletes what was recorded meanwhile. Live view still works.
//
// The indoor rule (2026-12) adds two camera options, both defaulting to the behaviour above:
//   pauseMode  "all" (default): paused while every listed person is home; "any": while at least one of them is.
//   pauseWhat  "watch" (default): not watched or kept, as above; "alerts": recorded, detected and listed as usual, but
//              no pushes for that camera (the notifier and alerts in your words skip it). Never smoke / CO alarms:
//              those go out through alarms.ts, which knows nothing of pauses.
// Unknown presence never pauses, in either mode: only someone known to be home counts.
//
// pause.json is rewritten every tick (`at` is the heartbeat). Readers treat a file older than STALE_S as "nothing
// paused", so a dead app means the camera records again rather than staying off.
//   {"at": t, "paused": {camera: since}, "history": [{"camera", "from", "to"}], "quiet": {camera: since}}
//   (history: 14 days, closed spans). `paused` and `history` hold only "watch" cameras: they are what the detector and
//   the recorder upkeep act on. `quiet` (alerts-only pauses) is for people reading the file; nothing else reads it.
//
// Timed pauses (/api/v1 `pause` scope, docs/api-design.md §11): a key pauses one camera's ALERTS for 1 minute to 24
// hours. Alerts only, never watching: the camera is still detected, recorded and kept, so no key can stop a camera or
// make upkeep delete footage (2026-11-30 review: a "watch" pause on the porch, renewed daily, would have blinded it and
// erased its footage for good). And at most WEEK_BUDGET_S of timed pause per camera in any 7 days, whoever asks, so a
// leaked key can't keep a camera quiet either. Kept in the file as `manual` {camera: {from, until, by}} and the spans
// used as `timed` (7 days) so a restart keeps both; each pause ends by itself at `until`. Resume ends only a timed pause:
// it never lifts a home pause (pauseWhenHome is the family's privacy rule, not an automation's). Smoke / CO alarms are
// never paused (alarms.ts).

export const STALE_S = 180;
const HISTORY_S = 14 * 86400;

export interface PauseSpan {
  camera: string;
  from: number;
  to: number;
}

export interface ManualPause {
  from: number;
  until: number;
  by: string; // who asked: "<key name> (API key)"
}

export interface PauseFile {
  at: number;
  paused: Record<string, number>;
  history: PauseSpan[];
  quiet?: Record<string, number>;
  manual?: Record<string, ManualPause>;
  timed?: PauseSpan[]; // timed pause spans that ended, 7 days: the weekly budget
}

/** Longest timed pause: it always ends by itself. */
export const MAX_PAUSE_MINUTES = 24 * 60;
/** Timed pause per camera in any 7 days, all keys together. */
export const WEEK_BUDGET_S = 24 * 3600;
const WEEK_S = 7 * 86400;

/** Asked for more timed pause than the camera has left this week. */
export class PauseBudget extends Error {
  constructor(readonly leftMinutes: number) {
    super(`A key can pause this camera's alerts 24 hours in any 7 days at most: ${leftMinutes} min left`);
  }
}

/** One camera's pause as the API shows it: what is paused, why, and until when (a home pause has no end). */
export interface PauseStatus {
  camera: string;
  paused: "watch" | "alerts" | null;
  why: "home" | "timed" | null;
  until: number | null;
  by: string | null;
}

type Presence = (name: string) => "home" | "away" | undefined;
type PauseCamera = Pick<CameraConfig, "id" | "pauseWhenHome"> & Partial<Pick<CameraConfig, "pauseMode" | "pauseWhat">>;

/** Is the camera's home condition met: every listed person home ("all"), or at least one ("any"). */
export function homeHolds(c: PauseCamera, presenceOf: Presence): boolean {
  if (!c.pauseWhenHome.length) return false;
  const home = (n: string) => presenceOf(n) === "home"; // unknown is not home
  return c.pauseMode === "any" ? c.pauseWhenHome.some(home) : c.pauseWhenHome.every(home);
}

/** Which cameras should be paused now, for what they pause ("watch" by default: not watched or kept). */
export function pausedNow(cameras: PauseCamera[], presenceOf: Presence, what: "watch" | "alerts" = "watch"): string[] {
  return cameras.filter((c) => (c.pauseWhat ?? "watch") === what && homeHolds(c, presenceOf)).map((c) => c.id);
}

/** The next pause.json: open a span for newly paused cameras, close it for resumed ones, forget old history. */
export function nextPause(prev: PauseFile | undefined, paused: string[], now: number): PauseFile {
  const before = prev && now - prev.at < STALE_S ? prev.paused : {}; // a stale file's open spans ended at its heartbeat
  const history = (prev?.history ?? []).filter((s) => s.to > now - HISTORY_S);
  if (prev) for (const [camera, from] of Object.entries(prev.paused)) {
    if (!(camera in before) || !paused.includes(camera)) history.push({ camera, from, to: camera in before ? now : prev.at });
  }
  const open: Record<string, number> = {};
  for (const c of paused) open[c] = before[c] ?? now;
  return { at: now, paused: open, history };
}

export function createPause(o: {
  file: string;
  cameras: PauseCamera[];
  presenceOf: Presence;
  now?: () => number;
  log?: (m: string) => void;
}) {
  const log = o.log ?? ((m: string) => console.log(`[pause] ${m}`));
  const now = o.now ?? (() => Date.now() / 1000);
  const ids = new Set(o.cameras.map((c) => c.id));
  let prev: PauseFile | undefined;
  try {
    prev = JSON.parse(readFileSync(o.file, "utf8")) as PauseFile;
  } catch {
    prev = undefined;
  }
  // alerts-only pauses: kept here (and written to the file for people); a restart picks up their start from the file
  let quiet: Record<string, number> = prev && typeof prev.quiet === "object" && prev.quiet ? { ...prev.quiet } : {};
  let quietAt = prev?.at ?? 0;
  // timed pauses: kept across a restart (they end by their own clock, not the heartbeat's)
  const manual = new Map<string, ManualPause>();
  for (const [c, m] of Object.entries(prev?.manual && typeof prev.manual === "object" ? prev.manual : {})) {
    // an entry that says anything but alerts (a hand edit, an earlier build) is dropped: a timed pause never stops watching
    const what = (m as { what?: unknown })?.what;
    if (ids.has(c) && m && typeof m.until === "number" && (what === undefined || what === "alerts")) manual.set(c, { from: Number(m.from) || 0, until: m.until, by: String(m.by ?? "") });
  }
  let used: PauseSpan[] = (Array.isArray(prev?.timed) ? prev.timed : []).filter((x) => x && ids.has(x.camera) && typeof x.from === "number" && typeof x.to === "number");
  const timed = (t: number) => [...manual].filter(([, m]) => m.until > t).map(([c]) => c);
  /** A timed pause ended (by itself, replaced or resumed) at `to`: its span counts against the week. */
  const close = (camera: string, m: ManualPause, to: number) => {
    if (to > m.from) used.push({ camera, from: m.from, to: Math.min(to, m.until) });
  };
  /** Seconds of timed pause this camera had in the 7 days before t (what ended, and the one running until t). */
  const usedBy = (camera: string, t: number) => {
    const spans = [...used.filter((x) => x.camera === camera)];
    const m = manual.get(camera);
    if (m && m.until > t) spans.push({ camera, from: m.from, to: t });
    return spans.reduce((n, x) => n + Math.max(0, Math.min(x.to, t) - Math.max(x.from, t - WEEK_S)), 0);
  };

  function tick(): PauseFile {
    const t = Math.floor(now());
    for (const [c, m] of manual) {
      if (m.until > t) continue;
      manual.delete(c);
      close(c, m, m.until);
      log(`${c} timed alerts pause ended (from ${m.by})`);
    }
    used = used.filter((x) => x.to > t - WEEK_S);
    const was = prev && t - prev.at < STALE_S ? prev.paused : {};
    const next = nextPause(prev, pausedNow(o.cameras, o.presenceOf), t);
    for (const c of Object.keys(next.paused)) if (!(c in was)) log(`${c} paused (home)`);
    for (const c of Object.keys(was)) if (!(c in next.paused)) log(`${c} resumed`);
    const wasQuiet = t - quietAt < STALE_S ? quiet : {};
    const nowQuiet: Record<string, number> = {};
    for (const c of [...pausedNow(o.cameras, o.presenceOf, "alerts"), ...timed(t)]) nowQuiet[c] = wasQuiet[c] ?? t;
    for (const c of Object.keys(nowQuiet)) if (!(c in wasQuiet)) log(`${c} alerts paused (${manual.get(c) ? `timed, ${manual.get(c)!.by}` : "home"}); still recording and detecting`);
    for (const c of Object.keys(wasQuiet)) if (!(c in nowQuiet)) log(`${c} alerts resumed`);
    quiet = nowQuiet;
    quietAt = t;
    let out: PauseFile = Object.keys(quiet).length ? { ...next, quiet } : next;
    if (manual.size) out = { ...out, manual: Object.fromEntries(manual) };
    if (used.length) out = { ...out, timed: used };
    mkdirSync(path.dirname(o.file), { recursive: true });
    const tmp = `${o.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(out));
    renameSync(tmp, o.file);
    prev = next;
    return out;
  }

  /** What is paused on this camera and why. A home pause wins: it has no end, and resume can't lift it. */
  function status(camera: string): PauseStatus {
    const t = now();
    const cam = o.cameras.find((c) => c.id === camera);
    const home = cam && homeHolds(cam, o.presenceOf) ? (cam.pauseWhat ?? "watch") : null;
    const m = manual.get(camera);
    const live = m && m.until > t ? m : null;
    if (home === "watch") return { camera, paused: "watch", why: "home", until: null, by: null };
    if (home === "alerts") return { camera, paused: "alerts", why: "home", until: null, by: null };
    if (live) return { camera, paused: "alerts", why: "timed", until: live.until, by: live.by };
    return { camera, paused: null, why: null, until: null, by: null };
  }

  return {
    tick,
    paused: (camera: string) => !!prev && camera in prev.paused,
    /** No pushes for this camera now (an alerts-only pause; or a watch pause, which has no moments to push anyway). */
    alertsPaused: (camera: string) => camera in quiet || (!!prev && camera in prev.paused),
    status,
    /** A timed alerts pause (replacing this camera's earlier one), in force at once. PauseBudget past the week's 24 h. */
    pauseFor(camera: string, minutes: number, by: string): PauseStatus {
      if (!ids.has(camera)) throw new Error(`no camera ${camera}`);
      if (!(Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_PAUSE_MINUTES)) throw new Error(`minutes: 1 to ${MAX_PAUSE_MINUTES}`);
      const t = Math.floor(now());
      const left = WEEK_BUDGET_S - usedBy(camera, t);
      if (minutes * 60 > left) throw new PauseBudget(Math.max(0, Math.floor(left / 60)));
      const prior = manual.get(camera);
      if (prior && prior.until > t) close(camera, prior, t);
      manual.set(camera, { from: t, until: t + minutes * 60, by });
      tick();
      return status(camera);
    },
    /** End this camera's timed pause now. A home pause stays: resume never lifts it. */
    resume(camera: string): PauseStatus {
      const m = manual.get(camera);
      if (m) {
        manual.delete(camera);
        close(camera, m, Math.floor(now()));
        tick();
      }
      return status(camera);
    },
    /** Minutes of timed pause this camera has left in its 7-day budget. */
    leftMinutes: (camera: string) => Math.max(0, Math.floor((WEEK_BUDGET_S - usedBy(camera, Math.floor(now()))) / 60)),
  };
}

export type Pause = ReturnType<typeof createPause>;
