import express from "express";
import { listenLocal } from "./listen.js";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import type { Authed, User } from "../src/auth.js";
import type { CameraConfig } from "../src/config.js";
import type { MatchInput, MatchResult, Matcher } from "../src/describer.js";
import { matchPrompt } from "../src/describer.js";
import type { NotifyPayload } from "../src/notifier.js";
import type { SearchFn, SearchHit, Spread } from "../src/search.js";
import { createWatcher, FLOOR, levelOf, threshold, WatchStore, watchRoutes, type Watch, type When } from "../src/watches.js";
import { memorySource, moment } from "./memory-source.js";

const NOW = 1_800_000_000;
const cam = (over: Partial<CameraConfig>): CameraConfig => ({ id: "x", name: "X", live: { tile: "x", full: "x" }, indoor: false, describe: false, ...over });
const cameras = [
  cam({ id: "front_porch", name: "Front porch", describe: true, note: "the front porch" }),
  // describe on an indoor camera: the schema refuses it, and the watcher must still never ask Claude (rule 7)
  cam({ id: "kitchen", name: "Kitchen", indoor: true, describe: true }),
];
const SPREAD: Record<string, Spread> = { front_porch: { mean: 0.2, sd: 0.02, n: 100 }, kitchen: { mean: 0.1, sd: 0.02, n: 100 } };

function fakeSearch(scores: Record<string, number>, hits: SearchHit[] = []) {
  const calls: { texts: string[]; ids: string[] }[] = [];
  const fn = (async () => hits) as SearchFn;
  fn.score = async (texts, ids) => {
    calls.push({ texts, ids });
    return {
      scores: Object.fromEntries(ids.filter((i) => i in scores).map((i) => [i, texts.map(() => scores[i])])),
      missing: ids.filter((i) => !(i in scores)),
    };
  };
  fn.spread = async (texts) => texts.map(() => SPREAD);
  return { fn, calls, scores };
}

function matcher(answer: (i: MatchInput) => MatchResult): Matcher & { seen: MatchInput[] } {
  const seen: MatchInput[] = [];
  return { model: "m", seen, match: async (i) => (seen.push(i), answer(i)) };
}

const watch = (over: Partial<Watch> = {}): Watch => ({ id: "w1", userId: "u1", text: "a red car", cameras: [], level: "normal", when: "always", on: true, created: NOW - 1000, ...over });

function setup(o: { scores: Record<string, number>; moments: ReturnType<typeof moment>[]; watches?: Watch[]; answer?: (i: MatchInput) => MatchResult; visible?: string[]; picked?: string[] }) {
  const store = new WatchStore(null);
  store.data.watches = o.watches ?? [watch()];
  const search = fakeSearch(o.scores);
  const m = matcher(o.answer ?? (() => ({ matches: true, description: "A red car parks." })));
  const sent: { userId: string; p: NotifyPayload; when: When }[] = [];
  const w = createWatcher({
    store,
    cameras,
    source: memorySource(o.moments),
    search: search.fn,
    visible: () => new Set(o.visible ?? ["front_porch", "kitchen"]),
    matcher: o.picked ? (c) => (o.picked!.push(c.id), m) : m,
    deliver: async (userId, p, when) => (sent.push({ userId, p, when }), true),
    publicUrl: "https://pl.example",
    now: () => NOW,
    log: () => {},
  });
  return { store, search, m, sent, w };
}

describe("thresholds", () => {
  it("is the camera's mean plus the level's spreads, never under the floor", () => {
    expect(threshold("normal", SPREAD.front_porch)).toBeCloseTo(0.25);
    expect(threshold("strict", SPREAD.front_porch)).toBeCloseTo(0.26);
    expect(threshold("loose", SPREAD.kitchen)).toBe(FLOOR);
    expect(threshold("loose", { mean: 0.2, sd: 0.02, n: 5 })).toBeCloseTo(FLOOR + 0.05); // too few to judge
    expect(levelOf(0.255, SPREAD.front_porch)).toBe("normal");
    expect(levelOf(0.2, SPREAD.front_porch)).toBeNull();
  });
});

