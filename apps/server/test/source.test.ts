import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { listenLocal } from "./listen.js";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Config } from "../src/config.js";
import { EventLog, MergedLog } from "../src/eventlog.js";
import { isAlarm, isHeard } from "../src/moments.js";
import { closeStale, group, isAlert, keyTrack, MAX_OPEN_SECONDS, type Track } from "../src/grouping.js";
import { ReviewedStore } from "../src/reviewed.js";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/app.js";
import { SearchUnavailable, type SearchFn } from "../src/search.js";
import { detectorSource } from "../src/source.js";
import { ZoneStore } from "../src/zones.js";

const NOW = 1_792_090_000; // 2026-10-15 18:46:40 UTC
const tr = (id: string, start: number, end: number | null, over: Partial<Track> = {}): Track => ({
  id, camera: "back_yard", label: "dog", start, end, score: 0.8, box: [0.1, 0.1, 0.2, 0.3], zones: [], ...over,
});

describe("grouping", () => {
  it("joins events on one camera with short gaps, splits on long quiet", () => {
    const g = group([tr("a", 100, 110), tr("b", 125, 140), tr("c", 200, 205), tr("d", 120, 130, { camera: "kitchen" })], 30, NOW);
    expect(g.map((x) => [x.id, x.camera, x.start, x.end, x.tracks.length])).toEqual([
      ["a", "back_yard", 100, 140, 2],
      ["d", "kitchen", 120, 130, 1],
      ["c", "back_yard", 200, 205, 1],
    ]);
  });

  it("a long track bridges a later one; open tracks keep the moment open", () => {
    const g = group([tr("a", NOW - 500, NOW - 100), tr("b", NOW - 400, NOW - 390), tr("c", NOW - 80, null)], 30, NOW);
    expect(g).toHaveLength(1);
    expect(g[0].end).toBeNull();
  });

  it("closes tracks that never ended (detector crash)", () => {
    expect(closeStale(tr("a", NOW - MAX_OPEN_SECONDS - 5, null), NOW).end).toBe(NOW - 5);
    expect(closeStale(tr("a", NOW - 60, null), NOW).end).toBeNull();
  });

  it("alerts by label and, when the camera has alert zones, only inside them", () => {
    const person = tr("p", 1, 2, { label: "person", zones: ["deck"] });
    expect(isAlert(person, { labels: ["person"], zones: [] })).toBe(true);
    expect(isAlert(person, { labels: ["person"], zones: ["trampoline"] })).toBe(false);
    expect(isAlert(person, { labels: ["person"], zones: ["deck"] })).toBe(true);
    expect(isAlert(tr("d", 1, 2), { labels: ["person"], zones: [] })).toBe(false);
  });

  it("a dwell zone alerts only once the object has stayed", () => {
    const car = tr("c", 1, 2, { label: "car", zones: ["driveway"] });
    const rule = { labels: ["car"], zones: ["driveway"], dwell: { driveway: 10 } };
    expect(isAlert(car, rule)).toBe(false); // passing through
    expect(isAlert({ ...car, dwelled: ["driveway"] }, rule)).toBe(true); // parked
    expect(isAlert(car, { ...rule, dwell: {} })).toBe(true);
  });

  it("the key track is the best alert-worthy one", () => {
    const g = group([tr("dog", 1, 9, { score: 0.95 }), tr("p", 2, 8, { label: "person", score: 0.6 })], 30, NOW)[0];
    expect(keyTrack(g, { labels: ["person"], zones: [] }).id).toBe("p");
    expect(keyTrack(g, { labels: ["car"], zones: [] }).id).toBe("dog");
  });
});

function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "porchlight-src-"));
  mkdirSync(path.join(dir, "events"));
  mkdirSync(path.join(dir, "snapshots", "2026-10-15"), { recursive: true });
  const day = path.join(dir, "events", "2026-10-15.jsonl");
  const rec = (o: object) => appendFileSync(day, JSON.stringify(o) + "\n");
  const base = { camera: "back_yard", box: [0.1, 0.1, 0.2, 0.3] };
  rec({ type: "start", id: "d1", label: "dog", start: NOW - 300, score: 0.7, ...base, zones: [], snapshot: "2026-10-15/d1.jpg" });
  rec({ type: "end", id: "d1", label: "dog", start: NOW - 300, end: NOW - 280, score: 0.9, ...base, zones: ["deck"], snapshot: "2026-10-15/d1.jpg" });
  rec({ type: "start", id: "p1", label: "person", start: NOW - 270, score: 0.8, ...base, zones: ["trampoline"], snapshot: "2026-10-15/p1.jpg" });
  rec({ type: "start", id: "k1", label: "person", start: NOW - 100, score: 0.9, ...base, camera: "kitchen", zones: [] });
  for (const f of ["d1.jpg", "d1-thumb.jpg", "p1.jpg", "p1-crop.jpg"]) writeFileSync(path.join(dir, "snapshots", "2026-10-15", f), f);
  return { dir, rec };
}

