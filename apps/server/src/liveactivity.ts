import express, { type Request } from "express";
import { z } from "zod";
import { tokenGone, type ApnsEnv, type ApnsSend } from "./apns.js";
import { camerasFor, Limiter, type Authed, type AuthStore } from "./auth.js";
import { isHeard, HEARD_LABELS, type Moment } from "./moments.js";
import type { NotifyPayload } from "./notifier.js";
import type { PushStore } from "./push.js";

// "Someone is at the door" as a Live Activity on the iPhone app (2026-11): a lock screen + Dynamic Island tile with
// the snapshot, the camera, what it is and how long ago, kept until the moment ends (they leave) or a hard timeout,
// then ended. Off unless the config names cameras (notify.liveActivity.cameras) AND a person turns it on for their
// iPhone (Settings → Notifications → "Live Activity at the door", off by default; on = the app reports its
// push-to-start token). Only for an alert that person gets anyway (push.ts wantsAlert(): their camera rules, quiet hours,
// snooze); never for smoke / CO (those stay plain urgent alerts, alarms.ts).
//
// APNs: `apns-push-type: liveactivity`, topic `<bundle id>.push-type.liveactivity`. Start goes to the phone's
// push-to-start token (iOS 17.2+); the phone then reports the new activity's own push token, which updates and the
// end go to. The picture can't ride in the payload (4 KB, and a Live Activity can't fetch): the alert's notification
// service extension, and the app when it's woken for the activity token, write it to the app group
// (snapshots/<moment>.jpg) and the activity reads it from there. One "update" a little after the start re-draws the
// activity once that file is likely there.

/** ActivityAttributes on the phone (apps/ios/Shared/DoorActivity.swift): fixed for the activity's life. */
export interface DoorAttributes {
  camera: string;
  cameraName: string;
}
/** Its ContentState. Times are unix seconds as plain numbers (ActivityKit's own Date decoding counts from 2001). */
export interface DoorContent {
  moment: string;
  what: string; // "Person", "Package", …
  detail: string; // Claude's line or the detector's, short
  since: number; // first sighting (unix s): "4 min ago" ticks on the phone
  ended: boolean;
}
export const ATTRIBUTES_TYPE = "DoorActivityAttributes";
/** An ended activity stays on the lock screen this long ("Left 1 min ago"), then iOS removes it. */
export const DISMISS_AFTER_S = 120;

export type LiveEvent = "start" | "update" | "end";

/** Headers and JSON body of one Live Activity push. */
export function liveRequest(
  event: LiveEvent,
  o: { topic: string; now: number; content: DoorContent; attributes?: DoorAttributes; alert?: { title: string; body: string }; staleAt?: number; dismissAt?: number },
): { headers: Record<string, string>; body: string } {
  const now = Math.floor(o.now);
  const aps: Record<string, unknown> = { timestamp: now, event, "content-state": o.content };
  if (event === "start") {
    aps["attributes-type"] = ATTRIBUTES_TYPE;
    aps.attributes = o.attributes;
    aps.alert = o.alert; // a start needs one; no sound: the plain alert that goes with it already made one
  }
  if (o.staleAt !== undefined) aps["stale-date"] = Math.floor(o.staleAt);
  if (event === "end") aps["dismissal-date"] = Math.floor(o.dismissAt ?? now + DISMISS_AFTER_S);
  const headers: Record<string, string> = {
    "apns-push-type": "liveactivity",
    "apns-topic": `${o.topic}.push-type.liveactivity`,
    "apns-priority": event === "update" ? "5" : "10",
    "apns-expiration": String(now + (event === "start" ? 300 : 3600)), // a start minutes late is worse than none
  };
  return { headers, body: JSON.stringify({ aps }) };
}

/** One running activity: a moment on one iPhone. */
export interface LiveRecord {
  moment: string;
  camera: string;
  device: string; // the app device's APNs token (push.json apps[].token)
  userId: string;
  token?: string; // the activity's own push token, once the phone reports it
  started: number;
  nudged?: boolean; // the re-draw update went out
  content: DoorContent;
  attributes: DoorAttributes;
}
/** Kept in push.json under `live`, next to the app devices. */
export interface LiveState {
  start: Record<string, { userId: string; token: string; at: number }>; // app device token -> its push-to-start token
  activities: LiveRecord[];
}

const NOUN: Record<string, string> = { person: "Person", car: "Car", dog: "Dog", cat: "Cat", package: "Package" };
const short = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export interface LiveOptions {
  store: PushStore;
  auth: AuthStore;
  cameras: { id: string; name: string }[];
  /** notify.liveActivity.cameras: the only cameras it runs on. */
  enabled: string[];
  minutes: number; // hard timeout from the start
  topic: string; // the app's bundle id (notify.apns.topic)
  apns?: { send: ApnsSend };
  /** push.ts: would this person be told about an alert on this camera right now (rules, quiet hours, snooze)? */
  wants: (userId: string, p: NotifyPayload) => boolean; // + the alert filters (family, unusual only), as sendAlert
  source: { get(id: string): Promise<Moment | null> };
  now?: () => number;
  log?: (msg: string) => void;
  pollSeconds?: number; // how often a running moment is checked for its end (default 15)
}

