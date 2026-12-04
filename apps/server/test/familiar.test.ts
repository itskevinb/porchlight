import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import express from "express";
import { describe, expect, it } from "vitest";
import type { Authed } from "../src/auth.js";
import { AuthStore } from "../src/auth.js";
import { parseConfig, type CameraConfig } from "../src/config.js";
import { FaceService, FacesUnavailable, type FaceMatch, type Person } from "../src/faces.js";
import { confident, familiarRoutes, familyFilter, FamilyStore, namesEnricher, peopleIn, withNames } from "../src/familiar.js";
import type { Track } from "../src/grouping.js";
import type { Moment } from "../src/moments.js";
import { createNotifier, type NotifyPayload } from "../src/notifier.js";
import { createPush, PushStore } from "../src/push.js";
import { listenLocal } from "./listen.js";

const NOW = 1_800_000_000;
const C = { scoreOver: 0.05, margin: 0.1 }; // the defaults
const porch = { id: "front_porch", name: "Front porch", live: { tile: "s", full: "s" }, indoor: false, describe: true, faces: true, notify: { labels: ["person"] } } as CameraConfig;
const yard = { ...porch, id: "back_yard", name: "Back yard", faces: false } as CameraConfig;
const m = (eventIds: string[]): Moment => ({
  id: eventIds[0], cameraId: "front_porch", cameraName: "Front porch", start: NOW - 20, end: null, severity: "alert", reviewed: false,
  objects: ["person"], zones: [], title: "Person", eventIds,
});
const track = (id: string, label = "person"): Track => ({ id, camera: "front_porch", label, start: NOW - 20, end: null, score: 0.9, box: [0, 0, 1, 1], zones: [] });
const payload = (over: Partial<NotifyPayload> = {}): NotifyPayload => ({
  moment_id: "t1", camera: "front_porch", camera_name: "Front porch", label: "person", status: "verified", title: "Front porch: Person",
  message: "A woman walks up the steps.", image: "", url: "", ...over,
});
// ArcFace (threshold 0.30): Sam and Alex clearly; Jo only at the display bar; a decoration; one from an old face service
const MATCHES: Record<string, FaceMatch> = {
  t_sam: { person: "p_sam", name: "Sam", ignore: false, score: 0.45, margin: 0.33 },
  t_sam2: { person: "p_sam", name: "Sam", ignore: false, score: 0.4, margin: 0.2 },
  t_alex: { person: "p_alex", name: "Alex", ignore: false, score: 0.38, margin: 0.25 },
  t_jo: { person: "p_jo", name: "Jo", ignore: false, score: 0.32, margin: 0.2 }, // shown on the moment, not in an alert
  t_close: { person: "p_alex", name: "Alex", ignore: false, score: 0.5, margin: 0.06 }, // two people about as close
  t_ghost: { person: "p_ghost", name: "Not a person", ignore: true, score: 0.6, margin: 0.5 },
  t_old: { person: "p_sam", name: "Sam", ignore: false, score: 0.6 },
};
const faces = { matchOf: (t: string) => MATCHES[t], threshold: 0.3 as number | null };