const config = (dir: string): Config => ({
  port: 0, go2rtcUrl: "http://g.invalid", webDir: "/x", stateDir: dir, recordingsDir: path.join(dir, "rec"),
  detectDir: dir, momentGapSeconds: 30,
  claude: { model: "m", maxPerHour: 0 }, ask: { model: "m", days: 7, maxLines: 100, maxPerHour: 0, timeZone: "UTC" },
  cameras: [
    { id: "back_yard", name: "Back yard", live: { tile: "a", full: "a" }, indoor: false, describe: true, alerts: { labels: ["person"] }, onlyInZones: [] },
    { id: "kitchen", name: "Kitchen", live: { tile: "k", full: "k" }, indoor: true, describe: false, alerts: { labels: ["person"] }, onlyInZones: [] },
  ],
});

describe("alarms heard by the sound service", () => {
  it("are their own alert moment, never folded into what the camera saw, with the sound service's snapshot", async () => {
    const { dir } = fixture();
    const sound = mkdtempSync(path.join(os.tmpdir(), "porchlight-sound-"));
    mkdirSync(path.join(sound, "events"));
    mkdirSync(path.join(sound, "snapshots", "2026-10-15"), { recursive: true });
    writeFileSync(path.join(sound, "snapshots", "2026-10-15", "s1.jpg"), "alarm-frame");
    const base = { id: "s1", camera: "back_yard", label: "smoke_alarm", start: NOW - 290, score: 1, box: [0, 0, 1, 1], kind: "sound", snapshot: "2026-10-15/s1.jpg" };
    appendFileSync(path.join(sound, "events", "2026-10-15.jsonl"), JSON.stringify({ ...base, type: "start" }) + "\n");
    const src = detectorSource({ config: config(dir), zones: new ZoneStore(null), reviewed: new ReviewedStore(null), now: () => NOW, log: new MergedLog(new EventLog(dir), new EventLog(sound)) });
    const ms = await src.list({ after: NOW - 3600, limit: 10, cameras: config(dir).cameras });
    const alarm = ms.find((m) => m.objects.includes("smoke_alarm"))!;
    expect(alarm).toMatchObject({ id: "s1", title: "Smoke alarm", severity: "alert", end: null, eventIds: ["s1"] });
    expect(isAlarm(alarm)).toBe(true);
    expect(ms.find((m) => m.id === "d1")?.eventIds).toEqual(["d1", "p1"]); // the dog visit it overlapped is unchanged
    expect(await src.media(alarm, "snapshot")).toEqual({ file: path.join(sound, "snapshots", "2026-10-15", "s1.jpg") });
  });
});

