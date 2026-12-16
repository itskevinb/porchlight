import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { approachFacts, approachOf, approachOfAll, hasLeft, houseSize, type PathPoint } from "../src/approach.js";
import type { Config } from "../src/config.js";
import { prompt } from "../src/describer.js";
import { EventLog } from "../src/eventlog.js";
import type { Track } from "../src/grouping.js";
import { ReviewedStore } from "../src/reviewed.js";
import { detectorSource } from "../src/source.js";
import { VerdictStore } from "../src/verdicts.js";
import { createVerifier } from "../src/verifier.js";
import { Zone, ZoneStore } from "../src/zones.js";
import { listenLocal } from "./listen.js";
import type { AddressInfo } from "node:net";

const T0 = 1_792_090_000;
const porch = Zone.parse({ id: "porch", name: "Porch", points: [[0, 0.7], [0.7, 0.7], [0.7, 1], [0, 1]], labels: ["person"], alert: true, minSize: 0.3 });
const house = houseSize([porch])!;

/** A person with these heights, a third of a second apart unless `step` says otherwise; feet on the street unless `y`. */
const walk = (heights: number[], o: { step?: number; y?: number; open?: boolean } = {}): Track => {
  const step = o.step ?? 0.5;
  const pts = heights.map((h, i): PathPoint => [i * step, 0.5 - i * 0.01, o.y ?? 0.6, h]);
  const box = (h: number): Track["box"] => [0.45, 0.6 - h, 0.55, 0.6];
  return {
    id: "p", camera: "porch_cam", label: "person", start: T0, end: o.open ? null : T0 + (heights.length - 1) * step, score: 0.9,
    box: box(Math.max(...heights)), startBox: box(heights[0]), zones: [], path: pts,
  };
};
const label = (t: Track) => approachOf(t, house)!.label;

