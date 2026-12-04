import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createAlarmAlerts } from "../src/alarms.js";
import type { CameraConfig } from "../src/config.js";
import { createNotifier, type NotifyPayload } from "../src/notifier.js";
import { createPause, nextPause, PauseBudget, pausedNow, STALE_S } from "../src/pause.js";
import { memorySource, moment } from "./memory-source.js";

const T = 1_792_700_000;
const cam = (id: string, pauseWhenHome: string[] = []) => ({ id, pauseWhenHome }) as unknown as CameraConfig;
const cameras = [cam("music_room", ["alex"]), cam("kitchen"), cam("both", ["alex", "sam"])];

describe("pausedNow", () => {
  it("pauses a camera only while every listed person is home", () => {
    const at = (p: Record<string, "home" | "away">) => pausedNow(cameras, (n) => p[n]);
    expect(at({ alex: "home" })).toEqual(["music_room"]);
    expect(at({ alex: "home", sam: "home" })).toEqual(["music_room", "both"]);
    expect(at({ alex: "away", sam: "home" })).toEqual([]);
  });
  it("never pauses on unknown presence", () => {
    expect(pausedNow(cameras, () => undefined)).toEqual([]);
  });
});

describe("nextPause", () => {
  it("opens a span when paused, keeps its start, closes it on resume", () => {
    const a = nextPause(undefined, ["music_room"], T);
    expect(a).toEqual({ at: T, paused: { music_room: T }, history: [] });
    const b = nextPause(a, ["music_room"], T + 15);
    expect(b.paused).toEqual({ music_room: T });
    const c = nextPause(b, [], T + 30);
    expect(c).toEqual({ at: T + 30, paused: {}, history: [{ camera: "music_room", from: T, to: T + 30 }] });
  });
  it("ends a stale file's open span at its heartbeat and starts a new one", () => {
    const old = { at: T, paused: { music_room: T - 600 }, history: [] };
    const n = nextPause(old, ["music_room"], T + STALE_S + 60);
    expect(n.history).toEqual([{ camera: "music_room", from: T - 600, to: T }]);
    expect(n.paused).toEqual({ music_room: T + STALE_S + 60 });
  });
  it("forgets history older than 14 days", () => {
    const old = { at: T, paused: {}, history: [{ camera: "music_room", from: T - 20 * 86400, to: T - 15 * 86400 }] };
    expect(nextPause(old, [], T + 10).history).toEqual([]);
  });
});

describe("createPause", () => {
  it("writes pause.json each tick and follows presence", () => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), "porchlight-pause-")), "pause.json");
    let t = T;
    let alex: "home" | "away" = "home";
    const logs: string[] = [];
    const p = createPause({ file, cameras, presenceOf: (n) => (n === "alex" ? alex : undefined), now: () => t, log: (m) => logs.push(m) });
    p.tick();
    expect(p.paused("music_room")).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8")).paused).toEqual({ music_room: T });
    t += 15;
    alex = "away";
    p.tick();
    expect(p.paused("music_room")).toBe(false);
    expect(JSON.parse(readFileSync(file, "utf8")).history).toEqual([{ camera: "music_room", from: T, to: T + 15 }]);
    expect(logs).toEqual(["music_room paused (home)", "music_room resumed"]);
  });
  it("picks up where the last run left off", () => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), "porchlight-pause-")), "pause.json");
    createPause({ file, cameras, presenceOf: () => "home", now: () => T }).tick();
    const logs: string[] = [];
    createPause({ file, cameras, presenceOf: () => "home", now: () => T + 20, log: (m) => logs.push(m) }).tick();
    expect(JSON.parse(readFileSync(file, "utf8")).paused).toEqual({ music_room: T, both: T });
    expect(logs).toEqual([]);
  });
});

