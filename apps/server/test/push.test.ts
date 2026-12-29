import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { listenLocal } from "./listen.js";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { memorySource, moment } from "./memory-source.js";
import { camera, testAuth, testConfig } from "./fixtures.js";
import { AuthStore } from "../src/auth.js";
import { checkImage, createPush, isPushService, PushStore, signImage } from "../src/push.js";
import type { NotifyPayload } from "../src/notifier.js";

const source = memorySource([moment({ id: "r2", cameraId: "front_porch", start: 200, end: 210, eventIds: ["e2", "p2"] })]);

function setup(filters?: ((userId: string, p: NotifyPayload) => boolean)[], publicUrl: string | null = "https://porchlight.example.com") {
  const dir = mkdtempSync(path.join(tmpdir(), "porchlight-push-"));
  const auth = new AuthStore(path.join(dir, "auth.json"));
  const store = new PushStore(path.join(dir, "push.json"));
  const sent: { endpoint: string; body: { title: string; url: string; image?: string } }[] = [];
  const subjects: string[] = [];
  const appBodies: Record<string, unknown>[] = [];
  const dead = new Set<string>();
  const push = createPush({
    store, auth, cameras: ["back_yard", "front_porch"], publicUrl: publicUrl ?? undefined, timeZone: "America/New_York", log: () => {}, filters,
    apns: { critical: false, send: async (_env, _token, _headers, body) => (appBodies.push(JSON.parse(body)), { status: 200 }) },
    now: () => Date.UTC(2026, 9, 16, 16) / 1000, // noon in New York
    send: async (sub, payload, opts) => {
      subjects.push(String(opts.vapidDetails?.subject));
      if (dead.has(sub.endpoint)) throw Object.assign(new Error("gone"), { statusCode: 410 });
      sent.push({ endpoint: sub.endpoint, body: JSON.parse(payload) });
      return { statusCode: 201 };
    },
  });
  const config = testConfig({
    stateDir: dir,
    auth: testAuth({ cloudflare: true }), // behind Cloudflare → its proxy, as the reference install was before its tunnel (HTTP-5 below)
    cameras: [camera("back_yard", "Back yard", { live: { tile: "a", full: "b" } }), camera("front_porch", "Front porch", { live: { tile: "c", full: "d" } })],
  });
  const { app } = createApp({ config, source, auth, push: { store, router: push.router, report: push.report } });
  return { app, auth, store, push, sent, dead, subjects, appBodies };
}

const alert = (camera: string): NotifyPayload => ({
  moment_id: "r2", camera, camera_name: camera, label: "person", status: "verified", title: "Front porch: Person", message: "A courier.", image: "", url: "https://porchlight.example.com/moments/r2",
});

async function serve(fn: (base: string, s: ReturnType<typeof setup>) => Promise<void>, filters?: Parameters<typeof setup>[0], publicUrl?: string | null) {
  const s = setup(filters, publicUrl === undefined ? "https://porchlight.example.com" : publicUrl);
  const server = await listenLocal(s.app);
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, s);
  } finally {
    server.close();
  }
}

const post = (base: string, p: string, body: unknown, cookie: string) =>
  fetch(base + p, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) });
const sub = (n: string) => ({ endpoint: `https://web.push.apple.com/${n}`, keys: { p256dh: "BPk", auth: "au" } });

describe("push store", () => {
  // CORE-8: new VAPID keys cut off every phone, so they're made only when the file is missing.
  it("makes keys only for a missing file; a damaged or unreadable one is left alone", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "porchlight-pushstore-"));
    const file = path.join(dir, "push.json");
    const made = new PushStore(file);
    expect(JSON.parse(readFileSync(file, "utf8")).vapid.publicKey).toBe(made.data.vapid.publicKey);
    expect(new PushStore(file).data.vapid.publicKey).toBe(made.data.vapid.publicKey);

    writeFileSync(file, '{"vapid": {"publicKey": "BK');
    expect(() => new PushStore(file)).toThrow(/damaged, left as it is/);
    expect(readFileSync(file, "utf8")).toBe('{"vapid": {"publicKey": "BK');
    writeFileSync(file, "{}");
    expect(() => new PushStore(file)).toThrow(/damaged/);
    expect(readFileSync(file, "utf8")).toBe("{}");

    const folder = path.join(dir, "folder.json");
    mkdirSync(folder);
    expect(() => new PushStore(folder)).toThrow(/can't read/);
  });
});

