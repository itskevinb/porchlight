import { mkdtempSync, readFileSync, statSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createPush, PushStore } from "../src/push.js";
import { createApp } from "../src/app.js";
import { apiKeyRoutes, ApiKeyStore } from "../src/apikeys.js";
import { apiV1, CamerasResponse, HealthResponse, openapi, ROUTES, StateResponse } from "../src/apiv1.js";
import type { AuditEntry } from "../src/audit.js";
import { AuthStore } from "../src/auth.js";
import { isAdmin } from "../src/admin.js";
import type { CameraState, KindState, PresenceEvent } from "../src/presence.js";
import { camera, testAuth, testConfig } from "./fixtures.js";
import { listenLocal } from "./listen.js";
import { memorySource } from "./memory-source.js";

const ORIGIN = "https://porchlight.example.com";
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

async function setup(o: { now?: () => number } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "porchlight-api-"));
  const cameras = [camera("front_porch", "Front porch"), camera("back_yard", "Back yard"), camera("kitchen", "Kitchen", { indoor: true })];
  const config = testConfig({ stateDir: dir, cameras, auth: testAuth({ origins: [ORIGIN], publicUrl: ORIGIN }) });
  const auth = new AuthStore(path.join(dir, "auth.json"));
  const avery = auth.addUser("alex", "Alex", true).user;
  const sam = auth.addUser("sam", "Sam", false).user;
  const admin = `porchlight_session=${auth.startSession(avery.id, "t")}`;
  const viewer = `porchlight_session=${auth.startSession(sam.id, "t")}`;
  const store = new ApiKeyStore(path.join(dir, "api-keys.json"), o.now);
  const states = [row("front_porch"), row("back_yard"), row("kitchen", true)];
  const listeners = new Set<(e: PresenceEvent) => void>();
  const presence = { state: () => states, subscribe: (fn: (e: PresenceEvent) => void) => (listeners.add(fn), () => listeners.delete(fn)) };
  const audits: AuditEntry[] = [];
  const audit = (e: AuditEntry) => audits.push(e);
  const file = path.join(dir, "push.json");
  const nudges: { target: boolean; headers: Record<string, string>; body: unknown }[] = [];
  const logs: string[] = [];
  const responses: ({ status: number; reason?: string } | Error)[] = [];
  const environments: string[] = [];
  const restart = () => {
    const db = new PushStore(file);
    const push = createPush({
      store: db, auth, cameras: [], timeZone: "UTC", phoneEnabled: true, now: o.now, log: m => logs.push(m),
      apns: { critical: false, send: async (_env, token, headers, body) => {
        nudges.push({ target: token === "a".repeat(64), headers, body: JSON.parse(body) });
        environments.push(_env);
        const response = responses.shift();
        if (response instanceof Error) throw response;
        return response ?? { status: 200 };
      } },
    });
    return { ...push, store: db };
  };
  const push = restart();
  const { app } = createApp({
    push,
    config,
    source: memorySource([]),
    auth,
    audit,
    setup: {
      "/api/setup/api-keys": apiKeyRoutes({ phone: push.phone, store, isAdmin: (req) => isAdmin(auth, req), cameras: () => cameras.map((c) => ({ id: c.id, name: c.name })), status: () => ({ api: true, homeAssistant: null }) }),
    },
    v1: apiV1({ phone: push.phone.read, store, presence, cameras, audit, heartbeatMs: 50 }),
  });
  const server = await listenLocal(app);
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (p: string, o: { key?: string; cookie?: string; method?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
    fetch(base + p, {
      method: o.method ?? "GET",
      headers: {
        ...(o.key ? { authorization: `Bearer ${o.key}` } : {}),
        ...(o.cookie ? { cookie: o.cookie, origin: ORIGIN } : {}),
        ...(o.body ? { "content-type": "application/json" } : {}),
        ...o.headers,
      },
      body: o.body ? JSON.stringify(o.body) : undefined,
    });
  const makeKey = async (body: Record<string, unknown> = {}) => {
    const r = await call("/api/setup/api-keys", { cookie: admin, method: "POST", body: { name: "HomeHub", ...body } });
    expect(r.status).toBe(201);
    return (await r.json()) as { key: { id: string; hint: string }; token: string };
  };
  const emit = (e: PresenceEvent) => listeners.forEach((fn) => fn(e));
  return { auth, avery, responses, environments, restart, push, logs, nudges, dir, call, makeKey, admin, viewer, audits, store, emit, states, listeners };
}

describe("Selected phone", () => {
  async function fixture() {
    let t = 1800000000;
    const s = await setup({ now: () => t });
    const post = (url: string, body: unknown, cookie = s.admin) => s.call(url, { method: "POST", body, cookie });
    const a = "a".repeat(64), b = "b".repeat(64);
    for (const token of [a, b]) {
      expect((await post("/api/push/apns/register", { token, env: "sandbox", device: "Phone" })).status).toBe(200);
    }
    const [one, two] = s.push.phone.settings().devices;
    const select = (id: string | null, hours = 3) => post("/api/setup/api-keys/phone", { id, hours });
    const report = (state: string, at = t, token = a) => post("/api/push/check-in", { token, state, at });
    const key = (await s.makeKey({ scopes: ["phone:read"] })).token;
    const read = async () => (await s.call("/api/v1/phone", { key })).json();
    return { ...s, post, a, b, one, two, select, report, read, advance: (seconds: number) => t += seconds, now: () => t };
  }

  it("needs an explicit grant, an admin selection and that account and registration", async () => {
    const s = await fixture();
    const old = await s.makeKey();
    expect(new ApiKeyStore(path.join(s.dir, "api-keys.json")).find(old.token)?.scopes).toEqual(["state:read"]);
    expect((await s.call("/api/v1/phone", { key: old.token })).status).toBe(403);
    const empty = { state: "unknown", lastConfirmedAt: null };
    expect(await s.read()).toEqual(empty);
    expect((await s.post("/api/setup/api-keys/phone", { id: s.one.id, hours: 3 }, s.viewer)).status).toBe(403);
    expect((await s.select(s.one.id)).status).toBe(200);
    const selected = async (token: string) => (await s.post("/api/push/check-in/selected", { token })).json();
    expect(await selected(s.a)).toEqual({ selected: true, serverTime: s.now() });
    expect((await s.report("home", s.now() - 1)).status).toBe(204);
    expect(await selected(s.b)).toEqual({ selected: false });
    expect((await s.post("/api/push/check-in", { token: s.a, state: "home", at: s.now() }, s.viewer)).status).toBe(403);
    expect((await s.report("home", s.now(), s.b)).status).toBe(403);
    expect((await s.post("/api/push/check-in", { token: s.a, state: "home", at: s.now(), distance: 1 })).status).toBe(400);
    await s.report("away", s.now() - 10000);
    expect(await s.read()).toEqual(empty);
    await s.report("home");
    await s.select(s.two.id);
    expect(await s.read()).toEqual(empty);
    await s.report("away", s.now(), s.b);
    expect(await s.read()).toMatchObject({ state: "away" });
    await s.post("/api/push/apns/unregister", { token: s.b });
    expect(await s.read()).toEqual(empty);
    await s.select(s.one.id);
    expect(await s.read()).toEqual(empty);
  });

  it("expires by observation across restart, ignores older and link reports and leaves alert presence alone", async () => {
    const s = await fixture();
    await s.select(s.one.id);
    const link = await (await s.post("/api/push/presence/link", {})).json() as { link: string };
    expect(s.push.report(link.link.split("/").pop()!, "away")).toBe(true);
    expect(await s.read()).toEqual({ state: "unknown", lastConfirmedAt: null });
    expect((await s.report("away", s.now() + 31)).status).toBe(400);
    await s.report("away");
    s.advance(120);
    await s.report("home");
    const lastConfirmedAt = new Date(s.now() * 1000).toISOString();
    await s.report("away", s.now() - 1);
    expect(s.logs.filter(l => l.startsWith("phone check-in"))).toEqual(["phone check-in gap_s=first open_s=0", "phone check-in gap_s=120 open_s=0"]);
    expect(Object.values(s.push.store.data.presence)[0].state).toBe("away");
    s.advance(10799);
    expect(await s.read()).toEqual({ state: "home", lastConfirmedAt });
    expect(s.restart().phone.read()).toEqual({ state: "home", lastConfirmedAt });
    s.advance(1);
    expect(await s.read()).toEqual({ state: "unknown", lastConfirmedAt });
    expect(s.restart().phone.read()).toEqual({ state: "unknown", lastConfirmedAt });
  });

  it("orders explicit unknowns without replacing confirmation time or reviving expired observations", async () => {
    const s = await fixture();
    await s.select(s.one.id);
    const confirmed = new Date(s.now() * 1000).toISOString();
    await s.report("home");
    s.advance(10);
    expect((await s.report("unknown")).status).toBe(200);
    expect((await s.report("away", s.now() - 1)).status).toBe(204);
    expect(s.restart().phone.read()).toEqual({ state: "unknown", lastConfirmedAt: confirmed });
    s.advance(1);
    await s.report("away");
    expect(await s.read()).toMatchObject({ state: "away" });
    s.advance(10800);
    await s.select(s.one.id, 24);
    expect(s.restart().phone.read().state).toBe("unknown");
    await s.report("home");
    expect(await s.read()).toMatchObject({ state: "home" });
    await s.post("/api/push/check-in/selected", { token: s.a });
    expect(s.audits.some(a => a.detail?.includes("/api/push/check-in"))).toBe(false);
    expect(s.audits.some(a => a.detail?.includes("/api/setup/api-keys/phone"))).toBe(true);
  });

  it("carries selection only with the previous registration and matching account", async () => {
    const s = await fixture();
    await s.select(s.one.id);
    await s.report("home");
    const token = "c".repeat(64);
    const rotate = (previous: string, next: string, cookie = s.admin) =>
      s.post("/api/push/apns/register", { token: next, previous, env: "sandbox", device: "Phone" }, cookie);
    await rotate(s.a, token);
    expect(s.push.phone.settings().devices).toHaveLength(2);
    expect(s.push.phone.settings().id).toBe(s.one.id);
    s.advance(1);
    expect((await s.report("away")).status).toBe(403);
    expect((await s.report("away", s.now(), token)).status).toBe(200);
    expect(await s.read()).toMatchObject({ state: "away" });
    await rotate(token, "d".repeat(64), s.viewer);
    expect(s.push.phone.matches(s.avery.id, { token: "d".repeat(64) })).toBe(false);
    expect(await s.read()).toEqual({ state: "unknown", lastConfirmedAt: null });
    await s.select(s.one.id);
    await s.report("home", s.now(), token);
    await rotate(token, s.b);
    expect(await s.read()).toEqual({ state: "unknown", lastConfirmedAt: null });
    await s.select(s.two.id);
    await s.report("home", s.now(), s.b);
    s.auth.removeUser(s.avery.id);
    expect(await s.read()).toEqual({ state: "unknown", lastConfirmedAt: null });
    await s.push.phone.nudge();
    expect(s.nudges).toHaveLength(0);
  });

  it("corrects the environment and forgets a dead selection on either permanent refusal", async () => {
    const bad = { status: 400, reason: "BadDeviceToken" };
    for (const errors of [[bad, bad], [{ status: 410, reason: "Unregistered" }]]) {
      const s = await fixture();
      await s.select(s.one.id);
      s.responses.push(bad);
      await s.push.phone.nudge();
      expect(s.environments).toEqual(["sandbox", "production"]);
      s.advance(1);
      await s.report("home");
      expect(s.logs).toContain("phone nudge followed=yes");
      s.advance(3600);
      s.responses.push(...errors);
      await s.push.phone.nudge();
      expect(s.environments[2]).toBe("production");
      expect(s.restart().phone.settings().id).toBeNull();
      expect(s.logs.some(l => l.endsWith(errors[0].reason))).toBe(true);
    }
  });

  it("retries transport failure once and preserves the hourly cap across restart", async () => {
    const s = await fixture();
    await s.select(s.one.id);
    s.responses.push(new Error(), new Error());
    await s.push.phone.nudge();
    expect(s.nudges[0].headers["apns-expiration"]).toBe(String(s.now() + 3000));
    s.advance(59);
    await s.push.phone.nudge();
    expect(s.nudges).toHaveLength(1);
    s.advance(1);
    const restarted = s.restart();
    await restarted.phone.nudge();
    s.advance(60);
    await restarted.phone.nudge();
    expect(s.nudges).toHaveLength(2);
    s.advance(3540);
    await restarted.phone.nudge();
    expect(s.nudges).toHaveLength(3);
    expect(s.logs).toContain("phone nudge followed=no");
  });

  it("stops nudges across restart only for Location off, until a newer report", async () => {
    const s = await fixture();
    await s.select(s.one.id);
    await s.report("home");
    s.advance(5);
    const stopped = { token: s.a, at: s.now(), stopped: true };
    expect((await s.post("/api/push/check-in", { ...stopped, state: "home" })).status).toBe(400);
    expect((await s.post("/api/push/check-in", { ...stopped, state: "unknown" })).status).toBe(200);
    expect(await s.read()).toMatchObject({ state: "unknown" });
    s.advance(7200);
    await s.restart().phone.nudge();
    expect(s.nudges).toHaveLength(0);
    await s.report("unknown");
    await s.push.phone.nudge();
    expect(s.nudges).toHaveLength(1);
  });

  it("nudges only the selected stale device at most hourly, even across restarts", async () => {
    const s = await fixture();
    await s.push.phone.nudge();
    await s.select(s.one.id, 2);
    await s.report("home");
    s.advance(3599);
    await s.push.phone.nudge();
    expect(s.nudges).toHaveLength(0);
    s.advance(1);
    await s.push.phone.nudge();
    s.advance(3599);
    await s.restart().phone.nudge();
    expect(s.nudges).toEqual([{ target: true, headers: expect.objectContaining({ "apns-priority": "5", "apns-push-type": "background" }),
      body: { aps: { "content-available": 1 }, checkIn: true } }]);
    s.advance(1);
    await s.push.phone.nudge();
    expect(s.nudges).toHaveLength(2);
    expect(await s.read()).toMatchObject({ state: "unknown" });
  });
});

describe("API keys (Settings → API and Home Assistant)", () => {
  it("only admins manage keys; the key is shown once and only its hash is kept, 0600", async () => {
    const s = await setup();
    expect((await s.call("/api/setup/api-keys", { cookie: s.viewer })).status).toBe(403);
    expect((await s.call("/api/setup/api-keys", { cookie: s.viewer, method: "POST", body: { name: "x" } })).status).toBe(403);
    const { key, token } = await s.makeKey();
    expect(token).toMatch(/^pl_[A-Za-z0-9_-]{43}$/);
    expect(key.hint).toBe(token.slice(-4));
    const file = readFileSync(path.join(s.dir, "api-keys.json"), "utf8");
    expect(file).not.toContain(token);
    expect(file).not.toContain(token.slice(3, 20));
    expect(statSync(path.join(s.dir, "api-keys.json")).mode & 0o777).toBe(0o600);
    const list = (await (await s.call("/api/setup/api-keys", { cookie: s.admin })).json()) as { keys: Record<string, unknown>[] };
    expect(list.keys).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain(token);
    expect(list.keys[0]).not.toHaveProperty("tokenHash");
  });

  it("refuses a camera that doesn't exist and unknown fields", async () => {
    const s = await setup();
    expect((await s.call("/api/setup/api-keys", { cookie: s.admin, method: "POST", body: { name: "x", cameras: ["garage"] } })).status).toBe(400);
    expect((await s.call("/api/setup/api-keys", { cookie: s.admin, method: "POST", body: { name: "x", scopes: ["admin"] } })).status).toBe(400);
    expect((await s.call("/api/setup/api-keys", { cookie: s.admin, method: "POST", body: { name: "x", token: "pl_mine" } })).status).toBe(400);
  });
});

describe("/api/v1", () => {
  it("answers with a key: state, cameras and health, as the OpenAPI schemas say", async () => {
    const s = await setup();
    const { token } = await s.makeKey();
    const st = await s.call("/api/v1/state", { key: token });
    expect(st.status).toBe(200);
    expect(StateResponse.parse(await st.json()).cameras.map((c) => c.camera)).toEqual(["front_porch", "back_yard", "kitchen"]);
    const cams = CamerasResponse.parse(await (await s.call("/api/v1/cameras", { key: token })).json());
    expect(cams.cameras[0]).toEqual({ id: "front_porch", name: "Front porch", indoor: false, streams: { tile: "front_porch", full: "front_porch" } });
    HealthResponse.parse(await (await s.call("/api/v1/health", { key: token })).json());
  });

  it("unknown, revoked and expired keys all get the same 401; no key, a cookie, or a key in the query string too", async () => {
    const s = await setup();
    const { key, token } = await s.makeKey();
    const unknown = `pl_${"A".repeat(43)}`;
    for (const o of [{ key: unknown }, {}, { cookie: s.admin }]) expect((await s.call("/api/v1/state", o)).status).toBe(401);
    expect((await s.call(`/api/v1/state?key=${token}`)).status).toBe(401);
    expect((await s.call(`/api/setup/api-keys/${key.id}`, { cookie: s.admin, method: "DELETE" })).status).toBe(200);
    const r = await s.call("/api/v1/state", { key: token });
    expect(r.status).toBe(401);
    expect(await r.json()).toEqual({ error: "Unknown, revoked or expired API key (Authorization: Bearer pl_…)" });
    // expired: the store's clock moved past it
    const t0 = Date.now() / 1000;
    let now = t0;
    const store = new ApiKeyStore(null, () => now);
    const made = store.create({ name: "x", scopes: ["state:read"], cameras: null, remote: false, expiresDays: 30, by: { id: "k", name: "K" } });
    expect(store.find(made.token)?.id).toBe(made.key.id);
    now = t0 + 31 * 86400;
    expect(store.find(made.token)).toBeNull();
  });

  it("works only from the house's network unless the key was made for outside", async () => {
    const s = await setup();
    const lan = await s.makeKey();
    const remote = await s.makeKey({ name: "Phone", remote: true });
    const viaCaddy = { "x-forwarded-for": "203.0.113.9" };
    const r = await s.call("/api/v1/state", { key: lan.token, headers: viaCaddy });
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: "This key works only from the house's network" });
    expect((await s.call("/api/v1/state", { key: remote.token, headers: viaCaddy })).status).toBe(200);
  });

  it("a key sees only its cameras", async () => {
    const s = await setup();
    const { token } = await s.makeKey({ cameras: ["front_porch"] });
    const st = StateResponse.parse(await (await s.call("/api/v1/state", { key: token })).json());
    expect(st.cameras.map((c) => c.camera)).toEqual(["front_porch"]);
    expect(CamerasResponse.parse(await (await s.call("/api/v1/cameras", { key: token })).json()).cameras.map((c) => c.id)).toEqual(["front_porch"]);
  });

  it("limits guessing: 20 unknown keys from one address, then 429", async () => {
    const s = await setup();
    for (let i = 0; i < 20; i++) await s.call("/api/v1/state", { key: `pl_${String(i).padStart(43, "x")}` });
    expect((await s.call("/api/v1/state", { key: `pl_${"y".repeat(43)}` })).status).toBe(429);
  });

  it("audit: one line per key and route (10 min), naming the key, never the key itself", async () => {
    const s = await setup();
    const { token, key } = await s.makeKey();
    await s.call("/api/v1/state", { key: token });
    await s.call("/api/v1/state", { key: token });
    await s.call("/api/v1/cameras", { key: token });
    const api = s.audits.filter((a) => a.kind === "api");
    expect(api.map((a) => a.detail)).toEqual(["GET /api/v1/state", "GET /api/v1/state", "GET /api/v1/cameras"]); // the AuditLog dedupes (audit.test.ts)
    expect(api[0].user).toEqual({ id: `apikey:${key.id}`, name: "HomeHub (API key)" });
    expect(JSON.stringify(s.audits)).not.toContain(token);
    expect(s.audits.some((a) => a.kind === "settings" && a.detail === "POST /api/setup/api-keys")).toBe(true);
  });

  it("events: the full state first, then changes for the key's cameras; revoking the key ends the stream", async () => {
    const s = await setup();
    const { token, key } = await s.makeKey({ cameras: ["front_porch"] });
    const r = await s.call("/api/v1/events", { key: token });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toMatch(/^text\/event-stream/);
    const reader = r.body!.getReader();
    let text = "";
    const read = async (until: (t: string) => boolean) => {
      while (!until(text)) {
        const c = await reader.read();
        if (c.done) return true;
        text += new TextDecoder().decode(c.value);
      }
      return false;
    };
    await read((t) => t.includes("\n\n"));
    const first = text.split("\n\n")[0];
    expect(first).toMatch(/^id: 1\nevent: state\ndata: /);
    expect(JSON.parse(first.split("data: ")[1]).cameras.map((c: CameraState) => c.camera)).toEqual(["front_porch"]);
    const on: KindState = { on: true, since: 5, moment: "m1", check: "verified", lastSeen: 5, clearAt: null };
    s.emit({ type: "presence", at: 5, camera: "back_yard", kind: "person", state: on }); // not this key's camera
    s.emit({ type: "presence", at: 6, camera: "front_porch", kind: "person", state: on });
    await read((t) => t.includes("event: presence"));
    expect(text).not.toContain('"back_yard"');
    expect(text).toContain('event: presence\ndata: {"at":6,"camera":"front_porch","kind":"person","state":{"on":true');
    await read((t) => t.includes(": ping"));
    expect((await s.call(`/api/setup/api-keys/${key.id}`, { cookie: s.admin, method: "DELETE" })).status).toBe(200);
    expect(await read(() => false)).toBe(true); // the server ended it
    expect(s.listeners.size).toBe(0);
  });

  it("events: a key that expires while its stream is open sends nothing more, and an idle stream ends at the next heartbeat", async () => {
    const t0 = Date.now() / 1000;
    let now = t0;
    const s = await setup({ now: () => now });
    const { token } = await s.makeKey({ expiresDays: 30 });
    const open = async () => {
      const r = await s.call("/api/v1/events", { key: token });
      expect(r.status).toBe(200);
      const reader = r.body!.getReader();
      let text = "";
      const read = async (until: (t: string) => boolean) => {
        while (!until(text)) {
          const c = await reader.read();
          if (c.done) return true;
          text += new TextDecoder().decode(c.value);
        }
        return false;
      };
      await read((t) => t.includes("event: state"));
      return { read, text: () => text };
    };
    const on: KindState = { on: true, since: 5, moment: "m1", check: "verified", lastSeen: 5, clearAt: null };
    // an event after the expiry: not sent, the stream ends
    const a = await open();
    now = t0 + 31 * 86400;
    s.emit({ type: "presence", at: 6, camera: "front_porch", kind: "person", state: on });
    expect(await a.read(() => false)).toBe(true);
    expect(a.text()).not.toContain("event: presence");
    expect(s.listeners.size).toBe(0);
    // no events at all: the heartbeat ends it
    now = t0;
    const b = await open();
    now = t0 + 31 * 86400;
    expect(await b.read(() => false)).toBe(true);
    expect(s.listeners.size).toBe(0);
  });

  it("OpenAPI: open to read, and it lists every route the router serves", async () => {
    const s = await setup();
    const r = await s.call("/api/v1/openapi.json");
    expect(r.status).toBe(200);
    const doc = (await r.json()) as ReturnType<typeof openapi>;
    expect(doc.openapi).toBe("3.1.0");
    expect(Object.keys(doc.paths).sort()).toEqual([...new Set(ROUTES.map((r) => r.split(" ")[1]))].sort());
    // and nothing else answers: an unknown v1 path is a 404, not the web app or a session check
    const { token } = await s.makeKey();
    expect((await s.call("/api/v1/nothing", { key: token })).status).toBe(404);
    for (const p of ["/cameras", "/state", "/health", "/pauses"]) expect((await s.call(`/api/v1${p}`, { key: token })).status).toBe(200);
  });
});