// The indoor rule (2026-12): pauseMode all/any and pauseWhat watch/alerts, defaulting to the behaviour above.
describe("indoor rule", () => {
  const tmp = () => path.join(mkdtempSync(path.join(os.tmpdir(), "porchlight-pause-")), "pause.json");
  const kitchen = (over: Partial<CameraConfig>) => ({ id: "kitchen", pauseWhenHome: ["alex", "sam"], ...over }) as unknown as CameraConfig;

  it("defaults to today's: every listed person home, and the camera not watched or kept", () => {
    const at = (p: Record<string, "home" | "away">, c = kitchen({})) => pausedNow([c], (n) => p[n]);
    expect(at({ alex: "home" })).toEqual([]);
    expect(at({ alex: "home", sam: "home" })).toEqual(["kitchen"]);
    expect(pausedNow([kitchen({})], () => "home", "alerts")).toEqual([]);
    expect(at({ alex: "home", sam: "home" }, kitchen({ pauseMode: "all", pauseWhat: "watch" }))).toEqual(["kitchen"]);
    // and pause.json is exactly what it was: no new key while nothing is alerts-only
    const file = tmp();
    createPause({ file, cameras: [kitchen({})], presenceOf: () => "home", now: () => T }).tick();
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ at: T, paused: { kitchen: T }, history: [] });
  });

  it("any: one listed person home is enough; unknown presence still never pauses", () => {
    const c = kitchen({ pauseMode: "any" });
    expect(pausedNow([c], (n) => (n === "sam" ? "home" : "away"))).toEqual(["kitchen"]);
    expect(pausedNow([c], (n) => (n === "sam" ? "home" : undefined))).toEqual(["kitchen"]); // Sam is known home
    expect(pausedNow([c], () => undefined)).toEqual([]);
    expect(pausedNow([c], () => "away")).toEqual([]);
  });

  it("alerts: the camera stays watched and kept (not in paused or history) and only its pushes stop", () => {
    const file = tmp();
    let t = T;
    let home: "home" | "away" = "home";
    const logs: string[] = [];
    const cams = [kitchen({ pauseWhat: "alerts", pauseMode: "any" }), { id: "music_room", pauseWhenHome: ["alex"] } as unknown as CameraConfig];
    const p = createPause({ file, cameras: cams, presenceOf: (n) => (n === "alex" ? home : undefined), now: () => t, log: (m) => logs.push(m) });
    p.tick();
    const f = JSON.parse(readFileSync(file, "utf8"));
    expect(f.paused).toEqual({ music_room: T }); // what the detector and the recorder upkeep act on
    expect(f.quiet).toEqual({ kitchen: T });
    expect([p.paused("kitchen"), p.alertsPaused("kitchen"), p.alertsPaused("music_room"), p.alertsPaused("garage")]).toEqual([false, true, true, false]);
    t += 15;
    home = "away";
    p.tick();
    const g = JSON.parse(readFileSync(file, "utf8"));
    expect(g.quiet).toBeUndefined();
    expect(g.history).toEqual([{ camera: "music_room", from: T, to: T + 15 }]); // never a kitchen span: its footage stays
    expect(p.alertsPaused("kitchen")).toBe(false);
    expect(logs).toEqual(["music_room paused (home)", "kitchen alerts paused (home); still recording and detecting", "music_room resumed", "kitchen alerts resumed"]);
  });

  it("keeps an alerts pause's start across a restart", () => {
    const file = tmp();
    const cams = [kitchen({ pauseWhat: "alerts" })];
    createPause({ file, cameras: cams, presenceOf: () => "home", now: () => T }).tick();
    const logs: string[] = [];
    createPause({ file, cameras: cams, presenceOf: () => "home", now: () => T + 20, log: (m) => logs.push(m) }).tick();
    expect(JSON.parse(readFileSync(file, "utf8")).quiet).toEqual({ kitchen: T });
    expect(logs).toEqual([]);
  });

  it("silences the camera's alert pushes in the notifier, but never its smoke or CO alarms", async () => {
    const NOW = 1_800_000_000;
    const cam = { id: "kitchen", name: "Kitchen", live: { tile: "k", full: "k" }, indoor: true, describe: false, sound: true, notify: { labels: ["person", "smoke_alarm"] } } as unknown as CameraConfig;
    const sent: NotifyPayload[] = [];
    const logs: string[] = [];
    let paused = true;
    const n = createNotifier({
      publicUrl: "https://pl.example/", cooldownSeconds: 0, now: () => NOW, log: (m) => logs.push(m),
      channels: [async (p) => void sent.push(p)], paused: () => paused,
    });
    const person = moment({ id: "m1", cameraId: "kitchen", start: NOW - 5, end: null, severity: "alert", objects: ["person"] });
    expect(await n.onDetection(person, cam, "person")).toBeNull();
    expect(logs).toEqual(["kitchen m1: not pushed (paused while someone is home)"]);
    const alarm = moment({ id: "a1", cameraId: "kitchen", start: NOW - 5, end: null, severity: "alert", objects: ["smoke_alarm"] });
    expect(await n.onDetection(alarm, cam, "smoke_alarm")).not.toBeNull(); // the notifier never holds an alarm back
    paused = false;
    expect(await n.onDetection(person, cam, "person")).not.toBeNull();
    // and the urgent alarm push (alarms.ts) knows nothing of pauses: it goes out whatever the camera's pause says
    const urgent: NotifyPayload[] = [];
    const a = createAlarmAlerts({
      cameras: [{ ...cam, pauseWhenHome: ["alex"], pauseWhat: "alerts" } as CameraConfig],
      source: memorySource([alarm]), send: async (p) => void urgent.push(p), publicUrl: "https://pl.example/", now: () => NOW, log: () => {},
    });
    expect(await a.tick()).toBe(1);
    expect(urgent[0]).toMatchObject({ camera: "kitchen", label: "smoke_alarm" });
  });
});

