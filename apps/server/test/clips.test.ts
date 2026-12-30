import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { camera, testConfig } from "./fixtures.js";
import { listenLocal } from "./listen.js";
import { memorySource, moment } from "./memory-source.js";

// clips.ts with a fake ffmpeg first on PATH (TEST-8): it logs its arguments and the concat list it was given, writes
// a fixed body to the output file (or fails half-way when FAKE_FFMPEG_FAIL is set) and prints a fake JPEG for frames.
const root = mkdtempSync(path.join(os.tmpdir(), "porchlight-clips-test-"));
const bin = path.join(root, "bin");
const log = path.join(root, "ffmpeg.log");
const rec = path.join(root, "rec", "back_yard");
const H = Math.floor(1_800_000_000 / 3600) * 3600; // an hour boundary
const BODY = "0123456789abcdefghij-fake-mp4";

let clips: typeof import("../src/clips.js");
let clipDir: string;
const savedEnv = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR };

beforeAll(async () => {
  mkdirSync(bin);
  writeFileSync(
    path.join(bin, "ffmpeg"),
    `#!/bin/sh
echo "ARGS $*" >> "${log}"
prev=""; for a in "$@"; do [ "$prev" = "-i" ] && [ -f "$a" ] && case "$a" in *.txt) sed 's/^/LIST /' "$a" >> "${log}";; esac; prev="$a"; last="$a"; done
case "$*" in *image2pipe*) printf 'JPEGDATA'; exit 0;; esac
printf 'partial' > "$last"
[ -n "$FAKE_FFMPEG_FAIL" ] && { echo "bad segment" >&2; exit 1; }
printf '${BODY}' > "$last"
`,
  );
  chmodSync(path.join(bin, "ffmpeg"), 0o755);
  // ffprobe: the recording's size (privacy masks are drawn at it), or a failure when FAKE_FFPROBE_FAIL is set
  writeFileSync(
    path.join(bin, "ffprobe"),
    `#!/bin/sh
echo "PROBE $*" >> "${log}"
[ -n "$FAKE_FFPROBE_FAIL" ] && { echo "no such file" >&2; exit 1; }
echo "\${FAKE_SIZE:-64,36}"
`,
  );
  chmodSync(path.join(bin, "ffprobe"), 0o755);
  // segments every 10 s from H to H+60
  const d = new Date(H * 1000);
  const hour = path.join(rec, d.toISOString().slice(0, 10), String(d.getUTCHours()).padStart(2, "0"));
  mkdirSync(hour, { recursive: true });
  for (let s = 0; s <= 60; s += 10) writeFileSync(path.join(hour, `00-${String(s).padStart(2, "0")}.ts`), "ts");
  process.env.PATH = `${bin}:${process.env.PATH}`;
  process.env.TMPDIR = path.join(root, "tmp");
  mkdirSync(process.env.TMPDIR);
  clips = await import("../src/clips.js"); // its folder comes from os.tmpdir() at import
  clipDir = path.join(process.env.TMPDIR, "porchlight-clips");
});

afterAll(() => {
  process.env.PATH = savedEnv.PATH;
  if (savedEnv.TMPDIR === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = savedEnv.TMPDIR;
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  rmSync(log, { force: true });
  rmSync(clipDir, { recursive: true, force: true });
  delete process.env.FAKE_FFMPEG_FAIL;
  delete process.env.FAKE_FFPROBE_FAIL;
});

afterEach(() => clips.setClipMasks(() => []));

const calls = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("ARGS")) : []);