describe("glass and barks heard by the sound service", () => {
  function heard(over: (cam: Config["cameras"][number]) => void = () => {}) {
    const { dir } = fixture();
    const sound = mkdtempSync(path.join(os.tmpdir(), "porchlight-sound-"));
    mkdirSync(path.join(sound, "events"));
    const rec = (o: object) => appendFileSync(path.join(sound, "events", "2026-10-15.jsonl"), JSON.stringify(o) + "\n");
    const base = { camera: "back_yard", score: 0.9, box: [0, 0, 1, 1], kind: "sound" };
    rec({ ...base, type: "start", id: "g1", label: "glass_break", start: NOW - 1000 });
    rec({ ...base, type: "end", id: "g1", label: "glass_break", start: NOW - 1000, end: NOW - 990 });
    rec({ ...base, type: "start", id: "b1", label: "dog_bark", start: NOW - 2000 });
    rec({ ...base, type: "end", id: "b1", label: "dog_bark", start: NOW - 2000, end: NOW - 1960 });
    const cfg = config(dir);
    over(cfg.cameras[0]);
    const zones = new ZoneStore(null);
    zones.alertZones = (cam: string) => (cam === "back_yard" ? ["deck"] : []); // the camera has alert zones: sounds have no place
    const src = detectorSource({ config: cfg, zones, reviewed: new ReviewedStore(null), now: () => NOW, log: new MergedLog(new EventLog(dir), new EventLog(sound)) });
    return src.list({ after: NOW - 3600, limit: 10, cameras: cfg.cameras });
  }

  it("glass breaking is an alert, a bark only a moment", async () => {
    const ms = await heard();
    expect(ms.find((m) => m.id === "g1")).toMatchObject({ title: "Glass breaking", severity: "alert", objects: ["glass_break"] });
    expect(ms.find((m) => m.id === "b1")).toMatchObject({ title: "Dog barking", severity: "detection", objects: ["dog_bark"] });
    expect(isHeard(ms.find((m) => m.id === "g1")!)).toBe(true);
    expect(isAlarm(ms.find((m) => m.id === "g1")!)).toBe(false); // not an alarm: no urgent push to everyone
  });

  it("a bark is an alert, whatever the alert zones, once the camera alerts or pushes for it", async () => {
    expect((await heard((c) => (c.alerts.labels = ["person", "dog_bark"]))).find((m) => m.id === "b1")?.severity).toBe("alert");
    expect((await heard((c) => (c.notify = { labels: ["person", "dog_bark"] }))).find((m) => m.id === "b1")?.severity).toBe("alert");
  });

  it("a detector track labelled like a sound is not a sound", async () => {
    const { dir, rec } = fixture();
    rec({ type: "start", id: "x1", label: "dog_bark", start: NOW - 1500, score: 0.9, camera: "back_yard", box: [0.1, 0.1, 0.2, 0.3], zones: [] });
    rec({ type: "end", id: "x1", label: "dog_bark", start: NOW - 1500, end: NOW - 1490, score: 0.9, camera: "back_yard", box: [0.1, 0.1, 0.2, 0.3], zones: [] });
    const cfg = config(dir);
    cfg.cameras[0].notify = { labels: ["dog_bark"] };
    const zones = new ZoneStore(null);
    zones.alertZones = () => ["deck"];
    const ms = await detectorSource({ config: cfg, zones, reviewed: new ReviewedStore(null), now: () => NOW }).list({ after: NOW - 3600, limit: 10, cameras: cfg.cameras });
    expect(ms.find((m) => m.id === "x1")?.severity).toBe("detection");
  });
});

describe("event log", () => {
  it("merges start/end and picks up appended lines (and a line finished later)", () => {
    const { dir } = fixture();
    const log = new EventLog(dir);
    const first = log.tracks(NOW - 3600, NOW);
    expect(first.find((t) => t.id === "d1")).toMatchObject({ end: NOW - 280, score: 0.9, zones: ["deck"] });
    expect(first.find((t) => t.id === "p1")?.end).toBeNull();
    const file = path.join(dir, "events", "2026-10-15.jsonl");
    const line = JSON.stringify({ type: "end", id: "p1", camera: "back_yard", label: "person", start: NOW - 270, end: NOW - 250, score: 0.85, box: [0, 0, 1, 1] });
    appendFileSync(file, line.slice(0, 20));
    expect(log.tracks(NOW - 3600, NOW).find((t) => t.id === "p1")?.end).toBeNull();
    appendFileSync(file, line.slice(20) + "\n");
    expect(log.tracks(NOW - 3600, NOW).find((t) => t.id === "p1")?.end).toBe(NOW - 250);
  });

  it("keeps how long an alarm's start says it was quiet, through its end record", () => {
    const { dir, rec } = fixture();
    const base = { id: "q1", camera: "back_yard", label: "smoke_alarm", start: NOW - 100, score: 1, box: [0, 0, 1, 1], kind: "sound" };
    rec({ type: "start", ...base, quiet: 23.5 });
    expect(new EventLog(dir).tracks(NOW - 3600, NOW).find((t) => t.id === "q1")?.quiet).toBe(23.5);
    rec({ type: "end", ...base, end: NOW - 50 });
    expect(new EventLog(dir).tracks(NOW - 3600, NOW).find((t) => t.id === "q1")).toMatchObject({ quiet: 23.5, end: NOW - 50 });
  });

  it("forgets a day file the detector pruned (CORE-13)", () => {
    const { dir } = fixture();
    const log = new EventLog(dir);
    expect(log.tracks(NOW - 3600, NOW).length).toBeGreaterThan(0);
    rmSync(path.join(dir, "events", "2026-10-15.jsonl"));
    expect(log.tracks(NOW - 3600, NOW)).toEqual([]);
  });
});

