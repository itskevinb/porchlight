import { describe, expect, it } from "vitest";
import type { CameraConfig } from "../src/config.js";
import type { Track } from "../src/grouping.js";
import { createPresence, type PresenceEvent, type PresenceMoment } from "../src/presence.js";
import { ZoneStore } from "../src/zones.js";
import { camera } from "./fixtures.js";

// The front door case (docs/api-design.md §3): a person in the porch zone, Claude-verified, clear 30 s after the track
// ends; no verdict in 5 s = present anyway (not verified); a hush never turns anything on and clears at once.

const T0 = 1_795_000_000;
const porch = camera("front_porch", "Front porch", { detect: { stream: "porch_cam" }, describe: true, onlyInZones: ["car"], alerts: { labels: ["person", "car"] } } as Partial<CameraConfig>);
const kitchen = camera("kitchen", "Kitchen", { detect: { stream: "kitchen_panel" }, indoor: true, onlyInZones: [], alerts: { labels: ["person"] } } as Partial<CameraConfig>);

function zones() {
  const z = new ZoneStore(null);
  z.set("front_porch", [
    { id: "front_porch", kind: "zone", name: "Front porch", points: [[0, 0], [1, 0], [1, 1]], labels: ["person"], alert: true, minSize: 0, dwellSeconds: 0, sensitivity: "normal" },
    { id: "zone_1", kind: "zone", name: "Driveway", points: [[0, 0], [1, 0], [1, 1]], labels: ["car"], alert: true, minSize: 0.12, dwellSeconds: 10, sensitivity: "normal" },
  ]);
  return z;
}

const track = (id: string, over: Partial<Track> = {}): Track => ({
  id, camera: "front_porch", label: "person", start: T0, end: null, score: 0.9, box: [0, 0, 1, 1], zones: ["front_porch"], ...over,
});

type V = PresenceMoment["verdict"];

function setup(o: { cameras?: CameraConfig[]; claude?: boolean; hold?: number; tracks?: Track[]; verdicts?: Record<string, V>; at?: number } = {}) {
  const w = {
    now: o.at ?? T0,
    tracks: [...(o.tracks ?? [])],
    verdicts: { ...(o.verdicts ?? {}) } as Record<string, V>, // by moment id = its first track's id
    paused: new Set<string>(),
    health: [] as { id: string; state: string }[],
    events: [] as PresenceEvent[],
  };
  const cams = o.cameras ?? [porch, kitchen];
  const make = () =>
    createPresence({
      cameras: cams,
      zones: zones(),
      tracks: (after, before) => w.tracks.filter((t) => t.start >= after && t.start <= before),
      // one moment per track here (grouping has its own tests): id = track id, key = that track
      moments: async () =>
        w.tracks.map((t) => ({
          id: t.id, cameraId: t.camera, end: t.end, eventIds: [t.id], objects: [t.label],
          severity: (t.label === "person" && t.zones.includes("front_porch")) || (t.label === "car" && (t.dwelled ?? []).includes("zone_1")) || t.camera === "kitchen" ? "alert" : "detection",
          verdict: w.verdicts[t.id],
        })),
      claudeChecks: (c) => (o.claude ?? true) && !!c.describe && !c.indoor,
      health: () => w.health,
      paused: () => w.paused,
      holdSeconds: o.hold ?? 30,
      verifyTimeoutSeconds: 5,
      now: () => w.now,
      log: () => {},
    });
  const p = make();
  p.subscribe((e) => w.events.push(e));
  const at = async (t: number) => {
    w.now = T0 + t;
    return p.tick();
  };
  const person = () => p.state().find((s) => s.camera === "front_porch")!.person;
  return { w, p, at, person, make };
}

const verified: V = { status: "verified", actual: "person", description: "a man at the door" };
const hushed: V = { status: "hushed", actual: "decoration", description: "a skeleton" };

