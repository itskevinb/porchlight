import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { maskKey, maskPam, type Polygon } from "./privacy.js";
import { listSegments } from "./recordings.js";

// A moment's clip as an MP4 cut from Porchlight's own 10 s recording segments (copy, no re-encode). Built into a
// temp file so it can be served with byte ranges (iOS Safari won't play an MP4 without them). Clip cuts and frames
// go through one queue, one ffmpeg at a time, killed after 60 s (frames 20 s); files are reused for 10 minutes. Package
// pictures (frameWhenIdle) may run one more frame beside that queue, so at most two ffmpegs at once. Frames are cut
// with 2 decoder threads and 1 filter / encoder thread: left to itself ffmpeg sizes its pools from the CPU count
// (~23-31 threads on the reference install) against the unit's TasksMax=64.
//
// Privacy masks (privacy.ts): a camera with privacy zones gets its clips and frames with those areas burnt in black.
// That needs a re-encode (libx264 veryfast, 2 threads; measured on the reference install 2026-11-27: 1080p porch 0.23 CPU-s and 0.11 s
// per second of video, ~245 MB; 704x480 back yard 0.08 CPU-s, 0.03 s, ~100 MB), so only those cameras pay it: every
// other camera keeps the copy exactly. The polygon set is part of the file name, so a changed mask is a new cut. Every
// consumer comes through here (moment page, push clip links, shares, off-site copies, delivery frames).

const DIR = path.join(os.tmpdir(), "porchlight-clips");
const KEEP_MS = 10 * 60_000;
let chain: Promise<unknown> = Promise.resolve();
const building = new Map<string, Promise<string | null>>(); // one build per output file: identical requests share it
// A masked cut is a re-encode: its picture is held to 1080p (a 4K decode + encode took ~740 MB, over MemoryMax) and
// its length to 10 minutes (a 1 h moment was ~830 CPU-s that every other clip waited behind).
export const MAX_MASKED_W = 1920;
export const MAX_MASKED_H = 1080;
export const MAX_MASKED_SECONDS = 600;
let masksOf: (camera: string) => Polygon[] = () => [];

/** Where a camera's privacy polygons come from (index.ts: the zone store). Unset = no camera is masked. */
export function setClipMasks(fn: (camera: string) => Polygon[]): void {
  masksOf = fn;
}

/** Cached clips of a camera overlapping [start, end] go (a deleted moment's video must not stay servable). */
export function dropClips(camera: string, start: number, end: number): number {
  let n = 0;
  let names: string[] = [];
  try {
    names = readdirSync(DIR);
  } catch {
    return 0;
  }
  for (const f of names) {
    const m = /^(.+?)-(\d+)-(\d+)(?:-m[0-9a-f]+)?\.mp4$/.exec(f);
    if (!m || m[1] !== camera || Number(m[3]) < start || Number(m[2]) > end) continue;
    rmSync(path.join(DIR, f), { force: true });
    n++;
  }
  return n;
}

/** The clip's file, null when nothing is recorded in [start, end]. Rejects when ffmpeg fails or is killed, so a caller
 * that must not lose the stretch (off-site copies, FEAT-4) can tell that apart from "nothing recorded" and retry. */
export function cutClip(recDir: string, camera: string, start: number, end: number): Promise<string | null> {
  const segs = listSegments(recDir, start - 10, end);
  const use = segs.filter((s) => s.start + s.duration > start && s.start < end);
  if (!use.length) return Promise.resolve(null);
  mkdirSync(DIR, { recursive: true });
  const polys = masksOf(camera);
  const tag = polys.length ? `-m${maskKey(polys)}` : ""; // the mask is part of the name: a new mask is a new cut
  const out = path.join(DIR, `${camera}-${Math.floor(start)}-${Math.floor(end)}${tag}.mp4`);
  if (existsSync(out)) {
    try {
      const now = new Date();
      utimesSync(out, now, now); // the sweep keeps a clip that was just handed out
      return Promise.resolve(out);
    } catch {
      /* swept meanwhile: build it again */
    }
  }
  const running = building.get(out);
  if (running) return running;
  const cutEnd = polys.length ? Math.min(end, start + MAX_MASKED_SECONDS) : end;
  const job = serial(() => build(recDir, use.map((s) => s.rel), use[0].start, start, cutEnd, out, polys));
  building.set(out, job);
  const done = () => {
    if (building.get(out) === job) building.delete(out);
  };
  job.then(done, done);
  return job;
}

/** cutClip for playback: a failed cut is just no clip. */
export function clipPath(recDir: string, camera: string, start: number, end: number): Promise<string | null> {
  return cutClip(recDir, camera, start, end).catch(() => null);
}

