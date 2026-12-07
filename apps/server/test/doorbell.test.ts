import type { Server } from "node:http";
import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import type { CameraConfig } from "../src/config.js";
import { parseConfig } from "../src/config.js";
import { createDoorbell, doorbellPlan, LOG_EVERY_S, MAX_GAP_S } from "../src/doorbell.js";
import { metrics, render } from "../src/metrics.js";
import { createPresence, type CameraState, type KindState, type PresenceEvent } from "../src/presence.js";
import type { Track } from "../src/grouping.js";
import { ZoneStore } from "../src/zones.js";
import { camera, testConfig } from "./fixtures.js";
import { listenLocal } from "./listen.js";

const TOKEN = "tok_" + "c0ffee".repeat(10); // made up
const off: KindState = { on: false, since: null, moment: null, check: null, lastSeen: null, clearAt: null };
const here: KindState = { on: true, since: 100, moment: "m1", check: "verified", lastSeen: 100, clearAt: null };
const held: KindState = { ...here, clearAt: 130 };
const row = (id: string, over: Partial<CameraState> = {}): CameraState => ({ camera: id, name: id, indoor: false, person: off, vehicle: off, animal: off, activity: off, health: "ok", ...over });

/** A doorbell over a fake presence and a fake fetch that answers `answer()` (a status, or a thrown error). */
function setup(o: { answer?: () => number | Error | Promise<number>; repeat?: number; timeout?: number } = {}) {
  let t = 1000;
  let rows: CameraState[] = [row("front_porch"), row("back_yard")];
  const listeners: ((e: PresenceEvent) => void)[] = [];
  const calls: { url: string; init: RequestInit }[] = [];
  const logs: string[] = [];
  const fetchFake = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init! });
    const a = await (o.answer ?? (() => 202))();
    if (a instanceof Error) throw a;
    return new Response(a === 204 ? null : JSON.stringify({ ok: a === 202 }), { status: a });
  }) as typeof fetch;
  const bell = createDoorbell({
    presence: { state: () => rows, subscribe: (fn) => (listeners.push(fn), () => void listeners.splice(listeners.indexOf(fn), 1)) },
    camera: "front_porch",
    url: "http://192.0.2.10:8095/api/doorbell",
    token: TOKEN,
    repeatSeconds: o.repeat ?? 10,
    timeoutSeconds: o.timeout ?? 5,
    now: () => t,
    fetch: fetchFake,
    log: (m) => logs.push(m),
  });
  const settle = () => new Promise((r) => setImmediate(r)); // the fake fetch answers on microtasks
  return {
    bell,
    calls,
    logs,
    set: (r: CameraState[]) => void (rows = r),
    advance: (s: number) => void (t += s),
    emit: (e: PresenceEvent) => listeners.forEach((fn) => fn(e)),
    listeners,
    settle,
  };
}

const count = (result: string, status: string) => metrics.doorbellRings.values.get(`result="${result}",status="${status}"`) ?? 0;

