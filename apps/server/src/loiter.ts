import type { CameraConfig } from "./config.js";
import type { TrackLog } from "./eventlog.js";
import { closeStale, type Track } from "./grouping.js";
import type { Moment } from "./moments.js";
import type { NotifyPayload, createNotifier } from "./notifier.js";
import { isAnimalVerdict } from "./pets.js";
import type { MomentSource } from "./source.js";
import type { Verdict } from "./verdicts.js";

// Loitering: someone (a listed label, person by default) in view on one camera for at least `loiter.seconds`, as its
// own push ("Someone has been at the Front porch for 2 min"), once per moment, through notifier.send (same channels,
// per-person rules, look-alike check and retries as a plain alert; cooldown key "<camera>:loiter"). Absent = off.
//
// How long: the longest stretch of the listed labels' tracks in the moment, with gaps up to GAP seconds bridged. A
// single track under-reports exactly the case this is about: the detector ends a track that has stood still for 45 s
// (services/detect Tracker, still_after) and says nothing more until it moves, so someone waiting at the door is a few
// short tracks. Still things (a parked car, a poster) go quiet the same way and stay quiet (ghosts), so they don't add
// up; anything that flickers enough to keep re-tracking (the porch's seated skeleton: tracks of 20+ min) is Claude's
// to hush. On a camera Claude checks, a loiter is pushed only on a verified or unsure moment (no verdict yet = wait,
// hushed or "it's a dog" = never), as plain alerts are. Elsewhere (indoor, no API key) straight from the detector.

export const GAP = 30;
const MAX_AGE = 300; // a loiter is news for 5 min after it crossed the bar (no backlog after a restart)
const LOOKBACK = 2 * 3600;

type Send = ReturnType<typeof createNotifier>["send"];

/** The longest stretch, in seconds, of these labels' tracks (gaps up to GAP bridged), and when it began. */
export function stretch(tracks: Track[], labels: string[], now: number): { seconds: number; from: number } {
  const iv = tracks
    .filter((t) => labels.includes(t.label) && !t.kind)
    .map((t) => closeStale(t, now))
    .map((t) => [t.start, t.end ?? now] as const)
    .sort((a, b) => a[0] - b[0]);
  let best = { seconds: 0, from: 0 };
  let s = 0;
  let e = -Infinity;
  for (const [a, b] of iv) {
    if (a > e + GAP) [s, e] = [a, b];
    else e = Math.max(e, b);
    if (e - s > best.seconds) best = { seconds: e - s, from: s };
  }
  return best;
}

const span = (seconds: number) => (seconds < 60 ? `${Math.round(seconds)} s` : `${Math.round(seconds / 60)} min`);
const WHO: Record<string, string> = { person: "Someone", dog: "A dog", cat: "A cat", animal: "An animal", car: "A car" };

export interface LoiterOptions {
  cameras: CameraConfig[];
  /** The detector's tracks (sync: the decorator runs on every moment the API lists). */
  trackLog: TrackLog;
  source: MomentSource;
  /** The moment's stored verdict (by its id, or one of its tracks' after an id change). */
  verdictOf: (m: Moment) => Verdict | undefined;
  /** Does Claude check this camera on this install (describe, outdoor, a key and a budget)? */
  claudeChecks: (cam: CameraConfig) => boolean;
  now?: () => number;
  log?: (msg: string) => void;
}

