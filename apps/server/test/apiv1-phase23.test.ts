import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Router } from "express";
import { createApp } from "../src/app.js";
import { ApiKeyStore, SCOPES, type Scope } from "../src/apikeys.js";
import {
  apiV1,
  AskResponse,
  HushResponse,
  MomentResponse,
  MomentsResponse,
  openapi,
  PauseResponse,
  PausesResponse,
  RecapResponse,
  ROUTES,
  ScoredResponse,
  SpansResponse,
  StarResponse,
  SummaryResponse,
  type V1Inner,
} from "../src/apiv1.js";
import { AskBusy } from "../src/asker.js";
import { AuditLog, type AuditEntry } from "../src/audit.js";
import type { FaceService } from "../src/faces.js";
import type { Moment } from "../src/moments.js";
import { createPause } from "../src/pause.js";
import type { CameraState, KindState } from "../src/presence.js";
import { SearchUnavailable, type SearchFn } from "../src/search.js";
import { StarStore } from "../src/stars.js";
import type { Zone, ZoneStore } from "../src/zones.js";
import { camera, testConfig } from "./fixtures.js";
import { listenLocal } from "./listen.js";
import { memorySource, moment } from "./memory-source.js";

// /api/v1 phases 2 (read) and 3 (control), docs/api-design.md §11. The owner's answers, held by these tests: no face names
// anywhere, indoor cameras state only, pictures only where they are masked, every change audit-logged.

const off: KindState = { on: false, since: null, moment: null, check: null, lastSeen: null, clearAt: null };
const row = (id: string, indoor = false): CameraState => ({ camera: id, name: id, indoor, person: off, vehicle: off, animal: off, activity: off, health: "ok" });

let servers: Server[] = [];
afterEach(async () => {
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  servers = [];
});

const T = Math.floor(Date.now() / 1000) - 3600;
const HOUR = Math.floor(T / 3600) * 3600;

