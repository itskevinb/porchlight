import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { CameraConfig, Config } from "./config.js";
import { approachOf, approachOfAll, hasLeft, houseSize, type Approach } from "./approach.js";
import { clipPath } from "./clips.js";
import { EventLog, type TrackLog } from "./eventlog.js";
import { group, isAlert, keyTrack, type AlertRule, type Track, type TrackGroup } from "./grouping.js";
import { ALWAYS_ALERT, titleFor, type Moment } from "./moments.js";
import type { ReviewedStore } from "./reviewed.js";
import type { ZoneStore } from "./zones.js";

// Where moments come from: the detector's tracks (services/detect), grouped per camera.

export type Media = { file: string } | { response: Response } | null;

export interface VerifyInput {
  key: string; // which detection was checked (a verdict is redone when an alert-worthy one takes over)
  label: string;
  score: number | null;
  frame: Buffer; // whole frame, box drawn
  closeup: Buffer;
  /** A person on a camera with the approach check: the measurement, and how tall they are in `frame`. */
  approach?: Approach & { pictured: number };
}

export interface MomentSource {
  list(q: { after?: number; before?: number; limit: number; cameras: CameraConfig[] }): Promise<Moment[]>;
  get(id: string): Promise<Moment | null>;
  markReviewed(ids: string[]): Promise<void>;
  media(m: Moment, kind: "snapshot" | "thumb" | "clip"): Promise<Media>;
  verifyInput(m: Moment): Promise<VerifyInput | null>;
  /** The moment each detector track belongs to (visual search hits are tracks). Porchlight's detector only. */
  momentsForTracks?(tracks: { id: string; start: number }[]): Promise<Map<string, Moment>>;
  /** The detector tracks of a moment (box, label, snapshot): feedback.ts compares look-alikes. */
  tracksOf?(m: Moment): Promise<Track[]>;
}

const DAY = 86400;