export function createLiveActivities(o: LiveOptions) {
  const now = o.now ?? (() => Date.now() / 1000);
  const log = o.log ?? ((m: string) => console.log(`[live] ${m}`));
  const enabled = new Set(o.enabled);
  const names = new Map(o.cameras.map((c) => [c.id, c.name]));
  const data = o.store.data as typeof o.store.data & { live?: LiveState };
  const state = (): LiveState => (data.live ??= { start: {}, activities: [] });
  const save = () => o.store.save();
  const deviceOf = (token: string) => o.store.data.apps.find((d) => d.token === token);

  async function send(env: ApnsEnv, token: string, r: { headers: Record<string, string>; body: string }) {
    try {
      return await o.apns!.send(env, token, r.headers, r.body);
    } catch (err) {
      log(`APNs unreachable: ${err instanceof Error ? err.message : err}`);
      return null;
    }
  }

  const staleAt = (rec: { started: number }) => rec.started + o.minutes * 60;

  /** An update or the end to one activity. A token Apple refuses for good is forgotten. */
  async function toActivity(rec: LiveRecord, event: "update" | "end"): Promise<boolean> {
    const d = deviceOf(rec.device);
    if (!rec.token || !d) return false;
    const t = now();
    const content = event === "end" ? { ...rec.content, ended: true } : rec.content;
    const r = await send(d.env, rec.token, liveRequest(event, { topic: o.topic, now: t, content, staleAt: event === "end" ? undefined : staleAt(rec), dismissAt: t + DISMISS_AFTER_S }));
    if (r && r.status !== 200) {
      log(`${rec.camera} ${rec.moment} ${event}: ${r.status} ${r.reason ?? ""}`);
      if (tokenGone(r)) rec.token = undefined;
    }
    return r?.status === 200;
  }

  async function end(rec: LiveRecord, why: string) {
    const ok = await toActivity(rec, "end");
    log(`${rec.camera} ${rec.moment}: ended (${why})${rec.token ? (ok ? "" : ", Apple didn't take it") : ", no activity token: it goes stale on its own"}`);
    state().activities = state().activities.filter((x) => x !== rec);
  }

  /**
   * After an alert went out (the notifier's channel, index.ts): start an activity on every iPhone that has it on,
   * whose person gets this alert anyway. A later alert for the same moment updates it instead. Never throws.
   */
  async function onAlert(p: NotifyPayload): Promise<void> {
    if (!o.apns || !enabled.has(p.camera) || HEARD_LABELS.has(p.label)) return;
    const s = state();
    if (!Object.keys(s.start).length) return;
    let m: Moment | null;
    try {
      m = await o.source.get(p.moment_id);
    } catch {
      return;
    }
    if (!m || m.end !== null || m.severity !== "alert" || isHeard(m)) return; // already over, or not a door moment
    const content: DoorContent = { moment: m.id, what: NOUN[p.label] ?? p.label, detail: short(p.message, 100), since: Math.floor(m.keyStart ?? m.start), ended: false };
    const attributes: DoorAttributes = { camera: p.camera, cameraName: names.get(p.camera) ?? p.camera_name };
    let changed = false;
    await Promise.all(
      Object.entries(s.start).map(async ([deviceToken, e]) => {
        const d = deviceOf(deviceToken);
        if (!d || d.userId !== e.userId || !o.auth.user(d.userId)) {
          delete s.start[deviceToken]; // the phone was removed or changed hands
          changed = true;
          return;
        }
        if (!o.wants(d.userId, p)) return;
        const had = s.activities.find((x) => x.moment === m.id && x.device === deviceToken);
        if (had) {
          if (had.content.what !== content.what || had.content.detail !== content.detail) {
            had.content = { ...content, since: had.content.since };
            await toActivity(had, "update");
            changed = true;
          }
          return;
        }
        const t = now();
        const rec: LiveRecord = { moment: m.id, camera: p.camera, device: deviceToken, userId: d.userId, started: t, content, attributes };
        const r = await send(d.env, e.token, liveRequest("start", { topic: o.topic, now: t, content, attributes, alert: { title: p.title, body: content.detail }, staleAt: staleAt(rec) }));
        if (r?.status === 200) {
          s.activities.push(rec);
          changed = true;
          log(`${p.camera} ${m.id}: started on ${d.device} (${o.auth.user(d.userId)!.name})`);
        } else if (r) {
          log(`${p.camera} ${m.id}: start on ${d.device}: ${r.status} ${r.reason ?? ""}`);
          if (tokenGone(r)) {
            delete s.start[deviceToken];
            changed = true;
          }
        }
      }),
    );
    if (changed) save();
  }

  /** Every running activity: ended once its moment has (or is gone), or at the timeout; one re-draw after the start. */
  async function tick(): Promise<void> {
    const s = data.live;
    if (!s?.activities.length) return;
    const t = now();
    const moments = new Map<string, Moment | null>();
    const before = JSON.stringify(s.activities);
    for (const rec of [...s.activities]) {
      if (!deviceOf(rec.device)) {
        s.activities = s.activities.filter((x) => x !== rec);
        continue;
      }
      if (t >= staleAt(rec)) {
        await end(rec, `${o.minutes} min timeout`);
        continue;
      }
      if (!moments.has(rec.moment)) {
        try {
          moments.set(rec.moment, await o.source.get(rec.moment));
        } catch {
          continue; // the event log can't be read right now: next tick
        }
      }
      const m = moments.get(rec.moment);
      if (!m || m.end !== null) {
        await end(rec, m ? "the moment ended" : "the moment is gone");
        continue;
      }
      if (!rec.nudged && rec.token && t - rec.started >= 5) {
        rec.nudged = true; // the snapshot is in the app group by now: draw it
        await toActivity(rec, "update");
      }
    }
    if (JSON.stringify(s.activities) !== before) save(); // push.json is written only when something changed, not every 15 s
  }

  let timer: NodeJS.Timeout | undefined;
  function start() {
    if (timer) return;
    const run = () => void tick().catch((err) => log(`check failed: ${err instanceof Error ? err.message : err}`));
    run(); // activities from before a restart: end the finished ones now
    timer = setInterval(run, (o.pollSeconds ?? 15) * 1000);
    timer.unref();
  }
  const stop = () => timer && clearInterval(timer);

  // POST /api/push/apns/liveactivity (session + Origin come from the app, app.ts): the app's tokens and on/off.
  //   {apns, on: true, startToken}            this iPhone turned it on (its push-to-start token)
  //   {apns, on: false}                        turned off: forget the start token
  //   {apns, on: true, moment, activityToken} iOS started the activity: updates and the end go to this token
  //   {apns, on: false, moment}                the person dismissed it: send it nothing more
  const r = express.Router();
  const limiter = new Limiter(60, 600);
  const Hex = z.string().regex(/^[0-9a-fA-F]{16,200}$/).transform((x) => x.toLowerCase());
  const Body = z.object({ apns: Hex, on: z.boolean(), startToken: Hex.optional(), activityToken: Hex.optional(), moment: z.string().max(200).optional() });
  const me = (req: Request) => (req as Authed).user!;
  const visible = (req: Request) => camerasFor(me(req), o.cameras.map((c) => c.id));
  const mine = (req: Request, token: string) => o.store.data.apps.find((d) => d.token === token && d.userId === me(req).id);

  r.get("/", (req, res) => {
    const token = typeof req.query.apns === "string" ? req.query.apns.toLowerCase() : "";
    const e = state().start[token];
    const seen = visible(req);
    res.json({ on: !!e && e.userId === me(req).id, cameras: o.enabled.filter((c) => seen.has(c)), minutes: o.minutes, appAlerts: !!o.apns });
  });

  r.post("/", async (req, res) => {
    const u = me(req);
    if (limiter.blocked(u.id)) return res.status(429).json({ error: "Too many changes, try again in a few minutes" });
    limiter.fail(u.id);
    const b = Body.safeParse(req.body);
    if (!b.success) return res.status(400).json({ error: "apns (this iPhone's token), on, and startToken or moment + activityToken" });
    const { apns, on, startToken, activityToken, moment } = b.data;
    if (!mine(req, apns)) return res.status(400).json({ error: "This iPhone isn't registered for alerts" });
    const s = state();
    if (!moment) {
      if (on && !startToken) return res.status(400).json({ error: "startToken required to turn it on" });
      if (on) s.start[apns] = { userId: u.id, token: startToken!, at: Math.floor(now()) };
      else delete s.start[apns];
      save();
      log(`${u.name}: ${on ? "on" : "off"} for this iPhone`);
      return res.json({ ok: true, on, cameras: o.enabled.filter((c) => visible(req).has(c)) });
    }
    let rec = s.activities.find((x) => x.moment === moment && x.device === apns);
    if (!on) {
      if (rec) s.activities = s.activities.filter((x) => x !== rec);
      save();
      return res.json({ ok: true });
    }
    if (!activityToken) return res.status(400).json({ error: "activityToken required" });
    if (!rec) {
      // a start this server didn't record (a restart in between): pick it up if it's one of this person's door moments
      const m = await o.source.get(moment).catch(() => null);
      if (!m || !visible(req).has(m.cameraId) || !enabled.has(m.cameraId)) return res.status(404).json({ error: "No such moment" });
      rec = {
        moment, camera: m.cameraId, device: apns, userId: u.id, started: Math.floor(now()),
        content: { moment, what: NOUN[m.objects[0]] ?? m.title, detail: short(m.title, 100), since: Math.floor(m.keyStart ?? m.start), ended: false },
        attributes: { camera: m.cameraId, cameraName: names.get(m.cameraId) ?? m.cameraName },
      };
      s.activities.push(rec);
    }
    rec.token = activityToken;
    save();
    res.json({ ok: true });
  });

  return { onAlert, tick, start, stop, router: r };
}
