import { mkdtempSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { AuthStore } from "../src/auth.js";
import type { Moment } from "../src/moments.js";
import { buildRecap, createRecap, dayBounds, dayOf, LATE, recapLine, RecapStore, validDay, type Notice, type NoticeResult } from "../src/recap.js";
import { camera, testAuth, testConfig } from "./fixtures.js";
import { listenLocal } from "./listen.js";
import { memorySource, moment } from "./memory-source.js";

const TZ = "America/New_York";
const MIDNIGHT = Date.UTC(2026, 10, 27, 5) / 1000; // 2026-11-27 00:00 in New York (EST)
const at = (h: number, m = 0) => MIDNIGHT + h * 3600 + m * 60; // house time on the 27th

const cams = [
  camera("back_yard", "Back yard"),
  camera("front_porch", "Front porch"),
  camera("kitchen", "Kitchen", { indoor: true }),
];

const day: Moment[] = [
  moment({ id: "late", cameraId: "front_porch", start: at(21), objects: ["person"], who: ["Robin"] }),
  moment({ id: "early", cameraId: "back_yard", start: at(7), objects: ["person", "dog"] }),
  moment({ id: "hushed", cameraId: "back_yard", start: at(9), objects: ["person"], verdict: { status: "hushed", actual: "shadow", description: "" } }),
  moment({ id: "box", cameraId: "front_porch", start: at(11), objects: ["package", "person"], delivery: { left: true, taken: false, description: "A box by the door." } }),
  moment({ id: "taken", cameraId: "front_porch", start: at(15), objects: ["package", "person"], delivery: { left: false, taken: true, description: "The box is gone." }, who: ["Robin"] }),
  moment({ id: "car", cameraId: "front_porch", start: at(17), objects: ["car"], unusual: { score: 0.93, why: "cars are rare here at 5 PM" } }),
  moment({ id: "inside", cameraId: "kitchen", start: at(12), objects: ["person"], who: ["Sam"] }),
  moment({ id: "yesterday", cameraId: "front_porch", start: MIDNIGHT - 60 }),
  moment({ id: "tomorrow", cameraId: "front_porch", start: MIDNIGHT + 86400 }),
];

describe("recap days", () => {
  it("days are the house's, 23 or 25 hours long across a clock change", () => {
    expect(dayOf(MIDNIGHT, TZ)).toBe("2026-11-27");
    expect(dayOf(MIDNIGHT - 1, TZ)).toBe("2026-11-26");
    expect(dayBounds("2026-11-27", TZ)).toEqual({ from: MIDNIGHT, to: MIDNIGHT + 86400 });
    const fall = dayBounds("2026-11-01", TZ); // clocks go back at 02:00
    expect(fall.from).toBe(Date.UTC(2026, 10, 1, 4) / 1000);
    expect(fall.to - fall.from).toBe(25 * 3600);
    const spring = dayBounds("2026-03-08", TZ);
    expect(spring.to - spring.from).toBe(23 * 3600);
    expect(dayBounds("2026-12-31", TZ).to).toBe(dayBounds("2027-01-01", TZ).from);
    expect(validDay("2026-11-27")).toBe(true);
    for (const bad of ["2026-02-30", "2026-13-01", "26-11-27", "2026-11-27T00", ""]) expect(validDay(bad)).toBe(false);
  });
});

describe("recap of a day", () => {
  const r = buildRecap({ day: "2026-11-27", timeZone: TZ, ...dayBounds("2026-11-27", TZ), moments: day, cameras: cams, unusualOn: true });

  it("lists every moment of the day, oldest first, hushed ones too", () => {
    expect(r.moments.map((m) => m.id)).toEqual(["early", "hushed", "box", "inside", "taken", "car", "late"]);
    expect(r.moments.find((m) => m.id === "hushed")!.hushed).toBe(true);
    expect(r.moments.find((m) => m.id === "early")).not.toHaveProperty("who");
    expect(r.moments.find((m) => m.id === "car")!.unusual).toEqual({ score: 0.93, why: "cars are rare here at 5 PM" });
    expect(r.moments.find((m) => m.id === "box")!.delivery?.left).toBe(true);
  });

  it("counts hushed and indoor moments apart (rule 6), deliveries and pickups apart from people", () => {
    expect(r.counts).toEqual({ moments: 7, people: 2, deliveries: 1, pickups: 1, cars: 1, animals: 1, unusual: 1, hushed: 1, alarms: 0, indoor: 1 });
    expect(r.line).toBe("2 people, 1 delivery, 1 pickup, 1 car, 1 unusual moment");
    expect(r.who).toEqual(["Robin", "Sam"]);
    expect(r.cameras).toEqual([
      { id: "back_yard", name: "Back yard", moments: 2 },
      { id: "front_porch", name: "Front porch", moments: 4 },
      { id: "kitchen", name: "Kitchen", moments: 1 },
    ]);
  });

  it("says what it can: alarms first, a quiet day, and 'nothing unusual' only when that check runs", () => {
    const zero = { moments: 0, people: 0, deliveries: 0, pickups: 0, cars: 0, animals: 0, unusual: 0, hushed: 0, alarms: 0, indoor: 0 };
    expect(recapLine(zero, false)).toBe("Nothing seen");
    expect(recapLine({ ...zero, moments: 4, hushed: 4 }, true)).toBe("Nobody came by, nothing unusual");
    expect(recapLine({ ...zero, moments: 3, people: 3, deliveries: 2 }, true)).toBe("3 people, 2 deliveries, nothing unusual");
    expect(recapLine({ ...zero, moments: 2, alarms: 1, people: 1 }, false)).toBe("1 alarm heard, 1 person");
  });
});

// People with accounts and a recap file; `make` builds the service on that file, as a start (or restart) would.
function service(people = ["avery"]) {
  const dir = mkdtempSync(path.join(tmpdir(), "porchlight-recap-"));
  const auth = new AuthStore(path.join(dir, "auth.json"));
  const users = Object.fromEntries(people.map((n) => [n, auth.addUser(n, n, n === "avery", n === "avery" ? undefined : ["back_yard"]).user]));
  const file = path.join(dir, "recap.json");
  const sent: { userId: string; n: Notice }[] = [];
  const logs: string[] = [];
  const turnOn = (ids: string[], hhmm = "20:00") => {
    const store = new RecapStore(file);
    for (const id of ids) store.data.people[id] = { on: true, at: hhmm };
    store.save();
  };
  const last = (id: string) => JSON.parse(readFileSync(file, "utf8")).people[id].last;
  const make = (now: () => number, send?: (userId: string, n: Notice) => Promise<NoticeResult>) =>
    createRecap({
      store: new RecapStore(file),
      auth,
      cameras: cams,
      timeZone: TZ,
      moments: async (after, before, allowed) => day.filter((m) => allowed.has(m.cameraId) && m.start >= after && m.start < before),
      send: send ?? (async (userId, n) => (sent.push({ userId, n }), { quiet: false, ok: 1, tried: 1 })),
      publicUrl: "https://porchlight.example.com/",
      unusualOn: () => true,
      now,
      log: (m) => logs.push(m),
    });
  return { users, sent, logs, turnOn, last, make };
}

describe("the evening push", () => {
  it("is off for everyone until they turn it on", async () => {
    const s = service();
    await s.make(() => at(20, 30)).tick();
    expect(s.sent).toEqual([]);
  });

  it("goes once at the person's time, never again that day, not even after a restart", async () => {
    let t = at(19, 59);
    const s = service(["avery", "jo"]);
    s.turnOn([s.users.avery.id, s.users.jo.id]);
    const live = s.make(() => t);
    await live.tick();
    expect(s.sent).toEqual([]);
    t = at(20, 0);
    await live.tick();
    expect(s.sent.map((x) => x.userId).sort()).toEqual([s.users.avery.id, s.users.jo.id].sort());
    expect(s.sent.find((x) => x.userId === s.users.avery.id)!.n).toEqual({
      id: "recap-2026-11-27", title: "Today at home", body: "2 people, 1 delivery, 1 pickup, 1 car, 1 unusual moment",
      url: "https://porchlight.example.com/recap?day=2026-11-27", tag: "recap",
    });
    // Jo sees only the back yard: one person, and one hushed that isn't counted
    expect(s.sent.find((x) => x.userId === s.users.jo.id)!.n.body).toBe("1 person, nothing unusual");
    t = at(20, 1);
    await live.tick();
    expect(s.sent).toHaveLength(2);
    await s.make(() => t).tick(); // restarted
    expect(s.sent).toHaveLength(2);
    expect(s.last(s.users.avery.id)).toBe("2026-11-27");
  });

  it(`skips a recap more than ${LATE} minutes late (the app was down); goes the next evening`, async () => {
    let t = at(20, 0) + (LATE + 1) * 60;
    const s = service();
    s.turnOn([s.users.avery.id]);
    const r = s.make(() => t);
    await r.tick();
    expect(s.sent).toEqual([]);
    expect(s.logs.join("\n")).toMatch(/skipped, 121 min late/);
    t = at(20, 0) + 86400;
    await r.tick();
    expect(s.sent.map((x) => x.n.id)).toEqual(["recap-2026-11-28"]);
  });

  it("waits out the person's quiet hours, trying again each minute inside the window", async () => {
    let t = at(20, 0);
    let quiet = true;
    const s = service();
    s.turnOn([s.users.avery.id]);
    const tries: string[] = [];
    const r = s.make(() => t, async (_u, n) => (tries.push(n.id), quiet ? { quiet: true } : { quiet: false, ok: 1, tried: 1 }));
    await r.tick();
    t = at(20, 1);
    await r.tick();
    expect(s.last(s.users.avery.id)).toBeUndefined();
    quiet = false;
    t = at(20, 30);
    await r.tick();
    await r.tick();
    expect(tries).toEqual(["recap-2026-11-27", "recap-2026-11-27", "recap-2026-11-27"]);
    expect(s.last(s.users.avery.id)).toBe("2026-11-27");
  });

  it("a removed account gets nothing; a send that fails isn't retried all evening", async () => {
    const s = service();
    s.turnOn(["gone-id", s.users.avery.id]);
    let calls = 0;
    const r = s.make(() => at(20, 5), async () => {
      calls++;
      throw new Error("push service down");
    });
    await r.tick();
    await r.tick();
    expect(calls).toBe(1); // avery only, once
    expect(s.logs.join("\n")).toMatch(/failed: push service down/);
  });
});

describe("recap routes", () => {
  async function serve(fn: (base: string, x: { kc: string; jc: string; file: string }) => Promise<void>) {
    const dir = mkdtempSync(path.join(tmpdir(), "porchlight-recap-app-"));
    const auth = new AuthStore(path.join(dir, "auth.json"));
    const avery = auth.addUser("avery", "Avery", true).user;
    const jo = auth.addUser("jo", "Jo", false, ["back_yard"]).user;
    const file = path.join(dir, "recap.json");
    let between: ((a: number, b: number, c: Set<string>) => Promise<Moment[]>) | undefined;
    const recap = createRecap({
      store: new RecapStore(file),
      auth,
      cameras: cams,
      timeZone: TZ,
      moments: (a, b, c) => between!(a, b, c),
      now: () => at(22),
    });
    const config = testConfig({ stateDir: dir, auth: testAuth(), cameras: cams, ask: { ...testConfig().ask, timeZone: TZ } });
    // a decorator stands in for batch A's modules: the recap must carry what the API hands out
    const decorators = [(m: Moment) => (m.id === "late" ? { ...m, unusual: { score: 0.8, why: "late" } } : m)];
    const { app, momentsBetween } = createApp({ config, source: memorySource(day), auth, decorators, setup: { "/api/recap": recap.router } });
    between = momentsBetween;
    const server = await listenLocal(app);
    try {
      await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, {
        kc: `porchlight_session=${auth.startSession(avery.id, "t")}`,
        jc: `porchlight_session=${auth.startSession(jo.id, "t")}`,
        file,
      });
    } finally {
      server.close();
    }
  }
  const put = (base: string, body: unknown, cookie: string, origin = "https://porchlight.example.com") =>
    fetch(`${base}/api/recap/settings`, { method: "PUT", headers: { "content-type": "application/json", cookie, origin }, body: JSON.stringify(body) });

  it("needs a session; shows only the person's cameras; moments decorated as the API hands them out", () =>
    serve(async (base, { kc, jc }) => {
      expect((await fetch(`${base}/api/recap`)).status).toBe(401);
      expect((await fetch(`${base}/api/recap/settings`)).status).toBe(401);
      const r = await (await fetch(`${base}/api/recap?day=2026-11-27`, { headers: { cookie: kc } })).json();
      expect(r.day).toBe("2026-11-27");
      expect(r.from).toBe(MIDNIGHT);
      expect(r.moments.map((m: Moment) => m.id)).toEqual(["early", "hushed", "box", "inside", "taken", "car", "late"]);
      expect(r.moments.at(-1).unusual).toEqual({ score: 0.8, why: "late" });
      const today = await (await fetch(`${base}/api/recap`, { headers: { cookie: kc } })).json();
      expect(today.day).toBe("2026-11-27"); // now = 22:00 on the 27th
      const jo = await (await fetch(`${base}/api/recap?day=2026-11-27`, { headers: { cookie: jc } })).json();
      expect(jo.moments.map((m: Moment) => m.id)).toEqual(["early", "hushed"]);
      expect(jo.cameras.map((c: { id: string }) => c.id)).toEqual(["back_yard"]);
      for (const bad of ["day=2026-02-30", "day=", "day=2026-11-27&day=2026-11-26"]) expect((await fetch(`${base}/api/recap?${bad}`, { headers: { cookie: kc } })).status).toBe(400);
      const old = await (await fetch(`${base}/api/recap?day=2026-10-01`, { headers: { cookie: kc } })).json();
      expect(old.moments).toEqual([]);
    }));

  it("settings: off by default, per person, validated, partial changes keep the rest, only from our own page", () =>
    serve(async (base, { kc, jc, file }) => {
      expect(await (await fetch(`${base}/api/recap/settings`, { headers: { cookie: kc } })).json()).toEqual({ on: false, at: "20:00" });
      expect(await (await put(base, { on: true, at: "19:30" }, kc)).json()).toEqual({ on: true, at: "19:30" });
      expect(await (await put(base, { on: false }, kc)).json()).toEqual({ on: false, at: "19:30" }); // FEAT-1: no defaults
      expect(await (await put(base, { on: true }, kc)).json()).toEqual({ on: true, at: "19:30" });
      expect(await (await fetch(`${base}/api/recap/settings`, { headers: { cookie: jc } })).json()).toEqual({ on: false, at: "20:00" });
      for (const bad of [{ at: "24:00" }, { at: "7:30" }, { on: "yes" }, { on: true, last: "2026-11-27" }]) expect((await put(base, bad, kc)).status).toBe(400);
      expect((await put(base, { on: false }, kc, "https://evil.example")).status).toBe(403);
      const saved = JSON.parse(readFileSync(file, "utf8")).people;
      expect(Object.values(saved)).toEqual([{ on: true, at: "19:30" }]);
    }));
});