describe("presence: a person at the front door", () => {
  it("turns on when Claude verifies a person in the porch zone, and says when", async () => {
    const s = setup();
    await s.at(0);
    s.w.tracks.push(track("a", { start: T0 + 1 }));
    await s.at(1.5);
    expect(s.person().on).toBe(false); // waiting for Claude
    s.w.verdicts.a = verified;
    await s.at(3);
    expect(s.person()).toMatchObject({ on: true, since: T0 + 3, moment: "a", check: "verified", clearAt: null });
    expect(s.w.events.filter((e) => e.type === "moment")).toEqual([{ type: "moment", at: T0 + 3, camera: "front_porch", event: "arrived", moment: "a", label: "person", check: "verified" }]);
  });

  it("switches anyway, not verified, when Claude hasn't answered 5 s after the track counted", async () => {
    const s = setup();
    await s.at(0);
    s.w.tracks.push(track("a", { start: T0 }));
    await s.at(1);
    await s.at(5.9);
    expect(s.person().on).toBe(false);
    await s.at(6);
    expect(s.person()).toMatchObject({ on: true, check: "no_answer" });
    s.w.verdicts.a = verified; // the answer arrives late: same moment, now verified
    await s.at(7);
    expect(s.person()).toMatchObject({ on: true, check: "verified", since: T0 + 6 });
  });

  it("never turns on for a hushed detection, timeout or not (the skeleton week)", async () => {
    const s = setup({ verdicts: { a: hushed } });
    await s.at(0);
    s.w.tracks.push(track("a", { start: T0 }));
    for (const t of [1, 5, 6, 30, 120]) await s.at(t);
    const on = s.w.events.filter((e) => e.type === "presence" && e.state.on);
    expect(on).toEqual([]); // person, activity, anything
  });

  it("clears at once, with no hold, when Claude hushes what the timeout let through", async () => {
    const s = setup();
    await s.at(0);
    s.w.tracks.push(track("a", { start: T0 }));
    await s.at(1);
    await s.at(6);
    expect(s.person().on).toBe(true);
    s.w.verdicts.a = hushed;
    await s.at(6.5);
    expect(s.person()).toMatchObject({ on: false, since: T0 + 6.5 });
    expect(s.w.events.filter((e) => e.type === "moment").map((e) => e.type === "moment" && e.event)).toEqual(["arrived", "left"]);
  });

  it("holds 30 s after the track ends, then clears", async () => {
    const s = setup({ verdicts: { a: verified } });
    await s.at(0);
    s.w.tracks.push(track("a", { start: T0 }));
    await s.at(1);
    s.w.tracks[0].end = T0 + 10; // last sighting 10, the detector wrote the end at 16
    await s.at(16);
    expect(s.person()).toMatchObject({ on: true, clearAt: T0 + 46, lastSeen: T0 + 10 });
    await s.at(45.9);
    expect(s.person().on).toBe(true);
    await s.at(46);
    expect(s.person()).toMatchObject({ on: false, since: T0 + 46, clearAt: null });
    const flips = s.w.events.filter((e) => e.type === "presence" && e.kind === "person").map((e) => e.type === "presence" && e.state.on);
    expect(flips).toEqual([true, true, false]); // on, held (clearAt set), off
  });

  it("stays on, without a flip, when the person comes back during the hold", async () => {
    const s = setup({ verdicts: { a: verified, b: verified } });
    await s.at(0);
    s.w.tracks.push(track("a", { start: T0 }));
    await s.at(1);
    s.w.tracks[0].end = T0 + 4;
    await s.at(10);
    expect(s.person().clearAt).toBe(T0 + 40);
    s.w.tracks.push(track("b", { start: T0 + 20 }));
    await s.at(21);
    expect(s.person()).toMatchObject({ on: true, since: T0 + 1, moment: "b", clearAt: null });
    expect(s.w.events.some((e) => e.type === "presence" && e.kind === "person" && !e.state.on)).toBe(false);
  });

  it("a hold can be configured to 0: clear as soon as the end is written", async () => {
    const s = setup({ hold: 0, verdicts: { a: verified } });
    await s.at(0);
    s.w.tracks.push(track("a", { start: T0 }));
    await s.at(1);
    s.w.tracks[0].end = T0 + 2;
    await s.at(8);
    expect(s.person().on).toBe(false);
  });

  it("doesn't count a person on the street: the porch zone is where person alerts are", async () => {
    const s = setup({ claude: false });
    await s.at(0);
    s.w.tracks.push(track("a", { start: T0, zones: [] }));
    await s.at(1);
    const st = s.p.state().find((x) => x.camera === "front_porch")!;
    expect(st.person.on).toBe(false);
    expect(st.activity).toMatchObject({ on: true, check: "not_checked" }); // something is in view
  });

  it("a car counts only parked in the driveway (dwell kept); on a camera Claude doesn't check, at once", async () => {
    const s = setup({ claude: false });
    await s.at(0);
    s.w.tracks.push(track("c", { label: "car", start: T0, zones: ["zone_1"], dwelled: [] }));
    await s.at(1);
    expect(s.p.state()[0].vehicle.on).toBe(false);
    s.w.tracks[0].dwelled = ["zone_1"];
    await s.at(12);
    expect(s.p.state()[0].vehicle).toMatchObject({ on: true, check: "not_checked" });
  });

  it("indoor cameras: state from the detector alone (never sent to Claude), same hold", async () => {
    const s = setup({ verdicts: {} });
    await s.at(0);
    s.w.tracks.push(track("k", { camera: "kitchen", start: T0, zones: [] }));
    await s.at(0.5);
    expect(s.p.state().find((x) => x.camera === "kitchen")!.person).toMatchObject({ on: true, check: "not_checked" });
  });

  it("health: the camera's state, or paused (read every 5 s at most)", async () => {
    const s = setup();
    s.w.health = [{ id: "front_porch", state: "ok" }, { id: "kitchen", state: "offline" }];
    await s.at(0);
    s.w.paused.add("kitchen");
    await s.at(1);
    expect(s.p.state().map((x) => x.health)).toEqual(["ok", "offline"]);
    await s.at(5);
    expect(s.p.state().map((x) => x.health)).toEqual(["ok", "paused"]);
    expect(s.w.events.filter((e) => e.type === "health").map((e) => e.type === "health" && `${e.camera}:${e.health}`)).toEqual(["front_porch:ok", "kitchen:offline", "kitchen:paused"]);
  });
});

