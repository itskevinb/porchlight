import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import type { Track } from "./grouping.js";
import type { TrackLog } from "./eventlog.js";
import { listSegments } from "./recordings.js";
import { metrics } from "./metrics.js";
import { loadJson, saveJson } from "./jsonfile.js";

// Deleting moments (2026-10-21, the owner: admins, the moment and its footage; one or many). Two halves:
//
// 1. The app records the moment's tracks in <stateDir>/deleted.json. Every read of the event logs goes through
//    `withoutDeleted`, so the moment is gone at once from Moments, history (its sync drops what the files no longer
//    have), search results, Ask, faces and the Now page's counts. The event lines themselves stay in the detector's
//    append-only logs (times, labels, boxes; no pictures) and age out with them.
// 2. The footage and pictures: the app's unit can't write the recordings or the detector's folders (ProtectSystem),
//    so it drops an erase request in <stateDir>/erase/. On a systemd install a path unit runs erase-cli.js as the
//    porchlight user with write access to those folders; in Docker every service shares the volumes and the app
//    erases itself. Either way `eraseFiles` checks every path again: only recording segments of a known camera inside
//    the asked window, and snapshot files by their exact name pattern, under the configured folders.

const KEEP_S = 400 * 86400; // as long as history keeps anything

export interface DeletedEntry {
  camera: string;
  start: number;
  end: number;
  at: number;
  by: string;
}

export class DeletedStore {
  private events = new Map<string, DeletedEntry>();

  constructor(private file: string) {
    this.load();
  }

  private load() {
    // A damaged file stops the start instead of reading as empty: empty would list again moments someone deleted
    const raw = loadJson<{ events?: Record<string, DeletedEntry> }>(this.file, { corrupt: "throw" });
    this.events = new Map(Object.entries(raw?.events ?? {}));
  }

  has(eventId: string): boolean {
    return this.events.has(eventId);
  }

  get size(): number {
    return this.events.size;
  }

  add(eventIds: string[], e: DeletedEntry) {
    for (const id of eventIds) this.events.set(id, e);
    for (const [k, v] of this.events) if (v.at < e.at - KEEP_S) this.events.delete(k);
    saveJson(this.file, { events: Object.fromEntries(this.events) });
  }
}

/** The event logs without deleted tracks. */
export function withoutDeleted(log: TrackLog, deleted: Pick<DeletedStore, "has">): TrackLog {
  return { tracks: (after, before) => log.tracks(after, before).filter((t) => !deleted.has(t.id)) };
}

/** Whose snapshots folder: the detector's, the smoke / CO service's, or the glass / bark service's. */
export type SnapRoot = "detect" | "sound" | "heard";

export interface EraseRequest {
  camera: string;
  from: number; // wall-clock window of footage to erase
  to: number;
  snapshots: { root: SnapRoot; rel: string }[]; // "2026-10-21/e5efc84b49f9.jpg" (its -crop/-thumb go too)
}

// Up to 120: a sound event's name is <camera (≤ 32)>-<label>-<second>-<seq>, and a 16+ character camera id made a
// glass or bark name longer than the old 40, so its picture escaped the erase for 400 days (PR 64 final review).
// The class still blocks any path separator or dot segment.
const SNAP_REL = /^\d{4}-\d{2}-\d{2}\/[A-Za-z0-9_-]{6,120}\.jpg$/;

/** What a moment's tracks leave on disk, as an erase request. */
export function eraseRequest(camera: string, from: number, to: number, tracks: Pick<Track, "snapshot" | "snapDir">[], soundDir: string, heardDir?: string): EraseRequest {
  const from_ = (dir: string | undefined, snapDir: string | undefined) => !!dir && !!snapDir && path.resolve(snapDir) === path.resolve(dir, "snapshots");
  const snapshots = tracks
    .filter((t) => t.snapshot && SNAP_REL.test(t.snapshot))
    .map((t) => ({ root: (from_(soundDir, t.snapDir) ? "sound" : from_(heardDir, t.snapDir) ? "heard" : "detect") as SnapRoot, rel: t.snapshot! }));
  return { camera, from, to, snapshots };
}