describe("watcher", () => {
  it("confirms an outdoor match with Claude, pushes once and records it on the moment", async () => {
    const s = setup({ scores: { e1: 0.21, e2: 0.3 }, moments: [moment({ id: "m1", cameraId: "front_porch", start: NOW - 60, eventIds: ["e1", "e2"] })] });
    expect(await s.w.tick()).toBe(2);
    expect(s.m.seen[0]).toMatchObject({ text: "a red car", cameraNote: "the front porch" });
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toMatchObject({ userId: "u1", when: "always", p: { title: "Front porch: a red car", message: "A red car parks.", status: "verified", url: "https://pl.example/moments/m1" } });
    expect(s.store.data.matches.m1[0]).toMatchObject({ watch: "w1", track: "e2", status: "confirmed", pushed: true });
    expect(await s.w.tick()).toBe(0); // nothing new to score, nothing sent twice
    expect(s.sent).toHaveLength(1);
  });

  it("asks the matcher chosen for the moment's camera", async () => {
    const picked: string[] = [];
    const s = setup({ scores: { e1: 0.3 }, moments: [moment({ id: "m1", cameraId: "front_porch", start: NOW - 60, eventIds: ["e1"] })], picked });
    await s.w.tick();
    expect(picked).toEqual(["front_porch"]);
    expect(s.m.seen).toHaveLength(1);
  });

  it("goes on CLIP alone indoors (frames never leave the house)", async () => {
    const s = setup({ scores: { k1: 0.23 }, moments: [moment({ id: "m2", cameraId: "kitchen", start: NOW - 60, eventIds: ["k1"] })] });
    await s.w.tick();
    expect(s.m.seen).toHaveLength(0);
    expect(s.sent[0].p).toMatchObject({ status: "detected", message: 'Looks like "a red car"' });
    expect(s.store.data.matches.m2[0].status).toBe("detected");
  });

  it("keeps Claude's no, pushes nothing, and stops asking after two", async () => {
    const s = setup({
      scores: { e1: 0.3 },
      moments: [moment({ id: "m1", cameraId: "front_porch", start: NOW - 60, eventIds: ["e1", "e2", "e3"] })],
      answer: () => ({ matches: false, description: "A grey van." }),
    });
    await s.w.tick();
    expect(s.sent).toHaveLength(0);
    expect(s.store.data.matches.m1[0]).toMatchObject({ status: "rejected", description: "A grey van." });
    s.search.scores.e2 = 0.31;
    await s.w.tick();
    s.search.scores.e3 = 0.32;
    await s.w.tick();
    expect(s.m.seen).toHaveLength(2);
  });

  it("waits for a close-up that isn't indexed yet, and ignores what's under the level or on cameras the person can't see", async () => {
    const s = setup({
      scores: { low: 0.24 },
      moments: [
        moment({ id: "m1", cameraId: "front_porch", start: NOW - 30, eventIds: ["late", "low"] }),
        moment({ id: "m3", cameraId: "kitchen", start: NOW - 30, eventIds: ["hidden"] }),
      ],
      visible: ["front_porch"],
    });
    await s.w.tick();
    expect(s.sent).toHaveLength(0);
    expect(s.search.calls[0].ids).not.toContain("hidden");
    s.search.scores.late = 0.29;
    await s.w.tick();
    expect(s.search.calls[1].ids).toEqual(["late"]);
    expect(s.sent).toHaveLength(1);
  });

  it("spends no check on a track with no snapshot yet, and checks it once the snapshot lands", async () => {
    const s = setup({ scores: { e1: 0.3 }, moments: [moment({ id: "m1", cameraId: "front_porch", start: NOW - 60, eventIds: ["e1"] })] });
    const src = memorySource([moment({ id: "m1", cameraId: "front_porch", start: NOW - 60, eventIds: ["e1"] })]);
    let ready = false;
    const real = src.verifyInput.bind(src);
    const w = createWatcher({
      store: s.store, cameras, source: { ...src, verifyInput: async (m) => (ready ? real(m) : null) }, search: s.search.fn,
      visible: () => new Set(["front_porch"]), matcher: s.m, maxChecksPerHour: 1,
      deliver: async (userId, p, when) => (s.sent.push({ userId, p, when }), true), publicUrl: "https://pl.example", now: () => NOW, log: () => {},
    });
    await w.tick();
    expect(s.sent).toHaveLength(0);
    ready = true;
    await w.tick(); // the one check of the hour is still there, and the track is scored again
    expect(s.m.seen).toHaveLength(1);
    expect(s.sent).toHaveLength(1);
  });

  it("leaves switched-off alerts and old moments alone", async () => {
    const s = setup({
      scores: { e1: 0.3, old: 0.3 },
      moments: [moment({ id: "m1", cameraId: "front_porch", start: NOW - 60, eventIds: ["e1"] }), moment({ id: "m0", cameraId: "front_porch", start: NOW - 3600, eventIds: ["old"] })],
      watches: [watch({ on: false })],
    });
    expect(await s.w.tick()).toBe(0);
    s.store.data.watches[0].on = true;
    await s.w.tick();
    expect(Object.keys(s.store.data.matches)).toEqual(["m1"]);
  });

  it("asks Claude with the person's words quoted, never the word box", () => {
    const p = matchPrompt({ text: 'a man "with" a\nladder', cameraNote: "the porch" });
    expect(p).toContain('"a man  with  a ladder"');
    expect(p).toContain("outlined area");
  });
});

/** One request against an express app on a free port, as `user`. */
async function call(a: express.Express, method: string, path: string, user: string, body?: object) {
  const server = await listenLocal(a);
  try {
    const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
      method,
      headers: { "content-type": "application/json", "x-user": user },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, body: await r.json() };
  } finally {
    server.close();
  }
}

