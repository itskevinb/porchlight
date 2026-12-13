import type { CameraConfig } from "./config.js";
import { closeStale, type Track } from "./grouping.js";
import { isHeard, type Moment } from "./moments.js";
import { metrics } from "./metrics.js";
import type { ZoneStore } from "./zones.js";

// Who is at each camera right now (docs/api-design.md §3): person / vehicle / animal "present" or "clear", plus
// "activity" (anything at all), per camera. Home Assistant (homeassistant.ts) and /api/v1 (apiv1.ts) read it.
//
// Present = an open detector track of that kind that counts where it is (the camera's alert zones for that label, else
// anywhere) and whose moment Claude didn't hush. On a camera Claude checks, a moment it will check waits for the verdict,
// at most verifyTimeoutSeconds from when the track first counted: then it is present anyway, marked `no_answer`.
// Clear = the last such track ended (the detector writes the end ~6 s after the last sighting), then holdSeconds more.
// A hush clears at once: nothing published turns on, or stays on, for something Claude said isn't real (guard 1).
// Measured 2026-11-17..21: 54-79 hushed porch "person" visits a day (a Halloween skeleton) against 3-5 real ones.
//
// Smoke / CO (phase 2, cameras with "sound": true): on while services/sound has the alarm open, then holdSeconds. No
// Claude check (it's a sound); only a Mark incorrect hushes one. An extra signal for Home Assistant and /api/v1:
// Porchlight's urgent push (alarms.ts) stays the real path and knows nothing of this.

export type PresenceKind = "person" | "vehicle" | "animal";
export type StateKind = PresenceKind | "activity";
export const PRESENCE_KINDS: readonly PresenceKind[] = ["person", "vehicle", "animal"];
export const STATE_KINDS: readonly StateKind[] = ["person", "vehicle", "animal", "activity"];
/** Detector labels (services/detect COCO91) per kind. */
export const KIND_LABELS: Record<PresenceKind, readonly string[]> = { person: ["person"], vehicle: ["car"], animal: ["dog", "cat", "animal"] };

/** How a present thing was checked: Claude said real, Claude unsure, Claude didn't answer in time, or not a camera/moment Claude checks. */
export type Check = "verified" | "unsure" | "no_answer" | "not_checked";
const CHECK_RANK: Check[] = ["verified", "unsure", "not_checked", "no_answer"];

/** The detector writes a track's end this long after its last sighting (services/detect Tracker lost_after). */
export const LOST_AFTER_S = 6;
/** Tracks read back this far: an open track is ended after 2 h anyway (grouping.ts MAX_OPEN_SECONDS). */
const LOOKBACK_S = 3 * 3600;

export interface KindState {
  on: boolean;
  /** When it turned on (while on) or off (while off); null = not since this start. */
  since: number | null;
  /** The moment it is about (the newest track that counts), while on. */
  moment: string | null;
  check: Check | null;
  /** Newest sighting: now while a track is open, the last track's end while held. */
  lastSeen: number | null;
  /** While held after the last track ended: when it clears. */
  clearAt: number | null;
}

export type CameraHealthValue = "ok" | "offline" | "covered" | "dark" | "blurry" | "moved" | "lost" | "unknown" | "paused";
export const HEALTH_VALUES: readonly CameraHealthValue[] = ["ok", "offline", "covered", "dark", "blurry", "moved", "lost", "unknown", "paused"];

export type AlarmKind = "smoke" | "co";
export const ALARM_KINDS: readonly AlarmKind[] = ["smoke", "co"];
export const ALARM_LABEL: Record<AlarmKind, string> = { smoke: "smoke_alarm", co: "co_alarm" };

export interface CameraState {
  camera: string;
  name: string;
  indoor: boolean;
  person: KindState;
  vehicle: KindState;
  animal: KindState;
  activity: KindState;
  health: CameraHealthValue;
  /** Only on cameras that listen for alarms ("sound": true). */
  smoke?: KindState;
  co?: KindState;
}

export type PresenceEvent =
  | { type: "presence"; at: number; camera: string; kind: StateKind; state: KindState }
  | { type: "moment"; at: number; camera: string; event: "arrived" | "left"; moment: string; label: string; check: Check }
  | { type: "health"; at: number; camera: string; health: CameraHealthValue }
  | { type: "alarm"; at: number; camera: string; kind: AlarmKind; state: KindState };