/** Queue a request for the eraser (one file each; the eraser removes it once done). */
// The eraser's unit starts whenever erase/ isn't empty and runs until it is (systemd DirectoryNotEmpty), so only
// finished requests ever go in there (written in erase-tmp/ first) and refused ones move out to erase-refused/.
export function queueErase(stateDir: string, r: EraseRequest): string {
  const dir = path.join(stateDir, "erase");
  const tmp = path.join(stateDir, "erase-tmp");
  mkdirSync(dir, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  const name = `${Date.now()}-${randomBytes(4).toString("hex")}.json`;
  writeFileSync(path.join(tmp, name), JSON.stringify(r));
  renameSync(path.join(tmp, name), path.join(dir, name));
  return name;
}

export interface EraseRoots {
  recordingsDir: string;
  detectDir: string;
  soundDir: string;
  heardDir?: string; // glass / barks (absent: a request naming it is refused)
  cameras: Set<string>;
}

const MAX_WINDOW_S = 6 * 3600; // a moment is never longer (the app treats anything open > 2 h as ended)

/** Erase one request's files. Returns what went. Throws on a request that asks for anything outside the rules. */
export function eraseFiles(r: EraseRequest, roots: EraseRoots): { segments: number; snapshots: number } {
  if (!roots.cameras.has(r.camera) || !/^[A-Za-z0-9._-]{1,80}$/.test(r.camera)) throw new Error(`unknown camera ${r.camera}`);
  if (!(r.to > r.from) || r.to - r.from > MAX_WINDOW_S) throw new Error("bad window");
  // every part is checked before anything is deleted
  for (const s of r.snapshots ?? [])
    if (!SNAP_REL.test(s.rel) || !(s.root === "detect" || s.root === "sound" || (s.root === "heard" && roots.heardDir))) throw new Error(`bad snapshot name ${s.rel}`);
  const camDir = path.join(roots.recordingsDir, r.camera);
  let segments = 0;
  // Segments overlapping the window: a 10 s segment that holds any of it goes whole.
  for (const s of listSegments(camDir, r.from, r.to)) {
    if (s.start + s.duration <= r.from || s.start >= r.to) continue;
    try {
      unlinkSync(path.join(camDir, s.rel));
      segments++;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  let snapshots = 0;
  for (const s of r.snapshots ?? []) {
    const dir = path.join(s.root === "sound" ? roots.soundDir : s.root === "heard" ? roots.heardDir! : roots.detectDir, "snapshots");
    for (const suffix of ["", "-crop", "-thumb"]) {
      const f = path.join(dir, s.rel.replace(/\.jpg$/, `${suffix}.jpg`));
      if (existsSync(f)) {
        rmSync(f);
        snapshots++;
      }
    }
  }
  return { segments, snapshots };
}

/** Run every queued request (oldest first). A bad request moves to erase-refused/, never retried; anything else in
 * erase/ (not a request) moves there too, so the folder always ends up empty. */
export function eraseQueued(stateDir: string, roots: EraseRoots, log = (m: string) => console.log(m)): number {
  const dir = path.join(stateDir, "erase");
  if (!existsSync(dir)) return 0;
  const refused = path.join(stateDir, "erase-refused");
  const setAside = (f: string) => {
    mkdirSync(refused, { recursive: true });
    renameSync(path.join(dir, f), path.join(refused, f));
  };
  let n = 0;
  for (const f of readdirSync(dir).filter((x) => !x.endsWith(".json"))) {
    log(`erase ${f}: not a request, set aside`);
    setAside(f);
  }
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".json")).sort()) {
    const p = path.join(dir, f);
    try {
      const r = JSON.parse(readFileSync(p, "utf8")) as EraseRequest;
      const done = eraseFiles(r, roots);
      log(`erase ${r.camera} ${new Date(r.from * 1000).toISOString()} +${Math.round(r.to - r.from)} s: ${done.segments} segments, ${done.snapshots} pictures`);
      rmSync(p);
      n++;
    } catch (e) {
      log(`erase ${f} refused: ${e instanceof Error ? e.message : e}`);
      setAside(f);
    }
  }
  return n;
}

/** For /metrics: how long the oldest request has waited (the eraser stopped?) and how many were refused. */
export function eraseBacklog(stateDir: string, now = Date.now()): { oldest: number; refused: number } {
  const ls = (d: string) => {
    try {
      return readdirSync(path.join(stateDir, d));
    } catch {
      return [];
    }
  };
  const starts = ls("erase").map((f) => Number(/^(\d+)-/.exec(f)?.[1])).filter((t) => t > 0);
  const out = { oldest: starts.length ? Math.max(0, (now - Math.min(...starts)) / 1000) : 0, refused: ls("erase-refused").length };
  metrics.eraseOldest.set({}, Math.round(out.oldest));
  metrics.eraseRefused.set({}, out.refused);
  return out;
}