/** Runs ffmpeg jobs one at a time (clips and frame grabs share it). */
/** Jobs queued or running on the serial chain (clip cuts, frames): a low-priority frame waits until it is 0. */
let pending = 0;

function serial<T>(fn: () => Promise<T>): Promise<T> {
  pending++;
  const job = chain.then(fn);
  chain = job.catch(() => undefined);
  void chain.then(() => pending--);
  return job;
}

/** A low-priority frame (package pictures) is running: at most one at a time. */
let idleRunning = false;

/**
 * frameAt for work that must never delay anything else (package pictures, deliveries.ts): "busy" while any clip cut
 * or frame is queued or running, or another of these runs. It runs beside the queue, not in it, with a shorter
 * timeout (8 s), so a clip or a delivery check that comes in meanwhile starts at once (two ffmpegs for a moment)
 * rather than waiting behind it.
 */
export async function frameWhenIdle(recDir: string, t: number, camera = path.basename(recDir)): Promise<Buffer | null | "busy"> {
  if (pending > 0 || idleRunning) return "busy";
  const seg = listSegments(recDir, t - 15, t + 1).find((s) => s.start <= t && t < s.start + s.duration);
  if (!seg) return null;
  idleRunning = true;
  try {
    return await cutFrame(path.join(recDir, seg.rel), t - seg.start, masksOf(camera), seg.duration, 8_000);
  } finally {
    idleRunning = false;
  }
}

/** One JPEG from the recording at wall-clock time t (the segment holding it, seeked inside), the camera's privacy
 * areas black. `camera` defaults to the recording folder's name (recordings live in <recordingsDir>/<camera>). */
export async function frameAt(recDir: string, t: number, camera = path.basename(recDir)): Promise<Buffer | null> {
  const frame = await recordingFrame(recDir, t, camera);
  return frame === "missing" ? null : frame;
}

/** Delivery checks distinguish a segment not listed yet from a listed segment that failed to decode or mask. */
export function recordingFrame(recDir: string, t: number, camera: string): Promise<Buffer | null | "missing"> {
  const seg = listSegments(recDir, t - 15, t + 1).find((s) => s.start <= t && t < s.start + s.duration);
  if (!seg) return Promise.resolve("missing");
  const polys = masksOf(camera);
  const file = path.join(recDir, seg.rel);
  return serial(() => cutFrame(file, t - seg.start, polys, seg.duration, 20_000));
}

/** One JPEG `at` seconds into a segment, privacy areas black; null when it can't be cut. */
async function cutFrame(file: string, at: number, polys: ReturnType<typeof masksOf>, duration: number, timeout: number): Promise<Buffer | null> {
  let mask: string[] = [];
  if (polys.length) {
    const pam = await maskFile(file, polys).catch(() => null);
    if (!pam) return null; // no picture rather than an unmasked one
    // full-range out: the JPEG encoder refuses the limited-range picture the overlay gives on some cameras (porch)
    mask = ["-i", pam.file, "-filter_complex_threads", "1", "-filter_complex", `[0:v]scale=${pam.w}:${pam.h}[s];[s][1:v]overlay=eof_action=repeat,format=yuvj420p[v]`, "-map", "[v]"];
  }
  // Input seeking in MPEG-TS can skip to the next keyframe, leaving no picture in the final GOP.
  // Decode from the start of this short segment and seek on the output, including for masked frames.
  const deadline = performance.now() + timeout;
  function grab(offset: number): Promise<Buffer | null> {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) return Promise.resolve(null);
    const args = ["-v", "error", "-threads", "2", "-filter_threads", "1", "-i", file, ...mask,
      "-ss", String(offset), "-threads", "1", "-frames:v", "1", "-q:v", "3", "-f", "image2pipe", "-vcodec", "mjpeg", "-"];
    return new Promise((resolve) => {
      execFile("ffmpeg", args, { timeout: remaining, encoding: "buffer", maxBuffer: 8 << 20 }, (err, stdout) => {
        resolve(err || !stdout.length ? null : stdout);
      });
    });
  }
  const frame = await grab(at);
  // Duration is inferred from whole-second filenames. The last PTS can fall just short of the target.
  // Stay in this file, with the same mask and time budget. Never substitute across a recording gap.
  if (!frame && at >= 0.25 && duration - at <= 1) return grab(at - 0.25);
  return frame;
}

/** The recording's picture size (its first video stream), so the mask is drawn at exactly that size. */
function videoSize(file: string): Promise<[number, number]> {
  const args = ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", file];
  return new Promise((resolve, reject) => {
    execFile("ffprobe", args, { timeout: 15_000 }, (err, stdout) => {
      const m = /^(\d+),(\d+)/.exec(String(stdout).trim());
      if (err || !m) return reject(new Error(`ffprobe: ${err ? err.message.split("\n")[0] : "no video size"}`));
      resolve([Number(m[1]), Number(m[2])]);
    });
  });
}