async function setup(o: { askPerHour?: number; searchDown?: boolean; homeFor?: string[]; pauseFile?: object } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "porchlight-api23-"));
  const rec = { stream: "x", eventsOnly: false };
  const cameras = [
    camera("front_porch", "Front porch", { faces: true, record: rec } as never),
    camera("back_yard", "Back yard", { record: rec } as never),
    camera("side", "Side", { record: rec } as never), // has a privacy mask
    camera("kitchen", "Kitchen", { indoor: true, record: rec, pauseWhenHome: ["avery"] } as never),
  ];
  for (const c of cameras) c.pauseWhenHome ??= [];
  const recordingsDir = path.join(dir, "rec");
  // three 10 s segments on the porch, in the hour of T
  const hourDir = path.join(recordingsDir, "front_porch", new Date(HOUR * 1000).toISOString().slice(0, 10), String(new Date(HOUR * 1000).getUTCHours()).padStart(2, "0"));
  mkdirSync(hourDir, { recursive: true });
  for (const s of ["10-00", "10-10", "10-20"]) writeFileSync(path.join(hourDir, `${s}.ts`), `ts-${s}`);
  const config = testConfig({ stateDir: dir, cameras, recordingsDir, api: { enabled: true, askPerHour: o.askPerHour ?? 3 } } as never);

  const ms: Moment[] = [
    moment({ id: "m1", cameraId: "front_porch", cameraName: "Front porch", start: T, end: T + 20, objects: ["person"], title: "Person in Front porch", eventIds: ["t1"], key: "t1", verdict: { status: "verified", actual: "person", description: "A person at the door" } }),
    moment({ id: "m2", cameraId: "back_yard", cameraName: "Back yard", start: T + 100, end: T + 110, objects: ["car"], title: "Car", eventIds: ["t2"], key: "t2", severity: "detection" }),
    moment({ id: "m3", cameraId: "front_porch", cameraName: "Front porch", start: T + 200, end: T + 210, objects: ["person"], title: "Person", eventIds: ["t3"], key: "t3", verdict: { status: "hushed", actual: "skeleton", description: "A decoration" } }),
    moment({ id: "k1", cameraId: "kitchen", cameraName: "Kitchen", start: T + 50, end: T + 60, objects: ["person"], title: "Person", eventIds: ["tk"], key: "tk" }),
  ];
  const source = memorySource(ms);
  const byTrack = new Map(ms.map((m) => [m.key!, m]));
  source.momentsForTracks = async (hits) => new Map(hits.filter((h) => byTrack.has(h.id)).map((h) => [h.id, byTrack.get(h.id)!]));
  const searched: { text: string; cameras: string[] }[] = [];
  const search = Object.assign(
    async (q: { text: string; cameras: string[] }) => {
      if (o.searchDown) throw new SearchUnavailable("Search isn't running");
      searched.push({ text: q.text, cameras: q.cameras });
      return ["t1", "tk", "t2"].map((id, i) => ({ id, score: 0.3 - i * 0.01 }));
    },
    { similar: async () => [{ id: "t2", score: 0.9 }, { id: "tk", score: 0.8 }] },
  ) as unknown as SearchFn;
  // faces: everything on the porch is "Sam" (as the app's title and `who` would say)
  const faces = { who: () => ["Sam"] } as unknown as FaceService;
  const zoneData: Record<string, Zone[]> = { side: [{ id: "neighbour", name: "Neighbour", kind: "privacy", points: [[0, 0], [0.2, 0], [0.2, 0.2]], labels: [], alert: false } as unknown as Zone] };
  const zones = { get: (id: string) => zoneData[id] ?? [], names: () => ({}) } as unknown as ZoneStore;
  const stars = new StarStore(null);
  const marks: { id: string; by: string }[] = [];
  const hushed = new Set<string>();
  const feedback = {
    mark: async (m: Moment, by: string) => {
      if (m.id === "m2") throw new Error("Its close-up isn't ready yet: try again in a minute");
      marks.push({ id: m.id, by });
      hushed.add(m.id);
    },
    unmark: (id: string) => hushed.delete(id),
    keepReal: () => {},
    hushOf: (id: string) => (hushed.has(id) ? { why: "marked" as const } : null),
    router: () => (() => {}) as unknown as Router,
  };
  const asked: { moments: Moment[]; cameras: string[] | undefined; maxPerHour?: number }[] = [];
  let askCount = 0;
  const makeAsk = (moments: (after: number, c: Set<string>) => Promise<Moment[]>, _look: unknown, history: unknown, maxPerHour?: number) => async (q: string, cams?: string[]) => {
    if (history) throw new Error("the API's Ask must not get the history tool (it names people)");
    if (++askCount > (maxPerHour ?? 99)) throw new AskBusy("Ask is busy: try again in a while");
    const seen = await moments(0, new Set(cams));
    asked.push({ moments: seen, cameras: cams, maxPerHour });
    return { answer: `About ${q}: ${seen.length} moments`, moments: seen, considered: seen.length, since: 0 };
  };
  const store = new ApiKeyStore(path.join(dir, "api-keys.json"));
  const audits: AuditEntry[] = [];
  const audit = (e: AuditEntry) => audits.push(e);
  const presenceOf = (name: string) => ((o.homeFor ?? []).includes(name) ? ("home" as const) : ("away" as const));
  if (o.pauseFile) writeFileSync(path.join(dir, "pause.json"), JSON.stringify(o.pauseFile));
  const pause = createPause({ file: path.join(dir, "pause.json"), cameras, presenceOf, log: () => {} });
  pause.tick();
  const frames: { stream: string; w: string | null }[] = [];
  let inner: V1Inner | undefined;
  const v1 = apiV1({
    store,
    presence: { state: () => [row("front_porch"), row("back_yard"), row("side"), row("kitchen", true)], subscribe: () => () => {} },
    cameras,
    audit,
    recordingsDir,
    timeZone: "America/New_York",
    publicUrl: "https://porchlight.example.com",
    pause,
  });
  const { app } = createApp({
    config,
    source,
    search,
    faces,
    zones,
    stars,
    feedback: feedback as never,
    makeAsk: makeAsk as never,
    audit,
    v1: (i) => {
      inner = i;
      // go2rtc isn't here: the frame is recorded, not fetched
      return v1({ ...i, frame: async (stream, w) => (frames.push({ stream, w }), Buffer.from("jpeg")) });
    },
  });
  const server = await listenLocal(app);
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (p: string, k: string, x: { method?: string; body?: unknown; headers?: Record<string, string>; signal?: AbortSignal } = {}) =>
    fetch(base + p, {
      signal: x.signal,
      method: x.method ?? "GET",
      headers: { authorization: `Bearer ${k}`, ...(x.body ? { "content-type": "application/json" } : {}), ...x.headers },
      body: x.body ? JSON.stringify(x.body) : undefined,
    });
  const key = (scopes: Scope[], over: { cameras?: string[] | null; remote?: boolean } = {}) =>
    store.create({ name: "HomeHub", scopes, cameras: over.cameras ?? null, remote: over.remote ?? false, expiresDays: null, by: { id: "k", name: "Admin" } });
  return { dir, call, key, audits, stars, marks, asked, searched, frames, pause, source, inner: () => inner!, store };
}

