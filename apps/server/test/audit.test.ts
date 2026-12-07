import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createApp } from "../src/app.js";
import { AuditLog, auditRoutes, routeOf, upgradeAddress, WATCH_DEDUPE_S, type AuditEntry } from "../src/audit.js";
import { AuthStore, base32, hashPassword, readCookie, totpAt } from "../src/auth.js";
import { isAdmin } from "../src/admin.js";
import { AddedStore, cameraSetupRoutes } from "../src/camerasetup.js";
import { apiKeyRoutes, ApiKeyStore } from "../src/apikeys.js";
import { apiV1 } from "../src/apiv1.js";
import type { PushStore } from "../src/push.js";
import { createUpgradeHandler } from "../src/upgrade.js";
import { render } from "../src/metrics.js";
import { ZoneStore } from "../src/zones.js";
import { camera, testAuth, testConfig } from "./fixtures.js";
import { listenLocal } from "./listen.js";
import { memorySource, moment } from "./memory-source.js";

const tmp = (p: string) => mkdtempSync(path.join(tmpdir(), `porchlight-audit-${p}-`));
const T0 = Date.parse("2026-11-27T15:00:00Z") / 1000;
const quiet = () => {};

/** A log with its own clock. */
function clocked(o: { days?: number; cap?: number } = {}) {
  let now = T0;
  const dir = path.join(tmp("store"), "audit");
  const log = new AuditLog({ dir, days: o.days ?? 90, maxBytesPerDay: o.cap, now: () => now, log: quiet });
  return { log, dir, at: (t: number) => (now = t), get now() { return now; } };
}

const avery = { id: "u-avery", name: "avery" };
const sam = { id: "u-sam", name: "sam" };