describe("doorbell: what rings it", () => {
  it("rings only for a person at the front door camera: not another camera, not a car or animal there, not while only held", async () => {
    const s = setup();
    s.set([row("front_porch", { vehicle: here, animal: here, activity: here }), row("back_yard", { person: here })]);
    expect(s.bell.check()).toBe(false);
    s.set([row("front_porch", { person: held }), row("back_yard")]); // they left: presence holds 30 s, no ring
    s.advance(1);
    expect(s.bell.check()).toBe(false);
    expect(s.calls).toHaveLength(0);
    s.set([row("front_porch", { person: here })]);
    s.advance(1);
    expect(s.bell.check()).toBe(true);
    await s.settle();
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0].url).toBe("http://192.0.2.10:8095/api/doorbell");
    expect(s.calls[0].init.method).toBe("POST");
    expect(s.calls[0].init.body).toBeUndefined();
    expect(s.calls[0].init.redirect).toBe("manual");
    expect(new Headers(s.calls[0].init.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
  });

  it("rings at once on arrival, then every repeatSeconds while the person is there, and stops when they've gone", async () => {
    const s = setup({ repeat: 10 });
    s.set([row("front_porch", { person: here })]);
    expect(s.bell.check()).toBe(true);
    await s.settle();
    for (let i = 0; i < 9; i++) {
      s.advance(1);
      expect(s.bell.check()).toBe(false);
    }
    s.advance(1); // 10 s after the first
    expect(s.bell.check()).toBe(true);
    await s.settle();
    expect(s.calls).toHaveLength(2);
    s.set([row("front_porch", { person: held })]);
    s.advance(30);
    expect(s.bell.check()).toBe(false);
    s.set([row("front_porch", { person: off })]);
    s.advance(30);
    expect(s.bell.check()).toBe(false);
    expect(s.calls).toHaveLength(2);
    // a new visit rings at once again
    s.set([row("front_porch", { person: here })]);
    s.advance(1);
    expect(s.bell.check()).toBe(true);
    await s.settle();
    // back 9 s after a ring (a new track, or out of the zone and in again): an arrival, but it waits for the repeat like
    // any ring, since one sooner would land in the receiver's cooldown and push the next counted ring out (review 2)
    s.set([row("front_porch", { person: held })]);
    s.advance(4);
    expect(s.bell.check()).toBe(false);
    s.set([row("front_porch", { person: here })]);
    s.advance(5);
    expect(s.bell.check()).toBe(false);
    s.advance(0.99);
    expect(s.bell.check()).toBe(false);
    s.advance(0.01);
    expect(s.bell.check()).toBe(true);
  });

  it("follows presence's events: the person turning present on the front door rings, other events don't", async () => {
    const s = setup();
    s.bell.start(60_000);
    s.set([row("front_porch", { vehicle: here })]);
    s.emit({ type: "presence", at: 1, camera: "front_porch", kind: "vehicle", state: here });
    s.set([row("front_porch", { vehicle: here }), row("back_yard", { person: here })]);
    s.emit({ type: "presence", at: 1, camera: "back_yard", kind: "person", state: here });
    await s.settle();
    expect(s.calls).toHaveLength(0);
    s.set([row("front_porch", { person: here })]);
    s.emit({ type: "presence", at: 2, camera: "front_porch", kind: "person", state: here });
    await s.settle();
    expect(s.calls).toHaveLength(1);
    s.bell.stop();
    expect(s.listeners).toHaveLength(0);
  });

  it("through the real presence tracker: a verified front-door person rings, a hushed one never does", async () => {
    const cams = [camera("front_porch", "Front porch", { detect: true, onlyInZones: [] }), camera("back_yard", "Back yard", { detect: true, onlyInZones: [] })] as CameraConfig[];
    let t = 5000;
    const tracks: Track[] = [];
    const verdicts = new Map<string, "verified" | "hushed">();
    const presence = createPresence({
      cameras: cams,
      zones: new ZoneStore("/nonexistent/zones.json"),
      tracks: () => tracks,
      moments: async () =>
        tracks.map((x) => ({ id: `m_${x.id}`, cameraId: x.camera, severity: "alert" as const, objects: [x.label], end: x.end, eventIds: [x.id], verdict: verdicts.has(x.id) ? ({ status: verdicts.get(x.id) } as never) : undefined })),
      claudeChecks: () => true,
      holdSeconds: 30,
      verifyTimeoutSeconds: 5,
      now: () => t,
      log: () => {},
    });
    const calls: string[] = [];
    const bell = createDoorbell({
      presence,
      camera: "front_porch",
      url: "http://192.0.2.10:8095/api/doorbell",
      token: TOKEN,
      repeatSeconds: 10,
      timeoutSeconds: 5,
      now: () => t,
      fetch: (async (u: string) => (calls.push(u), new Response("{}", { status: 202 }))) as typeof fetch,
      log: () => {},
    });
    bell.start(60_000);
    const track = (id: string, cameraId: string): Track => ({ id, camera: cameraId, label: "person", start: t, end: null, zones: [], score: 0.9 }) as unknown as Track;
    tracks.push(track("hush", "front_porch"), track("yard", "back_yard"));
    verdicts.set("hush", "hushed");
    verdicts.set("yard", "verified");
    await presence.tick();
    t += 6; // past the Claude wait
    await presence.tick();
    bell.check();
    await new Promise((r) => setTimeout(r, 5));
    expect(calls).toHaveLength(0);
    tracks.push(track("real", "front_porch"));
    await presence.tick(); // waiting for Claude: nothing yet
    bell.check();
    expect(calls).toHaveLength(0);
    verdicts.set("real", "verified");
    await presence.tick();
    await new Promise((r) => setTimeout(r, 5));
    expect(calls).toHaveLength(1);
    bell.stop();
  });
});