/** A request for one route (as ROUTES names it), with whatever it needs to get past its own checks. */
function probe(route: string): [string, { method: string; body?: unknown }] {
  const [method, tpl] = route.split(" ");
  let p = tpl
    .replace("/moments/{id}", "/moments/m1")
    .replace("/cameras/{id}", "/cameras/front_porch")
    .replace("{path}", "2026-01-01/00/00-00.ts");
  const query: Record<string, string> = {
    "/cameras/{id}/recordings": `?after=${HOUR}&before=${HOUR + 3600}`,
    "/cameras/{id}/vod.m3u8": `?start=${HOUR}&end=${HOUR + 3600}`,
    "/summary": `?since=${T - 10}`,
  };
  p += query[tpl] ?? "";
  const bodies: Record<string, unknown> = {
    "POST /search": { q: "a red car" },
    "POST /moments/reviewed": { ids: ["m1"] },
    "POST /cameras/{id}/pause": { minutes: 5 },
    "POST /ask": { question: "who came by?" },
  };
  return [`/api/v1${p}`, { method, body: bodies[route] }];
}

describe("/api/v1 scopes", () => {
  it("every route the router serves needs its own scope (the one OpenAPI lists): every other scope gets 403, that one alone doesn't", async () => {
    const s = await setup();
    const scopeOf = new Map(openapiOps().map((x) => [`${x.method.toUpperCase()} ${x.path}`, x.scope]));
    expect(ROUTES.length).toBeGreaterThan(25);
    for (const route of ROUTES) {
      const need = scopeOf.get(route)!;
      expect(need, route).toBeDefined();
      const [p, x] = probe(route);
      const others = key(s, SCOPES.filter((sc) => sc !== need));
      const r = await s.call(p, others, x);
      expect([route, r.status, await r.json()]).toEqual([route, 403, { error: `This key doesn't have ${need}` }]);
      const ac = new AbortController();
      const r2 = await s.call(p, key(s, [need]), { ...x, signal: ac.signal });
      expect([route, r2.status]).not.toEqual([route, 403]);
      expect([route, r2.status]).not.toEqual([route, 401]);
      ac.abort(); // the event stream stays open otherwise
    }
  });

  it("an existing phase-1 key (state:read only) keeps working and gets nothing more", async () => {
    const s = await setup();
    const k = key(s, ["state:read"]);
    expect((await s.call("/api/v1/state", k)).status).toBe(200);
    expect((await s.call("/api/v1/moments", k)).status).toBe(403);
  });

  it("a key made for the house's network is refused from outside on every route, whatever its scopes", async () => {
    const s = await setup();
    const k = key(s, [...SCOPES]);
    for (const route of ROUTES) {
      const [p, x] = probe(route);
      const r = await s.call(p, k, { ...x, headers: { "x-forwarded-for": "203.0.113.9" } });
      expect([route, r.status, await r.json()]).toEqual([route, 403, { error: "This key works only from the house's network" }]);
    }
    expect(s.pause.status("front_porch").paused).toBeNull(); // nothing refused happened anyway
    const remote = key(s, [...SCOPES], { remote: true });
    expect((await s.call("/api/v1/moments", remote, { headers: { "x-forwarded-for": "203.0.113.9" } })).status).toBe(200);
  });
});

const key = (s: Awaited<ReturnType<typeof setup>>, scopes: Scope[], over: { cameras?: string[] | null } = {}) => s.key(scopes, over).token;
const openapiOps = () =>
  Object.entries(openapi().paths).flatMap(([p, methods]) => Object.entries(methods).map(([method, op]) => ({ method, path: p, scope: (op as { "x-scope": Scope })["x-scope"] })));

