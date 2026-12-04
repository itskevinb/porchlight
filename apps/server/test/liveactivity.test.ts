import { mkdtempSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { withTopic, type ApnsEnv } from "../src/apns.js";
import { createApp } from "../src/app.js";
import { AuthStore } from "../src/auth.js";
import { DISMISS_AFTER_S, createLiveActivities, liveRequest, type DoorContent, type LiveState } from "../src/liveactivity.js";
import type { Moment } from "../src/moments.js";
import type { NotifyPayload } from "../src/notifier.js";
import { createPush, PushStore } from "../src/push.js";
import { camera, testAuth, testConfig } from "./fixtures.js";
import { listenLocal } from "./listen.js";
import { memorySource, moment } from "./memory-source.js";

// The "someone is at the door" Live Activity (liveactivity.ts). No test reaches Apple: the sender is a fake that
// records what would have gone and answers as told.

const DEV = "a".repeat(64); // the iPhone's APNs device token
const START = "c".repeat(160); // its push-to-start token
const ACT = "d".repeat(160); // the activity's own push token
const ORIGIN = "https://porchlight.example.com";
const content: DoorContent = { moment: "m1", what: "Person", detail: "A courier.", since: 1000, ended: false };

describe("Live Activity payloads", () => {
  it("start: liveactivity push type, the app's liveactivity topic, priority 10, attributes, an alert and a stale date", () => {
    const { headers, body } = liveRequest("start", {
      topic: "com.example.porchlight", now: 2000.6, content, attributes: { camera: "front_porch", cameraName: "Front porch" },
      alert: { title: "Front porch: Person", body: "A courier." }, staleAt: 2600,
    });
    expect(headers).toEqual({ "apns-push-type": "liveactivity", "apns-topic": "com.example.porchlight.push-type.liveactivity", "apns-priority": "10", "apns-expiration": "2300" });
    expect(JSON.parse(body)).toEqual({
      aps: {
        timestamp: 2000, event: "start", "content-state": content, "attributes-type": "DoorActivityAttributes",
        attributes: { camera: "front_porch", cameraName: "Front porch" }, alert: { title: "Front porch: Person", body: "A courier." }, "stale-date": 2600,
      },
    });
    expect(Buffer.byteLength(body)).toBeLessThan(4096); // Apple's limit for a Live Activity push
  });

  it("update: priority 5, no attributes or alert; end: priority 10 with a dismissal date", () => {
    const u = liveRequest("update", { topic: "t", now: 10, content, staleAt: 600 });
    expect(u.headers["apns-priority"]).toBe("5");
    expect(JSON.parse(u.body).aps).toEqual({ timestamp: 10, event: "update", "content-state": content, "stale-date": 600 });
    const e = liveRequest("end", { topic: "t", now: 10, content: { ...content, ended: true } });
    expect(e.headers["apns-priority"]).toBe("10");
    expect(JSON.parse(e.body).aps).toEqual({ timestamp: 10, event: "end", "content-state": { ...content, ended: true }, "dismissal-date": 10 + DISMISS_AFTER_S });
  });

  it("the sender's topic is the app's unless the push names its own (index.ts wraps the sender with it)", async () => {
    const seen: Record<string, string>[] = [];
    const send = withTopic(async (_e, _t, h) => (seen.push(h), { status: 200 }), "com.example.porchlight");
    await send("sandbox", DEV, { "apns-push-type": "alert" }, "{}");
    await send("sandbox", DEV, liveRequest("end", { topic: "com.example.porchlight", now: 1, content }).headers, "{}");
    expect(seen.map((h) => h["apns-topic"])).toEqual(["com.example.porchlight", "com.example.porchlight.push-type.liveactivity"]);
  });
});

const alert = (over: Partial<NotifyPayload> = {}): NotifyPayload => ({
  moment_id: "m1", camera: "front_porch", camera_name: "Front porch", label: "person", status: "verified", title: "Front porch: Person", message: "A courier.", image: "", url: `${ORIGIN}/moments/m1`, ...over,
});

function setup(opts: { enabled?: string[]; minutes?: number; filters?: ((userId: string, p: NotifyPayload) => boolean)[] } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "porchlight-live-"));
  const auth = new AuthStore(path.join(dir, "auth.json"));
  const store = new PushStore(path.join(dir, "push.json"));
  const apple: { env: ApnsEnv; token: string; headers: Record<string, string>; aps: Record<string, unknown> }[] = [];
  const answers = new Map<string, { status: number; reason?: string }>(); // token -> answer
  let t = Date.UTC(2026, 9, 16, 16) / 1000; // noon in New York
  const moments: Moment[] = [moment({ id: "m1", cameraId: "front_porch", start: t - 20, keyStart: t - 12, end: null })];
  const source = memorySource(moments);
  const apns = { critical: false, send: async (env: ApnsEnv, token: string, headers: Record<string, string>, body: string) => {
    apple.push({ env, token, headers, aps: JSON.parse(body).aps });
    return answers.get(token) ?? { status: 200 };
  } };
  const push = createPush({ store, auth, cameras: ["back_yard", "front_porch"], publicUrl: ORIGIN, timeZone: "America/New_York", log: () => {}, now: () => t, send: async () => ({ statusCode: 201 }), apns, filters: opts.filters });
  const config = testConfig({ stateDir: dir, auth: testAuth(), cameras: [camera("back_yard", "Back yard"), camera("front_porch", "Front porch")] });
  const live = createLiveActivities({
    store, auth, cameras: config.cameras, enabled: opts.enabled ?? ["front_porch"], minutes: opts.minutes ?? 10, topic: "com.example.porchlight",
    apns, wants: push.wantsAlert, source, now: () => t, log: () => {},
  });
  const { app } = createApp({ config, source, auth, push: { store, router: push.router, report: push.report }, setup: { "/api/push/apns/liveactivity": live.router } });
  const avery = auth.addUser("avery", "Avery", true).user;
  store.data.apps.push({ id: "dev1", userId: avery.id, token: DEV, env: "sandbox", device: "iPhone app", app: "0.1", created: 0 });
  store.data.rules[avery.id] = { cameras: { front_porch: "always", back_yard: "always" }, quiet: { on: false, from: "23:00", to: "07:00" } };
  const liveState = () => (store.data as { live?: LiveState }).live!;
  const turnOn = () => (liveState() ?? ((store.data as { live?: LiveState }).live = { start: {}, activities: [] })).start[DEV] = { userId: avery.id, token: START, at: t };
  return { app, auth, store, push, live, apple, answers, moments, avery, dir, liveState, turnOn, tick: (s: number) => (t += s), now: () => t };
}