describe("audit store", () => {
  it("appends one JSON line per event to a 0600 file per UTC day, in a 0700 folder", () => {
    const c = clocked();
    c.log.record({ kind: "signin", user: avery, ip: "172.16.0.20", detail: "password" });
    c.log.flushSync();
    const f = path.join(c.dir, "2026-11-27.jsonl");
    expect(readFileSync(f, "utf8").trim().split("\n").map((l) => JSON.parse(l))).toEqual([{ at: T0, kind: "signin", user: avery, ip: "172.16.0.20", detail: "password" }]);
    expect(statSync(f).mode & 0o777).toBe(0o600);
    expect(statSync(c.dir).mode & 0o777).toBe(0o700);
  });

  it("writes in the background, without the request waiting", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const c = clocked();
    c.log.record({ kind: "settings", user: avery, detail: "PUT /api/setup/site" });
    expect(readdirSync(path.dirname(c.dir))).toEqual([]); // nothing on disk yet
    vi.advanceTimersByTime(1000);
    expect(readFileSync(path.join(c.dir, "2026-11-27.jsonl"), "utf8")).toContain("PUT /api/setup/site");
  });

  it("once the timer has fired, a read right behind it misses nothing and repeats nothing (a deploy failure, 2026-12-04)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => void vi.useRealTimers());
    const c = clocked();
    const details = () => c.log.read({}).events.map((e) => e.detail);
    c.log.record({ kind: "settings", user: avery, detail: "first" });
    vi.advanceTimersByTime(1000); // no await after this: whatever the timer started hasn't had a turn
    c.at(T0 + 2);
    c.log.record({ kind: "settings", user: avery, detail: "second" });
    expect(details()).toEqual(["second", "first"]);
    vi.useRealTimers();
    await new Promise((r) => setTimeout(r, 50)); // a write left behind would land now
    expect(details()).toEqual(["second", "first"]);
  });

  it("starts a new file each UTC day and keeps `days` of them, by file name", () => {
    const c = clocked({ days: 3 });
    for (let d = 0; d < 5; d++) {
      c.at(T0 + d * 86400);
      c.log.record({ kind: "signin", user: avery });
    }
    c.log.flushSync();
    writeFileSync(path.join(c.dir, "notes.txt"), "not ours"); // other files are left alone
    expect(readdirSync(c.dir).sort()).toEqual(["2026-11-27.jsonl", "2026-11-28.jsonl", "2026-11-29.jsonl", "2026-11-30.jsonl", "2026-12-01.jsonl", "notes.txt"]);
    expect(c.log.prune()).toEqual(["2026-11-27.jsonl", "2026-11-28.jsonl"]);
    expect(readdirSync(c.dir).sort()).toEqual(["2026-11-29.jsonl", "2026-11-30.jsonl", "2026-12-01.jsonl", "notes.txt"]);
  });

  it("gives failed sign-ins a quarter of the day's cap: a flood of them leaves room for what follows (review 2026-12)", () => {
    const c = clocked({ cap: 4000 });
    for (let i = 0; i < 200; i++) c.log.record({ kind: "signin_failed", user: null, detail: "password as an unknown name: didn't match" });
    c.log.record({ kind: "settings", user: avery, detail: "PUT /api/zones/front_porch" });
    c.log.flushSync();
    const kept = readFileSync(path.join(c.dir, "2026-11-27.jsonl"), "utf8").trim().split("\n");
    expect(kept.filter((l) => l.includes("signin_failed")).join("\n").length).toBeLessThanOrEqual(1000);
    expect(kept.at(-1)).toContain("PUT /api/zones/front_porch");
  });

  it("past the day's size cap, counts what it drops instead of writing it", () => {
    const c = clocked({ cap: 400 });
    for (let i = 0; i < 10; i++) c.log.record({ kind: "settings", user: avery, detail: `POST /api/thing/${i}` });
    c.log.flushSync();
    const kept = readFileSync(path.join(c.dir, "2026-11-27.jsonl"), "utf8");
    expect(kept.length).toBeLessThanOrEqual(400);
    const n = kept.trim().split("\n").length;
    expect(n).toBeGreaterThan(0);
    expect(c.log.droppedOn("2026-11-27")).toBe(10 - n);
    // a new log on the same folder (an app restart) knows the day is full
    const again = new AuditLog({ dir: c.dir, days: 90, maxBytesPerDay: 400, now: () => T0, log: quiet });
    again.record({ kind: "signin", user: avery });
    expect(again.droppedOn("2026-11-27")).toBe(1);
    // the next day starts empty
    c.at(T0 + 86400);
    c.log.record({ kind: "signin", user: avery });
    c.log.flushSync();
    expect(readFileSync(path.join(c.dir, "2026-11-28.jsonl"), "utf8")).toContain("signin");
    expect(render()).toMatch(/porchlight_audit_events_total\{result="dropped"\} [1-9]/);
  });

  it("never throws: a folder it can't make is counted as failed", () => {
    const base = tmp("blocked");
    writeFileSync(path.join(base, "audit"), "a file where the folder should be");
    const log = new AuditLog({ dir: path.join(base, "audit"), days: 90, log: quiet });
    expect(() => {
      log.record({ kind: "signin", user: avery });
      log.flushSync();
      log.record({ kind: "signin", user: avery, detail: { toString: () => { throw new Error("x"); } } as unknown as string });
    }).not.toThrow();
    expect(log.read({}).events).toEqual([]);
    expect(render()).toMatch(/porchlight_audit_events_total\{result="failed"\} [1-9]/);
  });

  it("one line per viewing: the same person, camera or clip again within 10 minutes isn't written twice", () => {
    const c = clocked();
    c.log.record({ kind: "watch_live", user: avery, camera: "front_porch", detail: "live" });
    c.at(T0 + 60);
    c.log.record({ kind: "watch_live", user: avery, camera: "front_porch", detail: "live" }); // same viewing
    c.log.record({ kind: "watch_live", user: sam, camera: "front_porch", detail: "live" }); // someone else
    c.log.record({ kind: "watch_live", user: avery, camera: "back_yard", detail: "live" }); // another camera
    c.log.record({ kind: "watch_recording", user: avery, camera: "front_porch" }); // recordings count apart
    c.log.record({ kind: "watch_clip", user: avery, camera: "front_porch", momentId: "m1" });
    c.log.record({ kind: "watch_clip", user: avery, camera: "front_porch", momentId: "m1" });
    c.log.record({ kind: "watch_clip", user: avery, camera: "front_porch", momentId: "m2" });
    c.log.record({ kind: "settings", user: avery, detail: "PUT /x" });
    c.log.record({ kind: "settings", user: avery, detail: "PUT /x" }); // changes are never merged
    c.at(T0 + WATCH_DEDUPE_S + 1);
    c.log.record({ kind: "watch_live", user: avery, camera: "front_porch", detail: "live" }); // a new viewing
    const got = c.log.read({}).events.map((e) => `${e.kind} ${e.user?.name} ${e.camera ?? ""} ${e.momentId ?? ""}`.trim());
    expect(got.reverse()).toEqual([
      "watch_live avery front_porch",
      "watch_live sam front_porch",
      "watch_live avery back_yard",
      "watch_recording avery front_porch",
      "watch_clip avery front_porch m1",
      "watch_clip avery front_porch m2",
      "settings avery",
      "settings avery",
      "watch_live avery front_porch",
    ]);
  });

  it("reads newest first in pages, across days, filtered by person and kind", () => {
    const c = clocked();
    for (let i = 0; i < 30; i++) {
      c.at(T0 + i * 3600 * 5); // 30 events over ~6 days
      c.log.record({ kind: i % 3 === 0 ? "signin" : "settings", user: i % 2 ? sam : avery, detail: `n${i}` });
    }
    const all: string[] = [];
    let before: number | undefined;
    for (let page = 0; page < 10; page++) {
      const r = c.log.read({ before, limit: 7 });
      all.push(...r.events.map((e) => e.detail!));
      if (r.next === null) break;
      expect(r.events.length).toBe(7);
      before = r.next;
    }
    expect(all).toEqual(Array.from({ length: 30 }, (_, i) => `n${29 - i}`));
    const sams = c.log.read({ user: sam.id, kinds: ["signin"], limit: 200 }).events.map((e) => e.detail);
    expect(sams).toEqual(["n27", "n21", "n15", "n9", "n3"]);
    expect(c.log.read({ kinds: ["zones"] })).toEqual({ events: [], next: null });
  });

  it("never splits events that share a time across pages", () => {
    const c = clocked();
    for (let i = 0; i < 5; i++) c.log.record({ kind: "settings", user: avery, detail: `same ${i}` });
    c.at(T0 - 10);
    c.log.record({ kind: "settings", user: avery, detail: "older" });
    const r = c.log.read({ limit: 2 });
    expect(r.events.length).toBe(5);
    expect(r.next).toBe(T0);
    expect(c.log.read({ before: r.next!, limit: 2 }).events.map((e) => e.detail)).toEqual(["older"]);
  });

  it("bounds each read: at most maxFiles day files, then a `next` to carry on from", () => {
    const c = clocked();
    c.log.record({ kind: "zones", user: avery, camera: "back_yard" });
    for (let d = 1; d <= 5; d++) {
      c.at(T0 + d * 86400);
      c.log.record({ kind: "signin", user: avery });
    }
    const r = c.log.read({ kinds: ["zones"], maxFiles: 3 });
    expect(r.events).toEqual([]);
    expect(r.next).toBe(Date.parse("2026-11-30T00:00:00Z") / 1000);
    expect(c.log.read({ kinds: ["zones"], before: r.next!, maxFiles: 3 }).events.map((e) => e.camera)).toEqual(["back_yard"]);
  });

  it("skips a torn last line (a power cut mid-append)", () => {
    const c = clocked();
    c.log.record({ kind: "signin", user: avery });
    c.log.flushSync();
    writeFileSync(path.join(c.dir, "2026-11-27.jsonl"), readFileSync(path.join(c.dir, "2026-11-27.jsonl"), "utf8") + '{"at":17642556', { flag: "w" });
    expect(c.log.read({}).events.length).toBe(1);
  });
});