describe("push services", () => {
  it("takes subscriptions only on the browsers' push services, over https on 443 (SEC-8)", () => {
    for (const ok of [
      "https://fcm.googleapis.com/fcm/send/abc",
      "https://fcm.googleapis.com/wp/abc",
      "https://android.googleapis.com/gcm/send/abc",
      "https://updates.push.services.mozilla.com/wpush/v2/abc",
      "https://wns2-by3p.notify.windows.com/w/?token=abc",
      "https://web.push.apple.com/QabcDEF",
      "https://web.push.apple.com:443/QabcDEF",
    ]) expect(isPushService(ok), ok).toBe(true);
    for (const bad of [
      "http://fcm.googleapis.com/fcm/send/abc",
      "https://fcm.googleapis.com:8443/x",
      "https://n8n.lan.example/webhook/x",
      "https://evilpush.apple.com.example/x",
      "https://notify.windows.com.evil.example/x",
      "https://user:pw@web.push.apple.com/x",
      "https://10.0.0.41/x",
      "not a url",
    ]) expect(isPushService(bad), bad).toBe(false);
  });

  it("refuses to subscribe an address that isn't a push service", () =>
    serve(async (base, s) => {
      const alex = s.auth.addUser("alex", "Alex", true).user;
      const kc = `porchlight_session=${s.auth.startSession(alex.id, "t")}`;
      const r = await post(base, "/api/push/subscribe", { subscription: { endpoint: "https://n8n.lan.example/webhook/x", keys: { p256dh: "BPk", auth: "au" } }, device: "x" }, kc);
      expect(r.status).toBe(400);
      expect(s.store.data.subs).toEqual([]);
    }));
});