describe("who gets a Live Activity", () => {
  it("an alert a push filter holds back for this person (family, unusual only) starts nothing either", async () => {
    const s = setup({ filters: [() => false] });
    s.turnOn();
    await s.live.onAlert(alert());
    expect(s.apple).toEqual([]);
  });

  it("nobody until the iPhone turned it on (off by default), then a start to its push-to-start token", async () => {
    const s = setup();
    await s.live.onAlert(alert());
    expect(s.apple).toEqual([]);
    s.turnOn();
    await s.live.onAlert(alert());
    expect(s.apple).toHaveLength(1);
    const a = s.apple[0];
    expect(a.token).toBe(START);
    expect(a.env).toBe("sandbox"); // the device's environment
    expect(a.headers["apns-topic"]).toBe("com.example.porchlight.push-type.liveactivity");
    expect(a.aps).toMatchObject({
      event: "start", attributes: { camera: "front_porch", cameraName: "Front porch" }, alert: { title: "Front porch: Person", body: "A courier." },
      "content-state": { moment: "m1", what: "Person", detail: "A courier.", since: s.now() - 12, ended: false }, // since the key track's first sighting
      "stale-date": Math.floor(s.now()) + 600,
    });
    expect(JSON.parse(readFileSync(path.join(s.dir, "push.json"), "utf8")).live.activities).toHaveLength(1); // kept next to the devices
    // the same moment alerting again (a retry, another track) doesn't start a second one
    await s.live.onAlert(alert());
    expect(s.apple).toHaveLength(1);
  });

  it("only the configured cameras, only alerts the person would get (camera rule, snooze, quiet hours), never smoke / CO", async () => {
    const s = setup();
    s.turnOn();
    s.moments.push(moment({ id: "b1", cameraId: "back_yard", end: null }), moment({ id: "s1", cameraId: "front_porch", objects: ["smoke_alarm"], end: null }));
    await s.live.onAlert(alert({ moment_id: "b1", camera: "back_yard" })); // not in notify.liveActivity.cameras
    await s.live.onAlert(alert({ moment_id: "s1", label: "smoke_alarm" }));
    await s.live.onAlert(alert({ moment_id: "s1", label: "person" })); // an alarm moment, whatever the label says
    s.store.data.rules[s.avery.id].cameras.front_porch = "off";
    await s.live.onAlert(alert());
    s.store.data.rules[s.avery.id].cameras.front_porch = "always";
    s.store.data.snooze[s.avery.id] = { front_porch: s.now() + 3600 };
    await s.live.onAlert(alert());
    delete s.store.data.snooze[s.avery.id];
    s.store.data.rules[s.avery.id].quiet = { on: true, from: "11:00", to: "13:00" }; // it's noon
    await s.live.onAlert(alert());
    expect(s.apple).toEqual([]);
  });

  it("not for a moment that's already over, nor a plain detection", async () => {
    const s = setup();
    s.turnOn();
    s.moments.push(moment({ id: "done", cameraId: "front_porch", end: 100 }), moment({ id: "det", cameraId: "front_porch", severity: "detection", end: null }));
    await s.live.onAlert(alert({ moment_id: "done" }));
    await s.live.onAlert(alert({ moment_id: "det" }));
    expect(s.apple).toEqual([]);
  });

  it("a phone that changed hands, or was removed, loses its start token", async () => {
    const s = setup();
    s.turnOn();
    const jo = s.auth.addUser("jo", "Jo", false).user;
    s.store.data.apps[0].userId = jo.id;
    await s.live.onAlert(alert());
    expect(s.apple).toEqual([]);
    expect(s.liveState().start).toEqual({});
  });

  it("a push-to-start token Apple refuses for good is forgotten; a passing failure isn't", async () => {
    const s = setup();
    s.turnOn();
    s.answers.set(START, { status: 429, reason: "TooManyRequests" });
    await s.live.onAlert(alert());
    expect(Object.keys(s.liveState().start)).toEqual([DEV]);
    s.answers.set(START, { status: 410, reason: "Unregistered" });
    await s.live.onAlert(alert());
    expect(s.liveState().start).toEqual({});
    expect(s.liveState().activities).toEqual([]);
  });
});