describe("/api/v1 moments (moments:read)", () => {
  it("lists outdoor moments newest first, as the schema says, never a face name", async () => {
    const s = await setup();
    const k = key(s, ["moments:read"]);
    const body = MomentsResponse.parse(await (await s.call("/api/v1/moments", k)).json());
    expect(body.moments.map((m) => m.id)).toEqual(["m3", "m2", "m1"]); // the kitchen (indoor) is never listed
    const m1 = body.moments.find((m) => m.id === "m1")!;
    expect(m1.title).toBe("Person in Front porch"); // the app's own title would be "Sam in Front porch"
    expect(JSON.stringify(body)).not.toContain("Sam");
    expect(m1).not.toHaveProperty("who");
    expect(m1).not.toHaveProperty("eventIds");
    expect(m1.links).toEqual({
      page: "https://porchlight.example.com/moments/m1",
      snapshot: "/api/v1/moments/m1/snapshot.jpg",
      thumb: "/api/v1/moments/m1/thumb.jpg",
      clip: "/api/v1/moments/m1/clip.mp4",
    });
    expect(m1.verdict).toEqual({ status: "verified", actual: "person", description: "A person at the door" });
    // hushed moments stay listed (rule 6: demote, never delete)
    expect(body.moments.find((m) => m.id === "m3")!.verdict?.status).toBe("hushed");
  });

  it("filters: camera, label (hushed left out of a label), limit; an indoor or unknown camera is a 404", async () => {
    const s = await setup();
    const k = key(s, ["moments:read"]);
    const ids = async (q: string) => MomentsResponse.parse(await (await s.call(`/api/v1/moments${q}`, k)).json()).moments.map((m) => m.id);
    expect(await ids("?camera=back_yard")).toEqual(["m2"]);
    expect(await ids("?label=person")).toEqual(["m1"]);
    expect(await ids("?label=hushed")).toEqual(["m3"]);
    expect(await ids("?limit=1")).toEqual(["m3"]);
    expect((await s.call("/api/v1/moments?camera=kitchen", k)).status).toBe(404);
    expect((await s.call("/api/v1/moments?camera=garage", k)).status).toBe(404);
    expect((await s.call("/api/v1/moments?limit=0", k)).status).toBe(400);
  });

  it("one moment: the key's own outdoor ones only (an indoor one is a 404 like an unknown one)", async () => {
    const s = await setup();
    const k = key(s, ["moments:read"]);
    expect(MomentResponse.parse(await (await s.call("/api/v1/moments/m1", k)).json()).moment.id).toBe("m1");
    for (const id of ["k1", "nope", "..%2f"]) expect((await s.call(`/api/v1/moments/${id}`, k)).status).toBe(404);
    const porchOnly = key(s, ["moments:read"], { cameras: ["front_porch"] });
    expect((await s.call("/api/v1/moments/m2", porchOnly)).status).toBe(404);
  });

  it("summary and recap: counts of outdoor moments, no names", async () => {
    const s = await setup();
    const k = key(s, ["moments:read"]);
    const sum = SummaryResponse.parse(await (await s.call(`/api/v1/summary?since=${T - 10}`, k)).json());
    expect(sum).toMatchObject({ total: 3, hushed: 1, objects: { person: 1, car: 1 } });
    const day = new Date((T + 100) * 1000).toLocaleDateString("en-CA", { timeZone: "America/New_York" });
    const rc = RecapResponse.parse(await (await s.call(`/api/v1/recap?day=${day}`, k)).json());
    expect(rc.counts.indoor).toBe(0);
    expect(rc.moments.map((m) => m.camera)).not.toContain("kitchen");
    expect(JSON.stringify(rc)).not.toContain("Sam");
    expect(rc).not.toHaveProperty("who");
    expect((await s.call("/api/v1/recap?day=yesterday", k)).status).toBe(400);
  });

  it("search and similar: outdoor cameras only, hits without names; search down is the shared 503", async () => {
    const s = await setup();
    const k = key(s, ["moments:read"]);
    const r = await s.call("/api/v1/search", k, { method: "POST", body: { q: "a red car" } });
    const found = ScoredResponse.parse(await r.json());
    expect(s.searched.at(-1)!.cameras.sort()).toEqual(["back_yard", "front_porch", "side"]);
    expect(found.moments.map((m) => m.id)).toEqual(["m1", "m2"]); // the kitchen hit isn't one of the key's moments
    expect(JSON.stringify(found)).not.toContain("Sam");
    expect((await s.call("/api/v1/search", k, { method: "POST", body: { q: "x", camera: "kitchen" } })).status).toBe(400);
    expect((await s.call("/api/v1/search", k, { method: "POST", body: { q: "a car", camera: "kitchen" } })).status).toBe(404);
    const sim = ScoredResponse.parse(await (await s.call("/api/v1/moments/m1/similar", k)).json());
    expect(sim.moments.map((m) => m.id)).toEqual(["m2"]);

    const down = await setup({ searchDown: true });
    const r2 = await down.call("/api/v1/search", key(down, ["moments:read"]), { method: "POST", body: { q: "a red car" } });
    expect([r2.status, await r2.json()]).toEqual([503, { error: "Search isn't running" }]);
  });
});