describe("approach check", () => {
  it("someone walking past on the street is passing by", () => {
    expect(label(walk([0.12, 0.13, 0.12, 0.11, 0.12, 0.13, 0.12]))).toBe("passing");
    expect(label(walk([0.12, 0.13, 0.12, 0.11, 0.12, 0.13, 0.12], { step: 2, open: true }))).toBe("passing");
    // a visitor can stay this small for 10 s on the way: not said while they are still in view
    expect(label(walk([0.12, 0.13, 0.12, 0.11, 0.12, 0.13, 0.12], { open: true }))).toBe("unknown");
    // along the street towards the camera's side: bigger, but never near
    expect(label(walk([0.06, 0.07, 0.08, 0.09, 0.1, 0.11, 0.12]))).toBe("passing");
  });

  it("someone who starts small and walks up goes from unknown to coming to at the door", () => {
    const hs = [0.14, 0.14, 0.15, 0.17, 0.19, 0.21, 0.23, 0.25, 0.28, 0.33, 0.4, 0.5, 0.6];
    const seen = hs.map((_, i) => label(walk(hs.slice(0, i + 1), { open: true })));
    expect([...new Set(seen)]).toEqual(["unknown", "coming", "at_door"]); // never "passing" on the way
    expect(approachOf(walk(hs), house)).toMatchObject({ label: "at_door", house: 0.3 });
  });

  it("a passer-by label is taken back when they turn up the walk after all", () => {
    const street = Array<number>(8).fill(0.13);
    expect(label(walk(street, { step: 2, open: true }))).toBe("passing");
    expect(label(walk([...street, 0.16, 0.18, 0.21, 0.24, 0.26], { step: 2, open: true }))).toBe("coming");
  });

  it("someone already at the door when first seen is at the door at once", () => {
    expect(label(walk([0.7], { open: true }))).toBe("at_door");
    expect(hasLeft(approachOf(walk([0.8, 0.75, 0.6, 0.55, 0.6]), house)!)).toBe(false); // bending down isn't leaving
  });

  it("someone leaving the house stays at the door, marked as having left, never passing by", () => {
    const a = approachOf(walk([0.7, 0.65, 0.5, 0.4, 0.3, 0.22, 0.17, 0.15, 0.14]), house)!;
    expect(a).toMatchObject({ label: "at_door", first: 0.65 });
    expect(hasLeft(a)).toBe(true);
    // crouching or half hidden with their feet still in the zone isn't walking off
    const crouched = walk([0.7, 0.7, 0.5, 0.5, 0.28, 0.28, 0.28], { y: 0.9, open: true });
    expect(approachOf(crouched, house)!.label).toBe("at_door");
    expect(hasLeft(approachOf(crouched, house)!)).toBe(false);
    // picked up only once they were on the walk: near and shrinking, so it can't say
    expect(label(walk([0.27, 0.26, 0.23, 0.2, 0.17, 0.15, 0.14]))).toBe("unknown");
    expect(label(walk([0.19, 0.18, 0.16, 0.14, 0.13, 0.12, 0.11]))).toBe("unknown");
    // standing at a car in the driveway
    expect(label(walk(Array<number>(12).fill(0.18)))).toBe("unknown");
    // someone far off getting smaller still only passed by
    expect(label(walk([0.12, 0.11, 0.1, 0.09, 0.08, 0.08, 0.08]))).toBe("passing");
  });

  it("too short to tell is unknown, open or ended", () => {
    expect(label(walk([0.12, 0.12, 0.12]))).toBe("unknown");
    expect(label(walk([0.12], { open: true }))).toBe("unknown");
  });

  it("one bad box decides nothing", () => {
    expect(label(walk([0.12, 0.12, 0.5, 0.12, 0.12, 0.12, 0.12]))).toBe("passing");
  });

  it("a small box standing on the porch is never passing by (crouching, half hidden)", () => {
    expect(label(walk(Array<number>(8).fill(0.12), { y: 0.9 }))).toBe("unknown");
    // (so a person zone that also covers the street never says it at all: deploy/README.md)
    const wide = houseSize([{ ...porch, points: [[0, 0], [1, 0], [1, 1], [0, 1]] }])!;
    expect(approachOf(walk(Array<number>(8).fill(0.12)), wide)!.label).toBe("unknown");
    // nor when only part of the visit was on it, and the last point is off it again
    const t = walk(Array<number>(8).fill(0.12));
    t.path![3] = [t.path![3][0], 0.5, 0.9, 0.12];
    expect(label(t)).toBe("unknown");
  });

  it("with two such zones the largest size is the house, and the far one is never passing by", () => {
    const gate = { ...porch, id: "gate", minSize: 0.1, points: [[0.8, 0.5], [1, 0.5], [1, 0.7], [0.8, 0.7]] as [number, number][] };
    for (const zones of [[porch, gate], [gate, porch]]) {
      const both = houseSize(zones)!;
      expect(both.size).toBe(0.3);
      const street = walk(Array<number>(8).fill(0.12));
      expect(approachOf(street, both)!.label).toBe("passing"); // not "at the door" for being as big as someone at the gate
      expect(approachOf({ ...street, path: street.path!.map(([t, , y, h]): PathPoint => [t, 0.9, y, h]) }, both)!.label).toBe("unknown");
      expect(approachOf(walk([0.7, 0.7, 0.7]), both)!.label).toBe("at_door");
    }
  });

  it("a small camera move changes no label", () => {
    const moved = (t: Track): Track => ({ ...t, path: t.path!.map(([s, x, y, h]): PathPoint => [s, x + 0.05, y - 0.08, h * 0.95]) });
    for (const t of [walk(Array<number>(8).fill(0.13)), walk([0.15, 0.16, 0.18, 0.21, 0.25, 0.27]), walk([0.7, 0.7, 0.65])]) expect(label(moved(t))).toBe(label(t));
  });

  it("old events (start and best box only) still get a label", () => {
    const old = (first: number, best: number, seconds: number): Track => {
      const { path: _, ...t } = walk([first, best]);
      return { ...t, end: T0 + seconds };
    };
    expect(label(old(0.16, 0.7, 12))).toBe("at_door");
    expect(label(old(0.12, 0.12, 4))).toBe("passing");
    expect(label(old(0.12, 0.12, 1))).toBe("unknown");
    expect(label({ ...old(0.7, 0.7, 3), startBox: undefined })).toBe("at_door");
  });

  it("is off without an alert zone for people with a minSize, and for anything but a person", () => {
    expect(houseSize([])).toBeNull();
    expect(houseSize([{ ...porch, minSize: 0 }])).toBeNull();
    expect(houseSize([{ ...porch, alert: false }])).toBeNull();
    expect(houseSize([{ ...porch, labels: ["car"] }])).toBeNull();
    expect(houseSize([{ ...porch, kind: "mask" }])).toBeNull();
    expect(approachOf(walk([0.7]), null)).toBeNull();
    expect(approachOf({ ...walk([0.7]), label: "dog" }, house)).toBeNull();
  });

  it("thresholds follow the zone's size", () => {
    const far = houseSize([{ ...porch, minSize: 0.1 }])!;
    expect(approachOf(walk([0.12, 0.12, 0.12]), far)!.label).toBe("at_door");
  });

  it("a moment has the label of the person who got closest, and only counts as left when nobody stayed", () => {
    const passer = walk(Array<number>(8).fill(0.12));
    const left = walk([0.7, 0.6, 0.4, 0.2, 0.15, 0.14]);
    const stayed = walk([0.7, 0.7, 0.7]);
    expect(approachOfAll([passer, stayed], house)!.label).toBe("at_door");
    expect(hasLeft(approachOfAll([left, stayed], house)!)).toBe(false);
    expect(hasLeft(approachOfAll([passer, left], house)!)).toBe(true);
    expect(approachOfAll([{ ...passer, label: "car" }], house)).toBeNull();
  });

  it("a passer-by never hides someone nearer in the same moment, even one it can't label", () => {
    const passer = walk(Array<number>(8).fill(0.12));
    const all = (other: Track) => [[passer, other], [other, passer]].map((ts) => approachOfAll(ts, house)!.label);
    expect(all(walk(Array<number>(12).fill(0.18)))).toEqual(["unknown", "unknown"]); // in the driveway
    expect(all(walk(Array<number>(8).fill(0.14), { y: 0.9 }))).toEqual(["unknown", "unknown"]); // crouched on the porch
    expect(all(walk([0.12, 0.12, 0.13], { open: true }))).toEqual(["unknown", "unknown"]); // still in view: not known yet
    expect(all(walk([0.25, 0.25, 0.25], { open: true }))).toEqual(["unknown", "unknown"]); // a visitor whose track broke
    expect(all(walk([0.12, 0.12, 0.12]))).toEqual(["passing", "passing"]); // seen for a second, far off: says nothing
    expect(all(walk([0.15, 0.2, 0.24, 0.26, 0.26]))).toEqual(["coming", "coming"]);
  });

  it("takes the height two detections in a row had from the detector, and neighbours only without it", () => {
    const t = walk([0.12, 0.12, 0.5, 0.5, 0.12, 0.12, 0.12]); // in a thinned path the two can be seconds apart
    expect(label({ ...t, held: 0.13 })).toBe("passing");
    expect(label({ ...t, held: 0.5 })).toBe("at_door");
    expect(label(t)).toBe("at_door");
    expect(label({ ...walk([0.7]), held: 0 })).toBe("at_door"); // one detection so far: nothing to hold
  });
});

