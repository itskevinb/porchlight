import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { AuthStore } from "../src/auth.js";
import { createApp } from "../src/app.js";
import { parseConfig, type CameraConfig } from "../src/config.js";
import { History } from "../src/history.js";
import type { Moment } from "../src/moments.js";
import { createNotifier, type NotifyPayload } from "../src/notifier.js";
import { createUnusual, hourText, keyLabel, localClock, UnusualModel, UnusualStore, type Sighting } from "../src/unusual.js";
import { camera, testAuth, testConfig } from "./fixtures.js";
import { listenLocal } from "./listen.js";
import { memorySource, moment } from "./memory-source.js";

const TZ = "America/New_York";
// Midnight on 2026-10-01 in New York (EDT, UTC-4); every test day stays before the clocks change on 11-01.
const DAY0 = Date.UTC(2026, 9, 1, 4) / 1000;
const at = (day: number, hour: number, minute = 0) => DAY0 + day * 86400 + hour * 3600 + minute * 60;
const settings = { windowDays: 42, minHistoryDays: 14, minScore: 0.8 };
const model = (s: Sighting[], over: Partial<typeof settings> = {}) => new UnusualModel(s, { ...settings, ...over, timeZone: TZ });

/** A person in the back yard every day of `days` at each of `hours`. */
function daily(days: number, hours: number[], cam = "back_yard", objects = ["person"]): Sighting[] {
  const out: Sighting[] = [];
  for (let d = 0; d < days; d++) for (const h of hours) out.push({ camera: cam, start: at(d, h), objects });
  return out;
}

const yard = camera("back_yard", "Back yard", { alerts: { labels: ["person", "car"] } });
const porch = camera("front_porch", "Front porch", { alerts: { labels: ["person", "car"] }, notify: { labels: ["person", "car", "package"] } });
const alert = (over: Partial<Moment> & { start: number }): Moment =>
  moment({ id: `m${over.start}`, cameraId: "back_yard", severity: "alert", objects: ["person"], end: over.start + 20, ...over });