describe("/api/v1 media and recordings", () => {
  it("pictures and clips of the key's outdoor moments; none of an indoor camera", async () => {
    const s = await setup();
    const k = key(s, ["media:read"]);
    for (const f of ["snapshot.jpg", "thumb.jpg", "clip.mp4"]) {
      const r = await s.call(`/api/v1/moments/m1/${f}`, k);
      expect([f, r.status, await r.text()]).toEqual([f, 200, "jpeg-bytes"]);
      expect((await s.call(`/api/v1/moments/k1/${f}`, k)).status).toBe(404);
    }
  });

  it("a live frame from the restream (sub stream for small sizes); none for indoor or privacy-masked cameras", async () => {
    const s = await setup();
    const k = key(s, ["media:read"]);
    const r = await s.call("/api/v1/cameras/front_porch/frame.jpeg?w=320", k);
    expect([r.status, r.headers.get("content-type")]).toEqual([200, "image/jpeg"]);
    expect(s.frames).toEqual([{ stream: "front_porch", w: "320" }]);
    expect((await s.call("/api/v1/cameras/front_porch/frame.jpeg?w=123", k)).status).toBe(400);
    expect((await s.call("/api/v1/cameras/kitchen/frame.jpeg", k)).status).toBe(404);
    const masked = await s.call("/api/v1/cameras/side/frame.jpeg", k);
    expect(masked.status).toBe(409);
    expect(s.frames).toHaveLength(1); // nothing was fetched for the refused ones
  });

  it("recordings: spans, a playlist whose segments resolve under /api/v1, and the segments; never indoor or masked", async () => {
    const s = await setup();
    const k = key(s, ["recordings:read"]);
    const sp = SpansResponse.parse(await (await s.call(`/api/v1/cameras/front_porch/recordings?after=${HOUR}&before=${HOUR + 3600}`, k)).json());
    expect(sp.spans).toEqual([{ start: HOUR + 600, end: HOUR + 630 }]);
    const pl = await s.call(`/api/v1/cameras/front_porch/vod.m3u8?start=${HOUR}&end=${HOUR + 3600}`, k);
    expect(pl.status).toBe(200);
    const text = await pl.text();
    const seg = /^segments\/(.+)$/m.exec(text)![1];
    const r = await s.call(`/api/v1/cameras/front_porch/segments/${seg}`, k);
    expect([r.status, await r.text()]).toEqual([200, "ts-10-00"]);
    expect((await s.call("/api/v1/cameras/front_porch/segments/../../api-keys.json", k)).status).toBe(404);
    expect((await s.call(`/api/v1/cameras/front_porch/segments/${seg}`, key(s, ["media:read"]))).status).toBe(403);
    for (const cam of ["kitchen", "side"]) {
      const x = await s.call(`/api/v1/cameras/${cam}/recordings?after=${HOUR}&before=${HOUR + 3600}`, k);
      expect([cam, x.status]).toEqual([cam, cam === "kitchen" ? 404 : 409]);
    }
    expect((await s.call(`/api/v1/cameras/front_porch/recordings?after=${HOUR}&before=${HOUR + 8 * 86400}`, k)).status).toBe(400);
  });

  it("audit: a playlist's segments are one line per camera, not one per segment", async () => {
    const s = await setup();
    const k = key(s, ["recordings:read"]);
    const pl = await (await s.call(`/api/v1/cameras/front_porch/vod.m3u8?start=${HOUR}&end=${HOUR + 3600}`, k)).text();
    for (const seg of pl.match(/^segments\/.+$/gm)!) await s.call(`/api/v1/cameras/front_porch/${seg}`, k);
    const segs = s.audits.filter((a) => a.detail?.includes("/segments"));
    expect(new Set(segs.map((a) => a.detail))).toEqual(new Set(["GET /api/v1/cameras/front_porch/segments"]));
    expect(segs[0].camera).toBe("front_porch");
  });
});