// The detector's real TrackPath, run for thousands of tracks at once and read by approachOf: a thinned path once lost a
// short visit to the door (PR 89 review), and only at some timings. The image's web build has no services folder.
const CORE = path.resolve(import.meta.dirname, "../../../services/detect");
const DRIVER = `
import json, sys
try:
    import numpy
except ImportError:  # detect_core needs it for the model's boxes, not for paths
    from unittest.mock import MagicMock
    sys.modules["numpy"] = MagicMock()
sys.path.insert(0, sys.argv[1])
from detect_core import TrackPath
out = []
for track in json.load(sys.stdin):
    p = TrackPath()
    seen = []
    for i, (t, h) in enumerate(track):
        p.add((0.45, 0.6 - h, 0.55, 0.6), t)
        if i == 2 or i > 2 and p.due():
            p.tell()
            seen.append([t, p.out(), p.held()])
    out.append({"path": p.out(), "held": p.held(), "records": seen})
json.dump(out, sys.stdout)
`;
type Seen = { path: PathPoint[]; held: number; records: [number, PathPoint[], number][] };

describe.skipIf(!existsSync(path.join(CORE, "detect_core.py")))("a visit to the door in a long track", { timeout: 60_000 }, () => {
  /** Detections of someone whose height follows `legs` ([seconds, height at its end]), from 0.12; seeded jitter. */
  const track = (legs: [number, number][], seed: number): [number, number][] => {
    let x = seed * 7919 + 1;
    const rnd = () => (x = (x * 48271) % 2147483647) / 2147483647;
    const fps = 2 + 2 * rnd();
    const out: [number, number][] = [];
    let t = rnd();
    let from = 0;
    let h0 = 0.12;
    for (const [len, h1] of legs) {
      for (; t < from + len; t += (0.9 + 0.2 * rnd()) / fps) out.push([1000 + t, (h0 + ((h1 - h0) * (t - from)) / len) * (0.97 + 0.06 * rnd())]);
      from += len;
      h0 = h1;
    }
    return out;
  };
  const run = (tracks: [number, number][][]): Seen[] => {
    const r = spawnSync("python3", ["-c", DRIVER, CORE], { input: JSON.stringify(tracks), maxBuffer: 1 << 28, encoding: "utf8" });
    expect(r.stderr).toBe("");
    return JSON.parse(r.stdout) as Seen[];
  };
  const as = (p: PathPoint[], held: number, open: boolean): Track => ({ ...walk([0.12], { open }), end: open ? null : T0 + p.at(-1)![0], path: p, held });
  const many = (legs: (k: number) => [number, number][]) => Array.from({ length: 300 }, (_, k) => track(legs(k), k));
  const all = (tracks: [number, number][][], want: string) => {
    const got = run(tracks);
    expect(got.map((g) => label(as(g.path, g.held, false))).filter((l) => l !== want)).toEqual([]);
    return got;
  };
  const hold = 0.01; // a leg this short is a jump

  it("4 s at the door, then 40 s more in view, at any timing", () => {
    const got = all(many((k) => [[8 + (k % 10) * 0.37, 0.55], [4, 0.55], [6, 0.13], [40 + (k % 7), 0.13]]), "at_door");
    // once said it is never taken back while they are still in view
    for (const { records } of got) {
      const ls = records.map(([, p, held]) => label(as(p, held, true)));
      expect(ls.slice(ls.indexOf("at_door")).every((l) => l === "at_door")).toBe(true);
      expect(ls).toContain("at_door");
      expect(Math.max(...records.map(([, p]) => p.length))).toBeLessThanOrEqual(20);
    }
  });

  it("3 s at the door inside a two-minute track, at any timing", () => {
    all(many((k) => [[60 + k * 0.11, 0.12], [hold, 0.5], [3, 0.5], [hold, 0.12], [60, 0.12]]), "at_door");
  });

  it("after minutes of pacing in the street the visit still shows while they are in view", () => {
    const pacing = (k: number) => Array.from({ length: 50 + (k % 80) }, (_, i): [number, number] => [3, i % 2 ? 0.1 : 0.15]);
    for (const { records } of run(many((k) => [...pacing(k), [4, 0.55], [40, 0.55]]))) {
      const [, p, held] = records.at(-1)!;
      expect(label(as(p, held, true))).toBe("at_door");
    }
  });

  it("several separate bad boxes are not a visit either", () => {
    for (const every of [5, 10, 30, 100]) {
      // about one box in `every` is freak, never two in a row
      const tracks = many(() => [[60, 0.12]]).map((t, k) => {
        let x = k + 1;
        let last = false;
        return t.map(([at, h]): [number, number] => {
          x = (x * 48271) % 2147483647;
          last = !last && x % every === 0;
          return [at, last ? 0.5 : h];
        });
      });
      expect(run(tracks).map((g) => label(as(g.path, g.held, false))).filter((l) => l === "at_door")).toEqual([]);
    }
  });

  it("one bad box in a two-minute track is still not a visit", () => {
    all(many(() => [[120, 0.12]]).map((t, k) => t.map(([at, h], i): [number, number] => [at, i === 40 + k ? 0.5 : h])).filter((t, k) => t.length > 45 + k), "passing");
  });
});

