import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { listenLocal } from "./listen.js";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Config } from "../src/config.js";
import { memorySource } from "./memory-source.js";
import { listSegments, mediaTime, runs, playlist, spans } from "../src/recordings.js";

// 2026-10-01 03:00:00 UTC (in the past, like any real playback request)
const H = Date.UTC(2026, 9, 1, 3) / 1000;
let root: string;
const cam = () => path.join(root, "back_yard");

function seg(t: number) {
  const d = new Date(t * 1000);
  const dir = path.join(cam(), d.toISOString().slice(0, 10), String(d.getUTCHours()).padStart(2, "0"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${String(d.getUTCMinutes()).padStart(2, "0")}-${String(d.getUTCSeconds()).padStart(2, "0")}.ts`), "ts");
}

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "porchlight-rec-"));
  // 03:59:30 .. 04:00:20 continuous (crosses the hour), then a 2-minute gap, then 04:02:30, 04:02:40
  for (const t of [H + 3570, H + 3580, H + 3590, H + 3600, H + 3610, H + 3620, H + 3750, H + 3760]) seg(t);
  writeFileSync(path.join(cam(), "live.m3u8"), "#EXTM3U"); // the recorder's rolling playlist: ignored
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("listSegments", () => {
  it("crosses hour folders, derives durations, and marks gaps", () => {
    const s = listSegments(cam(), H + 3575, H + 3800);
    expect(s.map((x) => x.rel)).toEqual([
      "2026-10-01/03/59-30.ts", "2026-10-01/03/59-40.ts", "2026-10-01/03/59-50.ts",
      "2026-10-01/04/00-00.ts", "2026-10-01/04/00-10.ts", "2026-10-01/04/00-20.ts",
      "2026-10-01/04/02-30.ts", "2026-10-01/04/02-40.ts",
    ]);
    expect(s.every((x) => x.duration === 10)).toBe(true);
    expect(s.map((x) => x.discontinuity)).toEqual([false, false, false, false, false, false, true, false]);
  });

  it("returns nothing for an unrecorded range", () => {
    expect(listSegments(cam(), H - 7200, H - 3600)).toEqual([]);
  });
});

describe("spans and playlist", () => {
  it("merges continuous segments", () => {
    expect(spans(listSegments(cam(), H, H + 7200))).toEqual([
      { start: H + 3570, end: H + 3630 },
      { start: H + 3750, end: H + 3770 },
    ]);
  });

  it("writes a VOD playlist with relative URIs and a discontinuity at the gap", () => {
    const p = playlist(listSegments(cam(), H + 3600, H + 3800).filter((s) => s.start >= H + 3600));
    expect(p).toContain("#EXT-X-PLAYLIST-TYPE:VOD");
    expect(p).toContain("#EXT-X-TARGETDURATION:10");
    expect(p).toContain("segments/2026-10-01/04/00-00.ts");
    expect(p.indexOf("#EXT-X-DISCONTINUITY")).toBeLessThan(p.indexOf("segments/2026-10-01/04/02-30.ts"));
    expect(p.trim().endsWith("#EXT-X-ENDLIST")).toBe(true);
  });
});

describe("playback api", () => {
  const config = (): Config => ({
    port: 0, go2rtcUrl: "http://g.invalid", webDir: "/nonexistent",
    stateDir: "/nonexistent", recordingsDir: root, claude: { model: "m", maxPerHour: 0 },
    cameras: [
      { id: "back_yard", name: "Back yard", live: { tile: "t", full: "f" }, indoor: false, describe: false, record: { stream: "yard_cam_sub", days: 5 } },
      { id: "kitchen", name: "Kitchen", live: { tile: "t", full: "f" }, indoor: true, describe: false },
    ],
  });

  async function serve(fn: (base: string) => Promise<void>) {
    const { app } = createApp({ config: config(), source: memorySource([]) });
    const server = await listenLocal(app);
    try {
      await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    } finally {
      server.close();
    }
  }

  it("lists spans, picks a start segment + offset, serves the playlist and a segment", () =>
    serve(async (base) => {
      const sp = await (await fetch(`${base}/api/cameras/back_yard/recordings?after=${H}&before=${H + 7200}`)).json();
      expect(sp.spans).toHaveLength(2);

      const vod = await (await fetch(`${base}/api/cameras/back_yard/vod?t=${H + 3605}`)).json();
      expect(vod).toMatchObject({ start: H + 3600, offset: 5 });

      const pl = await fetch(base + vod.url);
      expect(pl.status).toBe(200);
      expect(pl.headers.get("content-type")).toContain("mpegurl");
      const body = await pl.text();
      expect(body.split("\n")[0]).toBe("#EXTM3U");
      expect(body).not.toContain("59-50.ts"); // starts at the segment containing t

      const segUrl = new URL("segments/2026-10-01/04/00-00.ts", new URL(vod.url, base)).toString();
      const s = await fetch(segUrl);
      expect(s.status).toBe(200);
      expect(s.headers.get("content-type")).toBe("video/mp2t");
    }));

  it("starts `lead` seconds early and maps playlist time to wall-clock time across gaps", () =>
    serve(async (base) => {
      const vod = (q: string) => fetch(`${base}/api/cameras/back_yard/vod?${q}`).then((r) => r.json());
      // footage: 3570..3630 unbroken, gap, 3750..3770
      expect(await vod(`t=${H + 3605}&lead=20`)).toMatchObject({
        start: H + 3580,
        offset: 25,
        continuous: false,
        runs: [
          { at: 0, t: H + 3580, dur: 50 },
          { at: 50, t: H + 3750, dur: 20 },
        ],
      });
      expect(await vod(`t=${H + 3605}&lead=600`)).toMatchObject({ start: H + 3570, offset: 35 });
      // past the gap: 60 s of the first stretch, then 5 s into the second
      expect(await vod(`t=${H + 3755}&lead=600`)).toMatchObject({ start: H + 3570, offset: 65 });
      expect(await vod(`t=${H + 3755}`)).toMatchObject({ start: H + 3750, offset: 5, continuous: true });
    }));

  it("refuses unrecorded cameras, bad paths and huge ranges", () =>
    serve(async (base) => {
      expect((await fetch(`${base}/api/cameras/kitchen/vod?t=${H}`)).status).toBe(404);
      expect((await fetch(`${base}/api/cameras/back_yard/vod?t=${H - 86400}`)).status).toBe(404);
      expect((await fetch(`${base}/api/cameras/back_yard/segments/..%2F..%2Fetc%2Fpasswd`)).status).toBe(404);
      expect((await fetch(`${base}/api/cameras/back_yard/segments/2026-10-01/04/../../x.ts`)).status).toBe(404);
      expect((await fetch(`${base}/api/cameras/back_yard/vod.m3u8?start=${H}&end=${H + 86400}`)).status).toBe(400);
      expect((await fetch(`${base}/api/cameras/back_yard/recordings?after=${H}&before=${H + 30 * 86400}`)).status).toBe(400);
    }));
});

describe("runs / mediaTime", () => {
  const seg = (start: number, duration: number, discontinuity = false) => ({ start, duration, rel: "", discontinuity });
  const rs = runs([seg(100, 10), seg(110, 10), seg(500, 10, true), seg(510, 5)]);
  it("splits at discontinuities, counting playlist time continuously", () => {
    expect(rs).toEqual([
      { at: 0, t: 100, dur: 20 },
      { at: 20, t: 500, dur: 15 },
    ]);
  });
  it("converts wall-clock to playlist time; a gap goes to the next stretch; outside is null", () => {
    expect(mediaTime(rs, 105)).toBe(5);
    expect(mediaTime(rs, 505)).toBe(25);
    expect(mediaTime(rs, 300)).toBe(20);
    expect(mediaTime(rs, 50)).toBe(0);
    expect(mediaTime(rs, 600)).toBeNull();
  });
});