describe("/api/v1 control", () => {
  it("star and unstar, mark seen: the key's outdoor moments only, each change audit-logged", async () => {
    const s = await setup();
    const k = key(s, ["control"]);
    expect(StarResponse.parse(await (await s.call("/api/v1/moments/m1/star", k, { method: "POST" })).json())).toEqual({ starred: true });
    expect(s.stars.has("m1")).toBe(true);
    expect(s.stars.get("m1")!.by).toMatch(/^apikey:/);
    expect((await s.call("/api/v1/moments/m1/star", k, { method: "DELETE" })).status).toBe(200);
    expect(s.stars.has("m1")).toBe(false);
    expect((await s.call("/api/v1/moments/k1/star", k, { method: "POST" })).status).toBe(404);
    const r = await s.call("/api/v1/moments/reviewed", k, { method: "POST", body: { ids: ["m1", "k1", "zzz", "m1"] } });
    expect(await r.json()).toEqual({ marked: 1 });
    expect(s.source.reviewed).toEqual([["m1"]]);
    const changes = s.audits.filter((a) => a.kind === "api" && /^(POST|DELETE) /.test(a.detail ?? ""));
    // each written once answered: what it did and the status, a refused one too (never the body)
    expect(changes.map((a) => a.detail)).toEqual([
      "POST /api/v1/moments/m1/star → 200",
      "DELETE /api/v1/moments/m1/star → 200",
      "POST /api/v1/moments/k1/star → 404",
      "POST /api/v1/moments/reviewed (1 of 4: m1) → 200",
    ]);
    expect(s.audits.some((a) => a.kind === "settings")).toBe(false); // not as anonymous "settings" lines
  });

  it("audit: a change refused by scope or from outside is logged as refused, a read refusal isn't a read", async () => {
    const s = await setup();
    await s.call("/api/v1/moments/m1/star", key(s, ["moments:read"]), { method: "POST" });
    await s.call("/api/v1/cameras/back_yard/pause", key(s, ["pause"]), { method: "POST", body: { minutes: 5 }, headers: { "x-forwarded-for": "203.0.113.9" } });
    await s.call("/api/v1/cameras/back_yard/pause", key(s, ["pause"]), { method: "POST", body: { minutes: 0 } });
    await s.call("/api/v1/moments", key(s, ["control"]));
    expect(s.audits.filter((a) => a.kind === "api").map((a) => a.detail)).toEqual([
      "POST /api/v1/moments/m1/star → 403",
      "POST /api/v1/cameras/back_yard/pause → 403",
      "POST /api/v1/cameras/back_yard/pause → 400",
    ]);
  });

  it("mark incorrect hushes (never deletes) and names the key; a close-up not ready is a 409; correct undoes it", async () => {
    const s = await setup();
    const k = key(s, ["control", "moments:read"]);
    const r = await s.call("/api/v1/moments/m1/incorrect", k, { method: "POST" });
    expect(HushResponse.parse(await r.json())).toEqual({ hush: { why: "marked" } });
    expect(s.marks).toEqual([{ id: "m1", by: "HomeHub (API key)" }]);
    expect((await s.call("/api/v1/moments/m1", k)).status).toBe(200); // still there
    expect((await s.call("/api/v1/moments/m2/incorrect", k, { method: "POST" })).status).toBe(409);
    expect(HushResponse.parse(await (await s.call("/api/v1/moments/m1/correct", k, { method: "POST" })).json())).toEqual({ hush: null });
  });
});