describe("zones while a track is still open", () => {
  // 2026-11-24: the app read only `current`/`dwelled` from "zones" records, so a person who walked into the porch
  // zone stayed a plain detection until their track ended: pushes 15-40 s after they arrived.
  it("an open track that steps into an alert zone is an alert now, not when it ends", async () => {
    const { dir, rec } = fixture();
    const base = { camera: "back_yard", label: "person", box: [0, 0, 1, 1], score: 0.95 };
    rec({ type: "start", id: "z1", start: NOW - 20, ...base, zones: [], current: [], dwelled: [] }); // joins the open d1 visit
    const zones = new ZoneStore(null);
    zones.set("back_yard", [{ id: "porch", name: "Porch", points: [[0, 0], [1, 0], [1, 1]], labels: [], alert: true }]);
    const src = detectorSource({ config: config(dir), zones, reviewed: new ReviewedStore(null), now: () => NOW });
    const visit = async () => (await src.list({ after: NOW - 3600, limit: 10, cameras: config(dir).cameras })).find((m) => m.eventIds.includes("z1"))!;
    expect((await visit()).severity).toBe("detection");
    rec({ type: "zones", id: "z1", start: NOW - 20, at: NOW - 5, ...base, current: ["porch"], dwelled: [] }); // older detector: no `zones`
    expect(await visit()).toMatchObject({ severity: "alert", end: null, key: "z1" });
    rec({ type: "zones", id: "z1", start: NOW - 20, at: NOW - 2, ...base, zones: ["porch"], current: [], dwelled: [] }); // stepped out
    expect(new EventLog(dir).tracks(NOW - 3600, NOW).find((t) => t.id === "z1")?.zones).toEqual(["porch"]); // where it has been stays
    expect((await visit()).severity).toBe("alert");
  });
});