describe("web push", () => {
  it("sends each alert only to people who can see the camera and want it, and forgets dead devices", () =>
    serve(async (base, s) => {
      const alex = s.auth.addUser("alex", "Alex", true).user;
      const sam = s.auth.addUser("sam", "Sam", false, ["back_yard"]).user;
      const jo = s.auth.addUser("jo", "Jo", false).user;
      const ck = (id: string) => `porchlight_session=${s.auth.startSession(id, "t")}`;
      const [kc, mc, kac] = [ck(alex.id), ck(sam.id), ck(jo.id)];
      expect((await post(base, "/api/push/subscribe", { subscription: sub("alex-phone"), device: "iPhone" }, kc)).status).toBe(200);
      await post(base, "/api/push/subscribe", { subscription: sub("sam-phone"), device: "Android phone" }, mc);
      await post(base, "/api/push/subscribe", { subscription: sub("jo-phone"), device: "iPhone" }, kac);
      // New people start with every camera off; Alex and Sam turn theirs on, Jo only the back yard
      for (const c of [kc, mc]) await post(base, "/api/push/rules", { cameras: { back_yard: "always", front_porch: "always" } }, c);
      expect((await (await post(base, "/api/push/rules", { cameras: { back_yard: "always" } }, kac)).json()).rules.cameras).toEqual({ back_yard: "always" });
      expect((await post(base, "/api/push/rules", { cameras: { front_porch: "sometimes" } }, kac)).status).toBe(400);

      await s.push.sendAlert(alert("front_porch"));
      expect(s.sent.map((x) => x.endpoint)).toEqual(["https://web.push.apple.com/alex-phone"]); // Sam can't see it, Jo opted out
      expect(s.sent[0].body).toMatchObject({ title: "Front porch: Person", url: "https://porchlight.example.com/moments/r2" });

      s.sent.length = 0;
      await s.push.sendAlert(alert("back_yard"));
      expect(s.sent.map((x) => x.endpoint).sort()).toEqual(["https://web.push.apple.com/alex-phone", "https://web.push.apple.com/jo-phone", "https://web.push.apple.com/sam-phone"]);

      // a device that unsubscribed answers 410: dropped
      s.dead.add("https://web.push.apple.com/sam-phone");
      await s.push.sendAlert(alert("back_yard"));
      expect(s.store.data.subs.map((x) => x.device)).not.toContain("Android phone");

      // every device gone: a failure no retry can fix (the notifier doesn't retry it)
      s.dead.add("https://web.push.apple.com/alex-phone");
      const err = await s.push.sendAlert(alert("front_porch")).catch((e) => e);
      expect(err).toMatchObject({ permanent: true });
    }));

  it("asks each person's filters (batch A) before an alert, and a filter that throws lets it through", () => {
    let throws = false;
    let joId = "";
    return serve(
      async (base, s) => {
        const alex = s.auth.addUser("alex", "Alex", true).user;
        const jo = s.auth.addUser("jo", "Jo", true).user;
        joId = jo.id;
        for (const [u, n] of [[alex, "alex-phone"], [jo, "jo-phone"]] as const) {
          const c = `porchlight_session=${s.auth.startSession(u.id, "t")}`;
          await post(base, "/api/push/subscribe", { subscription: sub(n), device: "iPhone" }, c);
          await post(base, "/api/push/rules", { cameras: { front_porch: "always" } }, c);
        }
        const unusual = { ...alert("front_porch"), facts: { unusual: true } };
        await s.push.sendAlert(alert("front_porch"));
        expect(s.sent.map((x) => x.endpoint)).toEqual(["https://web.push.apple.com/alex-phone"]); // Jo wants only unusual ones
        s.sent.length = 0;
        await s.push.sendAlert(unusual);
        expect(s.sent).toHaveLength(2);
        s.sent.length = 0;
        throws = true;
        await s.push.sendAlert(alert("front_porch"));
        expect(s.sent).toHaveLength(2);
        // never on a smoke alarm
        s.sent.length = 0;
        throws = false;
        await s.push.sendUrgent({ ...alert("front_porch"), label: "smoke_alarm" });
        expect(s.sent).toHaveLength(2);
      },
      [
        (userId, p) => {
          if (throws) throw new Error("broken");
          return userId !== joId || !!p.facts?.unusual;
        },
      ],
    );
  });

  it("once, freezes the old default (no rule = always) so switching to 'no rule = off' changes nothing for existing cameras", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "porchlight-push-"));
    const auth = new AuthStore(path.join(dir, "auth.json"));
    const alex = auth.addUser("alex", "Alex", true).user;
    const sam = auth.addUser("sam", "Sam", false, ["back_yard"]).user;
    const store = new PushStore(path.join(dir, "push.json"));
    store.data.rules[alex.id] = { cameras: { back_yard: "away" }, quiet: { on: false, from: "23:00", to: "07:00" } };
    const opts = { store, auth, publicUrl: "https://porchlight.example.com", timeZone: "America/New_York", log: () => {} };
    createPush({ ...opts, cameras: ["back_yard", "front_porch"] });
    expect(store.data.rules[alex.id].cameras).toEqual({ back_yard: "away", front_porch: "always" });
    expect(store.data.rules[sam.id].cameras).toEqual({ back_yard: "always", front_porch: "always" });
    // a camera added afterwards stays off for everyone; the freeze never runs again
    createPush({ ...opts, cameras: ["back_yard", "front_porch", "garage"] });
    expect(store.data.rules[alex.id].cameras.garage).toBeUndefined();
    expect(new PushStore(path.join(dir, "push.json")).data.rulesVersion).toBe(2);
  });

  it("notification pictures need a valid, unexpired signature (no session)", () =>
    serve(async (base, s) => {
      s.auth.addUser("alex", "Alex", true);
      const sub1 = await s.push.sendAlert(alert("front_porch")).catch(() => null); // nobody subscribed: nothing sent
      expect(sub1).toBe(0);
      const exp = Math.floor(Date.now() / 1000) + 600;
      const sig = signImage(s.store.data.imageKey, "r2", exp);
      expect(checkImage(s.store.data.imageKey, "r2", exp, sig)).toBe(true);
      expect(checkImage(s.store.data.imageKey, "r1", exp, sig)).toBe(false);
      expect(checkImage(s.store.data.imageKey, "r2", exp + 7200, signImage(s.store.data.imageKey, "r2", exp + 7200))).toBe(false); // too far ahead
      const ok = await fetch(`${base}/api/push/image/r2?exp=${exp}&sig=${sig}`);
      expect(ok.status).toBe(200);
      expect(await ok.text()).toBe("jpeg-bytes");
      expect((await fetch(`${base}/api/push/image/r2?exp=${exp}&sig=${(sig[0] === "x" ? "y" : "x") + sig.slice(1)}`)).status).toBe(404);
      expect((await fetch(`${base}/api/moments/r2/snapshot.jpg`)).status).toBe(401); // the normal route still needs a session
    }));

  // PR 70 review: a person who joined a car's moment is pushed with the person's picture, not the car's
  it("a push about another track of the moment shows that track's picture, signed with it", () =>
    serve(async (base, s) => {
      const alex = s.auth.addUser("alex", "Alex", true).user;
      s.store.data.subs.push({ id: "a", userId: alex.id, endpoint: "https://web.push.apple.com/alex", keys: { p256dh: "p", auth: "a" }, device: "K", created: 0 });
      s.store.data.rules[alex.id] = { cameras: { front_porch: "always", back_yard: "always" }, quiet: { on: false, from: "23:00", to: "07:00" } };
      expect(await s.push.sendAlert({ ...alert("front_porch"), track: "p2" })).toBe(1);
      const img = new URL(s.sent[0].body.image!);
      expect(img.searchParams.get("track")).toBe("p2");
      const ok = await fetch(`${base}${img.pathname}${img.search}`);
      expect(await ok.text()).toBe("jpeg-of-p2");
      img.searchParams.set("track", "e9"); // another track under the same signature
      expect((await fetch(`${base}${img.pathname}${img.search}`)).status).toBe(404);
      img.searchParams.delete("track"); // nor the key's picture
      expect((await fetch(`${base}${img.pathname}${img.search}`)).status).toBe(404);
      const exp = Math.floor(Date.now() / 1000) + 600;
      const foreign = await fetch(`${base}/api/push/image/r2?exp=${exp}&track=x9&sig=${signImage(s.store.data.imageKey, "r2", exp, "x9")}`);
      expect(await foreign.text()).toBe("jpeg-bytes"); // a track not in the moment: its own picture
    }));

  it("alarms go to everyone who sees the camera, whatever their rules or quiet hours; own alerts follow quiet hours", () =>
    serve(async (base, s) => {
      const avery = s.auth.addUser("avery", "Avery", true).user;
      const jo = s.auth.addUser("jo", "Jo", false, ["back_yard"]).user;
      s.store.data.subs.push(
        { id: "a", userId: avery.id, endpoint: "https://web.push.apple.com/avery", keys: { p256dh: "p", auth: "a" }, device: "K", created: 0 },
        { id: "b", userId: jo.id, endpoint: "https://web.push.apple.com/jo", keys: { p256dh: "p", auth: "a" }, device: "J", created: 0 },
      );
      s.store.data.rules[avery.id] = { cameras: { front_porch: "off" }, quiet: { on: true, from: "11:00", to: "13:00" } }; // noon: quiet
      expect(await s.push.sendUrgent({ ...alert("front_porch"), label: "smoke_alarm", title: "Smoke alarm sounding" })).toBe(1);
      expect(s.sent.map((x) => [x.endpoint, (x.body as { urgent?: boolean }).urgent])).toEqual([["https://web.push.apple.com/avery", true]]);
      expect(await s.push.sendTo(avery.id, alert("front_porch"), "always")).toBe(false); // quiet hours
      s.store.data.rules[avery.id].quiet.on = false;
      expect(await s.push.sendTo(avery.id, alert("front_porch"), "always")).toBe(true); // its own rule, not the camera's "off"
      expect(await s.push.sendTo(jo.id, alert("front_porch"), "always")).toBe(false); // can't see the porch
      void base;
    }));

  it("a notice about no camera (the daily recap) goes to that one person, no picture, held in their quiet hours", () =>
    serve(async (base, s) => {
      const avery = s.auth.addUser("avery", "Avery", true).user;
      const jo = s.auth.addUser("jo", "Jo", false, ["back_yard"]).user;
      s.store.data.subs.push(
        { id: "a", userId: avery.id, endpoint: "https://web.push.apple.com/avery", keys: { p256dh: "p", auth: "a" }, device: "K", created: 0 },
        { id: "b", userId: jo.id, endpoint: "https://web.push.apple.com/jo", keys: { p256dh: "p", auth: "a" }, device: "J", created: 0 },
      );
      s.store.data.rules[jo.id] = { cameras: { back_yard: "off" }, quiet: { on: true, from: "11:00", to: "13:00" } }; // noon: quiet
      const n = { id: "recap-2026-10-16", title: "Today at home", body: "2 people", url: "https://porchlight.example.com/recap?day=2026-10-16", tag: "recap" };
      expect(await s.push.sendNotice(avery.id, n)).toEqual({ quiet: false, ok: 1, tried: 1 }); // no camera rule needed
      expect(s.sent).toEqual([{ endpoint: "https://web.push.apple.com/avery", body: { title: "Today at home", body: "2 people", url: n.url, tag: "recap" } }]);
      expect(await s.push.sendNotice(jo.id, n)).toEqual({ quiet: true });
      expect(await s.push.sendNotice("nobody", n)).toEqual({ quiet: false, ok: 0, tried: 0 });
      expect(s.sent).toHaveLength(1);
      void base;
    }));

  it("a test push goes to your own devices only", () =>
    serve(async (base, s) => {
      const alex = s.auth.addUser("alex", "Alex", true).user;
      const jo = s.auth.addUser("jo", "Jo", false).user;
      const kc = `porchlight_session=${s.auth.startSession(alex.id, "t")}`;
      const kac = `porchlight_session=${s.auth.startSession(jo.id, "t")}`;
      expect((await post(base, "/api/push/test", {}, kc)).status).toBe(400); // nothing subscribed yet
      await post(base, "/api/push/subscribe", { subscription: sub("alex-phone"), device: "iPhone" }, kc);
      await post(base, "/api/push/subscribe", { subscription: sub("jo-phone"), device: "iPhone" }, kac);
      expect(await (await post(base, "/api/push/test", {}, kc)).json()).toEqual({ sent: 1, devices: 1 });
      expect(s.sent.map((x) => x.endpoint)).toEqual(["https://web.push.apple.com/alex-phone"]);
      const st = await (await fetch(`${base}/api/push/status?endpoint=${encodeURIComponent(sub("alex-phone").endpoint)}`, { headers: { cookie: kc } })).json();
      expect(st).toMatchObject({ subscribed: true, rules: { cameras: {}, quiet: { on: false } }, presence: { linked: false, state: null } });
      expect((await fetch(`${base}/api/push/key`)).status).toBe(401);
      // a removed person's devices, rules and location go with them
      s.auth.removeUser(jo.id);
      await fetch(`${base}/api/push/status`, { headers: { cookie: kc } });
      expect(s.store.data.subs.map((x) => x.device)).toEqual(["iPhone"]);
      expect(s.store.data.subs[0].userId).toBe(alex.id);
    }));
});

