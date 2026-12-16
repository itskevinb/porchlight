// Porchlight's own moments: the detector writes one event per tracked object (services/detect); a moment is a run of
// events on one camera with no more than `gap` seconds of quiet between them (one dog visit, one delivery).

export interface Track {
  id: string;
  camera: string;
  label: string;
  start: number;
  end: number | null; // null while open
  score: number;
  box: [number, number, number, number];
  startBox?: [number, number, number, number]; // the box in its start record (`box` is the best frame's)
  path?: [number, number, number, number][]; // a person's [seconds, feet x, feet y, height] over time (approach.ts)
  held?: number; // with a path: the greatest height it had for two detections in a row (services/detect TrackPath.held)
  zones: string[]; // every zone it has been in
  current?: string[]; // zones it is in now (while open)
  dwelled?: string[]; // zones it stayed in for the zone's dwellSeconds
  crossed?: string[]; // lines (zone kind "line") it crossed the way they count
  snapshot?: string; // "YYYY-MM-DD/<id>.jpg" under its log's snapshots/
  snapDir?: string; // that snapshots/ folder (the detector's, or the sound service's)
  kind?: "sound"; // heard by the camera (services/sound: smoke / CO, glass, barks): grouped apart, one label per moment
  quiet?: number; // smoke / CO: seconds of audio before it with none of its beeps (alarms.ts: "sounding again" or a flap)
  heard?: number; // smoke / CO: when its latest group was heard (alarms.ts: "still sounding" only after a newer one)
}

export interface TrackGroup {
  id: string; // the first track's id: stable as later tracks join
  camera: string;
  start: number;
  end: number | null;
  tracks: Track[];
}

/** Tracks with no end are treated as ended this long after they started (detector crash, power loss). */
export const MAX_OPEN_SECONDS = 2 * 3600;

export function closeStale(t: Track, now: number): Track {
  return t.end === null && now - t.start > MAX_OPEN_SECONDS ? { ...t, end: t.start + MAX_OPEN_SECONDS } : t;
}

/** Groups per camera, oldest first. `now` stands in for open tracks' ends when checking the gap. */
export function group(tracks: Track[], gap: number, now: number): TrackGroup[] {
  // Per camera, and each heard sound apart, one label per moment: a smoke alarm is never part of a dog visit, nor of a
  // barking fit (it would inherit the bark moment's start and miss alarms.ts's age window, or be kept "still sounding"
  // by barks after it stopped), and glass inside a bark moment is its own alert, pushed on its own.
  const byCam = new Map<string, Track[]>();
  for (const t of tracks) {
    const k = t.kind ? `${t.camera}|${t.kind}|${t.label}` : t.camera;
    const list = byCam.get(k) ?? [];
    list.push(closeStale(t, now));
    byCam.set(k, list);
  }
  const out: TrackGroup[] = [];
  for (const list of byCam.values()) {
    list.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
    let cur: TrackGroup | null = null;
    let reach = 0; // latest end seen in the current group (now, while something is open)
    for (const t of list) {
      if (cur && t.start <= reach + gap) {
        cur.tracks.push(t);
      } else {
        cur = { id: t.id, camera: t.camera, start: t.start, end: null, tracks: [t] };
        out.push(cur);
        reach = 0;
      }
      reach = Math.max(reach, t.end ?? now);
      cur.end = cur.tracks.some((x) => x.end === null) ? null : Math.max(...cur.tracks.map((x) => x.end!));
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

export interface AlertRule {
  labels: string[]; // labels that make an alert ("person")
  zones: string[]; // alert zones; empty = anywhere on the camera
  dwell?: Record<string, number>; // alert zones where the object must stay (the detector reports `dwelled`)
  // Alert lines: line id → the labels it counts (empty = every alert label). Crossing one makes an alert. Alert zones
  // and alert lines together say where alerts happen: with neither, anywhere on the camera; with only lines, only a
  // crossing alerts (turn a zone's alert off to get "only when someone crosses").
  lines?: Record<string, string[]>;
}

/** Is this track alert-worthy under the camera's rule? */
export function isAlert(t: Track, rule: AlertRule): boolean {
  if (!rule.labels.includes(t.label)) return false;
  const lines = rule.lines ?? {};
  if ((t.crossed ?? []).some((id) => lines[id] && (lines[id].length === 0 || lines[id].includes(t.label)))) return true;
  if (rule.zones.length === 0) return Object.keys(lines).length === 0;
  return t.zones.some((z) => rule.zones.includes(z) && (!rule.dwell?.[z] || (t.dwelled ?? []).includes(z)));
}

/** The track a moment is "about": the best-scoring alert-worthy one, else the best-scoring one. */
export function keyTrack(g: TrackGroup, rule: AlertRule): Track {
  const alerts = g.tracks.filter((t) => isAlert(t, rule));
  const pool = alerts.length ? alerts : g.tracks;
  return pool.reduce((a, b) => (b.score > a.score ? b : a));
}