export function detectorSource(o: {
  config: Config;
  zones: ZoneStore;
  reviewed: ReviewedStore;
  log?: TrackLog;
  now?: () => number;
  /** Did Claude say this track isn't real (its own verdict)? Such a track never gives a moment its approach label. */
  hushedTrack?: (track: string) => boolean;
}): MomentSource {
  const { config, zones, reviewed } = o;
  const log = o.log ?? new EventLog(config.detectDir);
  const now = o.now ?? (() => Date.now() / 1000);
  const gap = config.momentGapSeconds;
  const byId = new Map(config.cameras.map((c) => [c.id, c]));
  const snapDir = path.join(config.detectDir, "snapshots");

  const rule = (cam: CameraConfig): AlertRule => ({
    labels: cam.alerts.labels,
    zones: zones.alertZones(cam.id),
    dwell: zones.dwell(cam.id),
    lines: zones.alertLines(cam.id),
  });

  // A sound the camera lists in its alert labels, or pushes (dog_bark), is an alert whatever its zones: a sound has no
  // place in the picture, so the camera's alert zones can't apply to it.
  const heardAlert = (t: Track, cam: CameraConfig) =>
    t.kind === "sound" && (cam.alerts.labels.includes(t.label) || !!cam.notify?.labels.includes(t.label));

  function toMoment(g: TrackGroup): Moment | null {
    const cam = byId.get(g.camera);
    if (!cam) return null;
    const r = rule(cam);
    const key = keyTrack(g, r);
    // labels: the key's first, then the rest in order of appearance
    const labels = [...new Set([key.label, ...g.tracks.map((t) => t.label)])];
    const zs = [...new Set(g.tracks.flatMap((t) => t.zones))];
    const names = zones.names();
    // lines still drawn on the camera that one of its tracks crossed (a deleted line's old crossings aren't shown)
    const drawn = zones.lines(cam.id);
    const crossed = [...new Set(g.tracks.flatMap((t) => t.crossed ?? []))].filter((id) => drawn.has(id)).sort();
    // per label, its newest alert track: a person who came after a pause or after the car is news from then
    const alertBy: NonNullable<Moment["alertBy"]> = {};
    const alertTracks: NonNullable<Moment["alertTracks"]> = {};
    const pick: Record<string, { start: number; score: number }> = {};
    for (const t of g.tracks) {
      if (!(isAlert(t, r) || ALWAYS_ALERT.has(t.label) || heardAlert(t, cam))) continue;
      (alertTracks[t.label] ??= []).push({ track: t.id, since: t.start, end: t.end });
      const p = pick[t.label];
      if (p && (t.start < p.start || (t.start === p.start && t.score <= p.score))) continue;
      pick[t.label] = { start: t.start, score: t.score };
      alertBy[t.label] = { track: t.id, since: t.start, zones: t.zones };
    }
    // how long nothing of that label had been in view when its newest alert track started (localalerts.ts: a
    // newcomer, or the same person tracked again)
    for (const [label, a] of Object.entries(alertBy)) {
      const ends = g.tracks.filter((t) => t.label === label && t.id !== a.track && t.start <= a.since).map((t) => t.end ?? a.since);
      a.after = Math.max(0, a.since - (ends.length ? Math.max(...ends) : g.start));
    }
    const approach = approachOfAll(g.tracks.filter((t) => !o.hushedTrack?.(t.id)), houseSize(zones.get(cam.id)));
    return {
      id: g.id,
      cameraId: cam.id,
      cameraName: cam.name,
      start: g.start,
      end: g.end,
      severity: Object.keys(alertBy).length ? "alert" : "detection",
      reviewed: reviewed.has(g.id),
      objects: labels,
      alertBy,
      alertTracks: Object.fromEntries(Object.entries(alertTracks).map(([l, ts]) => [l, ts.sort((a, b) => a.since - b.since)])),
      zones: zs,
      title: titleFor(labels, key.zones.length ? key.zones : zs, names),
      eventIds: g.tracks.map((t) => t.id),
      key: key.id,
      keyStart: key.start,
      ...(crossed.length ? { crossed } : {}),
      ...(approach ? { approach: { label: approach.label, ...(hasLeft(approach) ? { left: true as const } : {}) } } : {}),
    };
  }

  // Groups whose first track started in [after, before]. Tracks from a little earlier are read too, so a moment
  // that began just before `after` isn't split.
  function groups(after: number, before: number): TrackGroup[] {
    const tracks = log.tracks(after - 2 * gap - 3600, before).filter(counts);
    return group(tracks, gap, now()).filter((g) => g.start >= after && g.start <= before);
  }

  // A label in the camera's onlyInZones counts only when it was in a zone (a car on the porch, not on the street), or
  // crossed a line drawn there (a line is a place too: a car pulling in over the end of the driveway).
  function counts(t: Track): boolean {
    const cam = byId.get(t.camera);
    return !cam || !cam.onlyInZones.includes(t.label) || t.zones.length > 0 || (t.crossed?.length ?? 0) > 0;
  }

  function snapshotFile(m: Moment, suffix: "" | "-crop" | "-thumb"): string | null {
    const id = m.key ?? m.eventIds[0];
    if (!id) return null;
    const t = log.tracks(m.start - 1, m.end ?? now()).find((x) => x.id === id);
    if (!t?.snapshot) return null;
    const f = path.join(t.snapDir ?? snapDir, t.snapshot.replace(/\.jpg$/, `${suffix}.jpg`));
    return existsSync(f) ? f : null;
  }

  return {
    async list({ after, before, limit, cameras }) {
      const want = new Set(cameras.map((c) => c.id));
      const end = before ?? now();
      let out: Moment[] = [];
      if (after !== undefined) {
        out = groups(after, end).filter((g) => want.has(g.camera)).map(toMoment).filter((m): m is Moment => !!m);
      } else {
        // paging back from `before`: widen the window a day at a time until there are enough (max 14 days)
        for (let span = DAY; span <= 14 * DAY; span += DAY) {
          out = groups(end - span, end).filter((g) => want.has(g.camera)).map(toMoment).filter((m): m is Moment => !!m);
          if (out.length >= limit) break;
        }
      }
      return out.sort((a, b) => b.start - a.start).slice(0, limit);
    },

    async get(id) {
      // find the track, then its group
      for (let back = 0; back <= 14 * DAY; back += DAY) {
        const t = log.tracks(now() - back - DAY, now() - back + 60).find((x) => x.id === id);
        if (!t) continue;
        if (!counts(t)) return null;
        const g = group(log.tracks(t.start - 2 * 3600, t.start + 6 * 3600).filter(counts), gap, now()).find((x) => x.tracks.some((y) => y.id === id));
        // any of its tracks finds the moment: its id is its earliest track's, and that can change after a push went out
        // with the old one (a track first seen earlier but written later, two moments joined by a track between them)
        return g ? toMoment(g) : null;
      }
      return null;
    },

    async markReviewed(ids) {
      reviewed.mark(ids);
    },

    async momentsForTracks(tracks) {
      const out = new Map<string, Moment>();
      if (!tracks.length) return out;
      const want = new Set(tracks.map((t) => t.id));
      const starts = tracks.map((t) => t.start);
      // a moment starts at or before its tracks and can run on after them: read 6 h either side (as get() does)
      const all = log.tracks(Math.min(...starts) - 6 * 3600, Math.max(...starts) + 6 * 3600).filter(counts);
      for (const g of group(all, gap, now())) {
        const hit = g.tracks.filter((t) => want.has(t.id));
        if (!hit.length) continue;
        const m = toMoment(g);
        if (m) for (const t of hit) out.set(t.id, m);
      }
      return out;
    },

    async media(m, kind) {
      if (kind !== "clip") {
        const f = kind === "thumb" ? (snapshotFile(m, "-thumb") ?? snapshotFile(m, "")) : snapshotFile(m, "");
        return f ? { file: f } : null;
      }
      const cam = byId.get(m.cameraId);
      if (!cam?.record) return null;
      const f = await clipPath(path.join(config.recordingsDir, cam.id), cam.id, Math.floor(m.start - 3), Math.ceil((m.end ?? now()) + 3));
      return f ? { file: f } : null;
    },

    async tracksOf(m) {
      const ids = new Set(m.eventIds);
      return log.tracks(m.start - 1, (m.end ?? now()) + 1).filter((t) => ids.has(t.id));
    },

    async verifyInput(m) {
      const frame = snapshotFile(m, "");
      const crop = snapshotFile(m, "-crop");
      if (!frame || !crop || !m.key) return null;
      const t = log.tracks(m.start - 1, m.end ?? now()).find((x) => x.id === m.key);
      if (!t) return null;
      const approach = approachOf(t, houseSize(zones.get(t.camera)));
      return {
        key: t.id, label: t.label, score: t.score, frame: readFileSync(frame), closeup: readFileSync(crop),
        ...(approach ? { approach: { ...approach, pictured: t.box[3] - t.box[1] } } : {}),
      };
    },
  };
}