describe("Claude's prompt", () => {
  const base = { label: "person", score: 0.8, cameraNote: "the front porch" };
  const told = (t: Track, pictured = 0.13) => prompt({ ...base, approach: { ...approachOf(t, house)!, pictured } });
  const NOT_YET = "Which way it is going is not known yet";
  const street = (seconds: number, open: boolean) => walk(Array<number>(seconds + 1).fill(0.12), { step: 1, open });

  it("gives the measurement, as one that may be wrong, of what is outlined and not of a person", () => {
    const p = told(street(12, false));
    expect(p).toContain("A measurement of what is outlined, which may be wrong");
    expect(p).toContain("nothing about whether it is real");
    expect(p).toContain("it is 13% of the picture's height here; a person at the house is 30% or more");
    expect(p).toContain("It was 12% when first seen and 12% at the latest look, 12 s later");
    expect(p).toContain("If it is a person, this suggests they went by without coming near");
    expect(p).toContain("go by the pictures");
    expect(p).not.toMatch(/\bbox\b/); // Claude reads "box" as a cardboard box
    expect(told(walk([0.15, 0.16, 0.2, 0.24, 0.26]))).toContain('this suggests they are coming up to the house ("walking up to the house")');
    expect(told(walk([0.7, 0.7, 0.7]), 0.7)).toContain("this suggests they are, or were earlier in this visit, at the house. Say so only if the pictures agree");
  });

  it("never offers a direction before the path shows one: the words can become the push at the door", () => {
    const early = [
      walk([0.12], { open: true }), walk([0.12, 0.12, 0.12], { open: true }), // when Claude is normally asked
      street(30, true), // in view: can still turn up the walk
      street(4, false), // lost by the tracker: can be a visitor
      walk([0.12, 0.13, 0.15, 0.16], { open: true }),
    ];
    for (const p of [...early.map((t) => told(t)), told(street(12, false), 0.5)]) { // or a picture that disagrees
      expect(p).toContain(NOT_YET);
      expect(p).not.toMatch(/on the street|went by|walking up|suggests/);
    }
  });

  it("is word for word the same without one", () => {
    const a = { ...approachOf(walk([0.7]), house)!, pictured: 0.7 };
    expect(prompt({ ...base, approach: a }).replace(`${approachFacts(a, 0.7)} `, "")).toBe(prompt(base));
    expect(prompt(base)).not.toContain("measurement");
  });
});

