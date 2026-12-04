import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AimCamera } from "../src/aim.js";
import { createApp } from "../src/app.js";
import { AuthStore } from "../src/auth.js";
import type { CameraConfig } from "../src/config.js";
import { cameraStream, createHealth, judge, StreamWatch, STREAM_DOWN_S, type Go2rtcStreams, type Inputs, type StreamCheck } from "../src/health.js";
import { render } from "../src/metrics.js";
import type { NotifyPayload } from "../src/notifier.js";
import { camera, testAuth, testConfig } from "./fixtures.js";
import { listenLocal } from "./listen.js";
import { memorySource } from "./memory-source.js";

// Camera health (docs/features-2026-12.md): one row per camera, worst check first, per-person cameras, pushes off by
// default and once per state.

const NOW = 1_800_000_000;
const porch = camera("front_porch", "Front porch", { record: { stream: "porch_cam", days: 5, eventsOnly: false }, detect: { stream: "porch_cam" } });
const kitchen = camera("kitchen", "Kitchen", { indoor: true, record: { stream: "kitchen_panel", days: 5, eventsOnly: true }, detect: { stream: "kitchen_panel" } });
// the reference install's back yard: records and detects from the sub stream; the tile is Apple Home's 3rd stream, full screen the 4K
const yard = camera("back_yard", "Back yard", {
  record: { stream: "yard_cam_sub", days: 5, eventsOnly: false }, detect: { stream: "yard_cam_sub" }, live: { tile: "yard_cam_720", full: "yard_cam" },
});
const aimOk = (over: Partial<AimCamera> = {}): AimCamera => ({ status: "ok", since: NOW - 7200, checked: NOW - 60, shift: null, still: [], refs: 2, sharp: { status: "ok", since: NOW - 7200, ratio: 0.98 }, ...over });
const fine: Inputs = { now: NOW, stream: { check: "ok", grewAt: NOW - 10 }, newestSegment: NOW - 8, aim: aimOk(), paused: false };
const row = (c: CameraConfig, over: Partial<Inputs> = {}) => judge(c, { ...fine, ...over });

