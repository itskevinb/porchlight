import { describe, expect, it } from "vitest";
import type { CameraConfig } from "../src/config.js";
import type { Moment } from "../src/moments.js";
import type { MomentSource } from "../src/source.js";
import { createLocalAlerts } from "../src/localalerts.js";
import { createNotifier } from "../src/notifier.js";

const NOW = 1_800_000_000;
const cam: CameraConfig = {
  id: "garage", name: "Garage", live: { tile: "g", full: "g" }, indoor: false, describe: false,
  alerts: { labels: ["person"] }, onlyInZones: [], deliveries: false, notify: { labels: ["person"] },
};
const m = (id: string, over: Partial<Moment> = {}): Moment => ({
  id, cameraId: "garage", cameraName: "Garage", start: NOW - 10, end: NOW - 5, severity: "alert", reviewed: false,
  objects: ["person"], zones: [], title: "Person", eventIds: [id], ...over,
});

const by = (...labels: string[]): Moment["alertBy"] => Object.fromEntries(labels.map((l) => [l, { track: `${l}1`, since: NOW - 10, zones: [] }]));

function setup(list: Moment[]) {
  const sent: string[] = [];
  const source = { list: async () => list } as unknown as MomentSource;
  const a = createLocalAlerts({ cameras: [cam], source, now: () => NOW, log: () => {}, onAlert: async (x) => void sent.push(x.id) });
  return { a, sent, list };
}

