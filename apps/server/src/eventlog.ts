import { closeSync, openSync, readSync, statSync } from "node:fs";
import path from "node:path";
import type { Track } from "./grouping.js";

// Reads the detector's events/YYYY-MM-DD.jsonl (UTC days, append-only). Each file is parsed once and then only its
// new bytes, so polling every few seconds stays cheap. "start" and "end" records for one id merge into a Track.

interface Rec {
  type: "start" | "end" | "zones" | "heard" | "path";
  id: string;
  camera: string;
  label: string;
  start: number;
  end?: number;
  score: number;
  box: [number, number, number, number];
  zones?: string[];
  current?: string[];
  dwelled?: string[];
  crossed?: string[];
  path?: [number, number, number, number][]; // "path" records, and a person's start and end (services/detect TrackPath)
  held?: number; // with a path: the greatest height two detections in a row had
  snapshot?: string;
  kind?: string;
  quiet?: number; // smoke / CO start: seconds of audio heard before it with none of its beeps (services/sound)
  heard?: number; // smoke / CO: when its latest group was heard ("heard" records while it sounds; start and end too)
}

interface FileState {
  offset: number;
  tail: string; // a partial last line, finished by the next append
  tracks: Map<string, Track>;
}

const DAY = 86400;
export const utcDay = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);

/** Anything that can list tracks: one event folder, or several merged (the detector's and the sound service's). */
export interface TrackLog {
  tracks(after: number, before: number): Track[];
}

export class EventLog implements TrackLog {
  private files = new Map<string, FileState>();
  private snapDir: string;

  constructor(private dir: string) {
    this.snapDir = path.join(dir, "snapshots");
  }

  /** Tracks that started in [after, before], from the day files that can hold them. */
  tracks(after: number, before: number): Track[] {
    const out: Track[] = [];
    for (let d = Math.floor(after / DAY) * DAY; d <= before; d += DAY) {
      for (const t of this.day(utcDay(d))) if (t.start >= after && t.start <= before) out.push(t);
    }
    return out;
  }

  private day(name: string): Iterable<Track> {
    const file = path.join(this.dir, "events", `${name}.jsonl`);
    let st = this.files.get(name);
    let size: number;
    try {
      size = statSync(file).size;
    } catch (e) {
      // Pruned by the detector: its tracks go too, or moments with no snapshot or footage stay listed (CORE-13).
      // Any other error (a passing EACCES, EIO) keeps what was read.
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        this.files.delete(name);
        return [];
      }
      return st?.tracks.values() ?? [];
    }
    if (!st || size < st.offset) {
      st = { offset: 0, tail: "", tracks: new Map() };
      this.files.set(name, st);
    }
    if (size > st.offset) {
      const fd = openSync(file, "r");
      try {
        const buf = Buffer.alloc(size - st.offset);
        readSync(fd, buf, 0, buf.length, st.offset);
        st.offset = size;
        const lines = (st.tail + buf.toString("utf8")).split("\n");
        st.tail = lines.pop() ?? "";
        for (const line of lines) if (line.trim()) apply(st.tracks, line, this.snapDir);
      } finally {
        closeSync(fd);
      }
    }
    return st.tracks.values();
  }
}

/** Several event folders read as one (each track keeps its own snapshots folder). */
export class MergedLog implements TrackLog {
  private logs: TrackLog[];
  constructor(...logs: TrackLog[]) {
    this.logs = logs;
  }
  tracks(after: number, before: number): Track[] {
    return this.logs.flatMap((l) => l.tracks(after, before));
  }
}

const merge = (a: string[] | undefined, b: string[] | undefined) => [...new Set([...(a ?? []), ...(b ?? [])])].sort();

const isPath = (p: unknown): p is NonNullable<Rec["path"]> =>
  Array.isArray(p) && p.length > 0 && p.every((x) => Array.isArray(x) && x.length === 4 && x.every(Number.isFinite));

/** The path that reaches further, with its own `held`: a detector rolled back to before paths ends an orphan with its
 * start record's. */
function longer(a: Pick<Track, "path" | "held"> | undefined, r: Rec): Pick<Track, "path" | "held"> {
  if (!isPath(r.path) || (a?.path && a.path.at(-1)![0] > r.path.at(-1)![0])) return a?.path ? { path: a.path, ...(a.held != null ? { held: a.held } : {}) } : {};
  return { path: r.path, ...(Number.isFinite(r.held) ? { held: r.held } : {}) };
}

function apply(tracks: Map<string, Track>, line: string, snapDir: string) {
  let r: Rec;
  try {
    r = JSON.parse(line) as Rec;
  } catch {
    return;
  }
  if (!r.id || !r.camera) return;
  const prev = tracks.get(r.id);
  if (r.type === "zones") {
    if (prev) {
      prev.current = r.current ?? [];
      if (r.dwelled) prev.dwelled = r.dwelled;
      // The zones it has been in so far, while it's still there: alert zones and onlyInZones need them now, not at
      // the track's end (2026-11-24: porch alerts waited for the person to leave, 15-40 s late).
      prev.zones = [...new Set([...prev.zones, ...(r.zones ?? []), ...(r.current ?? []), ...(r.dwelled ?? [])])].sort();
      // Lines crossed so far, the same way: a crossing alerts while the track is still open.
      if (r.crossed?.length) prev.crossed = merge(prev.crossed, r.crossed);
    }
    return;
  }
  if (r.type === "path") {
    if (prev) Object.assign(prev, longer(prev, r));
    return;
  }
  if (r.type === "heard") {
    // An open smoke / CO alarm still heard (services/sound, every 30 s at most): alarms.ts's "still sounding" needs one
    // newer than its first push, since a slowed CO alarm's track stays open 144 s after its last group.
    if (prev && typeof r.heard === "number") prev.heard = Math.max(prev.heard ?? 0, r.heard);
    return;
  }
  if (r.type !== "start" && r.type !== "end") return; // a record this app doesn't know: never a track of its own
  const startBox = r.type === "start" ? r.box : prev?.startBox;
  tracks.set(r.id, {
    id: r.id,
    camera: r.camera,
    label: r.label,
    start: r.start,
    end: r.type === "end" ? (r.end ?? r.start) : (prev?.end ?? null),
    score: r.score,
    box: r.box,
    ...(startBox ? { startBox } : {}),
    ...longer(prev, r),
    zones: r.zones ?? prev?.zones ?? [],
    current: r.type === "end" ? [] : (r.current ?? prev?.current ?? r.zones ?? []),
    dwelled: r.dwelled ?? prev?.dwelled ?? [],
    ...(r.crossed?.length || prev?.crossed?.length ? { crossed: merge(prev?.crossed, r.crossed) } : {}),
    snapshot: r.snapshot ?? prev?.snapshot,
    snapDir,
    ...(r.kind === "sound" ? { kind: "sound" as const } : {}),
    ...(typeof (r.quiet ?? prev?.quiet) === "number" ? { quiet: (r.quiet ?? prev?.quiet) as number } : {}),
    ...(typeof r.heard === "number" || typeof prev?.heard === "number"
      ? { heard: Math.max(r.heard ?? 0, prev?.heard ?? 0) }
      : {}),
  });
}