describe("updates and the end", () => {
  async function started() {
    const s = setup();
    s.turnOn();
    await s.live.onAlert(alert());
    s.liveState().activities[0].token = ACT; // the phone reported the activity's own token
    s.apple.length = 0;
    return s;
  }

  it("one re-draw update (priority 5) a few seconds in, then the end when the moment ends", async () => {
    const s = await started();
    s.tick(6);
    await s.live.tick();
    await s.live.tick();
    expect(s.apple.map((a) => [a.token, a.aps.event, a.headers["apns-priority"]])).toEqual([[ACT, "update", "5"]]);
    s.moments[0].end = s.now();
    s.tick(15);
    await s.live.tick();
    expect(s.apple[1].aps).toMatchObject({ event: "end", "content-state": { moment: "m1", ended: true }, "dismissal-date": Math.floor(s.now()) + DISMISS_AFTER_S });
    expect(s.apple[1].headers["apns-priority"]).toBe("10");
    expect(s.liveState().activities).toEqual([]);
  });

  it("ends at the timeout even if the moment runs on (someone lingering)", async () => {
    const s = await started();
    s.tick(9 * 60);
    await s.live.tick();
    expect(s.apple.filter((a) => a.aps.event === "end")).toEqual([]);
    s.tick(60);
    await s.live.tick();
    expect(s.apple.at(-1)!.aps.event).toBe("end");
    expect(s.liveState().activities).toEqual([]);
  });

  it("a moment that disappears (deleted) ends its activity; one without a token is just dropped", async () => {
    const s = setup();
    s.turnOn();
    await s.live.onAlert(alert());
    s.apple.length = 0;
    s.moments.length = 0;
    await s.live.tick();
    expect(s.apple).toEqual([]); // no activity token: nothing to send, it goes stale on its own
    expect(s.liveState().activities).toEqual([]);
  });

  it("an activity token Apple refuses for good is forgotten", async () => {
    const s = await started();
    s.answers.set(ACT, { status: 410, reason: "Unregistered" });
    s.tick(6);
    await s.live.tick();
    expect(s.liveState().activities[0].token).toBeUndefined();
    s.moments[0].end = s.now();
    await s.live.tick();
    expect(s.apple).toHaveLength(1); // the end had nowhere to go
  });

  it("a later alert for the same moment with new words updates it", async () => {
    const s = await started();
    await s.live.onAlert(alert({ message: "A courier with a box." }));
    expect(s.apple.map((a) => a.aps.event)).toEqual(["update"]);
    expect(s.apple[0].aps["content-state"]).toMatchObject({ detail: "A courier with a box.", since: s.now() - 12 });
  });
});