describe("camera health: one row per camera", () => {
  it("is ok when the stream flows, footage is fresh and the picture is in place and sharp", () => {
    expect(row(porch)).toEqual({
      id: "front_porch", name: "Front porch", state: "ok", since: null, newestSegmentAge: 8,
      detail: "Video arriving, recording, in place, sharp",
      checks: { stream: "ok", recording: "ok", aim: "ok", sharp: "ok" },
    });
  });

  it("is offline when go2rtc's bytes stop, or nothing has been recorded for 2 minutes", () => {
    const down = row(porch, { stream: { check: "down", grewAt: NOW - 400 }, newestSegment: NOW - 300 });
    expect(down).toMatchObject({ state: "offline", since: NOW - 400, checks: { stream: "down", recording: "stale" }, newestSegmentAge: 300 });
    expect(down.detail).toBe("No video from the camera for 7 min: it may be unplugged, off the network or stuck");
    // readers had dropped off (the recorder backs off): the stream says nothing, the footage still does
    const stale = row(porch, { stream: { check: "unknown", grewAt: null }, newestSegment: NOW - 200 });
    expect(stale).toMatchObject({ state: "offline", since: NOW - 200, checks: { recording: "stale" } });
    expect(row(porch, { newestSegment: null, stream: { check: "unknown", grewAt: null } })).toMatchObject({ state: "offline", newestSegmentAge: null });
    // video arrives but the recorder saved nothing: still no footage, and the sentence says why
    expect(row(porch, { newestSegment: NOW - 600 }).detail).toBe("Video arrives but nothing has been recorded for 10 min: the recorder has stopped");
  });

  it("doesn't call an events-only camera offline for having no recent footage, nor a paused one", () => {
    const quiet = row(kitchen, { newestSegment: null, stream: { check: "ok", grewAt: NOW - 5 } });
    expect(quiet).toMatchObject({ state: "ok", checks: { recording: "events-only" }, newestSegmentAge: null });
    expect(quiet.detail).toBe("Video arriving, records around activity, in place, sharp");
    const paused = row(porch, { paused: true, newestSegment: NOW - 900 });
    expect(paused).toMatchObject({ state: "ok", checks: { recording: "off" } });
    expect(paused.detail).toContain("paused while home");
    // but a paused camera whose stream is dead is still offline
    expect(row(porch, { paused: true, newestSegment: null, stream: { check: "down", grewAt: NOW - 300 } }).state).toBe("offline");
  });

  it("takes covered, moved, lost and dark from the aim service, with its since", () => {
    expect(row(porch, { aim: aimOk({ status: "covered", since: NOW - 900, sharp: undefined }) })).toMatchObject({ state: "covered", since: NOW - 900, checks: { aim: "covered", sharp: "unknown" } });
    const moved = row(porch, { aim: aimOk({ status: "moved", since: NOW - 600, shift: { dx: 0, dy: -0.19, scale: 1, rot: 0, inliers: 90, affine: [[1, 0, 0], [0, 1, -0.19]] } }) });
    expect(moved).toMatchObject({ state: "moved", since: NOW - 600, detail: "Picture moved up 19%: its zones no longer line up" });
    expect(row(porch, { aim: aimOk({ status: "lost", since: NOW - 100 }) }).state).toBe("lost");
    expect(row(kitchen, { aim: aimOk({ status: "dark", since: NOW - 3000 }) })).toMatchObject({ state: "dark", since: NOW - 3000, checks: { aim: "dark" } });
  });

  it("is blurry from the aim service's sharpness check, with how soft", () => {
    const b = row(porch, { aim: aimOk({ sharp: { status: "blurry", since: NOW - 1200, ratio: 0.55 } }) });
    expect(b).toMatchObject({ state: "blurry", since: NOW - 1200, checks: { aim: "ok", sharp: "blurry" } });
    expect(b.detail).toBe("The picture is blurrier than usual (55% of its usual sharpness): the lens may be dirty, wet or fogged");
  });

  it("shows the worst check: offline, covered, moved, lost, blurry, dark", () => {
    const blurry = { status: "blurry" as const, since: NOW - 60, ratio: 0.5 };
    expect(row(porch, { stream: { check: "down", grewAt: NOW - 300 }, aim: aimOk({ status: "covered" }) }).state).toBe("offline");
    expect(row(porch, { aim: aimOk({ status: "moved", sharp: blurry }) }).state).toBe("moved");
    expect(row(porch, { aim: aimOk({ status: "lost", sharp: blurry }) }).state).toBe("lost");
    expect(row(porch, { aim: aimOk({ status: "dark", sharp: blurry }) }).state).toBe("blurry");
  });

  it("is unknown with nothing to go on, and ignores an aim check older than 30 minutes", () => {
    const live = camera("garage", "Garage"); // live view only: nothing reads it while nobody watches
    expect(row(live, { stream: { check: "unknown", grewAt: null }, newestSegment: null, aim: undefined })).toMatchObject({
      state: "unknown", checks: { stream: "unknown", recording: "off", aim: "off", sharp: "unknown" },
      detail: "Nothing reads this camera right now, so there's nothing to check",
    });
    const old = row(porch, { aim: aimOk({ status: "covered", checked: NOW - 3600 }) });
    expect(old).toMatchObject({ state: "ok", checks: { aim: "unknown", sharp: "unknown" } });
    expect(row(camera("music_room", "Music room", { detect: { stream: "music_panel" }, aim: false }), { newestSegment: null }).checks.aim).toBe("off");
  });
});

