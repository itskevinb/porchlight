import { createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Http2Server } from "node:http2";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { apnsJwt, apnsRequest, createApnsSender, readApnsKey, tokenGone, type ApnsEnv, type AppNotice } from "../src/apns.js";
import { createApp } from "../src/app.js";
import { AuthStore } from "../src/auth.js";
import type { NotifyPayload } from "../src/notifier.js";
import { checkClip, checkImage, createPush, PushStore, signClip, signImage } from "../src/push.js";
import { camera, testAuth, testConfig } from "./fixtures.js";
import { listenLocal } from "./listen.js";
import { memorySource, moment } from "./memory-source.js";

// Alerts to the iPhone app (docs/ios-app.md): the APNs sender, its payloads, device registration, snooze and the
// app's own presence reports. No test reaches Apple: the sender is pointed at a local HTTP/2 server or replaced.

const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const T1 = "a".repeat(64);
const T2 = "b".repeat(64);

describe("APNs provider token", () => {
  it("is an ES256 JWT over {alg, kid}.{iss, iat} that verifies with the key's public half", () => {
    const key = readApnsKey(pem);
    const jwt = apnsJwt(key, "KEYID12345", "TEAM123456", 1_800_000_000.7);
    const [h, p, sig] = jwt.split(".");
    expect(JSON.parse(Buffer.from(h, "base64url").toString())).toEqual({ alg: "ES256", kid: "KEYID12345" });
    expect(JSON.parse(Buffer.from(p, "base64url").toString())).toEqual({ iss: "TEAM123456", iat: 1_800_000_000 });
    const ok = createVerify("SHA256").update(`${h}.${p}`).verify({ key: createPublicKey(key), dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url"));
    expect(ok).toBe(true);
    expect(Buffer.from(sig, "base64url").length).toBe(64); // raw r||s, as Apple wants (not DER)
  });

  it("refuses a key file that isn't a .p8 EC key, with a message that doesn't quote it", () => {
    expect(() => readApnsKey("not a key")).toThrow("the APNs key isn't a .p8 private key");
    const rsa = generateKeyPairSync("rsa", { modulusLength: 1024 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    expect(() => readApnsKey(rsa)).toThrow(/isn't an EC/);
  });
});

describe("APNs payloads", () => {
  const base: AppNotice = { title: "Front porch: Person", body: "A courier.", camera: "front_porch", tag: "front_porch:person", url: "https://p.example/moments/r2", admin: false };

  it("a moment: time-sensitive, picture + clip for the extensions, actions by role, grouped by camera", () => {
    const { headers, body } = apnsRequest({ ...base, moment: "r2", image: "https://i", clip: "https://c" }, 1000);
    expect(headers).toEqual({ "apns-push-type": "alert", "apns-priority": "10", "apns-expiration": "1900", "apns-collapse-id": "front_porch:person" });
    expect(JSON.parse(body)).toEqual({
      aps: { alert: { title: "Front porch: Person", body: "A courier." }, sound: "default", "interruption-level": "time-sensitive", "thread-id": "front_porch", category: "MOMENT", "relevance-score": 0.5, "mutable-content": 1 },
      camera: "front_porch", url: "https://p.example/moments/r2", moment: "r2", image: "https://i", clip: "https://c",
    });
    expect(JSON.parse(apnsRequest({ ...base, moment: "r2", admin: true }, 0).body).aps.category).toBe("MOMENT_ADMIN");
  });

  it("an aim or suggestion notice has no moment actions and no picture", () => {
    const aps = JSON.parse(apnsRequest(base, 0).body).aps;
    expect(aps.category).toBe("NOTICE");
    expect(aps["mutable-content"]).toBeUndefined();
  });

  it("smoke / CO: ALARM, critical only when the install has the entitlement", () => {
    const plain = JSON.parse(apnsRequest({ ...base, moment: "a1", urgent: true }, 0).body).aps;
    expect(plain).toMatchObject({ category: "ALARM", "interruption-level": "time-sensitive", sound: "default", "relevance-score": 1 });
    const crit = JSON.parse(apnsRequest({ ...base, moment: "a1", urgent: true, critical: true }, 0).body).aps;
    expect(crit).toMatchObject({ category: "ALARM", "interruption-level": "critical", sound: { critical: 1, name: "default", volume: 1 } });
    expect(JSON.parse(apnsRequest({ ...base, critical: true }, 0).body).aps["interruption-level"]).toBe("time-sensitive"); // never for a plain alert
  });

  it("treats 410, BadDeviceToken and Unregistered as a dead token, nothing else", () => {
    expect(tokenGone({ status: 410 })).toBe(true);
    expect(tokenGone({ status: 400, reason: "BadDeviceToken" })).toBe(true);
    expect(tokenGone({ status: 400, reason: "DeviceTokenNotForTopic" })).toBe(false); // our config is wrong, not the phone
    expect(tokenGone({ status: 429, reason: "TooManyRequests" })).toBe(false);
    expect(tokenGone({ status: 500 })).toBe(false);
  });
});

describe("APNs sender", () => {
  async function apple(answer: (path: string) => { status: number; reason?: string }) {
    const seen: { path: string; headers: Record<string, unknown>; body: string }[] = [];
    const server: Http2Server = createServer();
    server.on("stream", (stream, headers) => {
      let body = "";
      stream.setEncoding("utf8");
      stream.on("data", (c: string) => (body += c));
      stream.on("end", () => {
        const p = String(headers[":path"]);
        seen.push({ path: p, headers: { ...headers }, body });
        const a = answer(p);
        stream.respond({ ":status": a.status, "content-type": "application/json" });
        stream.end(a.reason ? JSON.stringify({ reason: a.reason }) : "");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { url, seen, close: () => new Promise<void>((r) => server.close(() => r())) };
  }

  it("posts to /3/device/<token> with a bearer token it reuses, and reads Apple's reason", async () => {
    const a = await apple((p) => (p.endsWith(T2) ? { status: 410, reason: "Unregistered" } : { status: 200 }));
    let t = 1_800_000_000;
    const send = createApnsSender({ key: readApnsKey(pem), keyId: "KEYID12345", teamId: "TEAM123456", now: () => t, hosts: { sandbox: a.url, production: a.url } });
    try {
      expect(await send("sandbox", T1, { "apns-topic": "com.example.app" }, '{"aps":{}}')).toEqual({ status: 200, reason: undefined });
      expect(await send("production", T2, {}, "{}")).toEqual({ status: 410, reason: "Unregistered" });
      expect(a.seen[0]).toMatchObject({ path: `/3/device/${T1}`, body: '{"aps":{}}', headers: { "apns-topic": "com.example.app", ":method": "POST" } });
      const auth0 = a.seen[0].headers.authorization;
      expect(auth0).toMatch(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
      expect(a.seen[1].headers.authorization).toBe(auth0); // same token within 50 minutes
      t += 51 * 60;
      await send("sandbox", T1, {}, "{}");
      expect(a.seen[2].headers.authorization).not.toBe(auth0);
      // a token that isn't hex never leaves the box
      expect(await send("sandbox", "../../x", {}, "{}")).toEqual({ status: 400, reason: "BadDeviceToken" });
      expect(a.seen).toHaveLength(3);
    } finally {
      send.close();
      await a.close();
    }
  });

  it("rejects when Apple can't be reached (the push counts as not delivered)", async () => {
    const send = createApnsSender({ key: readApnsKey(pem), keyId: "KEYID12345", teamId: "TEAM123456", hosts: { sandbox: "http://127.0.0.1:9", production: "http://127.0.0.1:9" }, timeoutMs: 2000 });
    await expect(send("sandbox", T1, {}, "{}")).rejects.toBeTruthy();
    send.close();
  });
});

// ---- the app's devices in push.ts ----

const source = memorySource([moment({ id: "r2", cameraId: "front_porch", start: 200, end: 210, eventIds: ["e2"] })]);
const alert = (cam: string, over: Partial<NotifyPayload> = {}): NotifyPayload => ({
  moment_id: "r2", camera: cam, camera_name: cam, label: "person", status: "verified", title: "Front porch: Person", message: "A courier.", image: "", url: "https://porchlight.example.com/moments/r2", ...over,
});

function setup(opts: { apns?: boolean; latest?: boolean } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "porchlight-apns-"));
  const auth = new AuthStore(path.join(dir, "auth.json"));
  const store = new PushStore(path.join(dir, "push.json"));
  const apple: { env: ApnsEnv; token: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  const answers = new Map<string, { status: number; reason?: string }>(); // `${env}:${token}` -> answer
  const web: string[] = [];
  let t = Date.UTC(2026, 9, 16, 16) / 1000; // noon in New York
  const push = createPush({
    store, auth, cameras: ["back_yard", "front_porch"], publicUrl: "https://porchlight.example.com", timeZone: "America/New_York", log: () => {},
    now: () => t,
    send: async (sub) => {
      web.push(sub.endpoint);
      return { statusCode: 201 };
    },
    apns: opts.apns === false ? undefined : {
      critical: false,
      send: async (env, token, headers, body) => {
        apple.push({ env, token, headers, body: JSON.parse(body) });
        return answers.get(`${env}:${token}`) ?? { status: 200 };
      },
    },
    latestMoment: opts.latest ? async (seen) => (seen.has("front_porch") ? { id: "r2", camera: "front_porch" } : undefined) : undefined,
  });
  const config = testConfig({
    stateDir: dir,
    auth: { ...testAuth(), apps: ["ABCDE12345.com.example.porchlight"] },
    cameras: [camera("back_yard", "Back yard", { live: { tile: "a", full: "b" } }), camera("front_porch", "Front porch", { live: { tile: "c", full: "d" } })],
  });
  const { app } = createApp({ config, source, auth, push: { store, router: push.router, report: push.report } });
  return { app, auth, store, push, apple, answers, web, dir, tick: (s: number) => (t += s) };
}

async function serve(fn: (base: string, s: ReturnType<typeof setup>) => Promise<void>, opts?: { apns?: boolean; latest?: boolean }) {
  const s = setup(opts);
  const server = await listenLocal(s.app);
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, s);
  } finally {
    server.close();
  }
}
const post = (base: string, p: string, body: unknown, cookie: string) =>
  fetch(base + p, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) });
const get = (base: string, p: string, cookie: string) => fetch(base + p, { headers: { cookie } });
const session = (s: ReturnType<typeof setup>, id: string) => `porchlight_session=${s.auth.startSession(id, "t")}`;

describe("app devices", () => {
  it("registers a token (one entry per token, moved to whoever signed in), lists it, and unregisters it", () =>
    serve(async (base, s) => {
      const avery = s.auth.addUser("avery", "Avery", true).user;
      const jo = s.auth.addUser("jo", "Jo", false).user;
      const kc = session(s, avery.id);
      const r = await post(base, "/api/push/apns/register", { token: T1.toUpperCase(), env: "sandbox", device: "iPhone app", app: "0.1" }, kc);
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ ok: true, appAlerts: true });
      await post(base, "/api/push/apns/register", { token: T1, env: "sandbox", device: "iPhone app", app: "0.2" }, kc); // again: same entry
      expect(s.store.data.apps).toHaveLength(1);
      expect(s.store.data.apps[0]).toMatchObject({ userId: avery.id, token: T1, env: "sandbox", app: "0.2" });
      expect(JSON.parse(readFileSync(path.join(s.dir, "push.json"), "utf8")).apps).toHaveLength(1); // saved

      const st = await (await get(base, `/api/push/status?apns=${T1}`, kc)).json();
      expect(st).toMatchObject({ appRegistered: true, appAlerts: true, subscribed: false, snoozes: {} });
      expect(st.devices).toEqual([{ id: s.store.data.apps[0].id, kind: "app", device: "iPhone app", created: expect.any(Number), here: true }]);

      // the phone is handed to Jo and she signs in: the token is hers now
      await post(base, "/api/push/apns/register", { token: T1, env: "sandbox", device: "iPhone app" }, session(s, jo.id));
      expect(s.store.data.apps.map((d) => d.userId)).toEqual([jo.id]);
      expect((await (await get(base, `/api/push/status?apns=${T1}`, kc)).json()).appRegistered).toBe(false);

      // Avery can't unregister Jo's device; Jo can
      await post(base, "/api/push/apns/unregister", { token: T1 }, kc);
      expect(s.store.data.apps).toHaveLength(1);
      await post(base, "/api/push/apns/unregister", { token: T1 }, session(s, jo.id));
      expect(s.store.data.apps).toEqual([]);

      for (const bad of [{ token: "zz", env: "sandbox", device: "x" }, { token: T1, env: "dev", device: "x" }, { token: T1, env: "sandbox", device: "" }]) {
        expect((await post(base, "/api/push/apns/register", bad, kc)).status).toBe(400);
      }
      expect((await post(base, "/api/push/apns/register", { token: T1, env: "sandbox", device: "x" }, "")).status).toBe(401);
    }));

  it("says when this install has no APNs key (the app shows it), while still taking the registration", () =>
    serve(async (base, s) => {
      const avery = s.auth.addUser("avery", "Avery", true).user;
      const kc = session(s, avery.id);
      expect(await (await post(base, "/api/push/apns/register", { token: T1, env: "production", device: "iPhone app" }, kc)).json()).toEqual({ ok: true, appAlerts: false });
      s.store.data.rules[avery.id] = { cameras: { front_porch: "always" }, quiet: { on: false, from: "23:00", to: "07:00" } };
      expect(await s.push.sendAlert(alert("front_porch"))).toBe(0); // nothing to send it with: not a failure
      expect(s.apple).toEqual([]);
    }, { apns: false }));

  it("sends alerts to app devices next to web push, by the same rules, with signed picture and clip links", () =>
    serve(async (base, s) => {
      const avery = s.auth.addUser("avery", "Avery", true).user;
      const sam = s.auth.addUser("sam", "Sam", false, ["back_yard"]).user;
      const jo = s.auth.addUser("jo", "Jo", false).user;
      s.store.data.subs.push({ id: "w", userId: avery.id, endpoint: "https://web.push.apple.com/avery", keys: { p256dh: "p", auth: "a" }, device: "Safari", created: 0 });
      s.store.data.apps.push(
        { id: "k", userId: avery.id, token: T1, env: "production", device: "Avery's iPhone", app: "", created: 0 },
        { id: "s", userId: sam.id, token: T2, env: "production", device: "Sam's iPhone", app: "", created: 0 },
        { id: "j", userId: jo.id, token: "c".repeat(64), env: "production", device: "Jo's iPhone", app: "", created: 0 },
      );
      const on = { cameras: { front_porch: "always" as const, back_yard: "always" as const }, quiet: { on: false, from: "23:00", to: "07:00" } };
      s.store.data.rules[avery.id] = on;
      s.store.data.rules[sam.id] = on; // can't see the porch anyway
      // Jo has every camera off

      expect(await s.push.sendAlert(alert("front_porch"))).toBe(2); // Avery's browser and Avery's phone
      expect(s.web).toEqual(["https://web.push.apple.com/avery"]);
      expect(s.apple.map((x) => x.token)).toEqual([T1]);
      const b = s.apple[0].body as { aps: { category: string }; moment: string; image: string; clip: string; url: string };
      expect(b).toMatchObject({ moment: "r2", camera: "front_porch", url: "https://porchlight.example.com/moments/r2" });
      expect(b.aps.category).toBe("MOMENT_ADMIN"); // Avery is an admin: Mark incorrect
      expect(s.apple[0].headers["apns-collapse-id"]).toBe("front_porch:person");

      // the links open without a session, each only for its own kind
      const img = new URL(b.image);
      const clip = new URL(b.clip);
      expect(img.pathname).toBe("/api/push/image/r2");
      expect(clip.pathname).toBe("/api/push/clip/r2");
      expect((await fetch(`${base}${img.pathname}${img.search}`)).status).toBe(200);
      const c = await fetch(`${base}${clip.pathname}${clip.search}`);
      expect(c.status).toBe(200);
      expect((await fetch(`${base}/api/push/clip/r2${img.search}`)).status).toBe(404); // a picture's signature doesn't open the clip
      expect((await fetch(`${base}/api/push/image/r2${clip.search}`)).status).toBe(404);
      expect((await fetch(`${base}/api/push/clip/r2`)).status).toBe(404);

      s.apple.length = 0;
      await s.push.sendAlert(alert("back_yard"));
      const sams = s.apple.find((x) => x.token === T2)!;
      expect((sams.body as { aps: { category: string } }).aps.category).toBe("MOMENT"); // not an admin: no Mark incorrect
    }));

  it("forgets a dead token, and moves a token sent to the wrong environment once it works on the other", () =>
    serve(async (_base, s) => {
      const avery = s.auth.addUser("avery", "Avery", true).user;
      s.store.data.rules[avery.id] = { cameras: { front_porch: "always" }, quiet: { on: false, from: "23:00", to: "07:00" } };
      s.store.data.apps.push(
        { id: "1", userId: avery.id, token: T1, env: "production", device: "debug build", app: "", created: 0 },
        { id: "2", userId: avery.id, token: T2, env: "production", device: "deleted app", app: "", created: 0 },
      );
      s.answers.set(`production:${T1}`, { status: 400, reason: "BadDeviceToken" }); // a sandbox token
      s.answers.set(`production:${T2}`, { status: 410, reason: "Unregistered" });
      expect(await s.push.sendAlert(alert("front_porch"))).toBe(1);
      expect(s.apple.map((x) => `${x.env}:${x.token.slice(0, 1)}`).sort()).toEqual(["production:a", "production:b", "sandbox:a"]);
      expect(s.store.data.apps.map((d) => [d.id, d.env])).toEqual([["1", "sandbox"]]);

      // every device gone: permanent, the notifier won't retry
      s.answers.set(`sandbox:${T1}`, { status: 410 });
      expect(await s.push.sendAlert(alert("front_porch")).catch((e) => e)).toMatchObject({ permanent: true });
      expect(s.store.data.apps).toEqual([]);
    }));

  it("a test from the app goes to that iPhone alone, with the newest moment's picture and clip", () =>
    serve(async (base, s) => {
      const avery = s.auth.addUser("avery", "Avery", true).user;
      const jo = s.auth.addUser("jo", "Jo", false).user;
      s.store.data.subs.push({ id: "w", userId: avery.id, endpoint: "https://web.push.apple.com/avery", keys: { p256dh: "p", auth: "a" }, device: "Safari", created: 0 });
      s.store.data.apps.push(
        { id: "k", userId: avery.id, token: T1, env: "sandbox", device: "Avery's iPhone", app: "", created: 0 },
        { id: "k2", userId: avery.id, token: "d".repeat(64), env: "sandbox", device: "Avery's iPad", app: "", created: 0 },
        { id: "j", userId: jo.id, token: T2, env: "sandbox", device: "Jo's iPhone", app: "", created: 0 },
      );
      const kc = session(s, avery.id);
      const r = await post(base, "/api/push/test", { apns: T1.toUpperCase() }, kc);
      expect(await r.json()).toEqual({ sent: 1, devices: 1 });
      expect(s.web).toEqual([]); // the browser gets nothing
      expect(s.apple.map((x) => x.token)).toEqual([T1]); // nor Avery's other device, nor Jo
      const b = s.apple[0].body as { image: string; clip: string; moment: string; url: string };
      expect(b).toMatchObject({ moment: "r2", url: "https://porchlight.example.com/moments/r2" });
      const img = new URL(b.image);
      const clip = new URL(b.clip);
      expect((await fetch(`${base}${img.pathname}${img.search}`)).status).toBe(200);
      expect((await fetch(`${base}${clip.pathname}${clip.search}`)).status).toBe(200);

      // someone else's token, or a token that isn't hex: refused, nothing sent
      s.apple.length = 0;
      expect((await post(base, "/api/push/test", { apns: T2 }, kc)).status).toBe(400);
      expect((await post(base, "/api/push/test", { apns: "not-a-token" }, kc)).status).toBe(400);
      expect(s.apple).toEqual([]);

      // without `apns`: every one of your own devices, as before
      expect(await (await post(base, "/api/push/test", {}, kc)).json()).toEqual({ sent: 3, devices: 3 });
      expect(s.apple.map((x) => x.token).sort()).toEqual([T1, "d".repeat(64)]);
    }, { latest: true }));

  it("a test with no moment to show carries no picture (no link to a moment that doesn't exist)", () =>
    serve(async (base, s) => {
      const avery = s.auth.addUser("avery", "Avery", true).user;
      s.store.data.apps.push({ id: "k", userId: avery.id, token: T1, env: "sandbox", device: "iPhone", app: "", created: 0 });
      expect(await (await post(base, "/api/push/test", { apns: T1 }, session(s, avery.id))).json()).toEqual({ sent: 1, devices: 1 });
      const b = s.apple[0].body as Record<string, unknown>;
      expect(b.image).toBeUndefined();
      expect(b.clip).toBeUndefined();
      expect(b.moment).toBeUndefined();
    }));

  it("a test to this iPhone says so when the install has no APNs key", () =>
    serve(async (base, s) => {
      const avery = s.auth.addUser("avery", "Avery", true).user;
      s.store.data.apps.push({ id: "k", userId: avery.id, token: T1, env: "sandbox", device: "iPhone", app: "", created: 0 });
      const r = await post(base, "/api/push/test", { apns: T1 }, session(s, avery.id));
      expect(r.status).toBe(400);
      expect(await r.json()).toEqual({ error: "App alerts are off on this Porchlight" });
    }, { apns: false }));

  it("aim and suggestion notices go to the app without a picture or moment actions", () =>
    serve(async (_base, s) => {
      const avery = s.auth.addUser("avery", "Avery", true).user;
      s.store.data.apps.push({ id: "1", userId: avery.id, token: T1, env: "sandbox", device: "iPhone", app: "", created: 0 });
      expect(await s.push.sendTo(avery.id, alert("front_porch", { moment_id: "aim-front_porch-1", url: "https://porchlight.example.com/settings/aim" }), "always")).toBe(true);
      const b = s.apple[0].body as Record<string, unknown> & { aps: { category: string } };
      expect(b.aps.category).toBe("NOTICE");
      expect(b.image).toBeUndefined();
      expect(b.moment).toBeUndefined();
    }));

  it("a camera health notice is a notice too, not a moment (review 2026-12: it opened a moment that doesn't exist)", () =>
    serve(async (_base, s) => {
      const avery = s.auth.addUser("avery", "Avery", true).user;
      s.store.data.apps.push({ id: "1", userId: avery.id, token: T1, env: "sandbox", device: "iPhone", app: "", created: 0 });
      expect(await s.push.sendTo(avery.id, alert("front_porch", { moment_id: "health-front_porch", url: "https://porchlight.example.com/settings/health" }), "always")).toBe(true);
      const b = s.apple[0].body as Record<string, unknown> & { aps: { category: string } };
      expect(b.aps.category).toBe("NOTICE");
      expect(b.image).toBeUndefined();
      expect(b.moment).toBeUndefined();
    }));

  it("smoke / CO reach every app device of everyone who sees the camera as ALARM", () =>
    serve(async (_base, s) => {
      const avery = s.auth.addUser("avery", "Avery", true).user;
      const sam = s.auth.addUser("sam", "Sam", false, ["back_yard"]).user;
      s.store.data.apps.push(
        { id: "1", userId: avery.id, token: T1, env: "sandbox", device: "K", app: "", created: 0 },
        { id: "2", userId: sam.id, token: T2, env: "sandbox", device: "S", app: "", created: 0 },
      );
      expect(await s.push.sendUrgent(alert("front_porch", { label: "smoke_alarm", title: "Smoke alarm sounding" }))).toBe(1);
      expect(s.apple.map((x) => x.token)).toEqual([T1]);
      expect((s.apple[0].body as { aps: { category: string } }).aps.category).toBe("ALARM");
    }));

  it("removes an app device from Settings like a browser, and keeps this phone with remove-others", () =>
    serve(async (base, s) => {
      const avery = s.auth.addUser("avery", "Avery", true).user;
      const kc = session(s, avery.id);
      s.store.data.subs.push({ id: "w", userId: avery.id, endpoint: "https://web.push.apple.com/avery", keys: { p256dh: "p", auth: "a" }, device: "Safari", created: 0 });
      s.store.data.apps.push(
        { id: "1", userId: avery.id, token: T1, env: "sandbox", device: "this phone", app: "", created: 0 },
        { id: "2", userId: avery.id, token: T2, env: "sandbox", device: "old phone", app: "", created: 0 },
      );
      expect((await post(base, "/api/push/devices/2/remove", {}, kc)).status).toBe(200);
      expect((await post(base, "/api/push/devices/2/remove", {}, kc)).status).toBe(404);
      expect(await (await post(base, "/api/push/devices/remove-others", { keep: T1.toUpperCase() }, kc)).json()).toEqual({ removed: 1 });
      expect(s.store.data.subs).toEqual([]);
      expect(s.store.data.apps.map((d) => d.id)).toEqual(["1"]);
    }));
});

describe("snooze", () => {
  it("stops one camera's alerts for one person on every channel until it runs out, never smoke / CO", () =>
    serve(async (base, s) => {
      const avery = s.auth.addUser("avery", "Avery", true).user;
      const jo = s.auth.addUser("jo", "Jo", false, ["back_yard"]).user;
      const kc = session(s, avery.id);
      s.store.data.subs.push({ id: "w", userId: avery.id, endpoint: "https://web.push.apple.com/avery", keys: { p256dh: "p", auth: "a" }, device: "Safari", created: 0 });
      s.store.data.apps.push({ id: "1", userId: avery.id, token: T1, env: "sandbox", device: "K", app: "", created: 0 });
      s.store.data.rules[avery.id] = { cameras: { front_porch: "always", back_yard: "always" }, quiet: { on: false, from: "23:00", to: "07:00" } };

      const r = await post(base, "/api/push/snooze", { camera: "front_porch", minutes: 60 }, kc);
      expect(r.status).toBe(200);
      const until = (await r.json()).snoozes.front_porch;
      expect((await (await get(base, "/api/push/status", kc)).json()).snoozes).toEqual({ front_porch: until });

      expect(await s.push.sendAlert(alert("front_porch"))).toBe(0); // nobody wants it right now
      expect(await s.push.sendTo(avery.id, alert("front_porch"), "always")).toBe(false); // his own alerts too
      expect(s.web.length + s.apple.length).toBe(0);
      expect(await s.push.sendAlert(alert("back_yard"))).toBe(2); // other cameras unaffected
      expect(await s.push.sendUrgent(alert("front_porch", { label: "smoke_alarm" }))).toBe(2); // alarms never snooze

      s.tick(61 * 60);
      s.web.length = 0;
      expect(await s.push.sendAlert(alert("front_porch"))).toBe(2);
      expect(s.store.data.snooze[avery.id]).toBeUndefined(); // expired ones are dropped

      // resume now
      await post(base, "/api/push/snooze", { camera: "back_yard", minutes: 30 }, kc);
      expect(await (await post(base, "/api/push/snooze", { camera: "back_yard", minutes: 0 }, kc)).json()).toEqual({ snoozes: {} });

      // only cameras you see, only up to a day
      const jc = session(s, jo.id);
      expect((await post(base, "/api/push/snooze", { camera: "front_porch", minutes: 60 }, jc)).status).toBe(400);
      expect((await post(base, "/api/push/snooze", { camera: "back_yard", minutes: 24 * 60 + 1 }, jc)).status).toBe(400);
      expect((await post(base, "/api/push/snooze", { camera: "nope", minutes: 5 }, kc)).status).toBe(400);
    }));
});

describe("presence from the app", () => {
  it("takes home/away with the session, says where it came from, and the Shortcuts link keeps working", () =>
    serve(async (base, s) => {
      const avery = s.auth.addUser("avery", "Avery", true).user;
      const kc = session(s, avery.id);
      const link = (await (await post(base, "/api/push/presence/link", {}, kc)).json()).link as string;
      const linkPath = new URL(link).pathname;

      // Shortcuts, exactly as the phone sends it today: POST, no body, no Origin, no session
      expect((await fetch(`${base}${linkPath}/away`, { method: "POST" })).status).toBe(200);
      expect((await (await get(base, "/api/push/status", kc)).json()).presence).toMatchObject({ linked: true, state: "away", source: "link" });

      const r = await fetch(`${base}/api/push/presence`, { method: "POST", headers: { "content-type": "application/json", cookie: kc, origin: "https://porchlight.example.com" }, body: JSON.stringify({ state: "home" }) });
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ ok: true, state: "home", at: expect.any(Number) });
      expect((await (await get(base, "/api/push/status", kc)).json()).presence).toMatchObject({ linked: true, state: "home", source: "app" });

      // the link still reports, and whichever came last wins
      s.tick(60);
      expect((await fetch(`${base}${linkPath}/away`, { method: "POST" })).status).toBe(200);
      expect(s.store.data.presence[avery.id]).toMatchObject({ state: "away", source: "link" });

      // turning the link off after the app reported keeps the app's word; a link-only state goes with the link
      await post(base, "/api/push/presence", { state: "home" }, kc);
      await post(base, "/api/push/presence/unlink", {}, kc);
      expect(s.store.data.presence[avery.id]).toEqual({ state: "home", at: expect.any(Number), source: "app" });
      expect((await fetch(`${base}${linkPath}/home`, { method: "POST" })).status).toBe(404); // the old link is dead

      expect((await post(base, "/api/push/presence", { state: "sideways" }, kc)).status).toBe(400);
      expect((await post(base, "/api/push/presence", { state: "home" }, "")).status).toBe(401);
      // a page on another site can't set it with the person's cookie (origin.ts)
      const foreign = await fetch(`${base}/api/push/presence`, { method: "POST", headers: { "content-type": "application/json", cookie: kc, origin: "https://evil.example" }, body: JSON.stringify({ state: "away" }) });
      expect(foreign.status).toBe(403);
    }));

  it("an old push.json (no apps, snooze or source) loads and reads as link-reported", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "porchlight-apns-old-"));
    const first = new PushStore(path.join(dir, "push.json"));
    const legacy = { vapid: first.data.vapid, imageKey: first.data.imageKey, subs: [], rules: {}, presence: { u1: { state: "home", at: 5, tokenHash: "h" } } };
    writeFileSync(path.join(dir, "push.json"), JSON.stringify(legacy));
    const again = new PushStore(path.join(dir, "push.json"));
    expect(again.data.apps).toEqual([]);
    expect(again.data.snooze).toEqual({});
    expect(again.data.vapid).toEqual(first.data.vapid); // never new keys
  });
});

describe("signed links", () => {
  it("clip signatures are their own: an image signature never checks as a clip and the other way round", () => {
    const key = "k".repeat(43);
    const exp = Math.floor(Date.now() / 1000) + 600;
    expect(checkClip(key, "r2", exp, signClip(key, "r2", exp))).toBe(true);
    expect(checkClip(key, "r2", exp, signImage(key, "r2", exp))).toBe(false);
    expect(checkImage(key, "r2", exp, signClip(key, "r2", exp))).toBe(false);
    expect(checkClip(key, "r2", exp + 7200, signClip(key, "r2", exp + 7200))).toBe(false); // over an hour ahead
  });
});

describe("apple-app-site-association", () => {
  it("lists this install's own iPhone app for passkeys", () =>
    serve(async (base) => {
      const r = await fetch(`${base}/.well-known/apple-app-site-association`);
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ webcredentials: { apps: ["ABCDE12345.com.example.porchlight"] } });
    }));
});