/** What a moment needs here: its verdict (feedback hushes included) and what its key detection is. */
export type PresenceMoment = Pick<Moment, "id" | "cameraId" | "severity" | "objects" | "end" | "verdict" | "eventIds"> & {
  /** The track Claude's moment verdict is about (absent for a Mark incorrect, which covers the key's label). */
  verdictTrack?: string;
};
export type TrackVerdict = "verified" | "hushed" | "unsure";

export interface PresenceOptions {
  cameras: CameraConfig[];
  zones: ZoneStore;
  /** The detector's tracks that started in [after, before] (the app's merged, deleted-filtered event log). */
  tracks: (after: number, before: number) => Track[];
  /** Moments that started in [after, before), with their verdict as the app shows it (Claude's, or a Mark incorrect). */
  moments: (after: number, before: number) => Promise<PresenceMoment[]>;
  /** Does Claude check this camera's moments (key on, describe, outdoor)? */
  claudeChecks: (c: CameraConfig) => boolean;
  /** Claude's verdict on one person track (verifier.ts keeps them by track, across key changes and restarts). */
  trackVerdict?: (trackId: string) => TrackVerdict | undefined;
  /** Camera health rows (health.ts) and paused cameras (pause.json); both optional. */
  health?: () => { id: string; state: string }[];
  paused?: () => Set<string>;
  holdSeconds: number;
  verifyTimeoutSeconds: number;
  now?: () => number;
  log?: (msg: string) => void;
}

const off = (): KindState => ({ on: false, since: null, moment: null, check: null, lastSeen: null, clearAt: null });

interface Slot {
  state: KindState;
  /** Open tracks that counted last pass: id → moment id. */
  live: Map<string, string>;
  /** Tracks that ended while counting: the hold is theirs (a hush of all of them clears at once). */
  held: Set<string>;
  /** Tracks waiting for Claude last pass. One that ends before it is decided still counts once it is: held from then. */
  waiting: Set<string>;
  /** When the hold ends (null = not holding). */
  clearAt: number | null;
}