describe("confident names", () => {
  it("asks more than the display bar: score above the model's threshold plus scoreOver, and a clear lead", () => {
    expect(confident(MATCHES.t_sam, 0.3, C)).toBe(true);
    expect(confident(MATCHES.t_jo, 0.3, C)).toBe(false); // 0.32: named on the moment page, not in a push
    expect(confident(MATCHES.t_close, 0.3, C)).toBe(false);
    expect(confident(MATCHES.t_ghost, 0.3, C)).toBe(false); // "Not a person" never counts
    expect(confident(MATCHES.t_old, 0.3, C)).toBe(false); // no margin: an older face service
    expect(confident(MATCHES.t_sam, null, C)).toBe(false); // the service hasn't said its threshold
    expect(confident(undefined, 0.3, C)).toBe(false);
    expect(confident(MATCHES.t_sam, 0.42, C)).toBe(false); // SFace's bar (0.42 + 0.05) is higher
  });

  it("lists each person once, best first, and says when every person track is someone", () => {
    expect(peopleIn(["t_alex", "t_sam", "t_sam2"], faces.matchOf, 0.3, C)).toEqual({ ids: ["p_sam", "p_alex"], names: ["Sam", "Alex"], all: true });
    expect(peopleIn(["t_sam", "t_unknown"], faces.matchOf, 0.3, C)).toEqual({ ids: ["p_sam"], names: ["Sam"], all: false });
    expect(peopleIn(["t_sam", "t_jo"], faces.matchOf, 0.3, C).all).toBe(false); // a low-confidence match is partial
    expect(peopleIn(["t_sam", "t_ghost"], faces.matchOf, 0.3, C).all).toBe(false);
    expect(peopleIn([], faces.matchOf, 0.3, C)).toEqual({ ids: [], names: [], all: false });
  });

  it("writes the names into the push", () => {
    expect(withNames(payload(), porch, { ids: ["p_sam"], names: ["Sam"], all: true })).toMatchObject({
      title: "Front porch: Sam", message: "Sam is at the Front porch. A woman walks up the steps.",
    });
    expect(withNames(payload({ status: "unsure", message: "Person (Claude wasn't sure)" }), porch, { ids: ["a", "b"], names: ["Sam", "Alex"], all: true })).toMatchObject({
      title: "Front porch: Sam and Alex", message: "Sam and Alex are at the Front porch.",
    });
    // someone else is there too: the title stays "Person"
    expect(withNames(payload(), porch, { ids: ["p_sam"], names: ["Sam"], all: false })).toMatchObject({
      title: "Front porch: Person", message: "Sam was seen here too. A woman walks up the steps.",
    });
  });
});

describe("names enricher", () => {
  const tracks: Record<string, Track[]> = {
    t_sam: [track("t_sam"), track("dog1", "dog")],
    t_jo: [track("t_jo")],
    t_both: [track("t_both"), track("t_sam")],
  };
  const tracksOf = async (x: Moment) => tracks[x.eventIds[0]] ?? x.eventIds.map((id) => track(id));
  const enrich = (names: boolean) => namesEnricher({ faces, tracksOf, config: { names, ...C } });

  it("sets facts.people always, and the text only with names on", async () => {
    const off = await enrich(false)(m(["t_sam"]), porch, payload());
    expect(off.title).toBe("Front porch: Person");
    expect(off.facts?.people).toEqual({ ids: ["p_sam"], names: ["Sam"], all: true }); // the dog isn't a person track
    const on = await enrich(true)(m(["t_sam"]), porch, payload());
    expect(on).toMatchObject({ title: "Front porch: Sam", facts: { people: { all: true } } });
  });

  it("leaves the push alone with no confident name, on a camera without faces, and for alarms", async () => {
    const p = payload();
    expect(await enrich(true)(m(["t_jo"]), porch, p)).toBe(p);
    expect(await enrich(true)(m(["t_live"]), porch, p)).toBe(p); // the person still there: not matched yet
    expect(await enrich(true)(m(["t_sam"]), yard, p)).toBe(p);
    const alarm = payload({ label: "smoke_alarm", title: "Front porch: Smoke alarm" });
    expect(await enrich(true)(m(["t_sam"]), porch, alarm)).toBe(alarm);
  });

  it("keeps other alert kinds' text but still says who", async () => {
    const loiter = payload({ title: "Front porch: Someone's been here 5 min", facts: { kind: "loiter" } });
    const out = await enrich(true)(m(["t_sam"]), porch, loiter);
    expect(out.title).toBe(loiter.title);
    expect(out.facts).toMatchObject({ kind: "loiter", people: { names: ["Sam"] } });
  });

  it("runs in the notifier, once, before the push goes out", async () => {
    const sent: NotifyPayload[] = [];
    const n = createNotifier({
      publicUrl: "https://p.example", cooldownSeconds: 0, now: () => NOW, log: () => {},
      channels: [async (p) => void sent.push(p)],
      cameraOf: (id) => (id === "front_porch" ? porch : undefined),
      enrich: [enrich(true)],
    });
    await n.onVerdict(m(["t_both"]), porch, { status: "verified", checked: "person", actual: "person", description: "Two people at the door.", model: "x", at: NOW });
    expect(sent[0]).toMatchObject({ title: "Front porch: Person", message: "Sam was seen here too. Two people at the door.", facts: { people: { ids: ["p_sam"], all: false } } });
  });
});