describe("detector source", () => {
  it("lists grouped moments with titles, severity, zones and the key detection", async () => {
    const { dir } = fixture();
    const zones = new ZoneStore(null);
    zones.set("back_yard", [{ id: "trampoline", name: "Trampoline", points: [[0, 0], [1, 0], [1, 1]], labels: [], alert: false }]);
    const src = detectorSource({ config: config(dir), zones, reviewed: new ReviewedStore(null), now: () => NOW });
    const ms = await src.list({ after: NOW - 3600, limit: 10, cameras: config(dir).cameras });
    expect(ms.map((m) => [m.id, m.cameraId, m.end, m.severity, m.title, m.key, m.objects])).toEqual([
      ["k1", "kitchen", null, "alert", "Person", "k1", ["person"]],
      ["d1", "back_yard", null, "alert", "Person and dog in Trampoline", "p1", ["person", "dog"]],
    ]);
    expect(ms[1].zones.sort()).toEqual(["deck", "trampoline"]);
    expect((await src.get("d1"))?.eventIds).toEqual(["d1", "p1"]);
    expect((await src.get("p1"))?.id).toBe("d1"); // a member's id finds its moment
    expect((await src.get("d1"))?.keyStart).toBe(NOW - 270); // the key (p1) was first seen then, not at the moment's start
  });

  // CORE-4: a moment's id is its earliest track's. A track first seen earlier but written later (confirmed after 3
  // hits) takes the id over, so the link a push already carried must still open the moment.
  it("a pushed link still opens its moment after an earlier track lands and the id changes", async () => {
    const { dir, rec } = fixture();
    const base = { camera: "back_yard", label: "person", box: [0, 0, 1, 1], score: 0.9, zones: [] };
    rec({ type: "end", id: "late1", start: NOW - 2000, end: NOW - 1990, ...base });
    const src = detectorSource({ config: config(dir), zones: new ZoneStore(null), reviewed: new ReviewedStore(null), now: () => NOW });
    expect((await src.get("late1"))?.id).toBe("late1"); // pushed as /moments/late1
    rec({ type: "end", id: "early0", start: NOW - 2000.3, end: NOW - 1995, ...base });
    const m = await src.get("late1");
    expect(m?.id).toBe("early0");
    expect(m?.eventIds).toEqual(["early0", "late1"]);
  });

  it("alert zones turn a person outside them into a plain detection", async () => {
    const { dir } = fixture();
    const zones = new ZoneStore(null);
    zones.set("back_yard", [{ id: "pool", name: "Pool", points: [[0, 0], [1, 0], [1, 1]], labels: [], alert: true }]);
    const src = detectorSource({ config: config(dir), zones, reviewed: new ReviewedStore(null), now: () => NOW });
    const m = await src.get("d1");
    expect(m?.severity).toBe("detection");
  });

  // public review 5.4: a detector push names a label one of the moment's alert tracks has, not any label in it
  it("lists the labels of the tracks that made it an alert", async () => {
    const { dir, rec } = fixture();
    const cfg = config(dir);
    cfg.cameras[0] = { ...cfg.cameras[0], alerts: { labels: ["person", "car"] } };
    const zones = new ZoneStore(null);
    zones.set("back_yard", [{ id: "driveway", name: "Driveway", points: [[0, 0], [1, 0], [1, 1]], labels: [], alert: true }]);
    const base = { camera: "back_yard", box: [0.1, 0.1, 0.2, 0.3], score: 0.9 };
    rec({ type: "end", id: "c1", label: "car", start: NOW - 2000, end: NOW - 1900, ...base, zones: ["driveway"] });
    rec({ type: "end", id: "s1", label: "person", start: NOW - 1995, end: NOW - 1990, ...base, zones: [] }); // on the street
    const src = detectorSource({ config: cfg, zones, reviewed: new ReviewedStore(null), now: () => NOW });
    const m = await src.get("c1");
    expect([m?.severity, m?.objects, m?.alertBy]).toEqual(["alert", ["car", "person"], { car: { track: "c1", since: NOW - 2000, zones: ["driveway"], after: 0 } }]);
    expect((await src.get("d1"))?.alertBy).toEqual({}); // a detection: nothing made it an alert
  });

  it("names each label's newest alert track, not its best scoring one", async () => {
    const { dir, rec } = fixture();
    const zones = new ZoneStore(null);
    const base = { camera: "back_yard", box: [0.1, 0.1, 0.2, 0.3], zones: [] };
    rec({ type: "end", id: "y1", label: "person", start: NOW - 3000, end: NOW - 2990, score: 0.95, ...base });
    rec({ type: "end", id: "y2", label: "person", start: NOW - 2985, end: NOW - 2980, score: 0.7, ...base });
    const src = detectorSource({ config: config(dir), zones, reviewed: new ReviewedStore(null), now: () => NOW });
    const m = await src.get("y1");
    expect([m?.key, m?.alertBy?.person.track, m?.alertBy?.person.since]).toEqual(["y1", "y2", NOW - 2985]);
    expect(m?.alertBy?.person.after).toBe(5); // y1 left at -2990, y2 came at -2985
    rec({ type: "end", id: "dog", label: "dog", start: NOW - 2990, end: NOW - 2700, score: 0.7, ...base }); // keeps it one moment
    rec({ type: "end", id: "y3", label: "person", start: NOW - 2800, end: NOW - 2790, score: 0.7, ...base });
    expect((await src.get("y1"))?.alertBy?.person).toMatchObject({ track: "y3", after: 180 }); // nobody for 3 minutes
  });

  it("serves the key detection's images and the verifier input; marks seen", async () => {
    const { dir } = fixture();
    const src = detectorSource({ config: config(dir), zones: new ZoneStore(null), reviewed: new ReviewedStore(null), now: () => NOW });
    const m = (await src.get("d1"))!;
    expect(await src.media(m, "snapshot")).toEqual({ file: path.join(dir, "snapshots", "2026-10-15", "p1.jpg") });
    expect(await src.media(m, "thumb")).toEqual({ file: path.join(dir, "snapshots", "2026-10-15", "p1.jpg") }); // no thumb: full frame
    const v = await src.verifyInput(m);
    expect(v && [v.key, v.label, v.frame.toString(), v.closeup.toString()]).toEqual(["p1", "person", "p1.jpg", "p1-crop.jpg"]);
    expect(await src.media(m, "clip")).toBeNull(); // back_yard isn't recorded in this config
    await src.markReviewed(["d1"]);
    expect((await src.get("d1"))?.reviewed).toBe(true);
  });

  it("onlyInZones drops a label seen outside every zone", async () => {
    const { dir, rec } = fixture();
    rec({ type: "end", id: "c1", camera: "back_yard", label: "car", start: NOW - 1000, end: NOW - 990, score: 0.9, box: [0, 0, 1, 1], zones: [] });
    rec({ type: "end", id: "c2", camera: "back_yard", label: "car", start: NOW - 900, end: NOW - 890, score: 0.9, box: [0, 0, 1, 1], zones: ["pool"] });
    const cfg = config(dir);
    cfg.cameras[0].onlyInZones = ["car"];
    const src = detectorSource({ config: cfg, zones: new ZoneStore(null), reviewed: new ReviewedStore(null), now: () => NOW });
    const ids = (await src.list({ after: NOW - 3600, limit: 10, cameras: cfg.cameras })).map((m) => m.id);
    expect(ids).toContain("c2");
    expect(ids).not.toContain("c1");
    expect(await src.get("c1")).toBeNull();
  });

  it("pages back from `before` without `after`", async () => {
    const { dir } = fixture();
    const src = detectorSource({ config: config(dir), zones: new ZoneStore(null), reviewed: new ReviewedStore(null), now: () => NOW });
    const ms = await src.list({ before: NOW - 200, limit: 5, cameras: config(dir).cameras });
    expect(ms.map((m) => m.id)).toEqual(["d1"]);
  });
});