describe("doorbell: fire-and-forget", () => {
  it("a receiver that never answers delays nothing: the listener returns at once, other listeners still run, one ring in flight, a timeout counted", async () => {
    let held = 0;
    const server: Server = await listenLocal(createServer(() => void held++)); // never answers
    const port = (server.address() as { port: number }).port;
    let rows: CameraState[] = [row("front_porch", { person: here })];
    const listeners: ((e: PresenceEvent) => void)[] = [];
    const logs: string[] = [];
    let t = 0;
    const bell = createDoorbell({
      presence: { state: () => rows, subscribe: (fn) => (listeners.push(fn), () => {}) },
      camera: "front_porch",
      url: `http://127.0.0.1:${port}/api/doorbell`,
      token: TOKEN,
      repeatSeconds: 10,
      timeoutSeconds: 0.3,
      now: () => t,
      log: (m) => logs.push(m),
    });
    bell.start(60_000);
    let other = 0;
    listeners.push(() => void other++); // e.g. Home Assistant, after the doorbell
    const before = count("failed", "timeout");
    const t0 = performance.now();
    for (const fn of listeners) fn({ type: "presence", at: 0, camera: "front_porch", kind: "person", state: here });
    expect(performance.now() - t0).toBeLessThan(50);
    expect(other).toBe(1);
    expect(bell.inFlight()).toBe(true);
    t += 30; // later passes while it hangs: never a second request
    expect(bell.check()).toBe(false);
    await new Promise((r) => setTimeout(r, 600));
    expect(held).toBe(1);
    expect(bell.inFlight()).toBe(false);
    expect(count("failed", "timeout")).toBe(before + 1);
    expect(logs.join("\n")).toMatch(/failed: timeout/);
    rows = [];
    bell.stop();
    server.closeAllConnections();
    server.close();
  });

  it("through the real tracker: a hanging receiver doesn't slow a presence pass", async () => {
    const server: Server = await listenLocal(createServer(() => {})); // never answers
    const port = (server.address() as { port: number }).port;
    const cams = [camera("front_porch", "Front porch", { detect: true, onlyInZones: [] })] as CameraConfig[];
    const tracks = [{ id: "a", camera: "front_porch", label: "person", start: 10, end: null, zones: [], score: 0.9 }] as unknown as Track[];
    const presence = createPresence({
      cameras: cams,
      zones: new ZoneStore("/nonexistent/zones.json"),
      tracks: () => tracks,
      moments: async () => [{ id: "m", cameraId: "front_porch", severity: "alert", objects: ["person"], end: null, eventIds: ["a"], verdict: undefined }],
      claudeChecks: () => false,
      holdSeconds: 30,
      verifyTimeoutSeconds: 5,
      now: () => 11,
      log: () => {},
    });
    const bell = createDoorbell({ presence, camera: "front_porch", url: `http://127.0.0.1:${port}/x`, token: TOKEN, repeatSeconds: 10, timeoutSeconds: 5, log: () => {} });
    bell.start(60_000);
    const t0 = performance.now();
    await presence.tick();
    expect(presence.state()[0].person.on).toBe(true);
    expect(performance.now() - t0).toBeLessThan(100);
    expect(bell.inFlight()).toBe(true);
    bell.stop();
    server.closeAllConnections();
    server.close();
  });
});