describe("timed pauses (/api/v1 pause scope)", () => {
  const setup = (home: Record<string, "home" | "away"> = {}) => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), "porchlight-timed-")), "pause.json");
    let now = T;
    const make = () => createPause({ file, cameras, presenceOf: (n) => home[n], now: () => now, log: () => {} });
    return { file, make, at: (t: number) => (now = T + t), read: () => JSON.parse(readFileSync(file, "utf8")) };
  };

  it("an alerts pause: quiet, not paused; it ends by itself at its time", () => {
    const s = setup();
    const p = s.make();
    const st = p.pauseFor("kitchen", 10, "HomeHub (API key)");
    expect(st).toEqual({ camera: "kitchen", paused: "alerts", why: "timed", until: T + 600, by: "HomeHub (API key)" });
    expect(p.alertsPaused("kitchen")).toBe(true);
    expect(p.paused("kitchen")).toBe(false);
    expect(s.read()).toMatchObject({ paused: {}, quiet: { kitchen: T }, manual: { kitchen: { from: T, until: T + 600 } } });
    s.at(601);
    p.tick();
    expect(p.alertsPaused("kitchen")).toBe(false);
    expect(s.read().manual).toBeUndefined();
    expect(p.status("kitchen").paused).toBeNull();
  });

  it("never stops watching: nothing in `paused` or `history` (what the detector and upkeep act on), even from a file that says watch", () => {
    const s = setup();
    const p = s.make();
    p.pauseFor("kitchen", 5, "HomeHub (API key)");
    expect(p.paused("kitchen")).toBe(false);
    expect(s.read()).toMatchObject({ paused: {}, history: [] });
    // a hand-edited (or earlier) file with a watching timed pause: dropped at start, never acted on
    writeFileSync(s.file, JSON.stringify({ at: T, paused: {}, history: [], manual: { both: { from: T, until: T + 3600, what: "watch", by: "x" } } }));
    const again = s.make();
    again.tick();
    expect(again.paused("both")).toBe(false);
    expect(again.status("both").paused).toBeNull();
    expect(s.read().paused).toEqual({});
  });

  it("24 h of timed pause per camera in any 7 days: replaced and resumed pauses count what they ran; it frees up as days pass", () => {
    const s = setup();
    const p = s.make();
    p.pauseFor("kitchen", 600, "A (API key)"); // 10 h
    s.at(3600);
    p.pauseFor("kitchen", 60, "B (API key)"); // replaces it after 1 h: 1 h used + this one
    s.at(7200);
    p.resume("kitchen"); // 2 h used
    expect(p.leftMinutes("kitchen")).toBe(22 * 60);
    expect(() => p.pauseFor("kitchen", 22 * 60 + 1, "A (API key)")).toThrow(PauseBudget);
    expect(p.pauseFor("kitchen", 22 * 60, "A (API key)").paused).toBe("alerts");
    // asking again while it runs replaces it: only the time it ran counts, so shortening is always possible
    s.at(7200 + 60);
    expect(p.leftMinutes("kitchen")).toBe(22 * 60 - 1);
    expect(p.pauseFor("kitchen", 22 * 60 - 1, "A (API key)").paused).toBe("alerts");
    s.at(7200 + 24 * 3600); // it ran out: 24 h used
    p.tick();
    expect(p.leftMinutes("kitchen")).toBe(0);
    expect(() => p.pauseFor("kitchen", 5, "A (API key)")).toThrow(PauseBudget);
    try {
      p.pauseFor("kitchen", 5, "A (API key)");
    } catch (e) {
      expect((e as PauseBudget).leftMinutes).toBe(0);
    }
    expect(p.leftMinutes("music_room")).toBe(24 * 60); // per camera
    // a restart keeps the budget (the spans are in the file)
    const again = s.make();
    again.tick();
    expect(() => again.pauseFor("kitchen", 5, "A (API key)")).toThrow(PauseBudget);
    // 7 days after the first one began, its 2 h are free again
    s.at(7 * 86400 + 7200);
    again.tick();
    expect(again.leftMinutes("kitchen")).toBe(2 * 60);
    expect(again.pauseFor("kitchen", 60, "A (API key)").paused).toBe("alerts");
  });

  it("survives a restart; a new pause replaces the camera's earlier one", () => {
    const s = setup();
    s.make().pauseFor("kitchen", 30, "A (API key)");
    s.at(60);
    const again = s.make();
    again.tick();
    expect(again.status("kitchen")).toMatchObject({ paused: "alerts", why: "timed", until: T + 1800, by: "A (API key)" });
    expect(again.pauseFor("kitchen", 5, "B (API key)")).toMatchObject({ paused: "alerts", until: T + 60 + 300, by: "B (API key)" });
    expect(again.alertsPaused("kitchen")).toBe(true);
  });

  it("resume never lifts a home pause; minutes and cameras are checked", () => {
    const s = setup({ alex: "home" });
    const p = s.make();
    p.tick();
    p.pauseFor("music_room", 10, "HomeHub (API key)");
    expect(p.status("music_room")).toEqual({ camera: "music_room", paused: "watch", why: "home", until: null, by: null });
    expect(p.resume("music_room")).toEqual({ camera: "music_room", paused: "watch", why: "home", until: null, by: null });
    expect(p.paused("music_room")).toBe(true);
    expect(() => p.pauseFor("garage", 5, "x")).toThrow(/no camera/);
    expect(() => p.pauseFor("kitchen", 0, "x")).toThrow(/minutes/);
    expect(() => p.pauseFor("kitchen", 24 * 60 + 1, "x")).toThrow(/minutes/);
  });

  it("a timed alerts pause never holds back a smoke alarm (alarms.ts knows nothing of pauses)", async () => {
    const s = setup();
    const p = s.make();
    p.pauseFor("kitchen", 10, "HomeHub (API key)");
    expect(p.alertsPaused("kitchen")).toBe(true);
    const sent: NotifyPayload[] = [];
    const m = moment({ id: "a1", cameraId: "kitchen", objects: ["smoke_alarm"], start: Date.now() / 1000 - 5, end: null });
    const alarms = createAlarmAlerts({ cameras: [{ ...cam("kitchen"), name: "Kitchen", sound: true } as CameraConfig], source: memorySource([m]), send: async (x) => void sent.push(x), publicUrl: "https://x", log: () => {} });
    await alarms.tick();
    expect(sent.map((x) => x.title)).toEqual(["Smoke alarm sounding"]);
  });
});
