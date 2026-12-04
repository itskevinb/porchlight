import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Config } from "../src/config.js";
import { EventLog } from "../src/eventlog.js";
import { isAlert, type AlertRule, type Track } from "../src/grouping.js";
import { ReviewedStore } from "../src/reviewed.js";
import { detectorSource } from "../src/source.js";
import { CameraZones, Zone, ZoneStore } from "../src/zones.js";

// Lines and directions (zone kind "line"): a track that crosses an alert line the way it counts is an alert.

const NOW = 1_792_090_000;
const tr = (over: Partial<Track> = {}): Track => ({
  id: "t", camera: "front_porch", label: "person", start: 1, end: 2, score: 0.8, box: [0.1, 0.1, 0.2, 0.3], zones: [], ...over,
});
const walk = { id: "front_walk", kind: "line", name: "Front walk", points: [[0.1, 0.6], [0.9, 0.6]], labels: [], alert: true, direction: "right" };
const porch = { id: "porch", kind: "zone", name: "Porch", points: [[0, 0.5], [1, 0.5], [1, 1]], labels: [], alert: true };

describe("line schema", () => {
  it("a line is exactly 2 points; zones and masks still need 3", () => {
    expect(Zone.safeParse(walk).success).toBe(true);
    expect(Zone.safeParse({ ...walk, points: [[0, 0], [1, 1], [1, 0]] }).success).toBe(false);
    expect(Zone.safeParse({ ...walk, points: [[0, 0]] }).success).toBe(false);
    expect(Zone.safeParse({ ...porch, points: [[0, 0], [1, 1]] }).success).toBe(false);
    expect(Zone.safeParse({ ...porch, kind: "mask", points: [[0, 0], [1, 1]] }).success).toBe(false);
    expect(Zone.safeParse({ ...porch, points: [[0, 0], [1, 1], [1, 0]] }).success).toBe(true);
    expect(Zone.safeParse({ ...walk, direction: "up" }).success).toBe(false);
  });

  it("direction is optional (absent = both) and zones get no direction added", () => {
    const { direction: _, ...both } = walk;
    expect(Zone.parse(both).direction).toBeUndefined();
    expect(Zone.parse(porch)).not.toHaveProperty("direction");
    expect(CameraZones.safeParse([porch, walk]).success).toBe(true);
  });

  it("a zones.json from before lines still loads unchanged", () => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), "porchlight-lines-")), "zones.json");
    const old = { cameras: { front_porch: [{ ...porch, minSize: 0, dwellSeconds: 10, sensitivity: "normal" }] } };
    writeFileSync(file, JSON.stringify(old));
    const zs = new ZoneStore(file);
    expect(zs.get("front_porch")).toEqual(old.cameras.front_porch);
    expect(zs.alertLines("front_porch")).toEqual({});
    zs.set("front_porch", zs.get("front_porch"));
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(old);
  });

  it("lines are never alert zones or dwell zones", () => {
    const zs = new ZoneStore(null);
    zs.set("front_porch", CameraZones.parse([porch, { ...walk, dwellSeconds: 10 }, { ...walk, id: "side", alert: false, labels: ["car"] }]));
    expect(zs.alertZones("front_porch")).toEqual(["porch"]);
    expect(zs.dwell("front_porch")).toEqual({});
    expect(zs.alertLines("front_porch")).toEqual({ front_walk: [] });
    expect([...zs.lines("front_porch")].sort()).toEqual(["front_walk", "side"]);
  });
});

describe("isAlert with lines", () => {
  const rule: AlertRule = { labels: ["person", "car"], zones: ["porch"], lines: { front_walk: [] } };

  it("crossing an alert line alerts, even outside every alert zone", () => {
    expect(isAlert(tr(), rule)).toBe(false);
    expect(isAlert(tr({ crossed: ["front_walk"] }), rule)).toBe(true);
    expect(isAlert(tr({ crossed: ["other_line"] }), rule)).toBe(false); // not an alert line (or deleted)
  });

  it("what already alerted still alerts", () => {
    expect(isAlert(tr({ zones: ["porch"] }), rule)).toBe(true);
    expect(isAlert(tr({ zones: ["porch"] }), { ...rule, lines: {} })).toBe(true);
    expect(isAlert(tr(), { labels: ["person"], zones: [] })).toBe(true); // no zones, no lines: anywhere
    expect(isAlert(tr(), { labels: ["person"], zones: [], lines: {} })).toBe(true);
  });

  it("only alert lines and no alert zones: only a crossing alerts", () => {
    const onlyLine: AlertRule = { labels: ["person"], zones: [], lines: { front_walk: [] } };
    expect(isAlert(tr({ zones: ["porch"] }), onlyLine)).toBe(false);
    expect(isAlert(tr({ crossed: ["front_walk"] }), onlyLine)).toBe(true);
  });

  it("the camera's alert labels and the line's labels both count", () => {
    expect(isAlert(tr({ label: "dog", crossed: ["front_walk"] }), rule)).toBe(false); // dogs don't alert here
    const cars: AlertRule = { ...rule, lines: { front_walk: ["car"] } };
    expect(isAlert(tr({ crossed: ["front_walk"] }), cars)).toBe(false);
    expect(isAlert(tr({ label: "car", crossed: ["front_walk"] }), cars)).toBe(true);
  });
});