describe("family filter", () => {
  const store = new FamilyStore(null);
  store.setFamily("p_sam", true);
  store.setFamily("p_alex", true);
  store.setSkip("u_quiet", true);
  const f = familyFilter(store);
  const people = (ids: string[], all: boolean) => payload({ facts: { people: { ids, names: ids, all } } });

  it("holds back only an all-family moment, only for a person who asked", () => {
    expect(f("u_quiet", people(["p_sam", "p_alex"], true))).toBe(false);
    expect(f("u_other", people(["p_sam", "p_alex"], true))).toBe(true); // switch off (the default)
  });

  it("never on a partial match, a stranger, unknown facts or an alarm", () => {
    expect(f("u_quiet", people(["p_sam"], false))).toBe(true); // someone not recognised is there too
    expect(f("u_quiet", people(["p_sam", "p_jo"], true))).toBe(true); // Jo isn't family
    expect(f("u_quiet", people([], true))).toBe(true);
    expect(f("u_quiet", payload())).toBe(true); // no facts: never silence on a guess
    expect(f("u_quiet", { ...people(["p_sam"], true), label: "smoke_alarm" })).toBe(true);
    expect(f("u_quiet", { ...people(["p_sam"], true), label: "glass_break" })).toBe(true); // breaking glass isn't family coming home
  });

  it("holds back person pushes only: a car, package or loiter push in a family-only moment still goes out (review 2026-12)", () => {
    expect(f("u_quiet", { ...people(["p_sam"], true), label: "car" })).toBe(true);
    expect(f("u_quiet", { ...people(["p_sam"], true), label: "package" })).toBe(true);
    const loiter = people(["p_sam"], true);
    expect(f("u_quiet", { ...loiter, facts: { ...loiter.facts, kind: "loiter" } } as typeof loiter)).toBe(true);
  });

  it("keeps marks and switches in a small file", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "porchlight-family-"));
    const file = path.join(dir, "family.json");
    const a = new FamilyStore(file);
    a.setFamily("p_sam", true);
    a.setSkip("u1", true);
    a.setSkip("u1", false);
    a.setSkip("u2", true);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ family: ["p_sam"], skip: ["u2"] });
    const b = new FamilyStore(file);
    expect(b.isFamily("p_sam") && b.skips("u2") && !b.skips("u1")).toBe(true);
    expect(new FamilyStore(path.join(dir, "missing.json")).data).toEqual({ family: [], skip: [] });
  });

  it("works through push.ts: the family-only alert reaches the others, an alarm reaches everyone", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "porchlight-family-push-"));
    const auth = new AuthStore(path.join(dir, "auth.json"));
    const pushStore = new PushStore(path.join(dir, "push.json"));
    const fam = new FamilyStore(null);
    const quiet = auth.addUser("riley", "Riley", true).user;
    const other = auth.addUser("morgan", "Morgan", true).user;
    fam.setFamily("p_sam", true);
    fam.setSkip(quiet.id, true);
    for (const [u, n] of [[quiet, "riley"], [other, "morgan"]] as const) {
      pushStore.data.subs.push({ id: n, userId: u.id, endpoint: `https://web.push.apple.com/${n}`, keys: { p256dh: "k", auth: "a" }, device: "iPhone", created: 0 });
      pushStore.data.rules[u.id] = { cameras: { front_porch: "always" }, quiet: { on: false, from: "22:00", to: "07:00" } };
    }
    const got: string[] = [];
    const push = createPush({
      store: pushStore, auth, cameras: ["front_porch"], publicUrl: "https://p.example", timeZone: "America/New_York", log: () => {},
      filters: [familyFilter(fam)],
      send: async (sub) => (got.push(sub.endpoint.split("/").pop()!), { statusCode: 201 }),
    });
    await push.sendAlert(payload({ facts: { people: { ids: ["p_sam"], names: ["Sam"], all: true } } }));
    expect(got).toEqual(["morgan"]);
    got.length = 0;
    await push.sendAlert(payload({ facts: { people: { ids: ["p_sam"], names: ["Sam"], all: false } } }));
    expect(got.sort()).toEqual(["morgan", "riley"]);
    got.length = 0;
    await push.sendUrgent(payload({ label: "smoke_alarm", facts: { people: { ids: ["p_sam"], names: ["Sam"], all: true } } }));
    expect(got.sort()).toEqual(["morgan", "riley"]);
  });
});