describe("/api/v1 pause", () => {
  it("pauses alerts for a while (in pause.json, ending by itself), resumes, and lists it in /pauses", async () => {
    const s = await setup();
    const k = key(s, ["pause", "state:read"]);
    const r = await s.call("/api/v1/cameras/back_yard/pause", k, { method: "POST", body: { minutes: 30 } });
    const p = PauseResponse.parse(await r.json()).pause;
    expect(p).toMatchObject({ camera: "back_yard", paused: "alerts", why: "timed", by: "HomeHub (API key)" });
    expect(p.until! - Date.now() / 1000).toBeGreaterThan(29 * 60);
    expect(s.pause.alertsPaused("back_yard")).toBe(true);
    const file = JSON.parse(readFileSync(path.join(s.dir, "pause.json"), "utf8"));
    expect(file.quiet).toHaveProperty("back_yard");
    expect(file.paused).toEqual({}); // alerts only: the detector and upkeep keep going
    const list = PausesResponse.parse(await (await s.call("/api/v1/pauses", k)).json());
    expect(list.cameras.find((c) => c.camera === "back_yard")!.paused).toBe("alerts");
    const back = PauseResponse.parse(await (await s.call("/api/v1/cameras/back_yard/resume", k, { method: "POST" })).json()).pause;
    expect(back.paused).toBeNull();
    expect(s.pause.alertsPaused("back_yard")).toBe(false);
    expect(s.audits.filter((a) => /^POST .*(pause|resume)/.test(a.detail ?? "")).map((a) => a.detail)).toEqual([
      "POST /api/v1/cameras/back_yard/pause (alerts 30 min) → 200",
      "POST /api/v1/cameras/back_yard/resume (timed pause ended) → 200",
    ]);
  });

  it("a key can never stop a camera or delete footage: no watching pause (400), nothing in the detector's `paused`", async () => {
    const s = await setup();
    const k = key(s, ["pause"]);
    const r = await s.call("/api/v1/cameras/front_porch/pause", k, { method: "POST", body: { minutes: 10, what: "watch" } });
    expect(r.status).toBe(400);
    expect(s.pause.status("front_porch").paused).toBeNull();
    const file = JSON.parse(readFileSync(path.join(s.dir, "pause.json"), "utf8"));
    expect(file.paused).toEqual({});
    expect(file.history).toEqual([]); // what upkeep deletes footage by
  });

  it("at most 24 h of timed pause per camera in 7 days, all keys together: then 429 with what's left", async () => {
    // the porch's alerts were paused through the API for 23 h 50 min over the last few days (a renewed pause, say)
    const t = Math.floor(Date.now() / 1000);
    const s = await setup({ pauseFile: { at: t, paused: {}, history: [], timed: [{ camera: "front_porch", from: t - 3 * 86400, to: t - 3 * 86400 + 23 * 3600 + 50 * 60 }] } });
    const a = key(s, ["pause"]);
    expect((await s.call("/api/v1/cameras/front_porch/pause", a, { method: "POST", body: { minutes: 10 } })).status).toBe(200);
    const other = key(s, ["pause"]);
    const r = await s.call("/api/v1/cameras/front_porch/pause", other, { method: "POST", body: { minutes: 11 } });
    expect([r.status, await r.json()]).toEqual([429, { error: "A key can pause this camera's alerts 24 hours in any 7 days at most: 10 min left", leftMinutes: 10 }]);
    expect(s.audits.at(-1)!.detail).toBe("POST /api/v1/cameras/front_porch/pause (alerts 11 min asked, 10 min left this week) → 429");
    // another camera has its own budget
    expect((await s.call("/api/v1/cameras/back_yard/pause", other, { method: "POST", body: { minutes: 60 } })).status).toBe(200);
  });

  it("minutes are whole, 1 to 1440; only the key's own cameras", async () => {
    const s = await setup();
    const k = key(s, ["pause"]);
    for (const body of [{ minutes: 0 }, { minutes: 1441 }, { minutes: 2.5 }, { minutes: 5, what: "alerts" }, {}, { minutes: 5, extra: 1 }]) {
      expect((await s.call("/api/v1/cameras/back_yard/pause", k, { method: "POST", body })).status).toBe(400);
    }
    expect((await s.call("/api/v1/cameras/garage/pause", k, { method: "POST", body: { minutes: 5 } })).status).toBe(404);
    const porchOnly = key(s, ["pause"], { cameras: ["front_porch"] });
    expect((await s.call("/api/v1/cameras/back_yard/pause", porchOnly, { method: "POST", body: { minutes: 5 } })).status).toBe(404);
  });

  it("resume never lifts a home pause (the kitchen while its person is home)", async () => {
    const s = await setup({ homeFor: ["avery"] });
    s.pause.tick();
    const k = key(s, ["pause"]);
    const r = PauseResponse.parse(await (await s.call("/api/v1/cameras/kitchen/resume", k, { method: "POST" })).json()).pause;
    expect(r).toEqual({ camera: "kitchen", paused: "watch", why: "home", until: null, by: null });
    expect(s.pause.paused("kitchen")).toBe(true);
  });
});