describe("camera health: go2rtc's byte counters", () => {
  const s = (bytes: number, readers: number): Go2rtcStreams => ({ porch_cam: { producers: bytes ? [{ bytes_recv: bytes }] : [], consumers: Array(readers).fill({}) } });

  it("ok while the bytes grow, down once readers wait 90 s for none, unknown when idle or go2rtc is silent", () => {
    const w = new StreamWatch();
    w.observe(s(1000, 1), NOW);
    expect(w.check("porch_cam", NOW).check).toBe("ok"); // bytes already in
    w.observe(s(5000, 1), NOW + 30);
    expect(w.check("porch_cam", NOW + 30)).toEqual({ check: "ok", grewAt: NOW + 30 });
    w.observe(s(5000, 1), NOW + 60);
    expect(w.check("porch_cam", NOW + 60).check).toBe("ok");
    w.observe(s(5000, 1), NOW + 30 + STREAM_DOWN_S);
    expect(w.check("porch_cam", NOW + 30 + STREAM_DOWN_S)).toEqual({ check: "down", grewAt: NOW + 30 });
    w.observe(s(40, 1), NOW + 200); // go2rtc reconnected: the counter starts again, new video arrived
    expect(w.check("porch_cam", NOW + 200).check).toBe("ok");
    w.observe(s(0, 0), NOW + 600); // nobody reading: go2rtc closes the camera, nothing to judge
    expect(w.check("porch_cam", NOW + 600).check).toBe("unknown");
    expect(w.check("other", NOW + 600).check).toBe("unknown");
    w.observe(null, NOW + 630);
    expect(w.check("porch_cam", NOW + 630).check).toBe("unknown");
  });

  it("calls a camera go2rtc can't reach down while readers keep asking", () => {
    const w = new StreamWatch();
    w.observe({ porch_cam: { producers: [], consumers: [{}] } }, NOW);
    w.observe({ porch_cam: { producers: [], consumers: [{}] } }, NOW + STREAM_DOWN_S);
    expect(w.check("porch_cam", NOW + STREAM_DOWN_S)).toEqual({ check: "down", grewAt: NOW });
  });
});

describe("camera health: a camera with several streams (review finding 25)", () => {
  const checks = (m: Record<string, StreamCheck>) => (s: string) => ({ check: m[s] ?? "unknown", grewAt: m[s] === "ok" ? NOW - 5 : NOW - 400 });

  it("is partial, not down, when only a live-view stream stalls while the recorded one flows", () => {
    expect(cameraStream(yard, checks({ yard_cam_sub: "ok", yard_cam: "down", yard_cam_720: "unknown" }))).toEqual({
      check: "partial", grewAt: NOW - 5, stalled: [{ stream: "yard_cam", since: NOW - 400 }],
    });
    expect(cameraStream(yard, checks({ yard_cam_sub: "ok", yard_cam: "ok", yard_cam_720: "down" })).check).toBe("partial");
    expect(cameraStream(yard, checks({ yard_cam_sub: "ok", yard_cam: "ok", yard_cam_720: "ok" })).check).toBe("ok");
  });

  it("is down when a stream Porchlight records or detects from is down, or when none brings video", () => {
    expect(cameraStream(yard, checks({ yard_cam_sub: "down", yard_cam: "ok" }))).toEqual({ check: "down", grewAt: NOW - 400 });
    expect(cameraStream(yard, checks({ yard_cam_sub: "unknown", yard_cam: "down", yard_cam_720: "down" })).check).toBe("down");
    const live = camera("garage", "Garage", { live: { tile: "g_sub", full: "g" } }); // live view only
    expect(cameraStream(live, checks({ g: "down", g_sub: "unknown" })).check).toBe("down");
    expect(cameraStream(live, checks({ g: "down", g_sub: "ok" })).check).toBe("partial");
    expect(cameraStream(yard, checks({})).check).toBe("unknown");
  });

  it("calls a camera with a stalled 4K stream fine, and says which stream stalled", () => {
    const r = row(yard, { stream: { check: "partial", grewAt: NOW - 5, stalled: [{ stream: "yard_cam", since: NOW - 360 }] } });
    expect(r).toMatchObject({ state: "ok", since: null, checks: { stream: "partial", recording: "ok" } });
    expect(r.detail).toBe("Video arriving, recording, in place, sharp; its full-screen live stream (yard_cam) has had no video for 6 min");
    const tile = row(yard, { stream: { check: "partial", grewAt: NOW - 5, stalled: [{ stream: "yard_cam_720", since: null }] }, aim: undefined });
    expect(tile.detail).toBe("Video arriving, recording; its live tile stream (yard_cam_720) has had no video");
    // the recording going stale still makes it offline
    expect(row(yard, { stream: { check: "partial", grewAt: NOW - 5, stalled: [] }, newestSegment: NOW - 600 }).detail).toBe(
      "Video arrives but nothing has been recorded for 10 min: the recorder has stopped",
    );
  });
});

