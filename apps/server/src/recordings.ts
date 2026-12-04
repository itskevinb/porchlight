import { readdirSync } from "node:fs";
import path from "node:path";

// Playback of Porchlight's own recordings (deploy/recorder). The folder layout is the index:
//   <recordingsDir>/<camera>/YYYY-MM-DD/HH/MM-SS.ts   (UTC, ~10 s MPEG-TS segments)
// so listing a time range is a few readdirs, no database.

export interface Segment {
  start: number; // epoch seconds (from the path)
  duration: number; // seconds, from the gap to the next segment (capped); last one assumed SEGMENT
  rel: string; // "YYYY-MM-DD/HH/MM-SS.ts"
  discontinuity: boolean; // a gap or recorder restart before this segment
}

export const SEGMENT = 10;
const MAX_GAP = 2.5; // a segment ending this long before the next one starts = discontinuity
const NAME = /^(\d{2})-(\d{2})\.ts$/;
export const REL = /^\d{4}-\d{2}-\d{2}\/\d{2}\/\d{2}-\d{2}\.ts$/;

function hourStarts(from: number, to: number): number[] {
  const out: number[] = [];
  for (let h = Math.floor(from / 3600) * 3600; h <= to; h += 3600) out.push(h);
  return out;
}

function hourDir(t: number): string {
  const d = new Date(t * 1000);
  return `${d.toISOString().slice(0, 10)}/${String(d.getUTCHours()).padStart(2, "0")}`;
}

/** Segments overlapping [from, to], oldest first. */
export function listSegments(cameraDir: string, from: number, to: number): Segment[] {
  const raw: { start: number; rel: string }[] = [];
  for (const h of hourStarts(from - SEGMENT * 2, to)) {
    const rel = hourDir(h);
    let names: string[];
    try {
      names = readdirSync(path.join(cameraDir, rel));
    } catch {
      continue;
    }
    for (const n of names) {
      const m = NAME.exec(n);
      if (m) raw.push({ start: h + Number(m[1]) * 60 + Number(m[2]), rel: `${rel}/${n}` });
    }
  }
  raw.sort((a, b) => a.start - b.start);
  const segs: Segment[] = raw.map((r, i) => {
    const next = raw[i + 1];
    const gap = next ? next.start - r.start : SEGMENT;
    return { start: r.start, rel: r.rel, duration: gap > SEGMENT + MAX_GAP ? SEGMENT : gap, discontinuity: false };
  });
  for (let i = 1; i < segs.length; i++) {
    const prev = segs[i - 1];
    if (segs[i].start - (prev.start + prev.duration) > MAX_GAP) segs[i].discontinuity = true;
  }
  // The newest segment may still be being written; its duration is a guess, which is fine for playback.
  return segs.filter((s) => s.start + s.duration > from && s.start <= to);
}

/** Merge segments into continuous recorded spans (for the timeline). */
export function spans(segs: Segment[]): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  for (const s of segs) {
    const last = out.at(-1);
    if (last && !s.discontinuity && s.start - last.end <= MAX_GAP) last.end = s.start + s.duration;
    else out.push({ start: s.start, end: s.start + s.duration });
  }
  return out;
}

/** A stretch of unbroken footage inside a playlist: from `at` seconds into the playlist, wall-clock `t`, `dur` long. */
export interface Run {
  at: number;
  t: number;
  dur: number;
}

/**
 * Where each unbroken stretch of a playlist sits, in playlist time and wall-clock time. A playlist of events-only
 * footage skips the quiet gaps, so playlist seconds and wall-clock seconds part ways at every discontinuity.
 */
export function runs(segs: Segment[]): Run[] {
  const out: Run[] = [];
  let at = 0;
  for (const s of segs) {
    const last = out.at(-1);
    if (!last || s.discontinuity) out.push({ at, t: s.start, dur: s.duration });
    else last.dur += s.duration;
    at += s.duration;
  }
  return out;
}

/** Playlist seconds for wall-clock `t`; inside a gap, the start of the next stretch. null = outside the playlist. */
export function mediaTime(rs: Run[], t: number): number | null {
  for (const r of rs) {
    if (t < r.t) return r.at;
    if (t < r.t + r.dur) return r.at + (t - r.t);
  }
  return null;
}

/** HLS VOD playlist; segment URIs are relative ("segments/<rel>"), resolved against the playlist's URL. */
export function playlist(segs: Segment[]): string {
  const target = Math.ceil(Math.max(SEGMENT, ...segs.map((s) => s.duration)));
  const lines = ["#EXTM3U", "#EXT-X-VERSION:3", `#EXT-X-TARGETDURATION:${target}`, "#EXT-X-MEDIA-SEQUENCE:0", "#EXT-X-PLAYLIST-TYPE:VOD"];
  for (const s of segs) {
    if (s.discontinuity) lines.push("#EXT-X-DISCONTINUITY");
    lines.push(`#EXT-X-PROGRAM-DATE-TIME:${new Date(s.start * 1000).toISOString()}`);
    lines.push(`#EXTINF:${s.duration.toFixed(3)},`, `segments/${s.rel}`);
  }
  lines.push("#EXT-X-ENDLIST");
  return lines.join("\n") + "\n";
}
