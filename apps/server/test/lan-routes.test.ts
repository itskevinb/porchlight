import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { apiKeyRoutes, ApiKeyStore } from "../src/apikeys.js";
import { apiV1 } from "../src/apiv1.js";
import { AuthStore } from "../src/auth.js";
import { isAdmin } from "../src/admin.js";
import type { CameraState, KindState } from "../src/presence.js";
import { camera, testAuth, testConfig } from "./fixtures.js";
import { listenFrom } from "./listen.js";
import { memorySource } from "./memory-source.js";

// Public review 2.1-2.3 (and the PR 74 review): what counts as "from the house" is decided by the visitor's own address
// at each route, not by whether a proxy header was sent. These requests reach the real app from addresses loopback
// can't show (listenFrom): an internet visitor straight to the port, a LAN phone, clients of a proxy it doesn't trust.

const ORIGIN = "https://porchlight.example.com";
const off: KindState = { on: false, since: null, moment: null, check: null, lastSeen: null, clearAt: null };
const row = (id: string): CameraState => ({ camera: id, name: id, indoor: false, person: off, vehicle: off, animal: off, activity: off, health: "ok" });

let servers: Server[] = [];
const wasContainer = process.env.PORCHLIGHT_IN_CONTAINER;
beforeEach(() => {
  process.env.PORCHLIGHT_IN_CONTAINER = "0"; // the same answer wherever the suite runs (an image build included)
});
afterEach(async () => {
  if (wasContainer === undefined) delete process.env.PORCHLIGHT_IN_CONTAINER;
  else process.env.PORCHLIGHT_IN_CONTAINER = wasContainer;
  for (const s of servers) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
  servers = [];
});

async function setup(o: { container?: boolean; lan?: string } = {}) {
  if (o.container) process.env.PORCHLIGHT_IN_CONTAINER = "1";
  const dir = mkdtempSync(path.join(tmpdir(), "porchlight-lan-"));
  const cameras = [camera("front_porch", "Front porch")];
  const config = testConfig({ stateDir: dir, cameras, auth: testAuth({ origins: [ORIGIN], publicUrl: ORIGIN, ...(o.lan === undefined ? {} : { lan: o.lan }) }) });
  const auth = new AuthStore(path.join(dir, "auth.json"));
  const admin = `porchlight_session=${auth.startSession(auth.addUser("alex", "Alex", true).user.id, "t")}`;
  const store = new ApiKeyStore(path.join(dir, "api-keys.json"));
  const presence = { state: () => [row("front_porch")], subscribe: () => () => {} };
  const { app } = createApp({
    config,
    source: memorySource([]),
    auth,
    setup: {
      "/api/setup/api-keys": apiKeyRoutes({ store, isAdmin: (req) => isAdmin(auth, req), cameras: () => cameras.map((c) => ({ id: c.id, name: c.name })), status: () => ({ api: true, homeAssistant: null }) }),
    },
    v1: apiV1({ store, presence, cameras, audit: () => {}, heartbeatMs: 50 }),
  });
  let from: string | undefined;
  const server = await listenFrom(app, () => from);
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (p: string, o: { as?: string; headers?: Record<string, string>; method?: string; body?: unknown } = {}) => {
    from = o.as;
    return fetch(base + p, {
      method: o.method ?? "GET",
      headers: { ...(o.body ? { "content-type": "application/json" } : {}), ...o.headers },
      body: o.body ? JSON.stringify(o.body) : undefined,
    });
  };
  const makeKey = async (remote: boolean) => {
    const r = await call("/api/setup/api-keys", { method: "POST", headers: { cookie: admin, origin: ORIGIN }, body: { name: "Hub", remote } });
    expect(r.status).toBe(201);
    return ((await r.json()) as { token: string }).token;
  };
  return { call, makeKey };
}