describe("local alerts", () => {
  it("never replays what was there at start, then sends each new alert moment once", async () => {
    const s = setup([m("old")]);
    expect(await s.a.tick()).toBe(0);
    s.list.push(m("new"), m("dog", { objects: ["dog"] }), m("quiet", { severity: "detection" }), m("blip", { end: null, start: NOW - 1 }));
    expect(await s.a.tick()).toBe(1);
    expect(s.sent).toEqual(["new"]);
    expect(await s.a.tick()).toBe(0); // once only
  });

  // CORE-12: a detection at start that becomes an alert seconds later is still pushed; only alerts are skipped.
  it("a detection at start that turns into an alert after it is pushed", async () => {
    const s = setup([m("old"), m("walking", { severity: "detection" })]);
    expect(await s.a.tick()).toBe(0);
    s.list[1] = { ...s.list[1], severity: "alert" };
    expect(await s.a.tick()).toBe(1);
    expect(s.sent).toEqual(["walking"]);
  });

  it("waits for a moment that just started to settle", async () => {
    const s = setup([]);
    await s.a.tick();
    s.list.push(m("live", { end: null, start: NOW - 3 }));
    expect(await s.a.tick()).toBe(1);
  });

  it("`only` limits a camera to some of its labels (glass and barks on a camera Claude checks)", async () => {
    const sent: string[] = [];
    const list: Moment[] = [];
    const porch = { ...cam, id: "front_porch", notify: { labels: ["person", "glass_break"] } };
    const a = createLocalAlerts({
      cameras: [porch], source: { list: async () => list } as unknown as MomentSource, now: () => NOW, log: () => {},
      only: (l) => l === "glass_break", onAlert: async (x, _c, label) => void sent.push(`${x.id}:${label}`),
    });
    await a.tick();
    list.push(m("p", { cameraId: "front_porch" }), m("g", { cameraId: "front_porch", objects: ["glass_break"], title: "Glass breaking" }));
    expect(await a.tick()).toBe(1);
    expect(sent).toEqual(["g:glass_break"]); // the person waits for Claude's verdict (verifier → onVerdict)
  });

  // 5.4 (public review 2026-12-02): a push held back for now must be offered again, not dropped for good.
  it("offers a push the cooldown held back again once it lifts, and sends it once", async () => {
    const list: Moment[] = [];
    let t = NOW;
    const n = createNotifier({ channels: [async () => 1], publicUrl: "https://x", cooldownSeconds: 30, now: () => t, log: () => {} });
    const sent: string[] = [];
    const a = createLocalAlerts({
      cameras: [cam], source: { list: async () => list } as unknown as MomentSource, now: () => t, log: () => {},
      onAlert: async (x, c, l, held) => { const p = await n.onDetection(x, c, l, held); if (p) sent.push(x.id); return p; },
    });
    await a.tick();
    list.push(m("first", { start: t - 5, end: t - 4 }));
    await a.tick();
    t += 10;
    list.push(m("second", { start: t - 4, end: null }));
    await a.tick(); // inside the first push's cooldown
    expect(sent).toEqual(["first"]);
    t += 25;
    await a.tick();
    await a.tick();
    expect(sent).toEqual(["first", "second"]);
  });

  it("a moment held by a pause is pushed if it is still happening when the pause ends, never once it ended", async () => {
    const list: Moment[] = [];
    let paused = true;
    const n = createNotifier({ channels: [async () => 1], publicUrl: "https://x", cooldownSeconds: 0, now: () => NOW, log: () => {}, paused: () => paused });
    const sent: string[] = [];
    const a = createLocalAlerts({
      cameras: [cam], source: { list: async () => list } as unknown as MomentSource, now: () => NOW, log: () => {},
      onAlert: async (x, c, l, held) => { const p = await n.onDetection(x, c, l, held); if (p) sent.push(x.id); return p; },
    });
    await a.tick();
    list.push(m("still", { end: null }), m("gone", { end: null }));
    await a.tick();
    expect(sent).toEqual([]);
    list[1] = { ...list[1], end: NOW - 1 }; // left during the pause
    paused = false;
    await a.tick();
    await a.tick();
    expect(sent).toEqual(["still"]);
  });

  it("pushes again when a person joins a moment first pushed for a car, once, and not for a person outside the alert zones", async () => {
    const drive = { ...cam, notify: { labels: ["car", "person"] } };
    const sent: string[] = [];
    const list: Moment[] = [];
    const a = createLocalAlerts({
      cameras: [drive], source: { list: async () => list } as unknown as MomentSource, now: () => NOW, log: () => {},
      onAlert: async (x, _c, label) => void sent.push(`${x.id}:${label}`),
    });
    await a.tick();
    list.push(m("visit", { objects: ["car"], alertBy: by("car"), end: null }));
    await a.tick();
    list[0] = { ...list[0], objects: ["car", "person"], alertBy: by("car") }; // someone on the street, not in a zone
    await a.tick();
    expect(sent).toEqual(["visit:car"]);
    list[0] = { ...list[0], alertBy: by("car", "person") }; // got out in the driveway
    await a.tick();
    await a.tick();
    list[0] = { ...list[0], objects: ["car", "person", "dog"], alertBy: by("car", "person", "dog") };
    await a.tick();
    expect(sent).toEqual(["visit:car", "visit:person"]);
  });

  it("names the person when a moment is already both at its first push", async () => {
    const drive = { ...cam, notify: { labels: ["car", "person"] } };
    const sent: string[] = [];
    const list: Moment[] = [];
    const a = createLocalAlerts({
      cameras: [drive], source: { list: async () => list } as unknown as MomentSource, now: () => NOW, log: () => {},
      onAlert: async (x, _c, label) => void sent.push(`${x.id}:${label}`),
    });
    await a.tick();
    list.push(m("both", { objects: ["car", "person"] }));
    await a.tick();
    await a.tick();
    expect(sent).toEqual(["both:person"]);
  });

  // PR 70 review: a person who joins minutes after the car is news from when they came, with their own picture
  it("a person who joins a car's moment more than 300 s later is pushed, aged and pictured from their own track", async () => {
    const drive = { ...cam, notify: { labels: ["car", "person"] } };
    const list: Moment[] = [];
    const n = createNotifier({ channels: [async () => 1], publicUrl: "https://x", cooldownSeconds: 30, now: () => NOW, log: () => {} });
    const sent: (string | undefined)[][] = [];
    const a = createLocalAlerts({
      cameras: [drive], source: { list: async () => list } as unknown as MomentSource, now: () => NOW, log: () => {},
      onAlert: async (x, c, l, held) => { const p = await n.onDetection(x, c, l, held); if (p) sent.push([l, p.track, p.message]); return p; },
    });
    await a.tick();
    const car = { track: "c1", since: NOW - 400, zones: ["driveway"] };
    list.push(m("visit", { start: NOW - 400, end: null, key: "c1", keyStart: NOW - 400, objects: ["car", "person"], zones: ["driveway", "street"],
      alertBy: { car, person: { track: "p1", since: NOW - 20, zones: ["steps"] } } }));
    await a.tick();
    await a.tick();
    expect(sent).toEqual([["person", "p1", "Person in steps"]]); // not aged from the car (400 s), nor its zones
  });

  it("a pause hold survives the moment looking ended for a while, and pushes once it reopens after the pause", async () => {
    const list: Moment[] = [];
    let paused = true;
    const n = createNotifier({ channels: [async () => 1], publicUrl: "https://x", cooldownSeconds: 0, now: () => NOW, log: () => {}, paused: () => paused });
    const sent: string[] = [];
    const a = createLocalAlerts({
      cameras: [cam], source: { list: async () => list } as unknown as MomentSource, now: () => NOW, log: () => {},
      onAlert: async (x, c, l, held) => { const p = await n.onDetection(x, c, l, held); if (p) sent.push(x.id); return p; },
    });
    await a.tick();
    list.push(m("sitting", { end: null }));
    await a.tick(); // held by the pause
    list[0] = { ...list[0], end: NOW - 1 }; // the tracker lost them for a moment
    await a.tick();
    list[0] = { ...list[0], end: null }; // back within the moment gap: the same moment
    paused = false;
    await a.tick();
    expect(sent).toEqual(["sitting"]);
  });

  // PR 70 second review (Gemini)
  describe("second review", () => {
    const drive = { ...cam, notify: { labels: ["person", "car"] } };
    function live(opts: { cooldown?: number; paused?: () => boolean; filter?: boolean; cams?: CameraConfig[] } = {}) {
      const list: Moment[] = [];
      const clock = { t: NOW };
      const n = createNotifier({ channels: [async () => 1], publicUrl: "https://x", cooldownSeconds: opts.cooldown ?? 30, now: () => clock.t, log: () => {}, paused: opts.paused });
      const sent: string[] = [];
      const source = { list: async (q: { after?: number }) => list.filter((x) => !opts.filter || q.after === undefined || x.start >= q.after) } as unknown as MomentSource;
      const a = createLocalAlerts({
        cameras: opts.cams ?? [drive], source, now: () => clock.t, log: () => {},
        onAlert: async (x, c, l, held) => { const p = await n.onDetection(x, c, l, held); if (p) sent.push(`${x.id}:${l}${p.track ? `@${p.track}` : ""}`); return p; },
      });
      return { a, list, clock, sent };
    }

    it("an earlier track written late (the moment's id changes) never pushes the same person twice", async () => {
      const s = live();
      await s.a.tick();
      const person = { track: "p1", since: NOW - 3, zones: [] };
      s.list.push(m("p1", { start: NOW - 3, end: null, eventIds: ["p1"], alertBy: { person } }));
      await s.a.tick();
      s.clock.t += 3; // the car seen first turns into the driveway: the moment is c1 now
      s.list[0] = { ...s.list[0], id: "c1", start: NOW - 7, eventIds: ["c1", "p1"], objects: ["car", "person"], alertBy: { person } };
      await s.a.tick();
      s.clock.t += 40; // well past the first push's cooldown
      await s.a.tick();
      expect(s.sent).toEqual(["p1:person@p1"]);
    });

    it("a moment held by a pause that ended stays unpushed when its id changes", async () => {
      let paused = true;
      const s = live({ paused: () => paused });
      await s.a.tick();
      s.list.push(m("p2", { end: null, eventIds: ["p2"], alertBy: { person: { track: "p2", since: NOW - 10, zones: [] } } }));
      await s.a.tick();
      s.list[0] = { ...s.list[0], end: NOW - 1 };
      await s.a.tick();
      s.list[0] = { ...s.list[0], id: "t1", eventIds: ["t1", "p2"] }; // an earlier track joins, still ended
      paused = false;
      await s.a.tick();
      expect(s.sent).toEqual([]);
    });

    it("a moment that starts and ends during a pause inside a cooldown is never pushed", async () => {
      let paused = false;
      const s = live({ cooldown: 120, paused: () => paused });
      await s.a.tick();
      s.list.push(m("m1", { start: NOW - 3, end: null, eventIds: ["m1"] }));
      await s.a.tick();
      s.clock.t += 5;
      paused = true;
      s.clock.t += 5;
      s.list.push(m("m2", { start: s.clock.t - 3, end: null, eventIds: ["m2"] }));
      await s.a.tick();
      s.clock.t += 10;
      s.list[1] = { ...s.list[1], end: s.clock.t - 1 };
      await s.a.tick();
      s.clock.t += 45;
      paused = false;
      await s.a.tick();
      s.clock.t += 60; // past the cooldown too
      await s.a.tick();
      expect(s.sent).toEqual(["m1:person"]);
    });

    it("a person who joins a moment a dog kept open for 15 minutes is pushed", async () => {
      const s = live({ filter: true, cams: [{ ...cam, notify: { labels: ["person"] } }] });
      await s.a.tick();
      s.list.push(m("dogs", { start: NOW - 900, end: null, objects: ["dog", "person"], eventIds: ["dogs", "p9"], alertBy: { person: { track: "p9", since: NOW - 4, zones: [] } } }));
      await s.a.tick();
      expect(s.sent).toEqual(["dogs:person@p9"]);
    });

    it("across a 10 minute pause, the person who came just before it ended is pushed, from their own track", async () => {
      let paused = true;
      const s = live({ paused: () => paused, cams: [{ ...cam, notify: { labels: ["person"] } }] });
      await s.a.tick();
      s.list.push(m("yard", { start: NOW, end: null, eventIds: ["yard"], alertBy: { person: { track: "yard", since: NOW, zones: [] } } }));
      for (const step of [2, 299, 100, 194]) {
        s.clock.t += step;
        await s.a.tick();
      }
      s.list[0] = { ...s.list[0], eventIds: ["yard", "p2"], alertBy: { person: { track: "p2", since: NOW + 595, zones: [] } } };
      s.clock.t = NOW + 600;
      paused = false;
      await s.a.tick();
      expect(s.sent).toEqual(["yard:person@p2"]);
    });

    it("after a restart, a car that joins an alert no notify label had is still pushed", async () => {
      const s = live();
      s.list.push(m("deer", { end: null, objects: ["dog"], eventIds: ["deer"], alertBy: { dog: { track: "deer", since: NOW - 10, zones: [] } } }));
      await s.a.tick(); // seeded
      s.list[0] = { ...s.list[0], objects: ["dog", "car"], eventIds: ["deer", "c1"], alertBy: { ...s.list[0].alertBy, car: { track: "c1", since: NOW - 2, zones: [] } } };
      await s.a.tick();
      expect(s.sent).toEqual(["deer:car@c1"]);
    });

    // PR 70 third review (Fable)
    it("a stranger who joins a moment dogs keep open is pushed, after the resident aged out at a pause's end or was pushed", async () => {
      for (const resident of ["paused", "pushed"] as const) {
        let paused = resident === "paused";
        const s = live({ paused: () => paused, cams: [{ ...cam, notify: { labels: ["person"] } }] });
        await s.a.tick();
        // `after`: how long no person had been in view when the newest person track started (source.ts)
        const kitchen = (people: string[], at: number, after: number) =>
          m("dogs", { start: NOW, end: null, objects: ["dog", "person"], eventIds: ["dogs", ...people], alertBy: { person: { track: people.at(-1)!, since: at, zones: [], after } } });
        s.list.push(kitchen(["p1"], NOW, 0));
        s.clock.t += 3;
        await s.a.tick();
        s.clock.t = NOW + 400; // the pause lifts with the resident 400 s in: too old to push
        paused = false;
        await s.a.tick();
        s.clock.t = NOW + 460; // tracked again a minute later: not news
        s.list[0] = kitchen(["p1", "p1b"], NOW + 455, 5); // lost for 5 s
        await s.a.tick();
        s.clock.t = NOW + 905; // a stranger walks in
        s.list[0] = kitchen(["p1", "p1b", "p2"], NOW + 900, 400); // the resident left at 500
        await s.a.tick();
        await s.a.tick();
        expect(s.sent).toEqual(resident === "paused" ? ["dogs:person@p2"] : ["dogs:person@p1", "dogs:person@p2"]);
      }
    });

    it("someone who came and went after a pause joins the held moment and is pushed, though another track was held", async () => {
      let paused = true;
      const s = live({ paused: () => paused, cams: [{ ...cam, notify: { labels: ["person"] } }] });
      await s.a.tick();
      s.list.push(m("porch", { end: null, eventIds: ["p1"], alertBy: { person: { track: "p1", since: NOW - 5, zones: [] } } }));
      await s.a.tick(); // p1 held by the pause
      s.list[0] = { ...s.list[0], end: NOW - 1 }; // p1 left during the pause
      await s.a.tick();
      paused = false;
      s.clock.t += 20; // a visitor within the 30 s gap, gone before the next pass
      s.list[0] = { ...s.list[0], end: s.clock.t - 1, eventIds: ["p1", "p2"], alertBy: { person: { track: "p2", since: s.clock.t - 6, zones: [] } } };
      await s.a.tick();
      expect(s.sent).toEqual(["porch:person@p2"]);
    });
  });
});
