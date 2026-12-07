import { mkdtempSync, writeFileSync } from "node:fs";
import { listenLocal } from "./listen.js";
import { request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { memorySource, moment } from "./memory-source.js";
import { camera, testAuth, testConfig } from "./fixtures.js";
import type { Config } from "../src/config.js";
import { appIds, AuthStore, base32, checkPassword, deviceName, peerOrigins, sessionLabel, hashPassword, readCookie, totpAt, totpStep } from "../src/auth.js";

describe("TOTP", () => {
  // RFC 6238 appendix B, SHA-1 seed "12345678901234567890" (6-digit tail of the 8-digit vectors)
  const secret = base32(Buffer.from("12345678901234567890"));
  it("matches the RFC test vectors", () => {
    expect(secret).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    expect(totpAt(secret, Math.floor(59 / 30))).toBe("287082");
    expect(totpAt(secret, Math.floor(1111111109 / 30))).toBe("081804");
    expect(totpAt(secret, Math.floor(20000000000 / 30))).toBe("353130");
  });
  it("accepts one step of clock drift either way, nothing else", () => {
    const t = 1111111109;
    const code = totpAt(secret, Math.floor(t / 30));
    expect(totpStep(secret, code, t)).toBe(Math.floor(t / 30));
    expect(totpStep(secret, code, t + 30)).toBe(Math.floor(t / 30));
    expect(totpStep(secret, code, t - 30)).toBe(Math.floor(t / 30));
    expect(totpStep(secret, code, t + 90)).toBeNull();
    expect(totpStep(secret, "12345", t)).toBeNull();
  });
});

describe("passwords", () => {
  it("hashes with scrypt and checks", () => {
    const h = hashPassword("correct horse battery");
    expect(h).toMatch(/^scrypt\$32768\$8\$1\$/);
    expect(checkPassword("correct horse battery", h)).toBe(true);
    expect(checkPassword("wrong", h)).toBe(false);
    expect(checkPassword("anything", undefined)).toBe(false);
  });
});

describe("helpers", () => {
  it("reads the session cookie and names devices", () => {
    expect(readCookie("a=1; porchlight_session=abc%3D; b=2")).toBe("abc=");
    expect(readCookie(undefined)).toBeUndefined();
    expect(deviceName("Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)")).toBe("iPhone");
    expect(sessionLabel("Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1")).toBe("iPhone · Safari");
    expect(sessionLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36")).toBe("Mac · Chrome");
    expect(sessionLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36 Edg/150.0.0.0")).toBe("Windows PC · Edge");
    expect(sessionLabel("curl/8.7.1")).toBe("Browser");
    expect(sessionLabel("Porchlight/1 CFNetwork/3896.300.31 Darwin/27.3.0")).toBe("iPhone · Porchlight app"); // the iPhone app
    expect(sessionLabel("BackgroundShortcutRunner/5203.0.1 CFNetwork/3896.300.31 Darwin/27.3.0")).toBe("Browser");
  });
});

const source = memorySource([
  moment({ id: "r1", cameraId: "back_yard", start: 100, end: 110, objects: ["dog"], title: "Dog" }),
  moment({ id: "r2", cameraId: "front_porch", start: 200, end: 210, objects: ["person"], title: "Person", eventIds: ["e2"] }),
]);

type Peers = NonNullable<Config["auth"]>["peers"];

function setup(peers: Peers = []) {
  const dir = mkdtempSync(path.join(tmpdir(), "porchlight-auth-"));
  const store = new AuthStore(path.join(dir, "auth.json"));
  const config = testConfig({
    stateDir: dir,
    auth: testAuth({ peers }),
    cameras: [
      camera("back_yard", "Back yard", { live: { tile: "yard_cam_720", full: "yard_cam" } }),
      camera("front_porch", "Front porch", { live: { tile: "porch_cam", full: "porch_cam" } }),
    ],
  });
  const { app } = createApp({ config, source, auth: store });
  return { app, store, dir };
}

async function serve(fn: (base: string, store: AuthStore, dir: string) => Promise<void>, peers: Peers = []) {
  const { app, store, dir } = setup(peers);
  const server = await listenLocal(app);
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, store, dir);
  } finally {
    server.close();
  }
}

const json = (base: string, p: string, body?: unknown, cookie?: string, method = "POST") =>
  fetch(base + p, {
    method,
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const cookieOf = (r: Response) => (r.headers.get("set-cookie") ?? "").split(";")[0];

describe("sign-in over HTTP", () => {
  it("locks the API and live view but not health, metrics or the sign-in routes", () =>
    serve(async (base) => {
      expect((await fetch(`${base}/api/moments`)).status).toBe(401);
      expect((await fetch(`${base}/api/cameras`)).status).toBe(401);
      expect((await fetch(`${base}/go2rtc/api/frame.jpeg?src=x`)).status).toBe(401);
      expect((await fetch(`${base}/api/auth/me`)).status).toBe(401);
      expect((await fetch(`${base}/healthz`)).status).toBe(200);
      expect((await fetch(`${base}/api/health`)).status).toBe(200);
      // via Caddy: which cameras are recording isn't for the internet (SEC-6); the watchdog asks the LAN address
      expect((await fetch(`${base}/api/health`, { headers: { "x-forwarded-for": "1.2.3.4" } })).status).toBe(404);
      expect((await fetch(`${base}/metrics`)).status).toBe(200);
      expect((await fetch(`${base}/metrics`, { headers: { "x-forwarded-for": "1.2.3.4" } })).status).toBe(404); // via Caddy
    }));

  it("invite -> password + code -> signed in; the code can't be reused; wrong tries are limited", () =>
    serve(async (base, store) => {
      const { invite } = store.addUser("alex", "Alex", true);
      const inv = await (await fetch(`${base}/api/auth/invite/${invite}`)).json();
      expect(inv).toMatchObject({ name: "alex", display: "Alex" });
      expect(inv.totpUri).toContain("otpauth://totp/Porchlight:alex?secret=");

      expect((await json(base, `/api/auth/invite/${invite}`, { password: "short", code: "000000" })).status).toBe(400);
      expect((await json(base, `/api/auth/invite/${invite}`, { password: "a long enough password", code: "000000" })).status).toBe(400);
      const code = totpAt(inv.totpSecret, Math.floor(Date.now() / 1000 / 30));
      const done = await json(base, `/api/auth/invite/${invite}`, { password: "a long enough password", code });
      expect(done.status).toBe(200);
      const cookie = cookieOf(done);
      expect(done.headers.get("set-cookie")).toMatch(/HttpOnly; SameSite=Lax; Max-Age=7776000/);
      expect(done.headers.get("set-cookie")).not.toMatch(/Secure/); // plain HTTP (the LAN address)
      expect((await fetch(`${base}/api/cameras`, { headers: { cookie } })).status).toBe(200);
      expect((await fetch(`${base}/api/auth/invite/${invite}`)).status).toBe(404); // used

      // the same code again (replay) fails; so do wrong passwords, until the limit
      expect((await json(base, "/api/auth/login", { name: "Alex", password: "a long enough password", code })).status).toBe(401);
      for (let i = 0; i < 4; i++) expect((await json(base, "/api/auth/login", { name: "alex", password: "nope", code: "123456" })).status).toBe(401);
      expect((await json(base, "/api/auth/login", { name: "alex", password: "nope", code: "123456" })).status).toBe(429);

      // sign out everywhere ends this session
      expect((await json(base, "/api/auth/logout-everywhere", {}, cookie)).status).toBe(200);
      expect((await fetch(`${base}/api/cameras`, { headers: { cookie } })).status).toBe(401);
    }));

  it("password sign-in with a fresh code", () =>
    serve(async (base, store) => {
      const { user } = store.addUser("jo", "Jo", false);
      const secret = base32(Buffer.from("01234567890123456789"));
      store.updateUser(user.id, (u) => {
        u.passwordHash = hashPassword("jo password 1");
        u.totpSecret = secret;
      });
      const code = totpAt(secret, Math.floor(Date.now() / 1000 / 30));
      // signing in again from a browser that still has a session replaces it instead of leaving a ghost device (HTTP-12)
      const before = `porchlight_session=${store.startSession(user.id, "t")}`;
      const r = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json", cookie: before }, body: JSON.stringify({ name: "jo", password: "jo password 1", code }) });
      expect(r.status).toBe(200);
      expect((await fetch(`${base}/api/cameras`, { headers: { cookie: before } })).status).toBe(401);
      expect(store.sessionCount(user.id)).toBe(1);
      const me = await (await fetch(`${base}/api/auth/me`, { headers: { cookie: cookieOf(r) } })).json();
      expect(me.user).toMatchObject({ name: "jo", admin: false, hasPassword: true, passkeys: [] });
      // not an admin
      expect((await fetch(`${base}/api/auth/users`, { headers: { cookie: cookieOf(r) } })).status).toBe(403);
    }));

  it("first run: the setup code from the log makes the first admin, once", () =>
    serve(async (base, store) => {
      expect(await (await fetch(`${base}/api/auth/first-run`)).json()).toEqual({ needed: true });
      const code = store.firstRunCode()!;
      expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      const wrong = await json(base, "/api/auth/first-run", { code: "AAAA-AAAA", name: "avery", display: "Avery" });
      expect(wrong.status).toBe(401);
      const r = await json(base, "/api/auth/first-run", { code: code.toLowerCase().replace("-", " "), name: "avery", display: "Avery" });
      expect(r.status).toBe(200);
      const { token } = await r.json();
      expect(store.byName("avery")?.admin).toBe(true);
      expect((await fetch(`${base}/api/auth/invite/${token}`)).status).toBe(200); // the usual setup page takes over
      expect(store.firstRunCode()).toBeNull();
      expect((await json(base, "/api/auth/first-run", { code, name: "eve", display: "Eve" })).status).toBe(409);
      expect(await (await fetch(`${base}/api/auth/first-run`)).json()).toEqual({ needed: false });
    }));

  it("tells anyone the HTTPS address (for passkey and notification hints)", () =>
    serve(async (base) => {
      const r = await fetch(`${base}/api/auth/site`);
      expect(r.status).toBe(200);
      expect((await r.json()).publicUrl).toMatch(/^https:\/\//);
    }));

  it("says whether passkeys work on the address the page was opened on: only auth.origins (public review 3.2)", () =>
    serve(async (base) => {
      const site = async (headers: Record<string, string>) => (await (await fetch(`${base}/api/auth/site`, { headers })).json()).passkeysHere;
      expect(await site({})).toBe(false); // http://127.0.0.1:<port>
      expect(await site({ host: "localhost:8090" })).toBe(false); // a secure context, but not where passkeys are checked
      expect(await site({ origin: "https://porchlight.example.com" })).toBe(true);
      // the browser compares its own origin with these (a proxy can't hide passkeys by changing Host or the scheme)
      expect((await (await fetch(`${base}/api/auth/site`)).json()).origins).toEqual(["https://porchlight.example.com"]);
    }));

  it("gives anyone signed in, admin or not, the house's time zone, and never the open /site (WEB-19)", () =>
    serve(async (base, store) => {
      const { user } = store.addUser("sam", "Sam", false);
      const cookie = `porchlight_session=${store.startSession(user.id, "test")}`;
      const me = await (await fetch(`${base}/api/auth/me`, { headers: { cookie } })).json();
      expect(me.user.admin).toBe(false);
      expect(me.user.timeZone).toBe("America/New_York"); // testConfig's ask.timeZone
      // a PATCH answers with the same person, zone included (the app replaces its copy of `me` with it)
      const patched = await (await json(base, "/api/auth/me", { clock: "12" }, cookie, "PATCH")).json();
      expect(patched.user.timeZone).toBe("America/New_York");
      expect(JSON.stringify(await (await fetch(`${base}/api/auth/site`)).json())).not.toContain("America");
      expect((await fetch(`${base}/api/auth/me`)).status).toBe(401);
    }));

  it("sends no zone while the house's is only UTC, so each phone keeps its own (PR 85 secondary review)", async () => {
    const { appTimeZone } = await import("../src/site.js");
    for (const tz of ["UTC", "Etc/UTC", "GMT", "Etc/GMT", "Etc/GMT+0", "Zulu", "utc", "Not/AZone", "", undefined]) expect(appTimeZone(tz), String(tz)).toBeUndefined();
    for (const tz of ["America/Chicago", "Europe/London", "Africa/Abidjan", "Etc/GMT+5"]) expect(appTimeZone(tz)).toBe(tz);
    const dir = mkdtempSync(path.join(tmpdir(), "porchlight-auth-"));
    const store = new AuthStore(path.join(dir, "auth.json"));
    const { app } = createApp({ config: testConfig({ stateDir: dir, auth: testAuth(), ask: { ...testConfig().ask, timeZone: "UTC" } }), source, auth: store });
    const server = await listenLocal(app);
    try {
      const { user } = store.addUser("sam", "Sam", false);
      const cookie = `porchlight_session=${store.startSession(user.id, "test")}`;
      const me = await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/auth/me`, { headers: { cookie } })).json();
      expect(me.user.timeZone).toBeNull();
    } finally {
      server.close();
    }
  });

  it("each person picks a 12- or 24-hour clock (24 by default)", () =>
    serve(async (base, store) => {
      const { user } = store.addUser("sam", "Sam", false);
      const cookie = `porchlight_session=${store.startSession(user.id, "test")}`;
      const me = async () => (await (await fetch(`${base}/api/auth/me`, { headers: { cookie } })).json()).user;
      expect((await me()).clock).toBe("24");
      const patch = (body: unknown, c = cookie) =>
        fetch(`${base}/api/auth/me`, { method: "PATCH", headers: { cookie: c, "content-type": "application/json" }, body: JSON.stringify(body) });
      const r = await patch({ clock: "12" });
      expect(r.status).toBe(200);
      expect((await r.json()).user.clock).toBe("12");
      expect((await me()).clock).toBe("12");
      expect(store.user(user.id)?.clock).toBe("12");
      expect((await patch({ clock: "13" })).status).toBe(400);
      expect((await patch({ clock: "24" }, "porchlight_session=nope")).status).toBe(401);

      // the Now page's camera order, per person; the clock is left alone
      expect((await me()).tiles).toEqual([]);
      expect((await patch({ tiles: ["front_porch", "back_yard", "front_porch"] })).status).toBe(200);
      expect((await me())).toMatchObject({ tiles: ["front_porch", "back_yard"], clock: "12" });
      expect((await patch({ tiles: ["bad id!"] })).status).toBe(400);
      expect((await patch({})).status).toBe(400);
    }));

  it("admins invite and remove people", () =>
    serve(async (base, store) => {
      const { user } = store.addUser("alex", "Alex", true);
      const cookie = `porchlight_session=${store.startSession(user.id, "test")}`;
      const add = await (await json(base, "/api/auth/users", { name: "sam", display: "Sam" }, cookie)).json();
      expect(add.link).toMatch(/^https:\/\/porchlight\.example\.com\/setup\/[\w-]{43}$/);
      // from the LAN address too: auth.publicUrl works from anywhere, so it wins
      const lan = await (await fetch(`${base}/api/auth/users/${add.id}/invite`, { method: "POST", headers: { cookie, origin: base } })).json();
      expect(lan.link).toMatch(/^https:\/\/porchlight\.example\.com\/setup\//);
      const list = await (await fetch(`${base}/api/auth/users`, { headers: { cookie } })).json();
      expect(list.users.map((u: { name: string; ready: boolean }) => [u.name, u.ready])).toEqual([["alex", false], ["sam", false]]);
      expect((await json(base, `/api/auth/users/${user.id}`, undefined, cookie, "DELETE")).status).toBe(400); // not yourself
      expect((await json(base, `/api/auth/users/${add.id}`, undefined, cookie, "DELETE")).status).toBe(200);
      expect(store.byName("sam")).toBeUndefined();
    }));

  it("without auth.publicUrl, invite links use the address the admin is on, never a placeholder (public review 3.2)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "porchlight-auth-"));
    const store = new AuthStore(path.join(dir, "auth.json"));
    const { app } = createApp({ config: testConfig({ stateDir: dir, auth: testAuth({ publicUrl: undefined }), cameras: [] }), source, auth: store });
    const server = await listenLocal(app);
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const { user } = store.addUser("alex", "Alex", true);
      const cookie = `porchlight_session=${store.startSession(user.id, "test")}`;
      const add = await fetch(`${base}/api/auth/users`, { method: "POST", headers: { "content-type": "application/json", cookie, origin: base }, body: JSON.stringify({ name: "sam", display: "Sam" }) });
      expect((await add.json()).link).toMatch(new RegExp(`^${base}/setup/[\\w-]{43}$`));
      // no Origin (curl): the Host it was sent to
      const again = await new Promise<{ link: string }>((resolve, reject) => {
        const port = (server.address() as AddressInfo).port;
        const req = request({ host: "127.0.0.1", port, method: "POST", path: `/api/auth/users/${user.id}/invite`, headers: { cookie, host: "nvr.lan:8090" } }, (res) => {
          let body = "";
          res.on("data", (c) => (body += c));
          res.on("end", () => resolve(JSON.parse(body)));
        });
        req.on("error", reject);
        req.end();
      });
      expect(again.link).toMatch(/^http:\/\/nvr\.lan:8090\/setup\//);
      expect((await (await fetch(`${base}/api/auth/site`)).json()).publicUrl).toBeUndefined();
    } finally {
      server.close();
    }
  });

  it("passkey sign-in starts with options for this site and refuses unknown keys", () =>
    serve(async (base) => {
      const start = await (await json(base, "/api/auth/passkey/start", {})).json();
      expect(start.options).toMatchObject({ rpId: "porchlight.example.com", userVerification: "required" });
      const r = await json(base, "/api/auth/passkey/finish", { flow: start.flow, response: { id: "nope", rawId: "nope", type: "public-key", response: {} } });
      expect(r.status).toBe(401);
      // a flow is single-use
      expect((await json(base, "/api/auth/passkey/finish", { flow: start.flow, response: {} })).status).toBe(400);
    }));
});

describe("per-person cameras", () => {
  it("someone with only the back yard never sees the porch, anywhere", () =>
    serve(async (base, store) => {
      const { user } = store.addUser("sam", "Sam", false, ["back_yard"]);
      const cookie = `porchlight_session=${store.startSession(user.id, "test")}`;
      const get = (p: string) => fetch(base + p, { headers: { cookie } });
      expect((await (await get("/api/cameras")).json()).cameras.map((c: { id: string }) => c.id)).toEqual(["back_yard"]);
      expect((await (await get("/api/moments?after=0")).json()).moments.map((m: { id: string }) => m.id)).toEqual(["r1"]);
      expect((await (await get("/api/summary?since=0")).json()).objects).toEqual({ dog: 1 });
      expect((await get("/api/moments/r2")).status).toBe(404);
      expect((await get("/api/moments/r2/snapshot.jpg")).status).toBe(404);
      expect((await get("/api/cameras/front_porch/zones")).status).toBe(404);
      expect((await get("/api/cameras/front_porch/vod?t=100")).status).toBe(404);
      expect((await get("/go2rtc/api/frame.jpeg?src=porch_cam")).status).toBe(404);
      expect((await get("/go2rtc/api/frame.jpeg?src=some_other_stream")).status).toBe(404);
      // zone edits are for admins
      expect((await json(base, "/api/cameras/back_yard/zones", { zones: [] }, cookie, "PUT")).status).toBe(403);
    }));

  it("admins see everything and set each person's cameras", () =>
    serve(async (base, store) => {
      const { user: admin } = store.addUser("alex", "Alex", true);
      const cookie = `porchlight_session=${store.startSession(admin.id, "test")}`;
      const add = await (await json(base, "/api/auth/users", { name: "jo", display: "Jo", cameras: ["front_porch"] }, cookie)).json();
      expect((await json(base, "/api/auth/users", { name: "x", display: "X", cameras: ["garage"] }, cookie)).status).toBe(400);
      let list = (await (await fetch(`${base}/api/auth/users`, { headers: { cookie } })).json()).users;
      expect(list.map((u: { name: string; cameras: string[] | null }) => [u.name, u.cameras])).toEqual([["alex", null], ["jo", ["front_porch"]]]);
      expect((await json(base, `/api/auth/users/${add.id}`, { cameras: ["back_yard", "front_porch"] }, cookie, "PATCH")).status).toBe(200);
      expect((await json(base, `/api/auth/users/${add.id}`, { cameras: null }, cookie, "PATCH")).status).toBe(200);
      list = (await (await fetch(`${base}/api/auth/users`, { headers: { cookie } })).json()).users;
      expect(list[1].cameras).toBeNull(); // all, including cameras added later
      expect((await json(base, `/api/auth/users/${admin.id}`, { admin: false }, cookie, "PATCH")).status).toBe(400);
      expect((await (await fetch(`${base}/api/cameras`, { headers: { cookie } })).json()).cameras).toHaveLength(2);
    }));
});

describe("signed-in devices", () => {
  it("lists your devices, signs out one or all the others, and keeps this one", () =>
    serve(async (base, store) => {
      const alex = store.addUser("alex", "Alex", false).user;
      const jo = store.addUser("jo", "Jo", false).user;
      const here = `porchlight_session=${store.startSession(alex.id, "Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X) Safari/604.1")}`;
      const ipad = `porchlight_session=${store.startSession(alex.id, "Mozilla/5.0 (iPad; CPU OS 27_2 like Mac OS X) Safari/604.1")}`;
      const mac = `porchlight_session=${store.startSession(alex.id, "Mozilla/5.0 (Macintosh) Chrome/150.0 Safari/537.36")}`;
      const jos = `porchlight_session=${store.startSession(jo.id, "t")}`;
      const list = async () => (await (await fetch(`${base}/api/auth/sessions`, { headers: { cookie: here } })).json()).sessions as { id: string; device: string; here: boolean }[];
      const all = await list();
      expect(all.map((s) => [s.device, s.here]).sort()).toEqual([["Mac · Chrome", false], ["iPad · Safari", false], ["iPhone · Safari", true]]);
      expect(JSON.stringify(all)).not.toMatch(/[0-9a-f]{64}/); // never the full hash

      const mine = all.find((s) => s.here)!;
      expect((await json(base, `/api/auth/sessions/${mine.id}`, undefined, here, "DELETE")).status).toBe(400); // Sign out is for this one
      const joId = store.sessionsOf(jo.id)[0].id;
      expect((await json(base, `/api/auth/sessions/${joId}`, undefined, here, "DELETE")).status).toBe(404); // not yours
      const theIpad = all.find((s) => s.device.startsWith("iPad"))!;
      expect((await json(base, `/api/auth/sessions/${theIpad.id}`, undefined, here, "DELETE")).status).toBe(200);
      expect((await fetch(`${base}/api/cameras`, { headers: { cookie: ipad } })).status).toBe(401);
      expect((await fetch(`${base}/api/cameras`, { headers: { cookie: mac } })).status).toBe(200);

      expect(await (await json(base, "/api/auth/logout-others", {}, here)).json()).toEqual({ ended: 1 });
      expect((await fetch(`${base}/api/cameras`, { headers: { cookie: mac } })).status).toBe(401);
      expect((await fetch(`${base}/api/cameras`, { headers: { cookie: here } })).status).toBe(200);
      expect((await fetch(`${base}/api/cameras`, { headers: { cookie: jos } })).status).toBe(200); // Jo still signed in
    }));
});

describe("peers (other family apps signing in with these accounts)", () => {
  const peers = [
    { name: "books", origins: ["https://books.example.com"], token: "peer-token-for-tests-only" },
    { name: "off", origins: ["https://off.example.com"] }, // no token: off
  ];
  const asPeer = (base: string, p: string, body?: unknown, token = "peer-token-for-tests-only", method = "POST") =>
    fetch(base + p, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const withJo = (store: AuthStore) => {
    const { user } = store.addUser("jo", "Jo", false);
    const secret = base32(Buffer.from("01234567890123456789"));
    store.updateUser(user.id, (u) => {
      u.passwordHash = hashPassword("jo password 1");
      u.totpSecret = secret;
    });
    return { user, code: () => totpAt(secret, Math.floor(Date.now() / 1000 / 30)) };
  };

  it("checks a password + code for a peer and says who it is, nothing more", () =>
    serve(async (base, store) => {
      const { user, code } = withJo(store);
      const c = code();
      const r = await asPeer(base, "/api/auth/peer/login", { name: "Jo", password: "jo password 1", code: c, ip: "10.0.0.5" });
      expect(r.status).toBe(200);
      expect(r.headers.get("set-cookie")).toBeNull(); // no session here
      expect(await r.json()).toEqual({ user: { id: user.id, name: "jo", display: "Jo", admin: false } });
      // one-use codes are shared: the same code can't sign in here afterwards
      expect((await json(base, "/api/auth/login", { name: "jo", password: "jo password 1", code: c })).status).toBe(401);
      expect((await asPeer(base, "/api/auth/peer/login", { name: "jo", password: "wrong", code: code(), ip: "10.0.0.5" })).status).toBe(401);
      // account check
      expect((await asPeer(base, `/api/auth/peer/users/${user.id}`, undefined, undefined, "GET")).status).toBe(200);
      // the whole list, for setting people up before they sign in there
      store.addUser("casey", "Casey", false);
      const list = await (await asPeer(base, "/api/auth/peer/users", undefined, undefined, "GET")).json();
      expect(list.users.map((u: { name: string; setUp: boolean }) => [u.name, u.setUp])).toEqual(expect.arrayContaining([["jo", true], ["casey", false]]));
      expect(JSON.stringify(list)).not.toMatch(/passwordHash|totp|invite/i);
      expect((await asPeer(base, "/api/auth/peer/users", undefined, "guess", "GET")).status).toBe(401);
      store.removeUser(user.id);
      expect((await asPeer(base, `/api/auth/peer/users/${user.id}`, undefined, undefined, "GET")).status).toBe(404);
    }, peers));

  it("refuses anyone without the peer's token, and peers without a token are off", () =>
    serve(async (base, store) => {
      const { code } = withJo(store);
      expect((await json(base, "/api/auth/peer/login", { name: "jo", password: "jo password 1", code: code() })).status).toBe(401);
      expect((await asPeer(base, "/api/auth/peer/login", { name: "jo", password: "jo password 1", code: code() }, "guess")).status).toBe(401);
      expect((await asPeer(base, "/api/auth/peer/passkey/start", {}, "")).status).toBe(401);
      for (let i = 0; i < 20; i++) await asPeer(base, "/api/auth/peer/passkey/start", {}, "guess");
      expect((await asPeer(base, "/api/auth/peer/passkey/start", {})).status).toBe(429); // too many bad tokens from here
    }, [{ name: "books", origins: ["https://books.example.com"] }]));

  it("hands out passkey challenges for our rpId and lists the peer origins in /.well-known/webauthn", () =>
    serve(async (base) => {
      const start = await asPeer(base, "/api/auth/peer/passkey/start", {});
      expect(start.status).toBe(200);
      const { flow, options } = await start.json();
      expect(options.rpId).toBe("porchlight.example.com");
      expect(typeof flow).toBe("string");
      const bogus = await asPeer(base, "/api/auth/peer/passkey/finish", { flow, response: { id: "nope", response: {} }, ip: "1.2.3.4" });
      expect(bogus.status).toBe(401);
      const wk = await fetch(`${base}/.well-known/webauthn`);
      expect(wk.status).toBe(200);
      expect(wk.headers.get("content-type")).toMatch(/^application\/json/);
      expect(await wk.json()).toEqual({ origins: ["https://books.example.com"] }); // the tokenless peer isn't listed
    }, peers));

  it("adds a passkey for a peer only after a fresh password + code, and keeps those flows to that peer", () =>
    serve(async (base, store) => {
      const { user, code } = withJo(store);
      const two = "second-peer-token-for-tests";
      expect((await asPeer(base, "/api/auth/peer/passkey/register/start", { name: "jo", password: "wrong", code: code(), ip: "1.2.3.4" })).status).toBe(401);
      const start = await asPeer(base, "/api/auth/peer/passkey/register/start", { name: "jo", password: "jo password 1", code: code(), ip: "1.2.3.4" });
      expect(start.status).toBe(200);
      const { flow, options, user: who } = await start.json();
      expect(who).toEqual({ id: user.id, name: "jo", display: "Jo", admin: false });
      expect(options.rp.id).toBe("porchlight.example.com");
      expect(options.authenticatorSelection.residentKey).toBe("required");
      // another peer can't finish it, and a made-up response doesn't add anything
      expect((await asPeer(base, "/api/auth/peer/passkey/register/finish", { flow, response: { id: "x", response: {} } }, two)).status).toBe(400);
      expect((await asPeer(base, "/api/auth/peer/passkey/register/finish", { flow, response: { id: "x", response: {} } })).status).toBe(400); // spent
      expect(store.user(user.id)!.passkeys).toHaveLength(0);
      // a register flow is no sign-in challenge
      const { flow: f2 } = await (await asPeer(base, "/api/auth/peer/passkey/register/start", { name: "jo", password: "jo password 1", code: totpAt(base32(Buffer.from("01234567890123456789")), Math.floor(Date.now() / 1000 / 30) + 1), ip: "1.2.3.4" })).json();
      expect((await asPeer(base, "/api/auth/peer/passkey/finish", { flow: f2, response: { id: "nope", response: {} } })).status).toBe(400);
      expect((await asPeer(base, "/api/auth/peer/passkey/register/finish", { flow: "made-up", response: {} })).status).toBe(400);
    }, [...peers, { name: "other", origins: ["https://other.example.com"], token: "second-peer-token-for-tests" }]));

  it("has no /.well-known/webauthn without peers", () =>
    serve(async (base) => {
      expect((await fetch(`${base}/.well-known/webauthn`)).status).toBe(404);
      expect((await fetch(`${base}/.well-known/apple-app-site-association`)).status).toBe(404);
    }));

  it("lists the peers' iPhone apps in /.well-known/apple-app-site-association, without a session", () =>
    serve(async (base) => {
      const r = await fetch(`${base}/.well-known/apple-app-site-association`);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toMatch(/^application\/json/);
      expect(await r.json()).toEqual({ webcredentials: { apps: ["ABCDE12345.com.example.photos"] } }); // the tokenless peer's app isn't listed
    }, [
      { name: "photos", origins: ["https://photos.example.com"], token: "peer-token-for-tests-only", apps: ["ABCDE12345.com.example.photos"] },
      { name: "off", origins: ["https://off.example.com"], apps: ["ABCDE12345.com.example.off"] },
    ]));

  it("lets a peer with an iPhone app take passkeys from that app (origin = our rpId), and no one else", () => {
    const web = { name: "books", origins: ["https://books.example.com"], token: "t" };
    const app = { ...web, name: "photos", origins: ["https://photos.example.com"], apps: ["ABCDE12345.com.example.photos"] };
    expect(peerOrigins(web, "porchlight.example.com")).toEqual(["https://books.example.com"]);
    expect(peerOrigins(app, "porchlight.example.com")).toEqual(["https://photos.example.com", "https://porchlight.example.com"]);
    expect(peerOrigins({ ...app, apps: [] }, "porchlight.example.com")).toEqual(["https://photos.example.com"]);
    expect(appIds([web, app, app])).toEqual(["ABCDE12345.com.example.photos"]);
  });
});

/** A person with a password and code. */
const withPassword = (store: AuthStore, name = "jo") => {
  const { user } = store.addUser(name, name, false);
  const secret = base32(Buffer.from("01234567890123456789"));
  store.updateUser(user.id, (u) => {
    u.passwordHash = hashPassword("jo password 1");
    u.totpSecret = secret;
  });
  return { user, code: () => totpAt(secret, Math.floor(Date.now() / 1000 / 30)) };
};
/** `from`: the address the request claims through the trusted proxy (none = straight from the LAN). */
const login = (base: string, body: unknown, from?: string) =>
  fetch(`${base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json", ...(from ? { "x-forwarded-for": from } : {}) }, body: JSON.stringify(body) });

describe("lockout per person and address (HTTP-6)", () => {
  it("wrong tries from the internet never lock a person out on the LAN", () =>
    serve(async (base, store) => {
      const jo = withPassword(store);
      const wrong = { name: "jo", password: "guess", code: "000000" };
      const got: number[] = [];
      for (let i = 0; i < 12; i++) got.push((await login(base, wrong, "203.0.113.5")).status);
      expect(got.slice(0, 5)).toEqual([401, 401, 401, 401, 401]); // 5 free, then that address waits
      expect(got.slice(5).every((x) => x === 429)).toBe(true);
      // the same name from the house: straight in
      expect((await login(base, { name: "jo", password: "jo password 1", code: jo.code() })).status).toBe(200);
    }));

  it("many addresses together hold back the name from outside only", () =>
    serve(async (base, store) => {
      const jo = withPassword(store);
      for (let i = 0; i < 100; i++) await login(base, { name: "jo", password: "guess", code: "000000" }, `198.51.100.${i}`);
      // a new address outside: the per-name ceiling holds it, even with the right password
      expect((await login(base, { name: "jo", password: "jo password 1", code: jo.code() }, "192.0.2.7")).status).toBe(429);
      // on the LAN: in
      expect((await login(base, { name: "jo", password: "jo password 1", code: jo.code() })).status).toBe(200);
    }), 60_000); // 100 password checks (scrypt)
});

describe("Origin is ours (HTTP-3, SEC-4)", () => {
  const post = (base: string, p: string, cookie: string, origin?: string) =>
    fetch(base + p, { method: "POST", headers: { cookie, "content-type": "application/json", ...(origin ? { origin } : {}) }, body: "{}" });

  it("a page on another site can't change anything with the person's cookie", () =>
    serve(async (base, store) => {
      const { user } = store.addUser("alex", "Alex", true);
      const cookie = `porchlight_session=${store.startSession(user.id, "test")}`;
      for (const origin of ["https://pdf.example.com", "null", "https://porchlight.example.com.evil.net"]) {
        expect((await post(base, "/api/auth/logout-everywhere", cookie, origin)).status).toBe(403);
        expect((await post(base, "/api/moments/reviewed", cookie, origin)).status).toBe(403);
      }
      expect((await fetch(`${base}/api/cameras`, { headers: { cookie } })).status).toBe(200); // still signed in
      // our own pages: the public address, and the address the request went to (the LAN IP)
      expect((await post(base, "/api/auth/logout-others", cookie, "https://porchlight.example.com")).status).toBe(200);
      expect((await post(base, "/api/auth/logout-others", cookie, base)).status).toBe(200);
      // not a browser (no Origin): unchanged
      expect((await post(base, "/api/auth/logout-others", cookie)).status).toBe(200);
      // reading is never refused
      expect((await fetch(`${base}/api/cameras`, { headers: { cookie, origin: "https://pdf.example.com" } })).status).toBe(200);
    }));

  it("peers' servers may send any Origin", () =>
    serve(
      async (base, store) => {
        const jo = withPassword(store);
        const r = await fetch(`${base}/api/auth/peer/login`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer peer-token-for-tests-only", origin: "https://bookshelf.example.com" },
          body: JSON.stringify({ name: "jo", password: "jo password 1", code: jo.code(), ip: "192.0.2.1" }),
        });
        expect(r.status).toBe(200);
      },
      [{ name: "bookshelf", origins: ["https://bookshelf.example.com"], token: "peer-token-for-tests-only" }],
    ));
});

describe("live-view streams (HTTP-4, SEC-3)", () => {
  it("only stream names this install defines, admins too: never a URL", () =>
    serve(async (base, store, dir) => {
      const { user } = store.addUser("alex", "Alex", true);
      const cookie = `porchlight_session=${store.startSession(user.id, "test")}`;
      const frame = (src: string, c = cookie) => fetch(`${base}/go2rtc/api/frame.jpeg?src=${encodeURIComponent(src)}`, { headers: { cookie: c } });
      // refused before go2rtc is asked (it is unreachable here, so a forwarded request answers 502)
      for (const src of ["rtsp://192.0.2.82:554/live0", "ffmpeg:porch_cam#video=mjpeg", "http://10.0.0.46/", "no_such_stream"]) expect((await frame(src)).status).toBe(404);
      expect((await frame("porch_cam")).status).toBe(502); // a camera's stream: forwarded
      // a camera added in the app that this process isn't running yet (Settings → Cameras shows its frame)
      writeFileSync(
        path.join(dir, "cameras.json"),
        JSON.stringify({ revision: 1, edits: {}, cameras: [{ id: "garage", name: "Garage", indoor: false, main: "rtsp://192.0.2.50:554/x", sub: "rtsp://192.0.2.50:554/y", created: 1, updated: 1 }] }),
      );
      expect((await frame("garage")).status).toBe(502);
      expect((await frame("garage_sub")).status).toBe(502);
      // not for someone who isn't an admin
      const { user: sam } = store.addUser("sam", "Sam", false);
      expect((await frame("garage", `porchlight_session=${store.startSession(sam.id, "test")}`)).status).toBe(404);
    }));
});

describe("marking reviewed (HTTP-9)", () => {
  it("only moments on cameras the person sees", async () => {
    const { app, store } = setup();
    const marked: string[][] = [];
    const orig = source.markReviewed;
    source.markReviewed = async (ids) => void marked.push(ids);
    const server = await listenLocal(app);
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const { user } = store.addUser("sam", "Sam", false, ["back_yard"]);
      const cookie = `porchlight_session=${store.startSession(user.id, "test")}`;
      expect((await json(base, "/api/moments/reviewed", { ids: ["r1", "r2"] }, cookie)).status).toBe(200);
      expect((await json(base, "/api/moments/reviewed", { ids: ["r2"] }, cookie)).status).toBe(200);
      expect(marked).toEqual([["r1"]]); // r2 is the porch's
    } finally {
      source.markReviewed = orig;
      server.close();
    }
  });
});

describe("passkey flows are capped (HTTP-7)", () => {
  it("a flood of starts drops the oldest flow", () =>
    serve(async (base) => {
      const first = await (await json(base, "/api/auth/passkey/start", {})).json();
      for (let i = 0; i < 1000; i++) await json(base, "/api/auth/passkey/start", {});
      const r = await json(base, "/api/auth/passkey/finish", { flow: first.flow, response: { id: "nope", rawId: "nope", type: "public-key", response: {} } });
      expect(r.status).toBe(400); // gone ("expired"), where a kept flow would reach the key check (401)
    }));
});