export function createLoiter(o: LoiterOptions) {
  const now = o.now ?? (() => Date.now() / 1000);
  const say = o.log ?? ((m: string) => console.log(`[loiter] ${m}`));
  const cams = new Map(o.cameras.filter((c) => c.loiter).map((c) => [c.id, c]));
  const seen = new Set<string>(); // moment ids (and their track ids) already pushed or passed over for good
  let seeded = false;

  function tracksOf(m: Moment): Track[] {
    const ids = new Set(m.eventIds);
    return o.trackLog.tracks(m.start - 1, (m.end ?? now()) + 1).filter((t) => ids.has(t.id));
  }

  /** The moment's loiter stretch when it reaches the camera's bar, else null. */
  function measure(m: Moment): { seconds: number; from: number; cam: CameraConfig } | null {
    const cam = cams.get(m.cameraId);
    if (!cam?.loiter || (m.end ?? now()) - m.start < cam.loiter.seconds) return null; // most moments: no read at all
    const s = stretch(tracksOf(m), cam.loiter.labels, now());
    return s.seconds >= cam.loiter.seconds ? { ...s, cam } : null;
  }

  /** app.ts decorator: Moment.loiter on moments that stayed long enough, not on hushed ones (rule 6: no flag on a fake). */
  function decorate(m: Moment): Moment {
    if (m.verdict?.status === "hushed") return m;
    const cam = cams.get(m.cameraId);
    if (cam?.loiter && isAnimalVerdict(m.verdict, cam.loiter.labels)) return m;
    const s = measure(m);
    return s ? { ...m, loiter: { seconds: Math.round(s.seconds) } } : m;
  }

  const done = (m: Moment) => seen.has(m.id) || m.eventIds.some((id) => seen.has(id));
  const mark = (m: Moment) => seen.add(m.id);

  async function tick(send: Send): Promise<number> {
    if (!cams.size) return 0;
    const moments = await o.source.list({ cameras: [...cams.values()], after: now() - LOOKBACK, limit: 500 });
    if (!seeded) {
      // a restart mustn't replay a loiter that was already one
      for (const m of moments) if (measure(m)) mark(m);
      seeded = true;
      return 0;
    }
    let n = 0;
    for (const m of moments.sort((a, b) => a.start - b.start)) {
      if (done(m)) continue;
      const s = measure(m);
      if (!s) continue;
      const cam = s.cam;
      const at = s.from + cam.loiter!.seconds; // when it crossed the bar
      const v = o.verdictOf(m);
      if (o.claudeChecks(cam)) {
        if (!v || v.status === "failed") {
          if (now() - at > MAX_AGE) mark(m); // never checked in time: no push (as a plain alert on this camera)
          continue;
        }
        if (v.status === "hushed" || isAnimalVerdict(v, cam.loiter!.labels)) {
          mark(m);
          say(`${cam.id} ${m.id}: stayed ${span(s.seconds)}, not pushed (Claude: ${v.actual})`);
          continue;
        }
      }
      mark(m);
      const label = tracksOf(m).find((t) => cam.loiter!.labels.includes(t.label))?.label ?? cam.loiter!.labels[0];
      const payload: Omit<NotifyPayload, "image" | "url"> = {
        moment_id: m.id,
        camera: cam.id,
        camera_name: cam.name,
        label,
        status: o.claudeChecks(cam) && v && (v.status === "verified" || v.status === "unsure") ? v.status : "detected",
        title: `${cam.name}: Still there`,
        message: `${WHO[label] ?? "Something"} has been at the ${cam.name} for ${span(cam.loiter!.seconds)}`,
        facts: { kind: "loiter" },
      };
      const r = await send(m, payload, { key: `${cam.id}:loiter`, from: at, maxAge: MAX_AGE, note: `loiter; ${span(s.seconds)} in view` }).catch((e) => {
        say(`${cam.id} ${m.id}: send failed: ${e instanceof Error ? e.message : e}`);
        return null;
      });
      if (r) n++;
    }
    if (seen.size > 5000) for (const id of [...seen].slice(0, 2500)) seen.delete(id);
    return n;
  }

  function start(send: Send, intervalMs = 5_000): () => void {
    let running = false;
    const timer = setInterval(() => {
      if (running) return;
      running = true;
      tick(send)
        .catch((err) => say(`pass failed: ${err instanceof Error ? err.message : err}`))
        .finally(() => (running = false));
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  return { tick, start, decorate, cameras: [...cams.keys()] };
}