describe("LAN-only by the visitor's address, at the routes (2.3)", () => {
  it("/metrics and /api/health: a public address straight to the port (port forward, IPv6) gets 404, the LAN 200", async () => {
    const s = await setup();
    for (const p of ["/metrics", "/api/health"]) {
      expect((await s.call(p, { as: "198.51.100.7" })).status, p).toBe(404);
      expect((await s.call(p, { as: "2001:db8::7" })).status, p).toBe(404);
      expect((await s.call(p, { as: "10.0.0.5" })).status, p).toBe(200);
      expect((await s.call(p, { as: "10.0.0.5", headers: { "x-forwarded-for": "10.0.0.6" } })).status, p).toBe(404); // via a proxy, as before
    }
  });

  it("an API key for the home network only: refused from a public address even with no proxy header", async () => {
    const s = await setup();
    const lan = await s.makeKey(false);
    const remote = await s.makeKey(true);
    const key = (t: string) => ({ authorization: `Bearer ${t}` });
    const r = await s.call("/api/v1/state", { as: "198.51.100.7", headers: key(lan) });
    expect(r.status).toBe(403);
    expect(await r.json()).toEqual({ error: "This key works only from the house's network" });
    expect((await s.call("/api/v1/state", { as: "10.0.0.5", headers: key(lan) })).status).toBe(200);
    expect((await s.call("/api/v1/state", { as: "198.51.100.7", headers: key(remote) })).status).toBe(200);
  });
});

describe("in a container, the house's network only as auth.lan names it (Fable M1)", () => {
  // Docker Desktop hands every visitor of a published port over from one private VM address, the internet's too
  const desktop = "172.31.65.1"; // stands in for that VM address: private, not the gateway, not the house's LAN

  it("by default nobody is on the LAN: /metrics, /api/health and home-only keys refuse Docker Desktop's forwarder", async () => {
    const s = await setup({ container: true });
    for (const p of ["/metrics", "/api/health"]) {
      expect((await s.call(p, { as: desktop })).status, p).toBe(404);
      expect((await s.call(p, { as: "10.0.0.5" })).status, p).toBe(404);
    }
    const lan = await s.makeKey(false);
    expect((await s.call("/api/v1/state", { as: desktop, headers: { authorization: `Bearer ${lan}` } })).status).toBe(403);
  });

  it("with auth.lan set, a visitor in it is on the LAN and the forwarder still isn't", async () => {
    const s = await setup({ container: true, lan: "10.0.0.0/24" });
    expect((await s.call("/metrics", { as: "10.0.0.5" })).status).toBe(200);
    expect((await s.call("/metrics", { as: desktop })).status).toBe(404);
  });

  it("the per-name sign-in ceiling holds for private visitors auth.lan doesn't name", async () => {
    const s = await setup({ container: true, lan: "10.9.0.0/24" });
    const login = (as: string) => s.call("/api/auth/login", { as, method: "POST", body: { name: "alex", password: "guess", code: "123456" } });
    // fresh private addresses each time (Linux Docker keeps a visitor's own address), none in the house's LAN
    for (let i = 1; i <= 100; i++) expect((await login(`10.0.${i >> 8}.${i & 255}`)).status).toBe(401);
    expect((await login("10.0.1.200")).status).toBe(429);
    expect((await login("10.9.0.5")).status).toBe(401); // the house's LAN: never held back
  }, 60_000);
});

describe("the per-name sign-in ceiling (2.2)", () => {
  it("holds back the clients of a proxy the app doesn't trust (they look private), never a LAN phone", async () => {
    const s = await setup();
    const login = (as: string, headers: Record<string, string> = {}) => s.call("/api/auth/login", { as, method: "POST", headers, body: { name: "alex", password: "guess", code: "123456" } });
    // a proxy auth.trustProxy doesn't list, at private addresses (Docker's gateway, another container): each visitor
    // names a fresh address in X-Forwarded-For, which isn't believed, so the per-name ceiling must still count them
    for (let i = 1; i <= 100; i++) expect((await login(`10.0.${i >> 8}.${i & 255}`, { "x-forwarded-for": `203.0.113.${i}` })).status).toBe(401);
    expect((await login("10.0.1.200", { "x-forwarded-for": "203.0.113.200" })).status).toBe(429);
    // straight from the LAN the ceiling never applies: the family can still sign in during an attack
    expect((await login("10.0.1.201")).status).toBe(401);
  }, 60_000);
});