describe("presence after a restart", () => {
  it("rebuilds from the log: a verified person still there is on, quietly (no arrived replayed)", async () => {
    const s = setup({ tracks: [track("a", { start: T0 - 20 })], verdicts: { a: verified } });
    await s.at(0);
    expect(s.person()).toMatchObject({ on: true, check: "verified" });
    expect(s.w.events.filter((e) => e.type === "moment")).toEqual([]);
  });

  it("one that left 10 s before the restart is held from its end + 6 s", async () => {
    const s = setup({ tracks: [track("a", { start: T0 - 40, end: T0 - 10 })], verdicts: { a: verified } });
    await s.at(0);
    expect(s.person()).toMatchObject({ on: true, clearAt: T0 + 26 });
    await s.at(26);
    expect(s.person().on).toBe(false);
  });

  it("an undecided one waits the full 5 s from the restart (not from its first sighting)", async () => {
    const s = setup({ tracks: [track("a", { start: T0 - 60 })] });
    await s.at(0);
    await s.at(4.9);
    expect(s.person().on).toBe(false);
    await s.at(5);
    expect(s.person()).toMatchObject({ on: true, check: "no_answer" });
  });

  it("a hushed one stays off; an old one long gone stays off", async () => {
    const s = setup({ tracks: [track("h", { start: T0 - 30 }), track("old", { start: T0 - 600, end: T0 - 500 })], verdicts: { h: hushed, old: verified } });
    await s.at(0);
    await s.at(10);
    expect(s.person().on).toBe(false);
  });
});

describe("presence: smoke and CO (cameras that listen)", () => {
  const listening = { ...porch, sound: true } as CameraConfig;
  const alarm = (id: string, label: string, over: Partial<Track> = {}): Track => track(id, { label, kind: "sound", zones: [], start: T0 + 1, ...over });
  const alarmEvents = (s: ReturnType<typeof setup>) => s.w.events.filter((e) => e.type === "alarm");

  it("on while the sound service has the alarm open, no Claude wait; held 30 s after it ends, then off", async () => {
    const s = setup({ cameras: [listening] });
    await s.at(0);
    const row = () => s.p.state()[0];
    expect(row().smoke).toMatchObject({ on: false });
    expect(row().co).toMatchObject({ on: false });
    s.w.tracks.push(alarm("s1", "smoke_alarm"));
    await s.at(2);
    expect(row().smoke).toMatchObject({ on: true, moment: "s1", check: "not_checked", since: T0 + 2 });
    expect(row().co!.on).toBe(false);
    expect(row().person.on).toBe(false); // an alarm is no person, and no activity
    expect(row().activity.on).toBe(false);
    await s.at(8);
    expect(row().smoke!.lastSeen).toBe(T0 + 8); // now while it sounds, not the first pass's time
    s.w.tracks[0] = { ...s.w.tracks[0], end: T0 + 10 };
    await s.at(20);
    expect(row().smoke).toMatchObject({ on: true, clearAt: T0 + 40 });
    await s.at(41);
    expect(row().smoke!.on).toBe(false);
    expect(alarmEvents(s).map((e) => e.type === "alarm" && [e.kind, e.state.on])).toEqual([["smoke", true], ["smoke", true], ["smoke", false]]);
  });

  it("a CO alarm is its own state; Mark incorrect (hushed) turns it off at once", async () => {
    const s = setup({ cameras: [listening] });
    s.w.tracks.push(alarm("c1", "co_alarm"));
    await s.at(2);
    expect(s.p.state()[0].co!.on).toBe(true);
    s.w.verdicts.c1 = { status: "hushed", actual: "marked_incorrect", description: "" };
    await s.at(3);
    expect(s.p.state()[0].co!.on).toBe(false);
  });

  it("cameras that don't listen have no smoke or co at all", async () => {
    const s = setup();
    await s.at(0);
    expect(s.p.state()[0]).not.toHaveProperty("smoke");
    s.w.tracks.push(alarm("s1", "smoke_alarm"));
    await s.at(2);
    expect(alarmEvents(s)).toEqual([]);
  });
});