describe("POST /api/push/apns/liveactivity", () => {
  async function serve(fn: (base: string, s: ReturnType<typeof setup>, cookie: string) => Promise<void>) {
    const s = setup();
    const server = await listenLocal(s.app);
    try {
      await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, s, `porchlight_session=${s.auth.startSession(s.avery.id, "t")}`);
    } finally {
      server.close();
    }
  }
  const post = (base: string, body: unknown, headers: Record<string, string>) =>
    fetch(`${base}/api/push/apns/liveactivity`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, ...headers }, body: JSON.stringify(body) });

  it("needs a session, our Origin, and this person's registered iPhone", () =>
    serve(async (base, s, cookie) => {
      expect((await post(base, { apns: DEV, on: true, startToken: START }, {})).status).toBe(401);
      expect((await post(base, { apns: DEV, on: true, startToken: START }, { cookie, origin: "https://evil.example" })).status).toBe(403);
      expect((await post(base, { apns: "b".repeat(64), on: true, startToken: START }, { cookie })).status).toBe(400); // not registered
      const jo = s.auth.addUser("jo", "Jo", false).user;
      expect((await post(base, { apns: DEV, on: true, startToken: START }, { cookie: `porchlight_session=${s.auth.startSession(jo.id, "t")}` })).status).toBe(400); // Avery's phone
      expect((await post(base, { apns: DEV, on: true, startToken: "zz" }, { cookie })).status).toBe(400);
      expect((await post(base, { apns: DEV, on: true }, { cookie })).status).toBe(400); // on needs the start token
      expect(s.liveState()?.start ?? {}).toEqual({});
    }));

  it("on stores the start token, the GET says so, off forgets it", () =>
    serve(async (base, s, cookie) => {
      const off = await (await fetch(`${base}/api/push/apns/liveactivity?apns=${DEV}`, { headers: { cookie } })).json();
      expect(off).toEqual({ on: false, cameras: ["front_porch"], minutes: 10, appAlerts: true });
      const r = await post(base, { apns: DEV.toUpperCase(), on: true, startToken: START.toUpperCase() }, { cookie });
      expect(r.status).toBe(200);
      expect(s.liveState().start[DEV]).toMatchObject({ userId: s.avery.id, token: START });
      expect((await (await fetch(`${base}/api/push/apns/liveactivity?apns=${DEV}`, { headers: { cookie } })).json()).on).toBe(true);
      await post(base, { apns: DEV, on: false }, { cookie });
      expect(s.liveState().start).toEqual({});
    }));

  it("the activity's token: updates and the end go to it; dismissed = nothing more", () =>
    serve(async (base, s, cookie) => {
      await post(base, { apns: DEV, on: true, startToken: START }, { cookie });
      await s.live.onAlert(alert());
      expect((await post(base, { apns: DEV, on: true, moment: "m1", activityToken: ACT }, { cookie })).status).toBe(200);
      expect(s.liveState().activities[0].token).toBe(ACT);
      await post(base, { apns: DEV, on: false, moment: "m1" }, { cookie });
      expect(s.liveState().activities).toEqual([]);
      // one this server didn't record (a restart in between) is picked up if it's a door moment the person sees
      expect((await post(base, { apns: DEV, on: true, moment: "m1", activityToken: ACT }, { cookie })).status).toBe(200);
      expect(s.liveState().activities[0]).toMatchObject({ moment: "m1", token: ACT, attributes: { camera: "front_porch", cameraName: "Front porch" } });
      expect((await post(base, { apns: DEV, on: true, moment: "nope", activityToken: ACT }, { cookie })).status).toBe(404);
    }));

  it("is rate limited per person", () =>
    serve(async (base, _s, cookie) => {
      let last = 0;
      for (let i = 0; i < 61; i++) last = (await post(base, { apns: DEV, on: false }, { cookie })).status;
      expect(last).toBe(429);
    }));
});
