// Glass, barks and smoke / CO on one camera's microphone at the same time (PR 64 review: they used to group into one
// moment, so a smoke alarm inside a barking fit could miss its urgent push, barks after it kept it "still sounding",
// and glass inside an already-pushed bark moment was never pushed). Driven through the real moment source.
import { describe, expect, it } from "vitest";
import { createAlarmAlerts } from "../src/alarms.js";
import type { CameraConfig, Config } from "../src/config.js";
import { group, type Track } from "../src/grouping.js";
import { createLocalAlerts } from "../src/localalerts.js";
import { createNotifier, type NotifyPayload } from "../src/notifier.js";
import { ReviewedStore } from "../src/reviewed.js";
import { detectorSource } from "../src/source.js";
import { ZoneStore } from "../src/zones.js";

const NOW = 1_800_000_000;
const porch = {
  id: "front_porch", name: "Front porch", live: { tile: "s", full: "s" }, indoor: false, describe: true, sound: true,
  alerts: { labels: ["person"] }, onlyInZones: [], notify: { labels: ["person", "glass_break", "dog_bark"] },
  sounds: { labels: ["glass_break", "dog_bark"] },
} as unknown as CameraConfig;
const config = { momentGapSeconds: 30, detectDir: "/nonexistent", cameras: [porch] } as unknown as Config;

const heard = (id: string, label: string, start: number, end: number | null): Track => ({
  id, camera: "front_porch", label, start, end, score: 0.9, box: [0, 0, 1, 1], zones: [], kind: "sound",
});
// a barking fit from 15 min ago until now: one bark every 20 s (inside the 30 s gap), the last still going
const barking = (from: number, to: number) =>
  Array.from({ length: Math.floor((to - from) / 20) }, (_, i) => heard(`b${i}`, "dog_bark", from + i * 20, from + i * 20 + 5)).concat([heard("blast", "dog_bark", to - 2, null)]);

function source(tracks: Track[], now: () => number) {
  return detectorSource({ config, zones: new ZoneStore(null), reviewed: new ReviewedStore(null), now, log: { tracks: () => tracks } });
}

describe("heard sounds on one microphone", () => {
  it("group one label per moment", () => {
    const g = group([heard("s1", "smoke_alarm", 100, 110), heard("b1", "dog_bark", 95, 120), heard("g1", "glass_break", 105, 106), heard("b2", "dog_bark", 125, 130), heard("c1", "co_alarm", 112, 113)], 30, 200);
    expect(g.map((x) => [x.id, x.tracks.map((t) => t.id)]).sort()).toEqual([["b1", ["b1", "b2"]], ["c1", ["c1"]], ["g1", ["g1"]], ["s1", ["s1"]]]);
  });

  it("a smoke alarm in the middle of a 15 minute barking fit gets its urgent push", async () => {
    const tracks = [...barking(NOW - 900, NOW), heard("smoke", "smoke_alarm", NOW - 30, null)];
    const sent: NotifyPayload[] = [];
    const a = createAlarmAlerts({ cameras: [porch], source: source(tracks, () => NOW), send: async (p) => void sent.push(p), publicUrl: "https://pl.example", now: () => NOW, log: () => {} });
    expect(await a.tick()).toBe(1);
    expect(sent).toMatchObject([{ label: "smoke_alarm", title: "Smoke alarm sounding", moment_id: "smoke" }]);
  });

  it("barking after the alarm stopped never says the alarm is still sounding", async () => {
    let t = NOW - 300;
    const tracks = [...barking(NOW - 300, NOW), heard("smoke", "smoke_alarm", NOW - 290, NOW - 250)];
    const sent: NotifyPayload[] = [];
    const a = createAlarmAlerts({ cameras: [porch], source: source(tracks, () => t), send: async (p) => void sent.push(p), publicUrl: "https://pl.example", now: () => t, log: () => {} });
    t = NOW - 285;
    await a.tick();
    t = NOW; // 4 min later the alarm has long stopped; the dog hasn't
    await a.tick();
    expect(sent.map((p) => p.title)).toEqual(["Smoke alarm sounding"]);
  });

  it("glass breaking during a barking fit that already pushed is pushed too", async () => {
    let tracks = barking(NOW - 120, NOW - 60);
    const sent: string[] = [];
    const notifier = createNotifier({ publicUrl: "https://pl.example", cooldownSeconds: 30, now: () => NOW, log: () => {}, channels: [async (p) => void sent.push(p.label)] });
    const alerts = createLocalAlerts({ cameras: [porch], source: { ...source([], () => NOW), list: (q) => source(tracks, () => NOW).list(q) }, onAlert: notifier.onDetection, now: () => NOW, log: () => {} });
    await alerts.tick(); // seeds: the bark moment was there at start
    tracks = [...tracks, ...barking(NOW - 59, NOW).map((x) => ({ ...x, id: `${x.id}x` })), heard("glass", "glass_break", NOW - 10, NOW - 8)];
    expect(await alerts.tick()).toBe(1);
    expect(sent).toEqual(["glass_break"]);
  });
});

describe("sound pushes have their own cooldown", () => {
  const moment = (id: string, objects: string[]) => ({
    id, cameraId: "front_porch", cameraName: "Front porch", start: NOW - 5, end: null, severity: "alert" as const, reviewed: false,
    objects, zones: [], title: objects[0], eventIds: [id], key: id, keyStart: NOW - 5,
  });
  const setup = () => {
    const sent: string[] = [];
    const n = createNotifier({ publicUrl: "https://pl.example", cooldownSeconds: 30, now: () => NOW, log: () => {}, channels: [async (p) => void sent.push(`${p.moment_id}:${p.label}`)] });
    return { n, sent };
  };

  it("a bark push never holds back a person push right after it", async () => {
    const { n, sent } = setup();
    await n.onDetection(moment("b", ["dog_bark"]), porch, "dog_bark");
    await n.onVerdict(moment("p", ["person"]), porch, { status: "verified", checked: "person", description: "A man at the door.", model: "m", at: NOW, attempts: 1 } as never);
    expect(sent).toEqual(["b:dog_bark", "p:person"]);
  });

  it("glass right after a person push still goes out, and barks keep their own 30 s", async () => {
    const { n, sent } = setup();
    await n.onDetection(moment("p", ["person"]), porch, "person");
    await n.onDetection(moment("g", ["glass_break"]), porch, "glass_break");
    await n.onDetection(moment("b", ["dog_bark"]), porch, "dog_bark");
    await n.onDetection(moment("b2", ["dog_bark"]), porch, "dog_bark");
    expect(sent).toEqual(["p:person", "g:glass_break", "b:dog_bark"]);
  });
});