describe("presence", () => {
  it("the personal link reports home/away and 'when I'm away' follows it", () =>
    serve(async (base, s) => {
      const alex = s.auth.addUser("alex", "Alex", true).user;
      const kc = `porchlight_session=${s.auth.startSession(alex.id, "t")}`;
      await post(base, "/api/push/subscribe", { subscription: sub("alex-phone"), device: "iPhone" }, kc);
      await post(base, "/api/push/rules", { cameras: { front_porch: "away" } }, kc);
      const { link } = await (await post(base, "/api/push/presence/link", {}, kc)).json();
      expect(link).toMatch(/^https:\/\/porchlight\.example\.com\/api\/presence\/[\w-]{32}$/);
      const path = new URL(link).pathname;

      // no presence yet: told
      await s.push.sendAlert(alert("front_porch"));
      expect(s.sent).toHaveLength(1);

      // An API check-in saying the opposite must never affect real alert delivery.
      const token = "f".repeat(64);
      await post(base, "/api/push/apns/register", { token, device: "Phone", env: "sandbox" }, kc);
      const phone = s.push.phone;
      phone.select({ id: phone.settings().devices[0].id, hours: 3 });
      const at = Date.UTC(2026, 9, 16, 16) / 1000;
      expect(phone.accept(alex.id, { token, state: "away", at })).toBe(200);
      // phone says home (no session needed): not told
      expect((await fetch(`${base}${path}/home`, { method: "POST" })).status).toBe(200);
      s.sent.length = 0;
      await s.push.sendAlert(alert("front_porch"));
      expect(s.sent).toHaveLength(0);
      const st = await (await fetch(`${base}/api/push/status`, { headers: { cookie: kc } })).json();
      expect(st.presence).toMatchObject({ linked: true, state: "home" });

      expect(phone.accept(alex.id, { token, state: "home", at: at + 1 })).toBe(200);
      // phone says away: told
      await fetch(`${base}${path}/away`, { method: "POST" });
      await s.push.sendAlert(alert("front_porch"));
      expect(s.sent).toHaveLength(1);

      // bad links and states are refused; a new link retires the old one
      expect((await fetch(`${base}/api/presence/nope/home`, { method: "POST" })).status).toBe(404);
      expect((await fetch(`${base}${path}/maybe`, { method: "POST" })).status).toBe(404);
      await post(base, "/api/push/presence/link", {}, kc);
      expect((await fetch(`${base}${path}/home`, { method: "POST" })).status).toBe(404);
    }));

  it("a stranger's bad links don't block the phone behind the same Cloudflare edge (HTTP-5), whatever Origin it sends", () =>
    serve(async (base, s) => {
      const alex = s.auth.addUser("alex", "Alex", true).user;
      const kc = `porchlight_session=${s.auth.startSession(alex.id, "t")}`;
      const path = new URL((await (await post(base, "/api/push/presence/link", {}, kc)).json()).link).pathname;
      // through Caddy: X-Forwarded-For is the Cloudflare edge, the client is in CF-Connecting-IP
      const via = (client: string) => ({ "x-forwarded-for": "172.64.1.1", "cf-connecting-ip": client });
      for (let i = 0; i < 25; i++) await fetch(`${base}/api/presence/junk${i}/home`, { method: "POST", headers: via("203.0.113.9") });
      expect((await fetch(`${base}/api/presence/junk/home`, { method: "POST", headers: via("203.0.113.9") })).status).toBe(429);
      // Shortcuts / MacroDroid: an Origin of their own (or none) is fine for the link
      const r = await fetch(`${base}${path}/home`, { method: "POST", headers: { ...via("198.51.100.4"), origin: "https://shortcuts.example" } });
      expect(r.status).toBe(200);
    }));
});