describe("from the detector's events to the moment and to Claude", () => {
  function setup(zones: unknown[], hushedTrack?: (id: string) => boolean) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "approach-"));
    const day = new Date(T0 * 1000).toISOString().slice(0, 10);
    mkdirSync(path.join(dir, "events"));
    mkdirSync(path.join(dir, "snapshots", day), { recursive: true });
    for (const s of ["", "-crop"]) writeFileSync(path.join(dir, "snapshots", day, `p${s}.jpg`), "jpg");
    writeFileSync(path.join(dir, "zones.json"), JSON.stringify({ cameras: { porch_cam: zones } }));
    const camera = { id: "porch_cam", name: "Porch", live: { tile: "a", full: "a" }, indoor: false, describe: true, alerts: { labels: ["person"] }, onlyInZones: [], detect: { stream: "a" } };
    const config = { cameras: [camera], detectDir: dir, recordingsDir: dir, stateDir: dir, momentGapSeconds: 30, webDir: dir, go2rtcUrl: "http://127.0.0.1:1" } as unknown as Config;
    const write = (r: object) => appendFileSync(path.join(dir, "events", `${day}.jsonl`), `${JSON.stringify({ id: "p", camera: "porch_cam", label: "person", start: T0, ...r })}\n`);
    let now = T0 + 1;
    const zoneStore = new ZoneStore(path.join(dir, "zones.json"));
    const source = detectorSource({ config, zones: zoneStore, reviewed: new ReviewedStore(null), log: new EventLog(dir), now: () => now, hushedTrack });
    const list = async () => (await source.list({ after: T0 - 60, limit: 10, cameras: config.cameras }))[0];
    return { config, source, zoneStore, write, list, day, at: (t: number) => (now = t) };
  }
  const start = (day: string, path?: number[][]) => ({ type: "start", score: 0.8, box: [0.5, 0.45, 0.55, 0.6], zones: [], snapshot: `${day}/p.jpg`, ...(path ? { path } : {}) });

  it("the label changes as path records come in, and changes nothing else about the moment", async () => {
    const s = setup([porch]);
    s.write(start(s.day, [[0, 0.5, 0.6, 0.15]]));
    const first = await s.list();
    expect(first.approach).toEqual({ label: "unknown" });
    expect((await s.source.verifyInput(first))!.approach).toMatchObject({ label: "unknown", house: 0.3 });
    s.at(T0 + 6);
    s.write({ type: "path", at: T0 + 6, path: [[0, 0.5, 0.6, 0.15], [2, 0.5, 0.62, 0.17], [4, 0.5, 0.65, 0.21], [5, 0.5, 0.66, 0.24], [6, 0.5, 0.68, 0.26]] });
    const { approach, ...rest } = await s.list();
    expect(approach).toEqual({ label: "coming" });
    const { approach: _, ...before } = first;
    expect(rest).toEqual(before); // still no alert: the label gates nothing
    s.write({ type: "path", at: T0 + 7, path: "junk" }); // ignored
    s.write({ type: "path", at: T0 + 7, path: [[0, 0.5, null, 0.9]] });
    expect((await s.list()).approach).toEqual({ label: "coming" });
  });

  it("someone Claude said isn't real never gives the moment its label", async () => {
    const hushed = new Set<string>();
    const s = setup([porch], (id) => hushed.has(id));
    const street = [0, 1, 2, 3, 4].map((t) => [t, 0.5, 0.6, 0.12]);
    s.write({ ...start(s.day, street), id: "real" });
    s.write({ ...start(s.day, street), type: "end", end: T0 + 4, id: "real" });
    s.write({ ...start(s.day, [[0, 0.3, 0.9, 0.6]]), id: "statue" });
    expect((await s.list()).approach).toEqual({ label: "at_door" });
    hushed.add("statue");
    expect((await s.list()).approach).toEqual({ label: "passing" });
    hushed.add("real");
    expect(await s.list()).not.toHaveProperty("approach");
  });

  it("an end record with a shorter path (a detector rolled back to before paths) keeps the longer one", async () => {
    const s = setup([porch]);
    s.write(start(s.day, [[0, 0.5, 0.6, 0.12]]));
    s.write({ type: "path", at: T0 + 6, path: [[0, 0.5, 0.6, 0.12], [5, 0.5, 0.9, 0.6], [6, 0.5, 0.9, 0.6]] });
    s.write({ ...start(s.day, [[0, 0.5, 0.6, 0.12]]), type: "end", end: T0 + 6, orphaned: true });
    expect((await s.list()).approach).toEqual({ label: "at_door" });
  });

  it("reads the held height with the path it came with", async () => {
    const s = setup([porch]);
    const far = [0, 1, 2].map((t) => [t, 0.5, 0.6, 0.12]);
    const freak = [...far, [10, 0.5, 0.6, 0.5], [20, 0.5, 0.6, 0.5], [21, 0.5, 0.6, 0.12], [22, 0.5, 0.6, 0.12], [23, 0.5, 0.6, 0.12]];
    s.at(T0 + 23);
    s.write({ ...start(s.day, far), held: 0.12 });
    s.write({ type: "path", at: T0 + 23, path: freak, held: 0.12 });
    expect((await s.list()).approach).toEqual({ label: "passing" });
    s.write({ ...start(s.day, far), type: "end", end: T0 + 23, held: 0.12 }); // an older path: the longer one stays, with its own
    expect((await s.list()).approach).toEqual({ label: "passing" });
    s.write({ type: "path", at: T0 + 24, path: [...freak, [24, 0.5, 0.9, 0.6]], held: 0.55 });
    expect((await s.list()).approach).toEqual({ label: "at_door" });
  });

  it("a camera without the zone has no label and nothing new in the prompt", async () => {
    const s = setup([{ ...porch, minSize: 0 }]);
    s.write(start(s.day));
    const m = await s.list();
    expect(m).not.toHaveProperty("approach");
    expect(await s.source.verifyInput(m)).not.toHaveProperty("approach");
  });

  it("the verifier passes it on in one check, as before, and the app serves it except on a hushed moment", async () => {
    const s = setup([porch]);
    s.write(start(s.day, [[0, 0.5, 0.6, 0.15]]));
    const verdicts = new VerdictStore(null);
    const asked: unknown[] = [];
    const verifier = createVerifier({
      cameras: s.config.cameras, source: s.source, store: verdicts, maxPerHour: 10, waitSeconds: 0, now: () => T0 + 1, log: () => {},
      describer: { model: "t", describe: async (i) => (asked.push(i.approach), { is_real: true, actual: "person", description: "x" }) },
    });
    await verifier.tick();
    await verifier.tick();
    expect(asked).toEqual([expect.objectContaining({ label: "unknown", pictured: expect.closeTo(0.15) })]);
    const server = await listenLocal(createApp({ config: s.config, source: s.source, verdicts, zones: s.zoneStore } as Parameters<typeof createApp>[0]).app);
    const get = async () => (await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/moments/p`)).json() as { moment: Record<string, unknown> }).moment;
    try {
      expect((await get()).approach).toEqual({ label: "unknown" });
      verdicts.set("p", { ...verdicts.get("p")!, status: "hushed" });
      expect(await get()).not.toHaveProperty("approach");
    } finally {
      server.close();
    }
  });
});