describe("the model", () => {
  it("calls a person at 3 AM unusual where people come only by day, and noon normal", () => {
    const m = model(daily(30, [8, 10, 12, 14, 16]));
    expect(m.judge("back_yard", "person", at(30, 3))).toEqual({ score: 1, unusual: true, why: "people are rare here around 3 AM", days: 0, of: 30 });
    expect(m.judge("back_yard", "person", at(30, 12, 20))).toMatchObject({ score: 0, unusual: false, days: 30 });
    // 6:00 reaches 7:00 at most, an hour short of the first daily visit
    expect(m.judge("back_yard", "person", at(30, 6))).toMatchObject({ unusual: true });
    // 7:15 is within an hour of 8:00
    expect(m.judge("back_yard", "person", at(30, 7, 15))).toMatchObject({ unusual: false });
  });

  it("needs two weeks of history on the camera, and ten days with the label, before it calls anything unusual", () => {
    const m = model(daily(13, [12]));
    expect(m.judge("back_yard", "person", at(13, 3))).toBeNull(); // 13 days before day 13
    expect(m.judge("back_yard", "person", at(14, 3))).toMatchObject({ unusual: true, of: 13 });
    expect(m.judge("kitchen", "person", at(14, 3))).toBeNull(); // no history at all
    // people on 9 of 30 days: too few to know their hours, so nothing is unusual (and nobody's push is held back)
    const few = model([...daily(30, [12], "back_yard", ["dog"]), ...daily(9, [12])]);
    expect(few.judge("back_yard", "person", at(30, 3))).toBeNull();
    expect(few.judge("back_yard", "car", at(30, 3))).toBeNull();
  });

  it("wraps around midnight: 00:10 is a neighbour of 23:50", () => {
    const m = model(daily(20, [12]).concat(daily(20, [23]).map((s) => ({ ...s, start: s.start + 50 * 60 }))));
    expect(m.judge("back_yard", "person", at(20, 0, 10))).toMatchObject({ unusual: false });
    expect(m.judge("back_yard", "person", at(20, 23, 59))).toMatchObject({ unusual: false });
    expect(m.judge("back_yard", "person", at(20, 3))).toMatchObject({ unusual: true });
  });

  it("counts days, not moments, and only days before the moment's own", () => {
    const base = daily(40, [12]);
    // a busy night 3 AM on one day: one day of 40 is still rare (score 1 - (1/40)/0.25 = 0.9)
    const once = [...base, ...[0, 5, 10, 20, 30].map((min) => ({ camera: "back_yard", start: at(10, 3, min), objects: ["person"] }))];
    expect(model(once).judge("back_yard", "person", at(40, 3))).toMatchObject({ score: 0.9, unusual: true, days: 1 });
    // on four days of 40 it's a thing that happens (score 0.6)
    const four = [...base, ...[3, 9, 15, 21].map((d) => ({ camera: "back_yard", start: at(d, 3), objects: ["person"] }))];
    expect(model(four).judge("back_yard", "person", at(40, 3))).toMatchObject({ score: 0.6, unusual: false });
    // the same night doesn't count against itself: a second visit at 3:20 is as unusual as the first
    const tonight = [...base, { camera: "back_yard", start: at(40, 3), objects: ["person"] }];
    expect(model(tonight).judge("back_yard", "person", at(40, 3, 20))).toMatchObject({ unusual: true, days: 0 });
  });

  it("looks back only windowDays", () => {
    const old = [...daily(60, [12]), ...[1, 2, 3, 4, 5, 6, 7, 8].map((d) => ({ camera: "back_yard", start: at(d, 3), objects: ["person"] }))];
    expect(model(old).judge("back_yard", "person", at(20, 3))).toMatchObject({ unusual: false }); // those nights are in its window
    expect(model(old).judge("back_yard", "person", at(60, 3))).toMatchObject({ unusual: true, of: 42 });
  });

  it("reads labels without the -verified suffix and never learns alarms", () => {
    const m = model([...daily(30, [12]), ...daily(30, [12, 15], "back_yard", ["dog-verified"])]);
    expect(m.judge("back_yard", "dog", at(30, 15))).toMatchObject({ unusual: false });
    expect(m.judge("back_yard", "dog", at(30, 3))).toMatchObject({ unusual: true, why: "dogs are rare here around 3 AM" });
    expect(model([...daily(30, [12]), ...daily(30, [3], "back_yard", ["smoke_alarm"])]).judge("back_yard", "smoke_alarm", at(30, 3))).toBeNull();
  });

  it("on cameras Claude checks, learns only from what Claude checked as real", () => {
    // unchecked night detections (decorations the detector calls people) every night, checked visits by day
    const s = [...daily(30, [12]).map((x) => ({ ...x, checked: true })), ...daily(30, [3])];
    expect(model(s).judge("back_yard", "person", at(30, 3))).toMatchObject({ unusual: false });
    const checked = new UnusualModel(s, { ...settings, timeZone: TZ, checkedOnly: new Set(["back_yard"]) });
    expect(checked.judge("back_yard", "person", at(30, 3))).toMatchObject({ unusual: true, days: 0, of: 30 });
  });

  it("uses the house's clock through a time change", () => {
    // people at 9 AM house time every day across 2026-11-01 (EDT → EST): 9 AM after the change is still normal
    const s: Sighting[] = [];
    for (let d = 10; d < 45; d++) {
      const day = DAY0 + d * 86400;
      const offset = d >= 31 ? 5 : 4; // New York's offset from UTC that day
      s.push({ camera: "back_yard", start: day + (9 + offset - 4) * 3600, objects: ["person"] });
    }
    const m = model(s);
    expect(m.judge("back_yard", "person", DAY0 + 45 * 86400 + 10 * 3600)).toMatchObject({ unusual: false }); // 9 AM EST
    expect(localClock(TZ)(DAY0 + 45 * 86400 + 10 * 3600).minute).toBe(9 * 60);
  });

  it("names the hour and the moment's label", () => {
    expect([0, 29, 31, 3 * 60 + 40, 12 * 60, 15 * 60, 23 * 60 + 40].map(hourText)).toEqual([
      "around midnight", "around midnight", "around 1 AM", "around 4 AM", "around noon", "around 3 PM", "around midnight",
    ]);
    expect(keyLabel(["package", "person"], porch)).toBe("person");
    expect(keyLabel(["car", "person"], porch)).toBe("person");
    expect(keyLabel(["dog", "car"], yard)).toBe("car");
    expect(keyLabel(["dog"], yard)).toBe("dog");
    expect(keyLabel(["package"], porch)).toBeNull();
    expect(keyLabel(["co_alarm"], yard)).toBeNull();
    expect(keyLabel(["glass_break"], yard)).toBeNull(); // heard, not seen: no time-of-day habit for sounds
    expect(keyLabel(["dog_bark"], yard)).toBeNull();
  });
});

