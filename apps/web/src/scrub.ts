// Pure helpers for the Camera page's scrub strip (components/Scrubber.tsx).

export interface Span {
  start: number;
  end: number;
}

/** Visible widths the zoom buttons step through, in seconds. */
export const ZOOMS: [number, string][] = [
  [15 * 60, "15 min"],
  [3600, "1 h"],
  [4 * 3600, "4 h"],
  [24 * 3600, "24 h"],
];

const STEPS = [60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200];

/** Smallest label step that keeps tick labels at least `minPx` apart. */
export function tickStep(secondsVisible: number, widthPx: number, minPx = 64): number {
  const perPx = secondsVisible / Math.max(widthPx, 1);
  return STEPS.find((s) => s / perPx >= minPx) ?? STEPS.at(-1)!;
}

/** Tick times in [from, to], on round local times (14:00, 14:15…), so they line up with the clock on the wall. */
export function ticks(from: number, to: number, step: number): number[] {
  const d = new Date(from * 1000);
  const out: number[] = [];
  if (step >= 3600 && step % 3600 === 0) {
    // hour steps by the clock, day by day: absolute steps from midnight were an hour off the grid after a DST change (WEB-31)
    const seen = new Set<number>();
    for (let day = new Date(d.getFullYear(), d.getMonth(), d.getDate()); day.getTime() / 1000 <= to; day = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1))
      for (let h = 0; h < 24; h += step / 3600) {
        const t = new Date(day.getFullYear(), day.getMonth(), day.getDate(), h).getTime() / 1000;
        if (t >= from && t <= to && !seen.has(t)) seen.add(t), out.push(t); // an hour that doesn't exist (spring) maps onto the next
      }
    return out;
  }
  const midnight = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() / 1000;
  for (let t = midnight + Math.ceil((from - midnight) / step) * step; t <= to; t += step) out.push(t);
  return out;
}

/**
 * Where to actually play for a time picked on the strip: the time itself when it's recorded, else the start of the
 * next recording after it (events-only cameras have gaps), else just before the end of the last one. null = nothing.
 */
export function snapToRecorded(t: number, spans: Span[]): number | null {
  if (!spans.length) return null;
  const sorted = [...spans].sort((a, b) => a.start - b.start);
  for (const s of sorted) {
    if (t < s.start) return s.start;
    if (t < s.end) return t;
  }
  const last = sorted.at(-1)!;
  return Math.max(last.start, last.end - 10);
}

/** 12-hour chunk the strip loads around `center`: [chunk − 12 h, chunk + 24 h] always covers center ± 12 h. */
export const CHUNK = 12 * 3600;
export function loadRange(center: number): { after: number; before: number } {
  const c = Math.floor(center / CHUNK) * CHUNK;
  return { after: c - CHUNK, before: c + 2 * CHUNK };
}

/** A stretch of unbroken footage in a playback playlist (from /vod): `at` s into the playlist = wall-clock `t`. */
export interface Run {
  at: number;
  t: number;
  dur: number;
}

/** Wall-clock time shown at `media` seconds into the playlist (events-only playlists skip the quiet gaps). */
export function wallTime(runs: Run[], media: number): number {
  let r = runs[0];
  for (const x of runs) if (x.at <= media) r = x;
  return r ? r.t + (media - r.at) : media;
}

/** Playlist seconds for wall-clock `t`: inside a gap, the next stretch's start; null if the playlist doesn't reach it. */
export function mediaTime(runs: Run[], t: number): number | null {
  if (!runs.length || t < runs[0].t) return null;
  for (const r of runs) {
    if (t < r.t) return r.at;
    if (t < r.t + r.dur - 2) return r.at + (t - r.t);
  }
  return null;
}

/** Recorded stretches of several cameras as one list (the Together view's shared strip): overlaps joined. */
export function mergeSpans(spans: Span[]): Span[] {
  const out: Span[] = [];
  for (const s of [...spans].sort((a, b) => a.start - b.start)) {
    const last = out.at(-1);
    if (last && s.start <= last.end) last.end = Math.max(last.end, s.end);
    else out.push({ ...s });
  }
  return out;
}

/** Frames per second from the media times of frames shown back to back (requestVideoFrameCallback): the median gap.
 * null until there are enough; clamped to 1-60. */
export function estimateFps(mediaTimes: number[]): number | null {
  const gaps = mediaTimes
    .slice(1)
    .map((t, i) => t - mediaTimes[i])
    .filter((g) => g > 0.005 && g < 1.5)
    .sort((a, b) => a - b);
  if (gaps.length < 5) return null;
  return Math.min(60, Math.max(1, Math.round(1 / gaps[Math.floor(gaps.length / 2)])));
}

/** How far a follower's picture is from the leader's, in seconds, and what to do about it: jump when it's off by
 * more than `jump`, nudge the speed for smaller drift, leave it alone when close. */
export function syncAction(leader: number, follower: number, jump = 0.4): { kind: "jump" } | { kind: "rate"; rate: number } | { kind: "ok" } {
  const d = leader - follower; // + = the follower is behind
  if (Math.abs(d) > jump) return { kind: "jump" };
  if (Math.abs(d) > 0.08) return { kind: "rate", rate: d > 0 ? 1.08 : 0.92 };
  return { kind: "ok" };
}

/** What the Together view does to one follower on a sync tick. The leader is "busy" while it seeks or waits for data:
 * the followers wait with it (paused at its second) instead of playing on and being yanked back every tick. A follower
 * that is itself still seeking is left alone (a new seek would restart it), and a playing follower is jumped at most
 * every `cooldownMs`: on a slow link a jump takes longer than a tick, and jumping again only starts the load over. */
export function followerMove(o: {
  leader: number; // wall-clock second the leader shows
  follower: number; // wall-clock second the follower shows
  leaderPaused: boolean;
  leaderBusy: boolean;
  followerBusy: boolean; // the follower is seeking
  sinceJumpMs: number;
  cooldownMs?: number;
}): { play: boolean; seek: boolean; rate: number } {
  const off = Math.abs(o.leader - o.follower);
  if (o.leaderPaused) return { play: false, seek: !o.followerBusy && off > 0.05, rate: 1 };
  if (o.leaderBusy) return { play: false, seek: !o.followerBusy && off > 0.4, rate: 1 };
  const a = syncAction(o.leader, o.follower);
  const seek = a.kind === "jump" && !o.followerBusy && o.sinceJumpMs >= (o.cooldownMs ?? 2000);
  return { play: true, seek, rate: a.kind === "rate" ? a.rate : 1 };
}

/** After a seek from the strip, the player still reports the old time until the new spot has loaded, which made the
 * strip spring back and then forward again. The strip holds the picked time until the player reports a time within
 * `near` seconds of it, or `holdMs` has passed (a seek that never lands). null = follow the player. */
export function heldCenter(pending: { t: number; sinceMs: number } | null, at: number | null, nowMs: number, near = 3, holdMs = 8000): number | null {
  if (!pending) return null;
  if (nowMs - pending.sinceMs > holdMs) return null;
  if (at !== null && Math.abs(at - pending.t) <= near) return null;
  return pending.t;
}