describe("doorbell: answers", () => {
  it("counts each answer by result and status; 202 and 429 are fine, the rest are failures", async () => {
    for (const [status, result] of [[202, "rung"], [204, "rung"], [429, "too_fast"], [401, "failed"], [403, "failed"], [502, "failed"], [503, "failed"], [500, "failed"], [302, "failed"]] as const) {
      const label = status === 204 ? "2xx" : [202, 401, 403, 429, 502, 503].includes(status) ? String(status) : "other";
      const before = count(result, label);
      const s = setup({ answer: () => status });
      s.set([row("front_porch", { person: here })]);
      s.bell.check();
      await s.settle();
      expect(count(result, label), `${status}`).toBe(before + 1);
    }
    const s = setup({ answer: () => new TypeError("fetch failed") });
    const before = count("failed", "network");
    s.set([row("front_porch", { person: here })]);
    s.bell.check();
    await s.settle();
    expect(count("failed", "network")).toBe(before + 1);
  });

  it("never retries: a failure only stretches the gap (doubling, capped), and a success resets it; 429 doesn't stretch it", async () => {
    let answer = 503;
    const s = setup({ answer: () => answer, repeat: 10 });
    s.set([row("front_porch", { person: here })]);
    const ringsAt: number[] = [];
    for (let sec = 0; sec < 600; sec++) {
      if (s.bell.check()) ringsAt.push(sec);
      await s.settle();
      s.advance(1);
    }
    const gaps = ringsAt.slice(1).map((x, i) => x - ringsAt[i]);
    expect(gaps.slice(0, 4)).toEqual([20, 40, 80, MAX_GAP_S]);
    expect(Math.max(...gaps)).toBe(MAX_GAP_S);
    answer = 202;
    const n = s.calls.length;
    while (s.calls.length === n) {
      s.bell.check();
      await s.settle();
      s.advance(1);
    }
    s.advance(9);
    expect(s.bell.check()).toBe(true); // back to every 10 s
    await s.settle();
    answer = 429;
    for (let i = 0; i < 3; i++) {
      s.advance(10);
      expect(s.bell.check()).toBe(true);
      await s.settle();
    }
  });

  it("logs at most once per LOG_EVERY_S whatever the kind (a receiver rebooting: timeout, network, 503 in turn)", async () => {
    let i = 0;
    const kinds = [() => Object.assign(new Error("t"), { name: "TimeoutError" }), () => new TypeError("fetch failed"), () => 503];
    const s = setup({ answer: () => kinds[i++ % 3](), repeat: 5 });
    s.set([row("front_porch", { person: here })]);
    for (let sec = 0; sec < LOG_EVERY_S + 200; sec++) {
      s.bell.check();
      await s.settle();
      s.advance(1);
    }
    expect(s.calls.length).toBeGreaterThan(5);
    expect(s.logs.filter((l) => l.includes("failed"))).toHaveLength(2);
  });

  it("a new visit starts again from repeatSeconds: the last visitor's failures don't hold back the next one's ring", async () => {
    let answer = 503;
    const s = setup({ answer: () => answer, repeat: 5 });
    s.set([row("front_porch", { person: here })]);
    for (let sec = 0; sec < 400; sec++) {
      s.bell.check();
      await s.settle();
      s.advance(1);
    }
    const lastFailed = s.calls.length;
    // a flap inside the visit (held, then there again) keeps the backoff: no ring before the gap
    s.set([row("front_porch", { person: held })]);
    s.bell.check();
    s.set([row("front_porch", { person: here })]);
    expect(s.bell.check()).toBe(false);
    // they leave (presence clears), the receiver comes back, the next visitor arrives 70 s after the last failed ring
    s.set([row("front_porch", { person: off })]);
    s.bell.check();
    answer = 202;
    s.advance(10);
    s.set([row("front_porch", { person: here })]);
    expect(s.bell.check()).toBe(true);
    await s.settle();
    expect(s.calls.length).toBe(lastFailed + 1);
    expect(s.logs.some((l) => l.includes("answered again"))).toBe(true);
  });

  it("logs a failure once, then at most every LOG_EVERY_S (with the count), and says when it answers again", async () => {
    let answer = 503;
    const s = setup({ answer: () => answer, repeat: 10 });
    s.set([row("front_porch", { person: here })]);
    for (let sec = 0; sec < LOG_EVERY_S + 200; sec++) {
      s.bell.check();
      await s.settle();
      s.advance(1);
    }
    const fails = s.logs.filter((l) => l.includes("failed"));
    expect(fails.length).toBe(2);
    expect(fails[0]).toMatch(/HTTP 503/);
    expect(fails[1]).toMatch(/more failed since the last line/);
    answer = 202;
    while (!s.logs.some((l) => l.includes("answered again"))) {
      s.bell.check();
      await s.settle();
      s.advance(1);
    }
  });
});