describe("unusual in the app", () => {
  const dirs: string[] = [];
  afterEach(() => void dirs.splice(0));
  const tmp = () => {
    const d = mkdtempSync(path.join(tmpdir(), "porchlight-unusual-"));
    dirs.push(d);
    return d;
  };

  function make(o: { sightings?: () => Sighting[]; cameras?: string[] } = {}) {
    const logs: string[] = [];
    const store = new UnusualStore(path.join(tmp(), "unusual.json"));
    const u = createUnusual({
      settings: { ...settings, cameras: o.cameras },
      timeZone: TZ,
      cameras: [yard, porch, camera("kitchen", "Kitchen", { indoor: true, alerts: { labels: ["person"] } })],
      sightings: o.sightings ?? (() => [...daily(30, [8, 12, 16]), ...daily(30, [8, 12, 16], "front_porch"), ...daily(30, [12], "kitchen")]),
      store,
      now: () => at(30, 12),
      log: (s) => logs.push(s),
    });
    u.rebuild();
    return { u, store, logs };
  }

  it("flags alert moments only: not hushed ones, detections, alarms or cameras it's off for", () => {
    const { u } = make({ cameras: ["back_yard", "kitchen"] });
    expect(u.decorate(alert({ start: at(30, 3) })).unusual).toEqual({ score: 1, why: "people are rare here around 3 AM" });
    expect(u.decorate(alert({ start: at(30, 3), cameraId: "kitchen" })).unusual).toMatchObject({ score: 1 }); // indoor is fine: nothing leaves the house
    expect(u.decorate(alert({ start: at(30, 12) })).unusual).toBeUndefined();
    expect(u.decorate(alert({ start: at(30, 3), severity: "detection" })).unusual).toBeUndefined();
    expect(u.decorate(alert({ start: at(30, 3), verdict: { status: "hushed", actual: "none", description: "a shadow" } })).unusual).toBeUndefined();
    expect(u.decorate(alert({ start: at(30, 3), objects: ["smoke_alarm"] })).unusual).toBeUndefined();
    expect(u.decorate(alert({ start: at(30, 3), cameraId: "front_porch" })).unusual).toBeUndefined(); // not in its cameras
    // the key track's time counts, not the moment's start
    expect(u.decorate(alert({ start: at(30, 12), keyStart: at(30, 3) })).unusual).toMatchObject({ score: 1 });
  });

  it("keeps the last model when a rebuild fails, and has none (flags nothing) until the first works", () => {
    let fail = true;
    const { u, logs } = make({ sightings: () => {
      if (fail) throw new Error("database is locked");
      return daily(30, [12]);
    } });
    expect(u.model()).toBeNull();
    expect(u.decorate(alert({ start: at(30, 3) })).unusual).toBeUndefined();
    fail = false;
    u.rebuild();
    expect(u.decorate(alert({ start: at(30, 3) })).unusual).toMatchObject({ score: 1 });
    fail = true;
    u.rebuild();
    expect(u.decorate(alert({ start: at(30, 3) })).unusual).toMatchObject({ score: 1 });
    expect(logs.filter((l) => l.includes("keeping the last model"))).toHaveLength(2);
  });

  it("learns from the history file's moments that weren't hushed", () => {
    const h = new History(":memory:");
    const rows = daily(20, [12]).map((s, i) => moment({ id: `h${i}`, cameraId: s.camera, start: s.start, objects: s.objects }));
    const hushed = [3, 4, 5, 6, 7, 8].map((d) => moment({ id: `x${d}`, cameraId: "back_yard", start: at(d, 3), objects: ["person"], verdict: { status: "hushed", actual: "none", description: "a shadow" } }));
    h.upsert([...rows, ...hushed]);
    expect(h.sightings(at(19, 0))).toEqual([{ camera: "back_yard", start: at(19, 12), objects: ["person"], checked: false }]);
    h.upsert([moment({ id: "v", cameraId: "back_yard", start: at(19, 13), objects: ["person"], verdict: { status: "unsure", actual: "person", description: "" } })]);
    expect(h.sightings(at(19, 12, 30))).toEqual([{ camera: "back_yard", start: at(19, 13), objects: ["person"], checked: true }]);
    const { u } = make({ sightings: () => h.sightings(0) });
    // six hushed 3 AM nights don't make 3 AM usual: Claude said nobody was there
    expect(u.decorate(alert({ start: at(20, 3) })).unusual).toMatchObject({ score: 1 });
    h.close();
  });

  it("puts facts.unusual and a note on the push, leaves packages and other kinds alone, and filters per person", async () => {
    const { u, store } = make();
    const sent: NotifyPayload[] = [];
    const n = createNotifier({
      publicUrl: "https://porchlight.example.com", cooldownSeconds: 0, now: () => at(30, 12), log: () => {}, maxAgeSeconds: 1e9,
      channels: [async (p) => (sent.push(p), 1)],
      cameraOf: (id) => [yard, porch].find((c) => c.id === id),
      enrich: [u.enrich],
    });
    const v = { status: "verified" as const, checked: "person", actual: "person", description: "Someone at the door.", model: "m", at: 0 };
    await n.onVerdict(alert({ start: at(30, 3), cameraId: "front_porch" }), porch, v);
    await n.onVerdict(alert({ start: at(30, 12), cameraId: "front_porch" }), porch, v);
    await n.onDelivery(alert({ start: at(30, 3, 30), cameraId: "front_porch", objects: ["package", "person"], end: at(30, 11, 59) }), porch, { left: true, taken: false, description: "A box." });
    await n.send(alert({ start: at(30, 4), cameraId: "front_porch" }), { moment_id: "l", camera: "front_porch", camera_name: "Front porch", label: "person", status: "verified", title: "t", message: "staying", facts: { kind: "loiter" } }, { key: "front_porch:loiter", from: at(30, 12), maxAge: 60, note: "loiter" });
    expect(sent.map((p) => [p.facts?.unusual, p.message])).toEqual([
      [true, "Someone at the door. · People are rare here around 3 AM."],
      [false, "Someone at the door."],
      [undefined, "A box."],
      [undefined, "staying"],
    ]);

    store.set("jo", "front_porch", true);
    expect(sent.map((p) => u.filter("jo", p))).toEqual([true, false, true, true]); // only the usual one is held back
    expect(sent.map((p) => u.filter("alex", p))).toEqual([true, true, true, true]);
    expect(u.filter("jo", { ...sent[1], camera: "back_yard" })).toBe(true); // Jo chose it for the porch only
    expect(JSON.parse(readFileSync(path.join(dirs[0], "unusual.json"), "utf8"))).toEqual({ only: { jo: ["front_porch"] } });
    expect(new UnusualStore(path.join(dirs[0], "unusual.json")).onlyUnusual("jo", "front_porch")).toBe(true);
  });

  it("lets every push through for a camera too new to judge", async () => {
    const { u, store } = make({ sightings: () => daily(5, [12]).map((s) => ({ ...s, start: s.start + 25 * 86400 })) }); // days 25-29 only
    store.set("jo", "back_yard", true);
    const p = await u.enrich(alert({ start: at(30, 3) }), yard, { moment_id: "a", camera: "back_yard", camera_name: "Back yard", label: "person", status: "verified", title: "t", message: "m", image: "", url: "" });
    expect(p.facts).toBeUndefined();
    expect(u.filter("jo", p)).toBe(true);
  });

  it("Settings: each person sees and sets only unusual for the cameras they see", async () => {
    const dir = tmp();
    const auth = new AuthStore(path.join(dir, "auth.json"));
    const alex = auth.addUser("alex", "Alex", true).user;
    const jo = auth.addUser("jo", "Jo", false, ["back_yard"]).user;
    const { u } = make();
    const config = testConfig({ stateDir: dir, auth: testAuth(), cameras: [yard, porch] });
    const m = alert({ start: at(30, 3) });
    const { app } = createApp({ config, source: memorySource([m]), auth, decorators: [u.decorate], setup: { "/api/unusual": u.router() } });
    const server = await listenLocal(app);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const as = (id: string) => ({ cookie: `porchlight_session=${auth.startSession(id, "t")}` });
    const post = (h: Record<string, string>, body: unknown) => fetch(`${base}/api/unusual`, { method: "POST", headers: { ...h, "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      const a = as(alex.id);
      const j = as(jo.id);
      expect((await fetch(`${base}/api/unusual`)).status).toBe(401);
      expect(await (await fetch(`${base}/api/unusual`, { headers: a })).json()).toEqual({ cameras: ["back_yard", "front_porch", "kitchen"], only: [] });
      expect(await (await post(a, { camera: "front_porch", only: true })).json()).toEqual({ only: ["front_porch"] });
      expect((await post(j, { camera: "front_porch", only: true })).status).toBe(400); // Jo can't see the porch
      expect((await post(j, { camera: "back_yard", only: "yes" })).status).toBe(400);
      expect(await (await post(j, { camera: "back_yard", only: true })).json()).toEqual({ only: ["back_yard"] });
      expect(await (await fetch(`${base}/api/unusual`, { headers: j })).json()).toEqual({ cameras: ["back_yard"], only: ["back_yard"] });
      expect(await (await post(a, { camera: "front_porch", only: false })).json()).toEqual({ only: [] });
      // the flag on the moment, through the API
      const { moments } = await (await fetch(`${base}/api/moments`, { headers: a })).json();
      expect(moments[0].unusual).toEqual({ score: 1, why: "people are rare here around 3 AM" });
    } finally {
      server.close();
    }
  });
});

describe("config", () => {
  const base = { cameras: [] as CameraConfig[] };
  it("is off when the block is absent, and fills in the defaults when it's there", () => {
    expect(parseConfig(base).unusual).toBeUndefined();
    expect(parseConfig({ ...base, unusual: {} }).unusual).toEqual({ windowDays: 42, minHistoryDays: 14, minScore: 0.75 });
    expect(() => parseConfig({ ...base, unusual: { windowDays: 20, minHistoryDays: 30 } })).toThrow(/minHistoryDays/);
    expect(() => parseConfig({ ...base, unusual: { minScore: 0.2 } })).toThrow();
  });
});