describe("routes in the log", () => {
  it("keep ids, never tokens or query strings", () => {
    expect(routeOf("PUT", "/api/cameras/front_porch/zones")).toBe("PUT /api/cameras/front_porch/zones");
    expect(routeOf("PATCH", "/api/auth/users/0b5c3f0e-8d7a-4c1e-9f62-3a1d2b4c5e6f")).toBe("PATCH /api/auth/users/0b5c3f0e-8d7a-4c1e-9f62-3a1d2b4c5e6f");
    expect(routeOf("POST", "/api/auth/invite/short")).toBe("POST /api/auth/invite/:token");
    expect(routeOf("POST", "/api/presence/abc/home")).toBe("POST /api/presence/:token/home");
    expect(routeOf("GET", "/s/abc/media")).toBe("GET /s/:token/media");
    expect(routeOf("DELETE", "/api/auth/sessions/0123456789abcdef")).toBe("DELETE /api/auth/sessions/:token");
    expect(routeOf("POST", "/api/x/Zm9vYmFyYmF6cXV4cXV1eHh4eHh4eHh4eA/y?password=hunter2")).toBe("POST /api/x/:token/y");
  });

  it("take a live viewer's address from the proxy only when the socket came from it", () => {
    const req = (remote: string, headers: Record<string, string>) => ({ socket: { remoteAddress: remote }, headers }) as unknown as http.IncomingMessage;
    const loopback = (a: string) => a === "127.0.0.1";
    // Cloudflare's header counts only with auth.cloudflare on and from a Cloudflare edge address (public review 2.1)
    expect(upgradeAddress(req("127.0.0.1", { "cf-connecting-ip": "10.9.8.7", "x-forwarded-for": "198.51.100.1" }), loopback)).toBe("198.51.100.1");
    expect(upgradeAddress(req("127.0.0.1", { "cf-connecting-ip": "10.9.8.7", "x-forwarded-for": "198.51.100.1" }), loopback, true)).toBe("198.51.100.1");
    expect(upgradeAddress(req("127.0.0.1", { "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "104.16.0.5" }), loopback)).toBe("104.16.0.5");
    expect(upgradeAddress(req("127.0.0.1", { "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "104.16.0.5" }), loopback, true)).toBe("203.0.113.9");
    expect(upgradeAddress(req("127.0.0.1", { "cf-connecting-ip": "203.0.113.9" }), loopback, true)).toBe("127.0.0.1"); // no proxy hop
    expect(upgradeAddress(req("127.0.0.1", { "x-forwarded-for": "6.6.6.6, 198.51.100.1" }), loopback)).toBe("198.51.100.1");
    expect(upgradeAddress(req("::ffff:172.16.0.20", { "cf-connecting-ip": "203.0.113.9" }), loopback)).toBe("172.16.0.20"); // not our proxy: its say-so is ignored
  });
});

// ---------- the app's hooks ----------

const PASSWORD = "jo-password-for-audit-tests";
const SECRET = base32(Buffer.from("audit-test-totp-key!"));
const PRESENCE = "presence-link-token-QmFzZTY0VXJsU2VjcmV0";
const CAM_PASSWORD = "cam-pw-Xy9-never-logged";
const CAM_USER = "camlogin_never_logged";
const CAM_HOST = "192.0.2.77";
const PASSWORD_HASH = hashPassword(PASSWORD); // scrypt is slow on purpose: once
const code = (t = Date.now() / 1000) => totpAt(SECRET, Math.floor(t / 30));
/** Stops the wall clock for this test and returns it: a code made for `t - 30` is refused once a 30 s step ends. */
function frozenNow() {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => void vi.useRealTimers());
  return Date.now() / 1000;
}

async function serveApp() {
  const dir = tmp("app");
  const recordings = path.join(dir, "recordings");
  const store = new AuthStore(path.join(dir, "auth.json"));
  const log = new AuditLog({ dir: path.join(dir, "audit"), days: 90, log: quiet });
  const config = testConfig({
    stateDir: dir,
    recordingsDir: recordings,
    auth: testAuth({ peers: [{ name: "family-app", origins: ["https://family-app.example.com"], token: "peer-token-for-audit-tests" }] }),
    cameras: [
      camera("back_yard", "Back yard", { live: { tile: "yard_cam_720", full: "yard_cam" }, record: { stream: "yard_cam", days: 5, eventsOnly: false } }),
      camera("front_porch", "Front porch", { live: { tile: "porch_cam", full: "porch_cam" } }),
    ],
  });
  // ten minutes of back-yard footage, ending now
  const now = Math.floor(Date.now() / 1000);
  for (let t = now - 600; t < now; t += 10) {
    const d = new Date(t * 1000);
    const h = path.join(recordings, "back_yard", d.toISOString().slice(0, 10), String(d.getUTCHours()).padStart(2, "0"));
    mkdirSync(h, { recursive: true });
    writeFileSync(path.join(h, `${String(d.getUTCMinutes()).padStart(2, "0")}-${String(d.getUTCSeconds()).padStart(2, "0")}.ts`), "ts");
  }
  const reported: string[] = [];
  const admin = (req: express.Request) => isAdmin(store, req);
  const keys = new ApiKeyStore(path.join(dir, "api-keys.json"));
  const presence = { state: () => [], subscribe: () => () => {} };
  const { app, canWatch, originOk, cameraOf } = createApp({
    config,
    source: memorySource([moment({ id: "m1", cameraId: "back_yard" }), moment({ id: "m2", cameraId: "front_porch" })]),
    auth: store,
    zones: new ZoneStore(path.join(dir, "zones.json")),
    push: { store: {} as PushStore, router: express.Router(), report: (t, s) => (t === PRESENCE ? (reported.push(s), true) : false) },
    audit: log.record,
    setup: {
      "/api/setup/cameras": cameraSetupRoutes({
        store: new AddedStore(dir),
        cameras: () => config.cameras,
        baseIds: new Set(config.cameras.map((c) => c.id)),
        go2rtcStreams: async () => ({}),
        resolve: async () => [],
        probe: async () => ({ ok: true, video: { codec: "h264", width: 1920, height: 1080, fps: 15 }, audio: null }),
        isAdmin: admin,
      }),
      "/api/audit": auditRoutes(log, admin),
      "/api/setup/api-keys": apiKeyRoutes({ store: keys, isAdmin: admin, cameras: () => config.cameras, status: () => ({}) }),
    },
    v1: apiV1({ store: keys, presence, cameras: config.cameras, audit: log.record }),
  });
  const server = await listenLocal(app);
  // the live-view socket, wired as index.ts does (go2rtc answers nothing here: the proxy is a stub)
  server.on(
    "upgrade",
    createUpgradeHandler({
      session: (req) => store.session(readCookie(req.headers.cookie)),
      canWatch,
      originOk,
      go2rtcUrl: "http://127.0.0.1:9",
      proxy: (_t, _r, socket) => socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"),
      onWatch: (req, user, src) => log.record({ kind: "watch_live", user: user && { id: user.id, name: user.name }, ip: upgradeAddress(req, () => false), camera: cameraOf(src), detail: "live" }),
    }),
  );
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const user = (name: string, isAdminUser: boolean) => {
    const u = store.addUser(name, name, isAdminUser).user;
    store.updateUser(u.id, (x) => {
      x.passwordHash = PASSWORD_HASH;
      x.totpSecret = SECRET;
    });
    return { ...u, cookie: `porchlight_session=${store.startSession(u.id, "test")}` };
  };
  const call = (method: string, p: string, body?: unknown, cookie?: string, headers: Record<string, string> = {}) =>
    fetch(base + p, { method, headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const events = () => log.read({ limit: 200 }).events.reverse();
  const ws = (src: string, cookie: string) =>
    new Promise<string>((resolve) => {
      const c = net.connect((server.address() as AddressInfo).port, "127.0.0.1");
      let got = "";
      c.on("data", (d) => (got += d.toString()));
      c.on("error", () => {});
      c.on("close", () => resolve(got));
      c.write(`GET /go2rtc/api/ws?src=${src} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nCookie: ${cookie}\r\n\r\n`);
      setTimeout(() => (c.destroy(), resolve(got)), 500);
    });
  return { base, dir, store, log, user, call, events, ws, reported, close: () => server.close() };
}

const short = (e: { kind: string; user: { name: string } | null; camera?: string; momentId?: string; detail?: string }) =>
  [e.kind, e.user?.name ?? "-", e.camera ?? "", e.momentId ?? "", e.detail ?? ""].join(" ").replace(/\s+/g, " ").trim();

describe("audit hooks", { timeout: 30_000 }, () => {
  it("sign-in with a password, a failed one, a peer's, and signing out", async () => {
    const t = frozenNow();
    const s = await serveApp();
    try {
      s.user("jo", false);
      const ok = await s.call("POST", "/api/auth/login", { name: "jo", password: PASSWORD, code: code(t) });
      expect(ok.status).toBe(200);
      const cookie = (ok.headers.get("set-cookie") ?? "").split(";")[0];
      expect((await s.call("POST", "/api/auth/login", { name: "jo", password: "wrong", code: "123456" })).status).toBe(401);
      expect((await s.call("POST", "/api/auth/login", { name: "nobody-here", password: PASSWORD, code: "123456" })).status).toBe(401);
      expect((await s.call("POST", "/api/auth/login", { name: PASSWORD, password: "x", code: "1" })).status).toBe(401); // a password typed as the name
      const peer = await s.call("POST", "/api/auth/peer/login", { name: "jo", password: PASSWORD, code: code(t + 30), ip: "198.51.100.7" }, undefined, { authorization: "Bearer peer-token-for-audit-tests" });
      expect(peer.status).toBe(200);
      expect((await s.call("POST", "/api/auth/logout", {}, cookie)).status).toBe(200);
      expect(s.events().map(short)).toEqual([
        "signin jo password",
        "signin_failed jo password as jo: didn't match",
        "signin_failed - password as an unknown name: didn't match",
        "signin_failed - password as an unknown name: didn't match",
        "signin jo peer:family-app for 198.51.100.7",
        "signout jo this device",
      ]);
      expect(s.events()[0].ip).toBe("127.0.0.1");
    } finally {
      s.close();
    }
  });

  it("live view (the socket), recordings and clips, once per viewing", async () => {
    const s = await serveApp();
    try {
      const jo = s.user("jo", false);
      expect(await s.ws("yard_cam", jo.cookie)).toMatch(/^HTTP\/1\.1 502/); // passed the checks, reached the (stub) proxy
      await s.ws("yard_cam_720", jo.cookie); // same camera again: the same viewing
      expect(await s.ws("not_a_stream", jo.cookie)).toMatch(/^HTTP\/1\.1 404/); // refused: not logged
      await s.call("GET", "/go2rtc/api/frame.jpeg?src=porch_cam&w=320", undefined, jo.cookie); // the Now page's snapshot tiles
      const vod = await s.call("GET", `/api/cameras/back_yard/vod?t=${Math.floor(Date.now() / 1000) - 300}`, undefined, jo.cookie);
      expect(vod.status).toBe(200);
      expect((await s.call("GET", (await vod.json()).url, undefined, jo.cookie)).status).toBe(200);
      expect((await s.call("GET", "/api/moments/m1/clip.mp4", undefined, jo.cookie)).status).toBe(200);
      expect((await s.call("GET", "/api/moments/m1/clip.mp4", undefined, jo.cookie, { range: "bytes=0-1" })).status).toBeLessThan(300); // byte ranges of the same clip
      expect((await s.call("GET", "/api/moments/nope/clip.mp4", undefined, jo.cookie)).status).toBe(404);
      expect(s.events().map(short)).toEqual([
        "watch_live jo back_yard live",
        "watch_live jo front_porch snapshots",
        "watch_recording jo back_yard",
        "watch_clip jo back_yard m1",
      ]);
    } finally {
      s.close();
    }
  });

  it("settings and zones changes by route, and nothing for reads, failures, sign-in noise or other sites", async () => {
    const s = await serveApp();
    try {
      const avery = s.user("avery", true);
      const jo = s.user("jo", false);
      const zones = { zones: [{ id: "porch", name: "Porch", kind: "zone", points: [[0, 0], [1, 0], [1, 1]] }] };
      expect((await s.call("PUT", "/api/cameras/back_yard/zones", zones, avery.cookie)).status).toBe(200);
      expect((await s.call("PUT", "/api/cameras/back_yard/zones", zones, jo.cookie)).status).toBe(403); // refused: not logged
      expect((await s.call("PATCH", "/api/auth/me", { clock: "12" }, jo.cookie)).status).toBe(200);
      expect((await s.call("PATCH", `/api/auth/users/${jo.id}`, { display: "Joanne" }, avery.cookie)).status).toBe(200);
      expect((await s.call("POST", "/api/moments/reviewed", { ids: ["m1"] }, jo.cookie)).status).toBe(200); // seen marks: noise
      expect((await s.call("POST", `/api/presence/${PRESENCE}/home`, {})).status).toBe(200); // presence: noise
      expect((await s.call("GET", "/api/cameras", undefined, jo.cookie)).status).toBe(200);
      // another site's page with an admin's cookie: refused, and not a change
      expect((await s.call("PATCH", "/api/auth/me", { clock: "24" }, avery.cookie, { origin: "https://evil.example.net" })).status).toBe(403);
      expect(s.events().map(short)).toEqual([
        "zones avery back_yard PUT /api/cameras/back_yard/zones",
        "settings jo PATCH /api/auth/me",
        `settings avery PATCH /api/auth/users/${jo.id}`,
      ]);
    } finally {
      s.close();
    }
  });

  it("GET /api/audit is for admins, newest first, with filters", async () => {
    const s = await serveApp();
    try {
      const avery = s.user("avery", true);
      const jo = s.user("jo", false);
      await s.call("PATCH", "/api/auth/me", { clock: "12" }, jo.cookie);
      await s.call("PATCH", "/api/auth/me", { clock: "12" }, avery.cookie);
      expect((await s.call("GET", "/api/audit")).status).toBe(401);
      expect((await s.call("GET", "/api/audit", undefined, jo.cookie)).status).toBe(403);
      const r = await s.call("GET", "/api/audit", undefined, avery.cookie);
      expect(r.status).toBe(200);
      const body = await r.json();
      expect(body.next).toBeNull();
      expect(body.events.map((e: { user: { name: string } }) => e.user.name)).toEqual(["avery", "jo"]);
      expect(Object.keys(body.events[0]).sort()).toEqual(["at", "detail", "ip", "kind", "user"]);
      const mine = await (await s.call("GET", `/api/audit?user=${jo.id}&kind=settings,zones&limit=5`, undefined, avery.cookie)).json();
      expect(mine.events.map((e: { user: { name: string } }) => e.user.name)).toEqual(["jo"]);
      expect((await s.call("GET", "/api/audit?kind=passwords", undefined, avery.cookie)).status).toBe(400);
      expect((await s.call("GET", "/api/audit?limit=500", undefined, avery.cookie)).status).toBe(400);
      expect((await s.call("POST", "/api/audit", {}, avery.cookie)).status).toBe(404); // nothing but reading
    } finally {
      s.close();
    }
  });

  it("the shares feature records through the same fn", () => {
    const c = clocked();
    const fn: (e: AuditEntry) => void = c.log.record;
    fn({ kind: "share_created", user: avery, momentId: "m1", shareId: "sh1", camera: "back_yard", detail: "clip, 24 h" });
    fn({ kind: "share_viewed", user: null, ip: "203.0.113.5", shareId: "sh1" });
    expect(c.log.read({ kinds: ["share_created", "share_revoked", "share_viewed"] }).events.map((e) => e.kind)).toEqual(["share_viewed", "share_created"]);
  });
});

describe("no secrets in the audit log (rule: audit-secrets)", { timeout: 30_000 }, () => {
  it("passwords, codes, invite / session / presence tokens, camera logins and addresses never reach a file", async () => {
    const t = frozenNow();
    const s = await serveApp();
    try {
      const avery = s.user("avery", true);
      const secrets: string[] = [PASSWORD, PRESENCE, CAM_PASSWORD, CAM_USER, CAM_HOST, SECRET, avery.cookie.split("=")[1]];
      // sign-in with a password and a code (and a failed one with a code)
      const c1 = code(t - 30);
      secrets.push(c1);
      const ok = await s.call("POST", "/api/auth/login", { name: "avery", password: PASSWORD, code: c1 });
      expect(ok.status).toBe(200);
      const session = decodeURIComponent((ok.headers.get("set-cookie") ?? "").split(";")[0].split("=")[1]);
      secrets.push(session);
      expect((await s.call("POST", "/api/auth/login", { name: "avery", password: `${PASSWORD}-typo`, code: "424242" })).status).toBe(401);
      secrets.push("424242", `${PASSWORD}-typo`);
      // an invite: made by an admin, then used with a new password and a code
      const made = await (await s.call("POST", "/api/auth/users", { name: "newbie", display: "Newbie" }, `porchlight_session=${session}`)).json();
      const invite = String(made.link).split("/setup/")[1];
      secrets.push(invite);
      const inv = await (await s.call("GET", `/api/auth/invite/${invite}`)).json();
      secrets.push(inv.totpSecret);
      const ic = totpAt(inv.totpSecret, Math.floor(t / 30));
      secrets.push(ic);
      const used = await s.call("POST", `/api/auth/invite/${invite}`, { password: "newbie-password-123", code: ic });
      expect(used.status).toBe(200);
      secrets.push("newbie-password-123", decodeURIComponent((used.headers.get("set-cookie") ?? "").split(";")[0].split("=")[1]));
      expect((await s.call("POST", `/api/auth/invite/${invite}`, { password: "newbie-password-123", code: ic })).status).toBe(404); // used: a failed try
      // a presence link
      expect((await s.call("POST", `/api/presence/${PRESENCE}/away`, {})).status).toBe(200);
      expect((await s.call("POST", `/api/presence/${PRESENCE}x/away`, {})).status).toBe(404);
      // a camera saved with a login, then a new password, then tested
      const form = {
        name: "Garage", indoor: false, note: "", brand: "dahua",
        main: `rtsp://${CAM_HOST}:554/cam/realmonitor?channel=1&subtype=0`, sub: null,
        user: CAM_USER, password: CAM_PASSWORD,
        record: { mode: "off", days: 5, from: "main" }, detect: { on: false, labels: [] }, describe: false, notify: [],
      };
      const saved = await s.call("POST", "/api/setup/cameras", form, `porchlight_session=${session}`);
      expect(saved.status).toBe(201);
      const id = (await saved.json()).camera.id;
      expect((await s.call("PUT", `/api/setup/cameras/${id}`, { ...form, password: `${CAM_PASSWORD}2` }, `porchlight_session=${session}`)).status).toBe(200);
      expect((await s.call("POST", "/api/setup/cameras/test", { main: form.main, user: CAM_USER, password: CAM_PASSWORD }, `porchlight_session=${session}`)).status).toBe(409); // rule 1: go2rtc reads it now
      // an API key: made by an admin, used twice (one line: deduped), and a wrong one
      const made2 = await s.call("POST", "/api/setup/api-keys", { name: "HomeHub" }, `porchlight_session=${session}`);
      expect(made2.status).toBe(201);
      const apiToken = String((await made2.json()).token);
      secrets.push(apiToken, apiToken.slice(3));
      for (let i = 0; i < 2; i++) expect((await s.call("GET", "/api/v1/state", undefined, undefined, { authorization: `Bearer ${apiToken}` })).status).toBe(200);
      expect((await s.call("GET", "/api/v1/state", undefined, undefined, { authorization: `Bearer ${apiToken}x` })).status).toBe(401);
      // sign out everywhere
      expect((await s.call("POST", "/api/auth/logout-everywhere", {}, `porchlight_session=${session}`)).status).toBe(200);

      s.log.flushSync();
      const files = readdirSync(path.join(s.dir, "audit"));
      expect(files.length).toBeGreaterThan(0);
      const text = files.map((f) => readFileSync(path.join(s.dir, "audit", f), "utf8")).join("");
      // the log did record all of it...
      const kinds = s.events().map((e) => `${e.kind} ${e.detail ?? ""}`);
      expect(kinds).toEqual(
        expect.arrayContaining([
          "signin password",
          "signin_failed password as avery: didn't match",
          "settings POST /api/auth/users",
          "signin invite link",
          "signin_failed invite link: expired or malformed",
          "settings POST /api/setup/cameras",
          `settings PUT /api/setup/cameras/${id}`,
          "settings POST /api/setup/api-keys",
          "api GET /api/v1/state",
          "signout everywhere",
        ]),
      );
      expect(kinds.filter((k) => k === "api GET /api/v1/state")).toHaveLength(1);
      expect(s.reported).toEqual(["away"]);
      // ...and none of the secrets
      for (const x of secrets) expect(text, `audit file holds ${x.slice(0, 6)}…`).not.toContain(x);
      expect(text).not.toContain("rtsp://");
      expect(text).not.toContain("/api/presence/");
    } finally {
      s.close();
    }
  });
});