describe("notification devices", () => {
  it("removes one of your own devices, or all but this one, and never someone else's", () =>
    serve(async (base, s) => {
      const alex = s.auth.addUser("alex", "Alex", true).user;
      const sam = s.auth.addUser("sam", "Sam", false).user;
      const kc = `porchlight_session=${s.auth.startSession(alex.id, "t")}`;
      const mc = `porchlight_session=${s.auth.startSession(sam.id, "t")}`;
      for (const n of ["phone", "ipad", "mac"]) await post(base, "/api/push/subscribe", { subscription: sub(`alex-${n}`), device: n }, kc);
      await post(base, "/api/push/subscribe", { subscription: sub("sam-phone"), device: "phone" }, mc);
      const status = async () =>
        (await (await fetch(`${base}/api/push/status?endpoint=${encodeURIComponent(sub("alex-phone").endpoint)}`, { headers: { cookie: kc } })).json()).devices as { id: string; device: string; here: boolean }[];
      const devices = await status();
      expect(devices.map((d) => [d.device, d.here])).toEqual([["phone", true], ["ipad", false], ["mac", false]]);

      const samsId = s.store.data.subs.find((x) => x.userId === sam.id)!.id;
      expect((await post(base, `/api/push/devices/${samsId}/remove`, {}, kc)).status).toBe(404); // not Alex's
      expect((await post(base, `/api/push/devices/${devices[1].id}/remove`, {}, kc)).status).toBe(200);
      expect((await status()).map((d) => d.device)).toEqual(["phone", "mac"]);

      expect(await (await post(base, "/api/push/devices/remove-others", { keep: sub("alex-phone").endpoint }, kc)).json()).toEqual({ removed: 1 });
      expect((await status()).map((d) => d.device)).toEqual(["phone"]);
      expect(s.store.data.subs.filter((x) => x.userId === sam.id)).toHaveLength(1); // Sam's untouched
    }));
});