describe("doorbell: the token", () => {
  it("is never in a log line, a metric or the config's log of the URL, whatever the answer", async () => {
    const answers: (number | Error)[] = [401, 403, 429, 500, 502, 503, 302, new TypeError(`fetch failed ${"x"}`), Object.assign(new Error("t"), { name: "TimeoutError" })];
    const all: string[] = [];
    for (const a of answers) {
      const s = setup({ answer: () => a });
      s.set([row("front_porch", { person: here })]);
      for (let i = 0; i < 3; i++) {
        s.bell.check();
        await s.settle();
        s.advance(200);
      }
      all.push(...s.logs);
    }
    expect(all.length).toBeGreaterThan(5);
    for (const l of all) {
      expect(l).not.toContain(TOKEN);
      expect(l).not.toContain("c0ffee");
    }
    expect(render()).not.toContain("c0ffee");
  });

  it("goes only to the configured URL as a bearer header, and the URL may not carry a login", () => {
    const base = testConfig() as unknown as Record<string, unknown>;
    const ok = parseConfig({ ...base, doorbell: { url: "http://192.0.2.10:8095/api/doorbell", camera: "front_porch" } });
    expect(ok.doorbell).toEqual({ url: "http://192.0.2.10:8095/api/doorbell", camera: "front_porch", repeatSeconds: 5, timeoutSeconds: 5 });
    expect(() => parseConfig({ ...base, doorbell: { url: "http://u:p@192.0.2.10:8095/api/doorbell", camera: "front_porch" } })).toThrow();
    expect(() => parseConfig({ ...base, doorbell: { url: "file:///etc/passwd", camera: "front_porch" } })).toThrow();
    expect(() => parseConfig({ ...base, doorbell: { url: "http://192.0.2.10/x", camera: "front_porch", repeatSeconds: 1 } })).toThrow();
  });
});

