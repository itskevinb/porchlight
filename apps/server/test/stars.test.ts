import { mkdtempSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { AuthStore } from "../src/auth.js";
import { offStatus } from "../src/offsite.js";
import { StarStore } from "../src/stars.js";
import { testAuth, testConfig } from "./fixtures.js";
import { listenLocal } from "./listen.js";
import { memorySource, moment } from "./memory-source.js";

const T = Math.floor(Date.now() / 1000) - 3600;
const ORIGIN = "https://porchlight.example.com";

async function withApp(fn: (o: { base: string; as: (who: "viewer" | "admin" | "nobody") => Record<string, string>; stars: StarStore; dir: string }) => Promise<void>, status?: () => ReturnType<typeof offStatus>) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "porchlight-stars-"));
  const auth = new AuthStore(path.join(dir, "auth.json"));
  const viewer = auth.addUser("jo", "Jo", false, ["back_yard"]).user;
  const boss = auth.addUser("al", "Al", true).user;
  const stars = new StarStore(path.join(dir, "stars.json"));
  const source = memorySource([
    moment({ id: "y1", cameraId: "back_yard", start: T, end: T + 10 }),
    moment({ id: "p1", cameraId: "front_porch", start: T, end: T + 10 }),
  ]);
  const { app } = createApp({ config: testConfig({ auth: testAuth(), stateDir: dir }), source, auth, stars, offsite: status ? { of: () => undefined, status } : undefined });
  const server = await listenLocal(app);
  const sessions = { viewer: auth.startSession(viewer.id, "t"), admin: auth.startSession(boss.id, "t") };
  const as = (who: "viewer" | "admin" | "nobody") => (who === "nobody" ? {} : { cookie: `porchlight_session=${sessions[who]}` });
  try {
    await fn({ base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, as, stars, dir });
  } finally {
    server.close();
  }
}

describe("stars", () => {
  it("anyone who sees the camera can star and unstar, and the moment says so", () =>
    withApp(async ({ base, as, stars, dir }) => {
      const r = await fetch(`${base}/api/moments/y1/star`, { method: "POST", headers: { ...as("viewer"), origin: ORIGIN } });
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ starred: true });
      expect((await (await fetch(`${base}/api/moments/y1`, { headers: as("viewer") })).json()).moment.starred).toBe(true);
      const list = (await (await fetch(`${base}/api/moments`, { headers: as("admin") })).json()).moments;
      expect(list.find((m: { id: string }) => m.id === "y1").starred).toBe(true);
      expect(list.find((m: { id: string }) => m.id === "p1").starred).toBeUndefined();
      expect(stars.get("y1")).toMatchObject({ camera: "back_yard", start: T, by: expect.any(String) });
      expect(JSON.parse(readFileSync(path.join(dir, "stars.json"), "utf8")).y1.camera).toBe("back_yard");
      expect(new StarStore(path.join(dir, "stars.json")).has("y1")).toBe(true); // kept across a restart

      const d = await fetch(`${base}/api/moments/y1/star`, { method: "DELETE", headers: { ...as("admin"), origin: ORIGIN } });
      expect(await d.json()).toEqual({ starred: false });
      expect((await (await fetch(`${base}/api/moments/y1`, { headers: as("viewer") })).json()).moment.starred).toBeUndefined();
    }));

  it("is 404 for a camera the person doesn't see, and for an unknown moment", () =>
    withApp(async ({ base, as, stars }) => {
      expect((await fetch(`${base}/api/moments/p1/star`, { method: "POST", headers: { ...as("viewer"), origin: ORIGIN } })).status).toBe(404);
      expect((await fetch(`${base}/api/moments/p1/star`, { method: "DELETE", headers: { ...as("viewer"), origin: ORIGIN } })).status).toBe(404);
      expect((await fetch(`${base}/api/moments/nope/star`, { method: "POST", headers: { ...as("admin"), origin: ORIGIN } })).status).toBe(404);
      expect(stars.has("p1")).toBe(false);
    }));

  it("needs a session and our own Origin", () =>
    withApp(async ({ base, as, stars }) => {
      expect((await fetch(`${base}/api/moments/y1/star`, { method: "POST", headers: { origin: ORIGIN } })).status).toBe(401);
      expect((await fetch(`${base}/api/moments/y1/star`, { method: "POST", headers: { ...as("viewer"), origin: "https://evil.example" } })).status).toBe(403);
      expect(stars.has("y1")).toBe(false);
    }));

  it("forgets stars long after their moment", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "porchlight-stars-"));
    const s = new StarStore(path.join(dir, "stars.json"));
    s.add("old", { by: "u", camera: "c", start: 0 }, 100);
    s.add("new", { by: "u", camera: "c", start: 401 * 86400 }, 401 * 86400);
    expect(s.has("old")).toBe(false);
    expect(s.has("new")).toBe(true);
    // a star outlives starredKeepDays (at most 365): at day 91 a 90-day off-site copy still sees its star
    s.add("kept", { by: "u", camera: "c", start: 401 * 86400 }, 401 * 86400);
    s.add("later", { by: "u", camera: "c", start: 492 * 86400 }, 492 * 86400);
    expect(s.has("kept")).toBe(true);
  });
});

describe("GET /api/offsite/status", () => {
  it("is for admins only, and says why copies are off", () =>
    withApp(async ({ base, as }) => {
      expect((await fetch(`${base}/api/offsite/status`, { headers: as("viewer") })).status).toBe(403);
      expect((await fetch(`${base}/api/offsite/status`, { headers: as("nobody") })).status).toBe(401);
      const s = await (await fetch(`${base}/api/offsite/status`, { headers: as("admin") })).json();
      expect(s).toMatchObject({ enabled: false, reason: "no OFFSITE_KEY_ID / OFFSITE_KEY credential", keepDays: 30, important: { alerts: true, people: false, starred: false }, pending: 0, recent: [] });
    }, () => offStatus("no OFFSITE_KEY_ID / OFFSITE_KEY credential", undefined)));

  it("answers off on an install without off-site copies", () =>
    withApp(async ({ base, as }) => {
      expect(await (await fetch(`${base}/api/offsite/status`, { headers: as("admin") })).json()).toMatchObject({ enabled: false, reason: "not set up on this install" });
    }));
});