describe("routes", () => {
  const users: Record<string, User> = {
    avery: { id: "avery", name: "avery", display: "Avery", admin: true, passkeys: [], created: 0 },
    robin: { id: "robin", name: "robin", display: "Robin", admin: false, passkeys: [], created: 0, cameras: ["kitchen"] },
  };
  function app(store: WatchStore, hits: SearchHit[] = []) {
    const search = fakeSearch({}, hits);
    const moments = [moment({ id: "m1", cameraId: "front_porch", start: NOW - 100, eventIds: ["t1", "t2"] }), moment({ id: "m2", cameraId: "front_porch", start: NOW - 50, eventIds: ["t3"] })];
    const src = memorySource(moments);
    src.momentsForTracks = async (tracks) => new Map(tracks.map((t) => [t.id, moments.find((m) => m.eventIds.includes(t.id))!]));
    const a = express();
    a.use(express.json());
    a.use((req, _res, next) => {
      (req as Authed).user = users[String(req.headers["x-user"])];
      next();
    });
    a.use("/api/watches", watchRoutes({ store, cameras, source: src, search: search.fn, confirmed: new Set(["front_porch"]), now: () => NOW }));
    return a;
  }

  it("creates, lists, changes and deletes only your own alerts, on cameras you can see", async () => {
    const store = new WatchStore(null);
    const a = app(store);
    const made = await call(a, "POST", "/api/watches", "robin", { text: " a red car ", cameras: ["kitchen", "front_porch"] });
    expect(made.status).toBe(200);
    expect(made.body.watch).toMatchObject({ text: "a red car", cameras: ["kitchen"], level: "normal", when: "always", on: true, userId: "robin" });
    const id = made.body.watch.id;
    expect((await call(a, "GET", "/api/watches", "avery")).body.watches).toEqual([]);
    expect((await call(a, "GET", "/api/watches", "robin")).body).toMatchObject({ watches: [{ id }], confirmed: [] });
    expect((await call(a, "PATCH", `/api/watches/${id}`, "avery", { on: false })).status).toBe(404);
    expect((await call(a, "PATCH", `/api/watches/${id}`, "robin", { level: "strict", on: false })).body.watch).toMatchObject({ level: "strict", on: false });
    expect((await call(a, "POST", "/api/watches", "robin", { text: "x" })).status).toBe(400);
    expect((await call(a, "DELETE", `/api/watches/${id}`, "avery")).status).toBe(404);
    expect((await call(a, "DELETE", `/api/watches/${id}`, "robin")).status).toBe(200);
    expect(store.data.watches).toEqual([]);
  });

  it("changes only the fields sent: a toggle keeps cameras, level and when (FEAT-1)", async () => {
    const store = new WatchStore(null);
    store.data.watches = [watch({ userId: "robin", cameras: ["kitchen"], level: "strict", when: "away", on: true })];
    const a = app(store);
    expect((await call(a, "PATCH", "/api/watches/w1", "robin", { on: false })).body.watch).toMatchObject({ cameras: ["kitchen"], level: "strict", when: "away", on: false });
    expect((await call(a, "PATCH", "/api/watches/w1", "robin", { text: "a blue car" })).body.watch).toMatchObject({ text: "a blue car", cameras: ["kitchen"], level: "strict", when: "away", on: false });
    expect(store.data.watches[0]).toMatchObject({ cameras: ["kitchen"], level: "strict", when: "away", on: false });
  });

  it("previews how often each level would have matched, one count per moment", async () => {
    const hits = [
      { id: "t1", camera: "front_porch", start: NOW - 100, score: 0.27 }, // strict
      { id: "t2", camera: "front_porch", start: NOW - 99, score: 0.255 }, // same moment
      { id: "t3", camera: "front_porch", start: NOW - 50, score: 0.245 }, // loose
    ];
    const r = await call(app(new WatchStore(null), hits), "POST", "/api/watches/preview", "avery", { text: "a red car", level: "normal" });
    expect(r.status).toBe(200);
    expect(r.body.counts).toEqual({ strict: 1, normal: 1, loose: 2 });
    expect(r.body.moments.map((m: { id: string }) => m.id)).toEqual(["m1"]);
    expect(r.body.confirmed).toEqual(["front_porch"]);
  });

  it("shows a moment's matches only to the alert's owner", async () => {
    const store = new WatchStore(null);
    store.data.matches.m1 = [{ watch: "w1", userId: "avery", text: "a red car", track: "t1", score: 0.3, status: "confirmed", description: "A red car.", at: NOW, pushed: true }];
    const a = app(store);
    expect((await call(a, "GET", "/api/watches/moment/m1", "avery")).body.matches).toEqual([{ text: "a red car", status: "confirmed", description: "A red car.", score: 0.3, pushed: true }]);
    expect((await call(a, "GET", "/api/watches/moment/m1", "robin")).body.matches).toEqual([]);
  });
});