/** The size a masked cut is made at: the recording's own, scaled down to fit 1920x1080 (even numbers for x264). */
export function maskedSize(w: number, h: number): [number, number] {
  const k = Math.min(1, MAX_MASKED_W / w, MAX_MASKED_H / h);
  if (k === 1) return [w, h];
  return [Math.max(2, Math.round((w * k) / 2) * 2), Math.max(2, Math.round((h * k) / 2) * 2)];
}

/** The mask image for this recording's size (black, opaque inside the privacy polygons), written once and reused.
 * `fit` scales the size down first (clips: maskedSize); the picture is then scaled to exactly that size, so a later
 * segment at another resolution can't slip out from under the mask. */
async function maskFile(segment: string, polys: Polygon[], fit = false): Promise<{ file: string; w: number; h: number }> {
  const [w0, h0] = await videoSize(segment);
  if (w0 < 16 || h0 < 16 || w0 > 8192 || h0 > 8192) throw new Error(`odd video size ${w0}x${h0}`);
  const [w, h] = fit ? maskedSize(w0, h0) : [w0, h0];
  const f = path.join(DIR, `mask-${maskKey(polys)}-${w}x${h}.pam`);
  if (!existsSync(f)) {
    mkdirSync(DIR, { recursive: true });
    writeFileSync(`${f}.tmp`, maskPam(w, h, polys));
    renameSync(`${f}.tmp`, f);
  }
  return { file: f, w, h };
}

async function build(recDir: string, rels: string[], firstStart: number, start: number, end: number, out: string, polys: Polygon[]): Promise<string> {
  sweep();
  let pam: { file: string; w: number; h: number } | null = null;
  if (polys.length) {
    try {
      pam = await maskFile(path.join(recDir, rels[0]), polys, true);
    } catch (e) {
      console.error(`clip ${path.basename(out)}: no mask, so no clip: ${(e as Error).message}`);
      throw e; // never an unmasked cut instead
    }
  }
  const list = `${out}.txt`;
  writeFileSync(list, rels.map((r) => `file '${path.join(recDir, r).replace(/'/g, "'\\''")}'`).join("\n"));
  const tmp = `${out}.part.mp4`;
  const ss = String(Math.max(0, start - firstStart));
  const t = String(Math.max(1, end - start));
  const args = pam
    ? // privacy areas burnt in: decode (input seek, still frame-exact when re-encoding), overlay the mask, encode.
      // Threads capped (porchlight.service TasksMax); sliced threads and a short lookahead keep its memory down.
      ["-v", "error", "-y", "-threads", "2", "-ss", ss, "-f", "concat", "-safe", "0", "-i", list, "-i", pam.file,
        // scaled to the mask's size first: held to 1080p, and a segment at another resolution still lines up
        "-filter_complex", `[0:v]scale=${pam.w}:${pam.h}[s];[s][1:v]overlay=eof_action=repeat:format=auto,format=yuv420p[v]`, "-filter_threads", "1",
        "-map", "[v]", "-map", "0:a?", "-t", t, "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-threads", "2",
        "-x264-params", "rc-lookahead=5:sync-lookahead=0:sliced-threads=1", "-c:a", "copy", "-movflags", "+faststart", tmp]
    : ["-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", list, "-ss", ss, "-t", t, "-c", "copy", "-movflags", "+faststart", tmp];
  // a re-encode takes longer: 60 s plus the clip's own length (a 2-minute off-site part took ~13 s on the reference install, idle),
  // at most 11 minutes since a masked cut is at most MAX_MASKED_SECONDS long
  const timeout = pam ? 60_000 + Math.ceil(end - start) * 1000 : 60_000;
  return new Promise((resolve, reject) => {
    execFile("ffmpeg", args, { timeout }, (err) => {
      rmSync(list, { force: true });
      if (err) {
        rmSync(tmp, { force: true }); // FEAT-16: a failed cut leaves no part file behind
        const why = err.killed ? `killed after ${Math.round(timeout / 1000)} s` : err.message.split("\n")[0];
        console.error(`clip ${path.basename(out)}: ${why}`);
        reject(new Error(`ffmpeg: ${why}`));
        return;
      }
      try {
        renameSync(tmp, out);
        resolve(out);
      } catch (e) {
        reject(e as Error);
      }
    });
  });
}

function sweep() {
  try {
    for (const f of readdirSync(DIR)) {
      const p = path.join(DIR, f);
      if (Date.now() - statSync(p).mtimeMs > KEEP_MS) unlinkSync(p);
    }
  } catch {
    /* nothing to sweep */
  }
}