describe("without notify.publicUrl (a Docker install's starter, public review 3.2)", () => {
  it("alert pictures and links are relative to the address the phone subscribed on, never a placeholder", () =>
    serve(
      async (base, s) => {
        const alex = s.auth.addUser("alex", "Alex", true).user;
        const kc = `porchlight_session=${s.auth.startSession(alex.id, "t")}`;
        await post(base, "/api/push/subscribe", { subscription: sub("alex-phone"), device: "iPhone" }, kc);
        await post(base, "/api/push/rules", { cameras: { front_porch: "always" } }, kc);
        s.store.data.apps.push({ id: "a1", userId: alex.id, token: "ab".repeat(32), env: "sandbox", device: "iPhone", app: "1", created: 1 });
        await s.push.sendAlert({ ...alert("front_porch"), url: "/moments/r2" });
        expect(s.sent).toHaveLength(1);
        expect(s.sent[0].body.image).toMatch(/^\/api\/push\/image\/r2\?exp=\d+&sig=/); // sw.js resolves it on its own origin
        expect(s.sent[0].body.url).toBe("/moments/r2");
        expect(s.subjects).toEqual(["https://github.com/itskevinb/porchlight"]); // VAPID needs some contact address
        // the iPhone app's extensions fetch from outside a page: no relative links, the alert comes as text
        expect(s.appBodies).toHaveLength(1);
        expect(s.appBodies[0]).not.toHaveProperty("image");
        expect(s.appBodies[0]).not.toHaveProperty("clip");
        // the phone's home/away automation needs a whole address: the one this page is on
        const { link } = await (await fetch(`${base}/api/push/presence/link`, { method: "POST", headers: { "content-type": "application/json", cookie: kc, origin: base }, body: "{}" })).json();
        expect(link).toMatch(new RegExp(`^${base}/api/presence/[\\w-]{32}$`));
      },
      undefined,
      null,
    ));

  it("an http address (auth.publicUrl set to the LAN for invites) is never the VAPID subject: push services want https", () =>
    serve(
      async (base, s) => {
        const alex = s.auth.addUser("alex", "Alex", true).user;
        const kc = `porchlight_session=${s.auth.startSession(alex.id, "t")}`;
        await post(base, "/api/push/subscribe", { subscription: sub("alex-phone"), device: "iPhone" }, kc);
        await post(base, "/api/push/rules", { cameras: { front_porch: "always" } }, kc);
        await s.push.sendAlert(alert("front_porch"));
        expect(s.subjects).toEqual(["https://github.com/itskevinb/porchlight"]);
        expect(s.sent[0].body.image).toMatch(/^http:\/\/192\.0\.2\.10:8090\/api\/push\/image\//); // links still use it
      },
      undefined,
      "http://192.0.2.10:8090",
    ));

  it("with it set, everything stays absolute on that address", () =>
    serve(async (base, s) => {
      const alex = s.auth.addUser("alex", "Alex", true).user;
      const kc = `porchlight_session=${s.auth.startSession(alex.id, "t")}`;
      await post(base, "/api/push/subscribe", { subscription: sub("alex-phone"), device: "iPhone" }, kc);
      await post(base, "/api/push/rules", { cameras: { front_porch: "always" } }, kc);
      s.store.data.apps.push({ id: "a1", userId: alex.id, token: "ab".repeat(32), env: "sandbox", device: "iPhone", app: "1", created: 1 });
      await s.push.sendAlert(alert("front_porch"));
      expect(s.sent[0].body.image).toMatch(/^https:\/\/porchlight\.example\.com\/api\/push\/image\//);
      expect(s.subjects[0]).toBe("https://porchlight.example.com");
      expect(String(s.appBodies[0].image)).toMatch(/^https:\/\/porchlight\.example\.com\//);
    }));
});