describe("visual search", () => {
  it("maps track hits to their moments, best score per moment, hushed kept", async () => {
    const { dir } = fixture();
    const cfg = config(dir);
    const src = detectorSource({ config: cfg, zones: new ZoneStore(null), reviewed: new ReviewedStore(null), now: () => NOW });
    const byTrack = await src.momentsForTracks!([{ id: "p1", start: NOW - 270 }, { id: "nope", start: NOW }]);
    expect(byTrack.get("p1")?.id).toBe("d1");
    expect(byTrack.get("p1")?.eventIds).toEqual(["d1", "p1"]);
    expect(byTrack.has("nope")).toBe(false);

    const asked: Parameters<SearchFn>[0][] = [];
    let fail = false;
    const search: SearchFn = async (q) => {
      asked.push(q);
      if (fail) throw new SearchUnavailable("Search isn't running");
      return [
        { id: "p1", camera: "back_yard", start: NOW - 270, score: 0.31 },
        { id: "k1", camera: "kitchen", start: NOW - 100, score: 0.29 },
        { id: "d1", camera: "back_yard", start: NOW - 300, score: 0.27 }, // same moment as p1: dropped
        { id: "gone", camera: "back_yard", start: NOW - 50, score: 0.25 }, // pruned track: dropped
      ];
    };
    const { app } = createApp({ config: cfg, source: src, search });
    const server = await listenLocal(app);
    const post = (body: object) =>
      fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/search`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      const r = await post({ q: "a man with a box", camera: "back_yard", days: 2 });
      expect(r.status).toBe(200);
      const { moments } = (await r.json()) as { moments: { id: string; score: number }[] };
      expect(moments.map((m) => [m.id, m.score])).toEqual([["d1", 0.31], ["k1", 0.29]]);
      expect(asked[0]).toMatchObject({ text: "a man with a box", cameras: ["back_yard"], k: 200 });
      expect(asked[0].before - asked[0].after).toBeCloseTo(2 * 86400, 0);
      expect((await post({ q: "x" })).status).toBe(400);
      expect((await post({ q: "dog", camera: "garage" })).status).toBe(400);
      fail = true;
      expect((await post({ q: "dog" })).status).toBe(503);
    } finally {
      server.close();
    }
  });

  it("finds more like a moment from its key close-up, leaving the moment itself out", async () => {
    const { dir } = fixture();
    const cfg = config(dir);
    const src = detectorSource({ config: cfg, zones: new ZoneStore(null), reviewed: new ReviewedStore(null), now: () => NOW });
    const asked: string[] = [];
    let indexed = true;
    const search = (async () => []) as SearchFn;
    search.similar = async (q) => {
      asked.push(q.id);
      return indexed
        ? [
            { id: "d1", camera: "back_yard", start: NOW - 300, score: 0.9 }, // the same moment: left out
            { id: "k1", camera: "kitchen", start: NOW - 100, score: 0.8 },
          ]
        : null;
    };
    const { app } = createApp({ config: cfg, source: src, search });
    const server = await listenLocal(app);
    const get = (id: string) => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/moments/${id}/similar`);
    try {
      const r = await get("d1");
      expect(r.status).toBe(200);
      const { moments } = (await r.json()) as { moments: { id: string; score: number }[] };
      expect(moments.map((m) => [m.id, m.score])).toEqual([["k1", 0.8]]);
      expect(["d1", "p1"]).toContain(asked[0]); // the moment's key track
      indexed = false;
      expect((await get("d1")).status).toBe(409);
      expect((await get("nope")).status).toBe(404);
    } finally {
      server.close();
    }
  });
});