describe("familiar routes", () => {
  const people: Person[] = [
    { id: "p_sam", name: "Sam", ignore: false, faces: [] },
    { id: "p_ghost", name: "Not a person", ignore: true, faces: [] },
  ];
  async function serve(fn: (base: string, store: FamilyStore) => Promise<void>, down = false) {
    const store = new FamilyStore(null);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const who = req.headers["x-user"];
      if (who) (req as Authed).user = { id: String(who), admin: who === "admin" } as Authed["user"];
      next();
    });
    app.use("/api/familiar", familiarRoutes({
      store, isAdmin: (req) => !!(req as Authed).user?.admin, names: false,
      people: async () => {
        if (down) throw new FacesUnavailable("Face recognition isn't running");
        return people;
      },
    }));
    const server = await listenLocal(app);
    try {
      await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, store);
    } finally {
      server.close();
    }
  }
  const put = (base: string, p: string, user: string, body: unknown) =>
    fetch(base + p, { method: "PUT", headers: { "content-type": "application/json", "x-user": user }, body: JSON.stringify(body) });

  it("lets admins mark named people as family, and everyone set their own switch", () =>
    serve(async (base, store) => {
      expect((await put(base, "/api/familiar/people/p_sam", "u1", { family: true })).status).toBe(403);
      expect((await put(base, "/api/familiar/people/p_sam", "admin", { family: true })).status).toBe(200);
      expect(store.isFamily("p_sam")).toBe(true);
      expect((await put(base, "/api/familiar/people/p_ghost", "admin", { family: true })).status).toBe(404); // "Not a person"
      expect((await put(base, "/api/familiar/people/nobody", "admin", { family: true })).status).toBe(404);
      expect((await put(base, "/api/familiar/people/p_sam", "admin", { family: "yes" })).status).toBe(400);
      expect(await (await put(base, "/api/familiar/me", "u1", { skip: true })).json()).toEqual({ skip: true });
      expect(store.skips("u1") && !store.skips("admin")).toBe(true);
      const mine = await (await fetch(`${base}/api/familiar`, { headers: { "x-user": "u1" } })).json();
      expect(mine).toEqual({ family: ["p_sam"], skip: true, names: false });
      const theirs = await (await fetch(`${base}/api/familiar`, { headers: { "x-user": "u2" } })).json();
      expect(theirs.skip).toBe(false); // off by default
    }));

  it("says the face service is down instead of guessing", () =>
    serve(async (base) => {
      const r = await put(base, "/api/familiar/people/p_sam", "admin", { family: true });
      expect(r.status).toBe(503);
    }, true));
});

describe("face service threshold and margins", () => {
  it("keeps the service's threshold and each match's margin; an older service gives neither", async () => {
    let body: unknown = { matches: { t1: { person: "p", name: "Sam", ignore: false, score: 0.45, margin: 0.3 } }, threshold: 0.3 };
    const app = express();
    app.get("/faces/matches", (_req, res) => res.json(body));
    const server = await listenLocal(app);
    try {
      const fs = new FaceService(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      await fs.refresh();
      expect(fs.threshold).toBe(0.3);
      expect(fs.matchOf("t1")?.margin).toBe(0.3);
      body = { matches: { t1: { person: "p", name: "Sam", ignore: false, score: 0.45 } } };
      await fs.refresh();
      expect(fs.threshold).toBeNull();
      expect(confident(fs.matchOf("t1"), fs.threshold, C)).toBe(false);
    } finally {
      server.close();
    }
  });
});

describe("config", () => {
  it("is off by default: no names in push text", () => {
    expect(parseConfig({}).faceAlerts).toEqual({ names: false, scoreOver: 0.05, margin: 0.1 });
    expect(() => parseConfig({ faceAlerts: { margin: 0.01 } })).toThrow(); // never looser than the display margin
  });
});