function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "porchlight-lines-src-"));
  mkdirSync(path.join(dir, "events"));
  const day = path.join(dir, "events", "2026-10-15.jsonl");
  const rec = (o: object) => appendFileSync(day, JSON.stringify(o) + "\n");
  return { dir, rec };
}

const config = (dir: string): Config => ({
  port: 0, go2rtcUrl: "http://g.invalid", webDir: "/x", stateDir: dir, recordingsDir: path.join(dir, "rec"),
  detectDir: dir, momentGapSeconds: 30,
  claude: { model: "m", maxPerHour: 0 }, ask: { model: "m", days: 7, maxLines: 100, maxPerHour: 0, timeZone: "UTC" },
  cameras: [
    { id: "front_porch", name: "Front porch", live: { tile: "a", full: "a" }, indoor: false, describe: true, alerts: { labels: ["person"] }, onlyInZones: [] },
  ],
});

describe("crossings from the detector", () => {
  const base = { camera: "front_porch", label: "person", box: [0.4, 0.3, 0.5, 0.7], score: 0.9 };

  it("a crossing in a zones record makes the open moment an alert now, and the moment says which line", async () => {
    const { dir, rec } = fixture();
    const zones = new ZoneStore(null);
    zones.set("front_porch", CameraZones.parse([porch, walk]));
    const src = detectorSource({ config: config(dir), zones, reviewed: new ReviewedStore(null), now: () => NOW });
    const visit = async () => (await src.list({ after: NOW - 3600, limit: 10, cameras: config(dir).cameras }))[0]!;
    rec({ type: "start", id: "w1", start: NOW - 20, ...base, zones: [], current: [], dwelled: [] });
    expect(await visit()).toMatchObject({ severity: "detection" });
    expect((await visit()).crossed).toBeUndefined();
    rec({ type: "zones", id: "w1", start: NOW - 20, at: NOW - 10, ...base, zones: [], current: [], dwelled: [], crossed: ["front_walk"] });
    expect(await visit()).toMatchObject({ severity: "alert", end: null, crossed: ["front_walk"], zones: [] });
    rec({ type: "zones", id: "w1", start: NOW - 20, at: NOW - 8, ...base, zones: [], current: [], dwelled: [] }); // no crossed: kept
    expect(new EventLog(dir).tracks(NOW - 3600, NOW)[0]?.crossed).toEqual(["front_walk"]);
    rec({ type: "end", id: "w1", start: NOW - 20, end: NOW - 5, ...base, zones: [], current: [], dwelled: [], crossed: ["front_walk"] });
    expect(await visit()).toMatchObject({ severity: "alert", crossed: ["front_walk"], end: NOW - 5 });
  });

  it("a car outside every zone counts on an onlyInZones camera once it crossed a line", async () => {
    const { dir, rec } = fixture();
    const cfg = config(dir);
    cfg.cameras[0] = { ...cfg.cameras[0]!, alerts: { labels: ["person", "car"] }, onlyInZones: ["car"] };
    const zones = new ZoneStore(null);
    zones.set("front_porch", CameraZones.parse([porch, { ...walk, labels: ["car"] }]));
    const src = detectorSource({ config: cfg, zones, reviewed: new ReviewedStore(null), now: () => NOW });
    const car = { ...base, label: "car" };
    rec({ type: "end", id: "street", start: NOW - 300, end: NOW - 290, ...car, zones: [], current: [], dwelled: [] });
    rec({ type: "end", id: "in", start: NOW - 100, end: NOW - 80, ...car, zones: [], current: [], dwelled: [], crossed: ["front_walk"] });
    const ms = await src.list({ after: NOW - 3600, limit: 10, cameras: cfg.cameras });
    expect(ms.map((m) => [m.id, m.severity, m.crossed])).toEqual([["in", "alert", ["front_walk"]]]);
  });

  it("a crossing of a deleted or non-alert line isn't shown and doesn't alert", async () => {
    const { dir, rec } = fixture();
    const zones = new ZoneStore(null);
    zones.set("front_porch", CameraZones.parse([porch, { ...walk, alert: false }]));
    const src = detectorSource({ config: config(dir), zones, reviewed: new ReviewedStore(null), now: () => NOW });
    rec({ type: "end", id: "w2", start: NOW - 20, end: NOW - 5, ...base, zones: [], current: [], dwelled: [], crossed: ["front_walk", "gone"] });
    const [m] = await src.list({ after: NOW - 3600, limit: 10, cameras: config(dir).cameras });
    expect(m).toMatchObject({ severity: "detection", crossed: ["front_walk"] });
  });
});