export function createPresence(o: PresenceOptions) {
  const now = o.now ?? (() => Date.now() / 1000);
  const log = o.log ?? ((m: string) => console.log(`[presence] ${m}`));
  const cams = o.cameras.filter((c) => c.detect);
  const slots = new Map<string, Slot>(); // `${camera}:${kind}`
  const health = new Map<string, CameraHealthValue>();
  // per kind, track id → when it first counted for that kind while waiting for Claude. By kind: a person first counted
  // anywhere (activity) who walks into the porch zone later gets their own wait for a verdict there (12-08 15:33 ET:
  // one entered 14 s after first sighting and turned on at once as no_answer, on activity's old start)
  const eligible = new Map<StateKind, Map<string, number>>(STATE_KINDS.map((k) => [k, new Map()]));
  const arrived = new Map<string, { camera: string; moment: string; track: string; label: string; check: Check; quiet: boolean }>(); // by moment id at arrival
  const listeners = new Set<(e: PresenceEvent) => void>();
  let first = true;
  let healthAt = 0;
  for (const c of cams) {
    for (const k of STATE_KINDS) slots.set(`${c.id}:${k}`, { state: off(), live: new Map(), held: new Set(), waiting: new Set(), clearAt: null });
    health.set(c.id, "unknown");
  }
  for (const c of cams) for (const k of STATE_KINDS) for (const to of ["on", "off"]) metrics.presenceChanges.inc({ camera: c.id, kind: k, to }, 0);
  const listening = cams.filter((c) => c.sound);
  const alarms = new Map<string, KindState>(); // `${camera}:${kind}`
  for (const c of listening) for (const k of ALARM_KINDS) alarms.set(`${c.id}:${k}`, off());

  function emit(e: PresenceEvent) {
    for (const fn of listeners) {
      try {
        fn(e);
      } catch (err) {
        log(`listener failed: ${err instanceof Error ? err.message : err}`);
      }
    }
  }

  /** Does this track count for this kind where it is? Alert zones that take its label, else anywhere (onlyInZones kept). */
  function counts(c: CameraConfig, t: Track, kind: StateKind): boolean {
    if (kind !== "activity" && !KIND_LABELS[kind].includes(t.label)) return false;
    const inZoneOnly = c.onlyInZones.includes(t.label);
    if (inZoneOnly && t.zones.length === 0 && !(t.crossed?.length ?? 0)) return false;
    if (kind === "activity") return true;
    const zs = o.zones.get(c.id).filter((z) => z.kind === "zone" && z.alert && (z.labels.length === 0 || z.labels.includes(t.label)));
    if (!zs.length) return true;
    return zs.some((z) => t.zones.includes(z.id) && (!z.dwellSeconds || (t.dwelled ?? []).includes(z.id)));
  }

  /**
   * The gate for one track of a moment. A verdict covers only the track Claude looked at: the moment's verdict its
   * `verdictTrack` (a Mark incorrect, which has none, the key's label), else that track's own verdict (verifier.ts keeps
   * one per person track: the key's when it was a person, or a check of a person under another key, like a car). Never
   * one borrowed from another track (PR 81 secondary review). A hushed one never counts. Undecided on a camera Claude
   * checks (the key, or any person): wait up to the timeout from when the track first counted for this kind, then
   * `no_answer`.
   */
  function gate(c: CameraConfig, kind: StateKind, m: PresenceMoment, t: Track, at: number): Check | "hushed" | "waiting" {
    const keyLabel = m.objects[0];
    const v = m.verdict?.status;
    const covers = m.verdictTrack ? m.verdictTrack === t.id : t.label === keyLabel;
    const decided = (covers && (v === "hushed" || v === "verified" || v === "unsure") ? v : null) ?? o.trackVerdict?.(t.id) ?? null;
    if (decided) return decided;
    const willCheck =
      o.claudeChecks(c) && !isHeard(m) && (t.label === keyLabel ? m.severity === "alert" || keyLabel === "person" : t.label === "person");
    if (!willCheck) return "not_checked";
    const waits = eligible.get(kind)!;
    const since = waits.get(t.id) ?? at;
    waits.set(t.id, since);
    return at - since >= o.verifyTimeoutSeconds ? "no_answer" : "waiting";
  }

  const best = (checks: Check[]): Check => CHECK_RANK.find((x) => checks.includes(x)) ?? "not_checked";

  function set(c: CameraConfig, kind: StateKind, next: KindState, at: number, why: string) {
    const slot = slots.get(`${c.id}:${kind}`)!;
    const prev = slot.state;
    slot.state = next;
    const changed =
      prev.on !== next.on || prev.moment !== next.moment || prev.check !== next.check || prev.clearAt !== next.clearAt;
    if (!changed) return;
    if (prev.on !== next.on) {
      metrics.presenceChanges.inc({ camera: c.id, kind, to: next.on ? "on" : "off" });
      if (kind !== "activity") log(`${c.id} ${kind} ${next.on ? "present" : "clear"} (${why})`);
    }
    emit({ type: "presence", at, camera: c.id, kind, state: { ...next } });
  }

  /** One pass over the open and recent tracks. */
  async function tick(): Promise<CameraState[]> {
    const t = now();
    const read = o.tracks(t - LOOKBACK_S, t).map((x) => closeStale(x, t));
    const all = read.filter((x) => x.kind !== "sound");
    const sounds = listening.length ? read.filter((x) => x.kind === "sound") : [];
    const byCam = new Map<string, Track[]>();
    for (const x of all) byCam.set(x.camera, [...(byCam.get(x.camera) ?? []), x]);
    // a track that can matter: open, or ended inside a hold that may still run
    const window = o.holdSeconds + LOST_AFTER_S + 5;
    const recent = (x: Track) => x.end === null || t - x.end <= window;
    const needed = all.some(recent) || sounds.some(recent) || [...slots.values()].some((s) => s.state.on) || [...alarms.values()].some((a) => a.on);
    let momentOf = new Map<string, PresenceMoment>();
    if (needed) {
      const ms = await o.moments(t - 2 * LOOKBACK_S, t + 1);
      momentOf = new Map();
      // a moment's eventIds name its tracks
      for (const m of ms) for (const id of m.eventIds) momentOf.set(id, m);
    }

    for (const c of cams) {
      const tracks = (byCam.get(c.id) ?? []).filter(recent);
      for (const kind of STATE_KINDS) {
        const slot = slots.get(`${c.id}:${kind}`)!;
        const counting = new Map<string, { track: Track; m: PresenceMoment; check: Check }>();
        const hushed = new Set<string>();
        const waiting = new Set<string>();
        for (const x of tracks) {
          if (!counts(c, x, kind)) continue;
          const m = momentOf.get(x.id);
          if (!m) continue; // a track no moment holds (onlyInZones outside its zones, a deleted moment)
          const g = gate(c, kind, m, x, t);
          if (g === "hushed") hushed.add(x.id);
          else if (g === "waiting") waiting.add(x.id);
          else counting.set(x.id, { track: x, m, check: g });
        }
        // a person lost by the tracker while waiting for Claude (the detector writes the end 6 s after the last sighting,
        // the wait is 5 s): once decided, or the wait runs out, they count like one that ended while counting
        const wasWaiting = slot.waiting;
        slot.waiting = waiting;
        const open = [...counting.values()].filter((v) => v.track.end === null);
        const prev = slot.state;
        if (open.length) {
          const newest = open.reduce((a, b) => (b.track.start > a.track.start ? b : a));
          const check = best(open.map((v) => v.check));
          slot.live = new Map(open.map((v) => [v.track.id, v.m.id]));
          slot.held.clear();
          slot.clearAt = null;
          set(c, kind, { on: true, since: prev.on ? prev.since : t, moment: newest.m.id, check, lastSeen: t, clearAt: null }, t, `${check}; ${(t - newest.track.start).toFixed(1)} s after first sighting`);
          continue;
        }
        // nothing open counts now. Tracks that counted last pass and have ended (not hushed) start the hold, from now
        for (const id of [...slot.live.keys(), ...wasWaiting]) {
          const v = counting.get(id);
          if (v && v.track.end !== null) {
            slot.held.add(id);
            slot.clearAt = Math.max(slot.clearAt ?? 0, t + o.holdSeconds);
          }
        }
        if (first) {
          // after a restart: what ended inside the hold window is held from its end + the detector's 6 s
          for (const v of counting.values()) {
            const until = v.track.end! + LOST_AFTER_S + o.holdSeconds;
            if (until > t) {
              slot.held.add(v.track.id);
              slot.clearAt = Math.max(slot.clearAt ?? 0, until);
            }
          }
        }
        slot.live = new Map();
        for (const id of [...slot.held]) if (!counting.has(id)) slot.held.delete(id); // hushed since, or gone from the log
        if (slot.held.size && slot.clearAt !== null && slot.clearAt > t) {
          const held = [...slot.held].map((id) => counting.get(id)!);
          const latest = held.reduce((a, b) => (b.track.end! > a.track.end! ? b : a));
          set(c, kind, { on: true, since: prev.on ? prev.since : t, moment: latest.m.id, check: best(held.map((v) => v.check)), lastSeen: latest.track.end, clearAt: slot.clearAt }, t, "held");
          continue;
        }
        const why = slot.held.size ? `${o.holdSeconds} s after the last one left` : "hushed, or no longer in the log";
        slot.held.clear();
        slot.clearAt = null;
        if (prev.on) set(c, kind, { ...off(), since: t }, t, why);
      }
    }
    momentEvents(t, momentOf, byCam, needed);
    alarmPass(t, sounds, momentOf);
    if (first || t - healthAt >= 5) {
      healthAt = t; // health rows change every 30 s (health.ts); pause.json every 15 s
      healthPass(t);
    }
    const keep = new Set(all.filter(recent).map((x) => x.id));
    for (const waits of eligible.values()) for (const id of [...waits.keys()]) if (!keep.has(id)) waits.delete(id);
    first = false;
    return state();
  }

  /** "arrived" once per moment when something in it first counts (person / vehicle / animal), "left" when it ends. */
  function momentEvents(t: number, momentOf: Map<string, PresenceMoment>, byCam: Map<string, Track[]>, fetched: boolean) {
    const current = (trackId: string) => momentOf.get(trackId)?.id;
    for (const c of cams) {
      for (const kind of PRESENCE_KINDS) {
        const slot = slots.get(`${c.id}:${kind}`)!;
        for (const trackId of slot.live.keys()) {
          const m = momentOf.get(trackId);
          if (!m || [...arrived.values()].some((a) => current(a.track) === m.id || a.moment === m.id)) continue;
          const label = (byCam.get(c.id) ?? []).find((x) => x.id === trackId)?.label ?? kind;
          const check = slot.state.check ?? "not_checked";
          arrived.set(m.id, { camera: c.id, moment: m.id, track: trackId, label, check, quiet: first });
          if (!first) emit({ type: "moment", at: t, camera: c.id, event: "arrived", moment: m.id, label, check });
        }
      }
    }
    for (const [key, a] of arrived) {
      const m = fetched ? momentOf.get(a.track) : undefined;
      if (m && m.end === null && m.verdict?.status !== "hushed") continue;
      arrived.delete(key);
      if (!a.quiet) emit({ type: "moment", at: t, camera: a.camera, event: "left", moment: m?.id ?? a.moment, label: a.label, check: a.check });
    }
  }

  /** Smoke / CO from the sound service's tracks: on while one is open, then held; a Mark incorrect hushes it at once. */
  function alarmPass(t: number, sounds: Track[], momentOf: Map<string, PresenceMoment>) {
    for (const c of listening) {
      for (const kind of ALARM_KINDS) {
        const mine = sounds.filter((x) => x.camera === c.id && x.label === ALARM_LABEL[kind] && momentOf.get(x.id)?.verdict?.status !== "hushed");
        const open = mine.filter((x) => x.end === null);
        const ended = mine.filter((x) => x.end !== null && x.end + o.holdSeconds > t);
        const prev = alarms.get(`${c.id}:${kind}`)!;
        let next: KindState;
        if (open.length) {
          const newest = open.reduce((a, b) => (b.start > a.start ? b : a));
          next = { on: true, since: prev.on ? prev.since : t, moment: momentOf.get(newest.id)?.id ?? null, check: "not_checked", lastSeen: t, clearAt: null };
        } else if (ended.length) {
          const last = ended.reduce((a, b) => (b.end! > a.end! ? b : a));
          next = { on: true, since: prev.on ? prev.since : t, moment: momentOf.get(last.id)?.id ?? null, check: "not_checked", lastSeen: last.end, clearAt: last.end! + o.holdSeconds };
        } else next = prev.on ? { ...off(), since: t } : prev;
        // stored every pass (lastSeen is now while it sounds), told only when it turns, moves to another moment or its hold changes
        alarms.set(`${c.id}:${kind}`, next);
        if (next === prev || (prev.on === next.on && prev.moment === next.moment && prev.clearAt === next.clearAt)) continue;
        if (prev.on !== next.on) log(`${c.id} ${kind} alarm ${next.on ? "on" : "off"}`);
        emit({ type: "alarm", at: t, camera: c.id, kind, state: { ...next } });
      }
    }
  }

  function healthPass(t: number) {
    const rows = new Map((o.health?.() ?? []).map((r) => [r.id, r.state]));
    const paused = o.paused?.() ?? new Set<string>();
    for (const c of cams) {
      const raw = paused.has(c.id) ? "paused" : (rows.get(c.id) ?? "unknown");
      const v = (HEALTH_VALUES as readonly string[]).includes(raw) ? (raw as CameraHealthValue) : "unknown";
      if (health.get(c.id) === v) continue;
      health.set(c.id, v);
      emit({ type: "health", at: t, camera: c.id, health: v });
    }
  }

  function state(): CameraState[] {
    return cams.map((c) => {
      const k = (kind: StateKind) => ({ ...slots.get(`${c.id}:${kind}`)!.state });
      const row: CameraState = { camera: c.id, name: c.name, indoor: c.indoor, person: k("person"), vehicle: k("vehicle"), animal: k("animal"), activity: k("activity"), health: health.get(c.id) ?? "unknown" };
      if (c.sound) for (const a of ALARM_KINDS) row[a] = { ...alarms.get(`${c.id}:${a}`)! };
      return row;
    });
  }

  /** Changes as they happen; returns the unsubscribe. */
  function subscribe(fn: (e: PresenceEvent) => void): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  let ready: Promise<unknown> = Promise.resolve();
  /** Every 250 ms (the detector writes a confirmed track within ~1 s; Claude answers in ~1.6 s). Never overlapping. */
  function start(intervalMs = 250): { ready: Promise<unknown>; stop: () => void } {
    let running = false;
    const pass = () => {
      if (running) return Promise.resolve();
      running = true;
      return tick()
        .catch((err) => log(`pass failed: ${err instanceof Error ? err.message : err}`))
        .finally(() => (running = false));
    };
    ready = pass();
    const timer = setInterval(() => void pass(), intervalMs);
    timer.unref?.();
    return { ready, stop: () => clearInterval(timer) };
  }

  return { tick, state, subscribe, start, cameras: cams.map((c) => c.id), ready: () => ready };
}

export type Presence = ReturnType<typeof createPresence>;