function seg(root: string, cam: string, t: number) {
  const d = new Date(t * 1000);
  const dir = path.join(root, cam, d.toISOString().slice(0, 10), String(d.getUTCHours()).padStart(2, "0"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${String(d.getUTCMinutes()).padStart(2, "0")}-${String(d.getUTCSeconds()).padStart(2, "0")}.ts`), "ts");
}

type Notify = (u: string, p: NotifyPayload) => Promise<unknown>;
function setup(o: { alerts?: boolean; streams?: () => Go2rtcStreams | null; aim?: Record<string, AimCamera>; cameras?: CameraConfig[]; notify?: Notify; admins?: number } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "porchlight-health-"));
  const aimDir = path.join(root, "aim");
  mkdirSync(aimDir);
  const writeAim = (cams: Record<string, AimCamera>) => writeFileSync(path.join(aimDir, "aim.json"), JSON.stringify({ cameras: cams }));
  writeAim(o.aim ?? {});
  const clock = { t: NOW };
  const sent: [string, NotifyPayload][] = [];
  const users = [{ id: "avery", name: "avery", admin: true }, { id: "jo", name: "jo", admin: false }, ...(o.admins === 2 ? [{ id: "jordan", name: "jordan", admin: true }] : [])];
  let streams = o.streams ?? (() => ({ porch_cam: { producers: [{ bytes_recv: clock.t }], consumers: [{}] } }));
  const h = createHealth({
    cameras: o.cameras ?? [porch, kitchen], recordingsDir: path.join(root, "rec"), aimDir, pauseFile: path.join(root, "pause.json"),
    streams: async () => streams(), alerts: o.alerts, auth: { users: () => users } as never,
    notify: o.notify ?? (async (u, p) => void sent.push([u, p])), publicUrl: "https://pl.example/", now: () => clock.t, log: () => {},
  });
  return { h, clock, sent, root, writeAim, setStreams: (f: () => Go2rtcStreams | null) => (streams = f) };
}

describe("camera health: pushes", () => {
  const dead = () => ({ porch_cam: { producers: [], consumers: [{}] } });

  it("are off by default", async () => {
    const s = setup({ streams: dead });
    for (let i = 0; i < 6; i++, s.clock.t += 60) await s.h.tick();
    expect(s.h.rows().find((r) => r.id === "front_porch")?.state).toBe("offline");
    expect(s.sent).toEqual([]);
  });

  it("with health.alerts on, tell the admins once per offline or blurry state, after two passes", async () => {
    const s = setup({ alerts: true, streams: dead });
    seg(s.root, "rec/front_porch", NOW - 5);
    await s.h.tick(); // the stream's first sighting: not down yet, and the recording is fresh
    expect(s.h.rows()[0].state).toBe("ok");
    s.clock.t += STREAM_DOWN_S;
    await s.h.tick(); // offline, first pass
    expect(s.sent).toEqual([]);
    s.clock.t += 30;
    await s.h.tick();
    expect(s.sent.map(([u, p]) => [u, p.title, p.url, p.label])).toEqual([["avery", "Front porch: camera offline", "https://pl.example/settings/health", "health:offline"]]);
    expect(s.sent[0][1].message).toMatch(/^No video from the camera for 2 min: .*\.$/);
    for (let i = 0; i < 5; i++, s.clock.t += 30) await s.h.tick();
    expect(s.sent).toHaveLength(1);
    // back, then blurry: a new state, a new push
    s.setStreams(() => ({ porch_cam: { producers: [{ bytes_recv: s.clock.t }], consumers: [{}] } }));
    const now = (): number => s.clock.t;
    seg(s.root, "rec/front_porch", now() - 5);
    s.writeAim({ front_porch: aimOk({ checked: now(), sharp: { status: "blurry", since: now(), ratio: 0.5 } }) });
    await s.h.tick();
    s.clock.t += 30;
    seg(s.root, "rec/front_porch", now() - 5);
    await s.h.tick();
    expect(s.sent.map(([, p]) => p.title)).toEqual(["Front porch: camera offline", "Front porch: camera blurry"]);
  });

  it("don't repeat a state that comes back within 30 minutes", async () => {
    const s = setup({ alerts: true, streams: () => null }); // go2rtc silent: the footage decides
    const fresh = () => seg(s.root, "rec/front_porch", s.clock.t - 5);
    fresh();
    await s.h.tick();
    for (let i = 0; i < 6; i++) {
      s.clock.t += 60; // 3 min without a segment: offline
      await s.h.tick();
    }
    expect(s.sent.map(([, p]) => p.title)).toEqual(["Front porch: camera offline"]);
    fresh(); // back for a pass, then gone again 10 min after the push
    await s.h.tick();
    expect(s.h.rows()[0].state).toBe("ok");
    for (let i = 0; i < 6; i++, s.clock.t += 60) await s.h.tick();
    expect(s.h.rows()[0].state).toBe("offline");
    expect(s.sent).toHaveLength(1);
    s.clock.t += 1800; // much later, back and gone again: news again
    fresh();
    await s.h.tick();
    for (let i = 0; i < 6; i++, s.clock.t += 60) await s.h.tick();
    expect(s.sent).toHaveLength(2);
  });

  it("don't push a state the camera was already in when the app started", async () => {
    const s = setup({ alerts: true, streams: () => null });
    seg(s.root, "rec/front_porch", NOW - 4000); // nothing recorded for over an hour
    for (let i = 0; i < 4; i++, s.clock.t += 30) await s.h.tick();
    expect(s.h.rows()[0].state).toBe("offline");
    expect(s.h.rows()[0].since).toBeLessThan(NOW - 3600);
    expect(s.sent).toEqual([]);
  });

  it("never for covered, moved or dark (the aim pushes cover those)", async () => {
    const s = setup({ alerts: true, aim: { front_porch: aimOk({ status: "covered", since: NOW - 60 }), kitchen: aimOk({ status: "dark" }) } });
    seg(s.root, "rec/front_porch", NOW - 5);
    for (let i = 0; i < 4; i++, s.clock.t += 30) await s.h.tick();
    expect(s.h.rows().map((r) => r.state)).toEqual(["covered", "dark"]);
    expect(s.sent).toEqual([]);
  });

  it("never for the back yard's 4K or Apple Home stream stalling while its sub stream records (review finding 25)", async () => {
    let stalled = "yard_cam";
    const s = setup({
      alerts: true, cameras: [yard],
      streams: () => ({
        yard_cam_sub: { producers: [{ bytes_recv: s.clock.t }], consumers: [{}, {}] }, // recorder + detector: flowing
        [stalled]: { producers: [{ bytes_recv: 5000 }], consumers: [{}] }, // read (panels' preload / Apple Home) but stuck
      }),
    });
    const fresh = () => seg(s.root, "rec/back_yard", s.clock.t - 5);
    for (const name of ["yard_cam", "yard_cam_720"]) {
      stalled = name;
      for (let i = 0; i < 12; i++, s.clock.t += 30) {
        fresh();
        await s.h.tick();
      }
      expect(s.h.rows()[0]).toMatchObject({ state: "ok", checks: { stream: "partial", recording: "ok" } });
      expect(s.h.rows()[0].detail).toContain(`(${name}) has had no video for`);
    }
    expect(s.sent).toEqual([]);
    expect(render()).toContain('porchlight_camera_health{camera="back_yard",state="offline"} 0\n');
  });

  it("try again on the next pass when a push fails, and only for the admin it failed for", async () => {
    const sent: string[] = [];
    let failAvery = 2; // avery's first two tries fail (a throw, then nothing delivered)
    const notify: Notify = async (u) => {
      if (u === "avery" && failAvery-- > 0) {
        if (failAvery === 1) throw new Error("push service unreachable");
        return false;
      }
      sent.push(u);
      return true;
    };
    const s = setup({ alerts: true, streams: () => null, notify, admins: 2 });
    seg(s.root, "rec/front_porch", NOW - 5);
    await s.h.tick();
    s.clock.t += 180; // nothing new recorded: offline
    await s.h.tick();
    expect(sent).toEqual([]); // first offline pass
    s.clock.t += 30;
    await s.h.tick();
    expect(sent).toEqual(["jordan"]); // avery's push threw: next try in 30 s
    s.clock.t += 30;
    await s.h.tick();
    expect(sent).toEqual(["jordan"]); // avery's push delivered nothing: next try in 60 s
    s.clock.t += 30;
    await s.h.tick();
    expect(sent).toEqual(["jordan"]); // backing off
    s.clock.t += 30;
    await s.h.tick();
    expect(sent).toEqual(["jordan", "avery"]);
    for (let i = 0; i < 5; i++, s.clock.t += 30) await s.h.tick();
    expect(sent).toEqual(["jordan", "avery"]); // told: not again
  });

  it("back off while a push keeps failing (30 s, 1, 2, 4, 8 min), and stop once the state is an hour old", async () => {
    const tries: number[] = [];
    const s = setup({ alerts: true, streams: () => null, notify: async () => (tries.push(s.clock.t), false) });
    seg(s.root, "rec/front_porch", NOW - 5);
    await s.h.tick();
    for (let i = 0; i < 130; i++) {
      s.clock.t += 30;
      await s.h.tick();
    }
    expect(s.h.rows()[0].state).toBe("offline");
    const gaps = tries.slice(1).map((t, i) => t - tries[i]);
    expect(gaps.slice(0, 6)).toEqual([30, 60, 120, 240, 480, 480]);
    expect(tries.length).toBeLessThanOrEqual(12); // not 120 (every pass)
    const after = tries.length;
    for (let i = 0; i < 40; i++, s.clock.t += 30) await s.h.tick();
    expect(tries.length).toBe(after);
  });

  it("never send the same push twice when a slow pass overlaps the next (review of PR #62)", async () => {
    const sent: string[] = [];
    let release = () => {};
    const slow = new Promise<void>((r) => (release = r));
    const notify: Notify = async (u) => {
      await slow; // a push service taking longer than a pass
      sent.push(u);
      return true;
    };
    const s = setup({ alerts: true, streams: () => null, notify });
    seg(s.root, "rec/front_porch", NOW - 5);
    await s.h.tick();
    s.clock.t += 180;
    await s.h.tick(); // offline, first pass
    s.clock.t += 30;
    const a = s.h.tick(); // confirmed: avery's push starts and hangs
    s.clock.t += 30;
    const b = s.h.tick(); // the next pass starts while it's in flight
    s.clock.t += 30;
    const c = s.h.tick();
    release();
    await Promise.all([a, b, c]);
    s.clock.t += 30;
    await s.h.tick();
    expect(sent).toEqual(["avery"]);
  });

  it("keep a metric per camera and state, at 0 from the start", async () => {
    const s = setup();
    expect(render()).toContain('porchlight_camera_health{camera="front_porch",state="offline"} 0\n');
    expect(render()).toContain('porchlight_camera_health{camera="kitchen",state="blurry"} 0\n');
    seg(s.root, "rec/front_porch", NOW - 5);
    await s.h.tick();
    s.clock.t += 30;
    await s.h.tick();
    expect(render()).toContain('porchlight_camera_health{camera="front_porch",state="ok"} 1\n');
    expect(render()).toContain('porchlight_camera_health{camera="front_porch",state="offline"} 0\n');
  });
});

describe("GET /api/camera-health", () => {
  it("needs a session and lists only the cameras this person sees, in the contract's shape", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "porchlight-health-http-"));
    const auth = new AuthStore(path.join(root, "auth.json"));
    const avery = auth.addUser("avery", "Avery", true).user;
    const jo = auth.addUser("jo", "Jo", false, ["kitchen"]).user;
    const s = setup();
    await s.h.tick();
    const config = testConfig({ auth: testAuth(), cameras: [porch, kitchen] });
    const { app } = createApp({ config, source: memorySource([]), auth, setup: { "/api/camera-health": s.h.router } });
    const server = await listenLocal(app);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const as = (id: string) => ({ headers: { cookie: `porchlight_session=${auth.startSession(id, "t")}` } });
    try {
      expect((await fetch(`${base}/api/camera-health`)).status).toBe(401);
      const all = await (await fetch(`${base}/api/camera-health`, as(avery.id))).json();
      expect(all.checked).toBe(NOW);
      expect(all.cameras.map((c: { id: string }) => c.id)).toEqual(["front_porch", "kitchen"]);
      for (const c of all.cameras) {
        expect(Object.keys(c).sort()).toEqual(["checks", "detail", "id", "name", "newestSegmentAge", "since", "state"]);
        expect(Object.keys(c.checks).sort()).toEqual(["aim", "recording", "sharp", "stream"]);
        expect(typeof c.since).toBe("number");
      }
      const mine = await (await fetch(`${base}/api/camera-health`, as(jo.id))).json();
      expect(mine.cameras.map((c: { id: string }) => c.id)).toEqual(["kitchen"]);
    } finally {
      server.close();
    }
  });
});