describe("/api/v1 ask", () => {
  it("answers over outdoor moments without names or the history tool, capped by api.askPerHour", async () => {
    const s = await setup({ askPerHour: 2 });
    const k = key(s, ["ask", "moments:read"]); // with moments:read, so the cited moments come back and are checked too
    const r = await s.call("/api/v1/ask", k, { method: "POST", body: { question: "who came by?" } });
    const a = AskResponse.parse(await r.json());
    expect(a.answer).toBe("About who came by?: 3 moments");
    expect(s.asked[0].cameras!.sort()).toEqual(["back_yard", "front_porch", "side"]);
    expect(s.asked[0].maxPerHour).toBe(2);
    expect(s.asked[0].moments.every((m) => !m.who)).toBe(true);
    expect(JSON.stringify(a)).not.toContain("Sam");
    await s.call("/api/v1/ask", k, { method: "POST", body: { question: "again?" } });
    const busy = await s.call("/api/v1/ask", k, { method: "POST", body: { question: "and again?" } });
    expect(busy.status).toBe(429);
  });

  it("ask alone gives the answer, not the moments it cites (those need moments:read)", async () => {
    const s = await setup();
    const alone = AskResponse.parse(await (await s.call("/api/v1/ask", key(s, ["ask"]), { method: "POST", body: { question: "who came by?" } })).json());
    expect(alone.moments).toEqual([]);
    const both = AskResponse.parse(await (await s.call("/api/v1/ask", key(s, ["ask", "moments:read"]), { method: "POST", body: { question: "who came by?" } })).json());
    expect(both.moments.map((m) => m.id).sort()).toEqual(["m1", "m2", "m3"]);
  });

  it("a key with only indoor cameras gets a 404 and spends no Claude call", async () => {
    const s = await setup({ askPerHour: 1 });
    const r = await s.call("/api/v1/ask", key(s, ["ask"], { cameras: ["kitchen"] }), { method: "POST", body: { question: "who came by?" } });
    expect(r.status).toBe(404);
    expect(s.asked).toEqual([]);
    // the hour's one question is still there for a key that has outdoor cameras
    expect((await s.call("/api/v1/ask", key(s, ["ask"]), { method: "POST", body: { question: "who came by?" } })).status).toBe(200);
  });

  it("is off with api.askPerHour 0", async () => {
    const s = await setup({ askPerHour: 0 });
    expect((await s.call("/api/v1/ask", key(s, ["ask"]), { method: "POST", body: { question: "who came by?" } })).status).toBe(503);
  });
});

describe("/api/v1 contract", () => {
  it("the router serves exactly the routes the OpenAPI document lists (that each enforces its listed scope: /api/v1 scopes)", async () => {
    const s = await setup();
    const router = apiV1({ store: s.store, presence: { state: () => [], subscribe: () => () => {} }, cameras: [], audit: () => {} })(s.inner());
    const served: string[] = [];
    for (const layer of (router as unknown as { stack: { route?: { path: string | RegExp; methods: Record<string, boolean> } }[] }).stack) {
      if (!layer.route) continue;
      const p =
        layer.route.path instanceof RegExp
          ? String(layer.route.path) === String(/^\/cameras\/([a-z0-9_]+)\/segments\/(.+)$/)
            ? "/cameras/{id}/segments/{path}"
            : `?${layer.route.path}`
          : layer.route.path.replace(/:(\w+)/g, "{$1}");
      for (const m of Object.keys(layer.route.methods)) if (p !== "/openapi.json") served.push(`${m.toUpperCase()} ${p}`);
    }
    expect(served.sort()).toEqual([...ROUTES].sort());
    const doc = openapi();
    for (const op of openapiOps()) expect(SCOPES, `${op.method} ${op.path}`).toContain(op.scope);
    expect(Object.keys(doc.paths).length).toBeGreaterThan(20);
  });

  it("audit file: changes are one line each (never deduplicated), reads one per key and route per 10 minutes", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "porchlight-audit-api-"));
    const log = new AuditLog({ dir, days: 90, log: () => {} });
    const user = { id: "apikey:x", name: "HomeHub (API key)" };
    for (let i = 0; i < 3; i++) log.record({ kind: "api", user, detail: "GET /api/v1/moments" });
    for (let i = 0; i < 3; i++) log.record({ kind: "api", user, detail: "POST /api/v1/cameras/back_yard/pause" });
    log.flushSync();
    const events = log.read({ limit: 100 }).events.map((e) => e.detail);
    expect(events.filter((d) => d === "GET /api/v1/moments")).toHaveLength(1);
    expect(events.filter((d) => d === "POST /api/v1/cameras/back_yard/pause")).toHaveLength(3);
  });
});