describe("clipPath", () => {
  it("cuts the overlapping segments into one MP4, seeks into the first, and leaves no list or part file", async () => {
    const out = await clips.clipPath(rec, "back_yard", H + 15, H + 35);
    expect(out).toBe(path.join(clipDir, `back_yard-${H + 15}-${H + 35}.mp4`));
    expect(readFileSync(out!, "utf8")).toBe(BODY);
    expect(readdirSync(clipDir)).toEqual([path.basename(out!)]);
    const text = readFileSync(log, "utf8");
    expect(text.match(/^LIST .*$/gm)!.map((l) => l.replace(/.*\//, "").replace("'", ""))).toEqual(["00-10.ts", "00-20.ts", "00-30.ts"]);
    expect(calls()[0]).toMatch(/-ss 5 -t 20 -c copy -movflags \+faststart /);
  });

  it("serves a clip built in the last 10 minutes again without ffmpeg", async () => {
    const a = await clips.clipPath(rec, "back_yard", H + 15, H + 35);
    const b = await clips.clipPath(rec, "back_yard", H + 15, H + 35);
    expect(b).toBe(a);
    expect(calls()).toHaveLength(1);
  });

  // FEAT-4: a failed ffmpeg run resolved null, the same as "nothing recorded", so off-site never retried it
  it("rejects (cutClip) when ffmpeg fails half-way, and cleans up", async () => {
    process.env.FAKE_FFMPEG_FAIL = "1";
    await expect(clips.cutClip(rec, "back_yard", H + 15, H + 35)).rejects.toThrow(/ffmpeg: Command failed/);
    expect(readdirSync(clipDir)).toEqual([]); // no .txt list, no half-written .part.mp4
  });

  it("gives playback (clipPath) no clip when ffmpeg fails, and cleans up", async () => {
    process.env.FAKE_FFMPEG_FAIL = "1";
    expect(await clips.clipPath(rec, "back_yard", H + 15, H + 35)).toBeNull();
    expect(readdirSync(clipDir)).toEqual([]);
  });

  it("is null only when nothing is recorded (cutClip), without running ffmpeg", async () => {
    expect(await clips.cutClip(rec, "back_yard", H + 7200, H + 7230)).toBeNull();
    expect(calls()).toEqual([]);
  });

  it("returns null without running ffmpeg when nothing was recorded", async () => {
    expect(await clips.clipPath(rec, "back_yard", H + 7200, H + 7230)).toBeNull();
    expect(calls()).toEqual([]);
  });

  it("sweeps clips older than 10 minutes when it builds the next one", async () => {
    const old = (await clips.clipPath(rec, "back_yard", H + 0, H + 20))!;
    const t = Date.now() / 1000 - 11 * 60;
    utimesSync(old, t, t);
    await clips.clipPath(rec, "back_yard", H + 30, H + 50);
    expect(existsSync(old)).toBe(false);
  });
});

// Privacy masks (privacy.ts): only cameras with privacy zones are re-encoded with the mask burnt in.
const WINDOW: [number, number][] = [[0.5, 0], [1, 0], [1, 1], [0.5, 1]];
const probes = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("PROBE")) : []);

describe("privacy masks in clips", () => {
  it("leaves a camera without privacy zones on exactly today's copy (no probe, no re-encode, same name)", async () => {
    clips.setClipMasks((cam) => (cam === "front_porch" ? [WINDOW] : [])); // another camera's mask changes nothing here
    const out = await clips.clipPath(rec, "back_yard", H + 15, H + 35);
    const name = `back_yard-${H + 15}-${H + 35}.mp4`;
    expect(path.basename(out!)).toBe(name);
    const list = path.join(clipDir, `${name}.txt`);
    const tmp = path.join(clipDir, `${name}.part.mp4`);
    expect(calls()).toEqual([`ARGS -v error -y -f concat -safe 0 -i ${list} -ss 5 -t 20 -c copy -movflags +faststart ${tmp}`]);
    expect(probes()).toEqual([]);
  });

  it("burns a camera's privacy zones into its clip: mask drawn at the recording's size, re-encoded, keyed by the mask", async () => {
    clips.setClipMasks((cam) => (cam === "back_yard" ? [WINDOW] : []));
    const out = (await clips.cutClip(rec, "back_yard", H + 15, H + 35))!;
    const key = /-m([0-9a-f]{10})\.mp4$/.exec(out)?.[1];
    expect(key).toBeTruthy();
    expect(readFileSync(out, "utf8")).toBe(BODY);
    expect(probes()).toHaveLength(1);
    const args = calls()[0];
    const pam = path.join(clipDir, `mask-${key}-64x36.pam`);
    expect(args).toContain(`-ss 5 -f concat -safe 0 -i ${out}.txt -i ${pam} -filter_complex [0:v]scale=64:36[s];[s][1:v]overlay=`);
    expect(args).toMatch(/-map \[v\] -map 0:a\? -t 20 -c:v libx264 -preset veryfast .* -c:a copy -movflags \+faststart /);
    expect(args).not.toMatch(/-c copy/);
    expect(readFileSync(pam).subarray(0, 21).toString("ascii")).toBe("P7\nWIDTH 64\nHEIGHT 36");
    // the same mask again: the cached clip; a changed mask: a new cut under a new name (never the old picture)
    expect(await clips.cutClip(rec, "back_yard", H + 15, H + 35)).toBe(out);
    expect(calls()).toHaveLength(1);
    clips.setClipMasks(() => [[[0.4, 0], [1, 0], [1, 1], [0.4, 1]]]);
    const again = (await clips.cutClip(rec, "back_yard", H + 15, H + 35))!;
    expect(again).not.toBe(out);
    expect(calls()).toHaveLength(2);
    clips.setClipMasks(() => []); // privacy zones removed: back to the plain copy
    expect(path.basename((await clips.cutClip(rec, "back_yard", H + 15, H + 35))!)).toBe(`back_yard-${H + 15}-${H + 35}.mp4`);
    expect(readFileSync(log, "utf8")).toMatch(/ARGS -v error -y -f concat .* -c copy -movflags/); // (a list without a final newline glues its ARGS line on)
  });

  it("gives no clip at all when the mask can't be made (never an unmasked one instead)", async () => {
    clips.setClipMasks(() => [WINDOW]);
    process.env.FAKE_FFPROBE_FAIL = "1";
    const err = console.error;
    console.error = () => {};
    try {
      await expect(clips.cutClip(rec, "back_yard", H + 15, H + 35)).rejects.toThrow(/ffprobe/);
      expect(await clips.clipPath(rec, "back_yard", H + 15, H + 35)).toBeNull();
      expect(await clips.frameAt(rec, H + 23)).toBeNull();
    } finally {
      console.error = err;
    }
    expect(calls()).toEqual([]);
    expect(readdirSync(clipDir).filter((f) => f.endsWith(".mp4"))).toEqual([]);
  });

  it("masks frames grabbed from the recording (delivery check), by the recording folder's camera", async () => {
    clips.setClipMasks((cam) => (cam === "back_yard" ? [WINDOW] : []));
    expect((await clips.frameAt(rec, H + 23))?.toString()).toBe("JPEGDATA");
    expect(calls()[0]).toMatch(/-i \S+00-20\.ts -i \S+mask-[0-9a-f]{10}-64x36\.pam -filter_complex_threads 1 -filter_complex \[0:v\]scale=64:36\[s\];\[s\]\[1:v\]overlay=eof_action=repeat,format=yuvj420p\[v\] -map \[v\] -ss 3 -threads 1 -frames:v 1 /);
    expect((await clips.frameAt(rec, H + 23, "front_porch"))?.toString()).toBe("JPEGDATA");
    expect(calls()[1]).not.toMatch(/overlay/);
  });

  it("holds a masked cut to 1080p: a 4K recording is scaled down before the mask (review 2026-12: ~740 MB over MemoryMax)", async () => {
    clips.setClipMasks(() => [WINDOW]);
    process.env.FAKE_SIZE = "3840,2160";
    try {
      const out = (await clips.cutClip(rec, "back_yard", H + 15, H + 35))!;
      const key = /-m([0-9a-f]{10})\.mp4$/.exec(out)?.[1];
      expect(calls()[0]).toContain(`-i ${path.join(clipDir, `mask-${key}-1920x1080.pam`)} -filter_complex [0:v]scale=1920:1080[s];[s][1:v]overlay=`);
    } finally {
      delete process.env.FAKE_SIZE;
    }
    expect(clips.maskedSize(1280, 720)).toEqual([1280, 720]);
    expect(clips.maskedSize(2560, 1920)).toEqual([1440, 1080]);
    expect(clips.maskedSize(2688, 1520)).toEqual([1910, 1080]);
  });

  it("builds a masked clip once when several ask for it at the same time (a push to the whole family)", async () => {
    clips.setClipMasks(() => [WINDOW]);
    const all = await Promise.all([1, 2, 3, 4, 5].map(() => clips.cutClip(rec, "back_yard", H + 15, H + 35)));
    expect(new Set(all).size).toBe(1);
    expect(calls()).toHaveLength(1);
  });

  it("drops masked clips of a deleted moment too", () => {
    mkdirSync(clipDir, { recursive: true });
    for (const f of ["back_yard-100-200-m0123456789.mp4", "back_yard-100-200.mp4", "front_porch-100-200-m0123456789.mp4"]) writeFileSync(path.join(clipDir, f), "x");
    expect(clips.dropClips("back_yard", 150, 250)).toBe(2);
    expect(readdirSync(clipDir)).toEqual(["front_porch-100-200-m0123456789.mp4"]);
  });
});

describe("dropClips", () => {
  it("removes only that camera's clips overlapping the range (a deleted moment's video)", async () => {
    mkdirSync(clipDir, { recursive: true });
    for (const f of ["back_yard-100-200.mp4", "back_yard-300-400.mp4", "front_porch-100-200.mp4"]) writeFileSync(path.join(clipDir, f), "x");
    expect(clips.dropClips("back_yard", 150, 250)).toBe(1);
    expect(readdirSync(clipDir).sort()).toEqual(["back_yard-300-400.mp4", "front_porch-100-200.mp4"]);
  });

  it("is fine before any clip was made", () => {
    expect(clips.dropClips("back_yard", 0, 1)).toBe(0);
  });
});

describe("frameAt", () => {
  it("grabs one JPEG from the segment holding the time, seeked inside it", async () => {
    expect((await clips.frameAt(rec, H + 23))?.toString()).toBe("JPEGDATA");
    expect(calls()[0]).toMatch(/-i \S+00-20\.ts -ss 3 /);
    // thread pools capped: ffmpeg would size them from the CPU count (~23-31 threads) against the unit's TasksMax=64
    expect(calls()[0]).toMatch(/^ARGS -v error -threads 2 -filter_threads 1 -i \S+ -ss 3 -threads 1 -frames:v 1 /);
    expect(await clips.frameAt(rec, H + 7200)).toBeNull();
  });
});

describe("frameWhenIdle (package pictures: never in front of a clip or a delivery check)", () => {
  it("is busy while a clip cut or a frame is queued or running, and cuts once nothing is", async () => {
    const clip = clips.clipPath(rec, "back_yard", H + 15, H + 35); // queued on the serial chain
    const frame = clips.frameAt(rec, H + 23);
    expect(await clips.frameWhenIdle(rec, H + 23)).toBe("busy");
    await Promise.all([clip, frame]);
    const before = calls().length;
    expect((await clips.frameWhenIdle(rec, H + 23))?.toString()).toBe("JPEGDATA");
    expect(calls().length).toBe(before + 1);
    expect(calls().at(-1)).toMatch(/-i \S+00-20\.ts -ss 3 /);
    expect(await clips.frameWhenIdle(rec, H + 7200)).toBeNull(); // nothing recorded then
  });

  it("never holds up a frame asked for after it: that one runs beside it, not behind", async () => {
    const low = clips.frameWhenIdle(rec, H + 23);
    expect(await clips.frameWhenIdle(rec, H + 23)).toBe("busy"); // one at a time
    expect((await clips.frameAt(rec, H + 33))?.toString()).toBe("JPEGDATA");
    expect((await low)?.toString()).toBe("JPEGDATA");
  });
});

describe("a built clip over HTTP", () => {
  // iOS Safari won't play an MP4 without byte ranges, so the clip route must answer a Range request with 206.
  it("answers byte ranges", async () => {
    const { createApp } = await import("../src/app.js");
    const file = (await clips.clipPath(rec, "back_yard", H + 15, H + 35))!;
    const config = testConfig({ cameras: [camera("back_yard", "Back yard", { live: { tile: "yard_cam", full: "yard_cam" } })] });
    const source = { ...memorySource([moment({ id: "c1", cameraId: "back_yard", start: H + 18, end: H + 32 })]), media: async () => ({ file }) };
    const server = await listenLocal(createApp({ config, source }).app);
    try {
      const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/moments/c1/clip.mp4`, { headers: { range: "bytes=0-9" } });
      expect(r.status).toBe(206);
      expect(r.headers.get("content-range")).toBe(`bytes 0-9/${BODY.length}`);
      expect(r.headers.get("content-type")).toBe("video/mp4");
      expect(await r.text()).toBe(BODY.slice(0, 10));
    } finally {
      server.close();
    }
  });
});