describe("doorbell: against the reference receiver's numbers (3 s cooldown, 10 s hold)", () => {
  const COOLDOWN = 3;
  const HOLD = 10;
  /**
   * The reference receiver as its owner described it (2026-12-05): a ring less than COOLDOWN after the last counted one is dropped (no extension);
   * a counted one holds the dip HOLD from then. Each ring reaches it after a delay of 0-300 ms (network, its file poll).
   */
  function receiver() {
    let counted = -Infinity;
    const log: { at: number; counted: boolean }[] = [];
    return {
      hit(at: number) {
        const ok = at - counted >= COOLDOWN;
        if (ok) counted = at;
        log.push({ at, counted: ok });
      },
      log,
      ducked: (at: number) => at - counted < HOLD,
    };
  }

  /** A day of visits with the default 5 s repeat, real timers' 250 ms checks, arrivals that flap in and out of the zone. */
  async function run(seed: number) {
    let rnd = seed;
    const random = () => ((rnd = (rnd * 1103515245 + 12345) % 2147483648) / 2147483648);
    let t = 0;
    let rows: CameraState[] = [row("front_porch")];
    const rx = receiver();
    const pending: Promise<void>[] = [];
    const bell = createDoorbell({
      presence: { state: () => rows, subscribe: () => () => {} },
      camera: "front_porch",
      url: "http://192.0.2.10:8095/api/doorbell",
      token: TOKEN,
      repeatSeconds: parseConfig({ ...(testConfig() as unknown as Record<string, unknown>), doorbell: { url: "http://192.0.2.10/x", camera: "front_porch" } }).doorbell!.repeatSeconds,
      timeoutSeconds: 5,
      now: () => t,
      fetch: (async () => {
        rx.hit(t + random() * 0.3);
        return new Response("{}", { status: 202 });
      }) as unknown as typeof fetch,
      log: () => {},
    });
    const there: [number, number][] = [];
    // visits: 20-90 s at the door with short flaps (a track ending, a step out of the zone), 30-200 s apart
    for (let start = 10; start < 3000; ) {
      const end = start + 20 + random() * 70;
      there.push([start, end]);
      start = end + 30 + random() * 170;
    }
    for (; t < 3200; t = Math.round((t + 0.25) * 100) / 100) {
      const v = there.find(([a, b]) => t >= a && t < b);
      const flap = v && random() < 0.02; // ~ every 12 s a check sees them gone for a moment
      rows = [row("front_porch", { person: v && !flap ? here : v ? held : off })];
      if (bell.check()) pending.push(new Promise((r) => setImmediate(r)));
      await Promise.all(pending.splice(0));
      // checked during a visit, from the first ring's arrival at the receiver (next 250 ms check + 300 ms): the dip never runs out
      if (v && t >= v[0] + 0.6) expect(rx.ducked(t), `seed ${seed}: music back up at ${t} s in a visit from ${v[0].toFixed(2)}`).toBe(true);
    }
    return rx.log;
  }

  it("5 s repeats never land in the 3 s cooldown (arrivals included), and the 10 s hold never runs out while someone is there", async () => {
    for (const seed of [1, 7, 42, 2026]) {
      const log = await run(seed);
      expect(log.length).toBeGreaterThan(100);
      expect(log.filter((x) => !x.counted), `seed ${seed}`).toEqual([]);
      const gaps = log.slice(1).map((x, i) => x.at - log[i].at);
      expect(Math.min(...gaps)).toBeGreaterThan(COOLDOWN + 1.5); // 5 s apart less 0.3 s of delay: never near the cooldown
    }
  });
});

describe("doorbell: timeoutSeconds", () => {
  it("a timeout like 2.01 s still rings (AbortSignal.timeout takes whole milliseconds)", async () => {
    const server: Server = await listenLocal(createServer((_q, r) => void r.writeHead(202).end('{"ok":true}')));
    const port = (server.address() as { port: number }).port;
    const logs: string[] = [];
    const before = count("rung", "202");
    const bell = createDoorbell({
      presence: { state: () => [row("front_porch", { person: here })], subscribe: () => () => {} },
      camera: "front_porch",
      url: `http://127.0.0.1:${port}/api/doorbell`,
      token: TOKEN,
      repeatSeconds: 5,
      timeoutSeconds: 2.01,
      log: (m) => logs.push(m),
    });
    expect(bell.check()).toBe(true);
    for (let i = 0; i < 100 && bell.inFlight(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(count("rung", "202")).toBe(before + 1);
    expect(logs).toEqual([]);
    server.close();
  });
});

describe("doorbell: off until configured", () => {
  const cams = [{ id: "front_porch", detect: true }, { id: "kitchen", detect: false }];
  const cfg = { url: "http://192.0.2.10:8095/api/doorbell", camera: "front_porch", repeatSeconds: 10, timeoutSeconds: 5 };
  it("needs the block, the token and a camera with detection", () => {
    expect(parseConfig(testConfig() as unknown as Record<string, unknown>).doorbell).toBeUndefined();
    expect(doorbellPlan(undefined, cams, TOKEN)).toEqual({ on: false, why: "not configured" });
    expect(doorbellPlan(cfg, cams, null)).toEqual({ on: false, why: "no DOORBELL_TOKEN credential" });
    expect(doorbellPlan({ ...cfg, camera: "porch_cam" }, cams, TOKEN)).toEqual({ on: false, why: "no camera porch_cam" });
    expect(doorbellPlan({ ...cfg, camera: "kitchen" }, cams, TOKEN)).toEqual({ on: false, why: "kitchen has detection off" });
    expect(doorbellPlan(cfg, cams, TOKEN)).toEqual({ on: true });
  });
});
