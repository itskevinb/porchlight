import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import express, { type Request, type Response } from "express";
import * as webpush from "web-push";
import type { PushSubscription } from "web-push";
import { z } from "zod";
import { apnsRequest, sendDevice, tokenGone, type ApnsEnv, type ApnsSend, type AppNotice } from "./apns.js";
import { camerasFor, type Authed, type AuthStore } from "./auth.js";
import { phoneCheckIns, type PhoneSettings } from "./phone.js";
import { permanent, type NotifyPayload } from "./notifier.js";
import { defaultRules, inQuietHours, MODES, rulesFromList, shouldAlert, type Presence, type Rules } from "./rules.js";

// Web Push straight to the phone (2026-10-16): the home-screen app subscribes, Porchlight sends. No Home Assistant,
// no companion app. Same decision as before (notifier.ts: Claude's verdict, labels, cooldown); this is one more channel.
// Each person gets alerts only for cameras they can see, then by their own rules (rules.ts): per camera always / when
// I'm away / when nobody's home / off, and quiet hours. Home/away comes from the phone (personal link, see /presence).
// VAPID keys are made on first start and kept with the subscriptions in one 0600 file.

interface Sub {
  id: string;
  userId: string;
  endpoint: string;
  keys: { p256dh: string; auth: string };
  device: string;
  created: number;
}

/** The iPhone app on one phone (APNs). */
interface AppDevice {
  id: string;
  userId: string;
  token: string; // APNs device token, hex
  env: ApnsEnv;
  device: string;
  app: string; // the app's version, for the device list
  created: number;
}

type Reported = Partial<Presence> & { source?: "app" | "link" };

interface PushData {
  phone?: PhoneSettings;
  vapid: { publicKey: string; privateKey: string };
  imageKey: string; // signs short-lived snapshot links for notifications
  subs: Sub[];
  alerts?: Record<string, string[]>; // before rules: cameras someone wanted (migrated into `rules` on load)
  rules: Record<string, Rules>; // userId -> their alert rules
  rulesVersion?: number; // 2 = a camera with no rule is off (before: always); see freezeDefaults
  presence: Record<string, Reported & { tokenHash?: string }>; // userId -> home/away from their phone (app or link)
  apps: AppDevice[]; // the iPhone app's devices (APNs)
  snooze: Record<string, Record<string, number>>; // userId -> camera -> until (unix s): no alerts from it till then
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * The browsers' own push services, the only places a subscription may point (SEC-8): any URL would let a signed-in
 * person make this box POST to an address of their choosing, LAN-only sites included. Chrome, Edge on Android, Opera,
 * Brave and Samsung use FCM (android.googleapis.com is its old name); Firefox, Mozilla's autopush (updates.push.services.
 * mozilla.com and its staging hosts); Edge on Windows, WNS (*.notify.windows.com); Safari on iPhone and the Mac,
 * web.push.apple.com. https on the default port only.
 */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /\.notify\.windows\.com$/, /(^|\.)push\.apple\.com$/];
export function isPushService(endpoint: string): boolean {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  return u.protocol === "https:" && (u.port === "" || u.port === "443") && !u.username && !u.password && PUSH_HOSTS.some((h) => h.test(u.hostname));
}

export class PushStore {
  data: PushData;
  constructor(private file: string | null) {
    let raw: string | null = null;
    try {
      if (file) raw = readFileSync(file, "utf8");
    } catch (err) {
      // Only a missing file gets new keys. Anything else (no permission, a folder) must not be written over: every
      // phone's subscription is tied to these VAPID keys, and new ones would silently stop every push (CORE-8).
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`can't read ${file}, left as it is: ${(err as Error).message}`);
    }
    if (raw === null) {
      this.data = { vapid: webpush.generateVAPIDKeys(), imageKey: randomBytes(32).toString("base64url"), subs: [], rules: {}, presence: {}, apps: [], snooze: {} };
      this.save();
    } else {
      let data: PushData;
      try {
        data = JSON.parse(raw) as PushData;
        if (!data?.vapid?.publicKey || !data.vapid.privateKey || !data.imageKey) throw new Error("no keys in it");
      } catch (err) {
        throw new Error(`${file} is damaged, left as it is (restore it; deleting it means every phone turns notifications on again): ${(err as Error).message}`);
      }
      this.data = data;
      this.data.subs ??= [];
    }
    this.data.rules ??= {};
    this.data.presence ??= {};
    this.data.apps ??= [];
    this.data.snooze ??= {};
  }

  /** The old per-person camera lists become rules (listed = always, others off) the first time the cameras are known. */
  migrate(allCameras: string[]) {
    if (!this.data.alerts) return;
    for (const [userId, list] of Object.entries(this.data.alerts)) this.data.rules[userId] ??= rulesFromList(list, allCameras);
    delete this.data.alerts;
    this.save();
  }
  /**
   * Since 2026-10-17 a camera without a rule is off (cameras added later don't start pushing to everyone). Once, write
   * what everyone got until then (no rule = always) into their rules, so nothing changes for existing cameras.
   */
  freezeDefaults(userIds: string[], allCameras: string[]) {
    if ((this.data.rulesVersion ?? 1) >= 2) return;
    for (const id of userIds) {
      const r = (this.data.rules[id] ??= defaultRules());
      for (const c of allCameras) r.cameras[c] ??= "always";
    }
    this.data.rulesVersion = 2;
    this.save();
  }
  save() {
    const phone = this.data.phone;
    if (phone?.id && !this.data.apps.some(d => d.id === phone.id)) {
      this.data.phone = { id: null, hours: phone.hours, since: 0, nudged: phone.nudged };
    }
    if (!this.file) return;
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.data, null, 1), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }
}

/**
 * A link to a moment's snapshot that works without a session for an hour (the OS fetches notification images). With
 * `track`, that track's picture instead of the key's (a person who joined a car's moment), signed with it.
 */
export function signImage(key: string, momentId: string, exp: number, track?: string): string {
  return createHmac("sha256", key).update(`${momentId}${track ? `/${track}` : ""}.${exp}`).digest("base64url").slice(0, 32);
}
export function checkImage(key: string, momentId: string, exp: number, sig: string, now = Date.now() / 1000, track?: string): boolean {
  return checkSig(signImage(key, momentId, exp, track), exp, sig, now);
}
/** The same for a moment's clip (the app's notification plays it), signed apart so a picture link can't open a clip. */
export function signClip(key: string, momentId: string, exp: number): string {
  return createHmac("sha256", key).update(`clip.${momentId}.${exp}`).digest("base64url").slice(0, 32);
}
export function checkClip(key: string, momentId: string, exp: number, sig: string, now = Date.now() / 1000): boolean {
  return checkSig(signClip(key, momentId, exp), exp, sig, now);
}
function checkSig(expected: string, exp: number, sig: string, now: number): boolean {
  if (!(exp > now) || exp - now > 3600) return false;
  const want = Buffer.from(expected);
  const got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got);
}

export type SendFn = (sub: PushSubscription, payload: string, opts: webpush.RequestOptions) => Promise<{ statusCode: number }>;

export interface PushOptions {
  phoneEnabled?: boolean;
  store: PushStore;
  auth: AuthStore;
  cameras: string[];
  publicUrl?: string; // VAPID subject and image links; absent = links relative to the page's own address
  timeZone: string; // the house's, for quiet hours
  now?: () => number;
  send?: SendFn; // tests
  log?: (msg: string) => void;
  /** APNs for the iPhone app; absent = app devices register but get nothing (no key on this install). */
  apns?: { send: ApnsSend; critical: boolean };
  /** The newest moment on these cameras: a test push shows its picture and clip, as a real alert would. */
  latestMoment?: (cameras: Set<string>) => Promise<{ id: string; camera: string } | undefined>;
  /**
   * Per-person choices on the notifier's alerts (batch A: "only unusual", "not for family"): false = not this person.
   * Never applied to smoke / CO alarms (sendUrgent) or a person's own alerts (sendTo). A filter that throws lets it through.
   */
  filters?: ((userId: string, p: NotifyPayload) => boolean)[];
}

const SNOOZE_MAX_MIN = 24 * 60;
export const VAPID_FALLBACK_SUBJECT = "https://github.com/itskevinb/porchlight";

export function createPush(o: PushOptions) {
  const log = o.log ?? ((m: string) => console.log(`[push] ${m}`));
  // The VAPID subject is a contact for the push services and must be https: or mailto:. Without an https address of our
  // own (none, or auth.publicUrl set to a plain-http LAN address for invites), the project's page.
  const vapidDetails = { subject: o.publicUrl?.startsWith("https://") ? o.publicUrl : VAPID_FALLBACK_SUBJECT, publicKey: o.store.data.vapid.publicKey, privateKey: o.store.data.vapid.privateKey };
  const send: SendFn = o.send ?? ((sub, payload, opts) => webpush.sendNotification(sub, payload, opts));
  // "" = relative links: the service worker opens them (and shows the picture) on the address it was installed from.
  const base = (o.publicUrl ?? "").replace(/\/$/, "");

  o.store.migrate(o.cameras);
  o.store.freezeDefaults(o.auth.users().map((u) => u.id), o.cameras);

  /** Forget the rules, location and devices of people who were removed. */
  function prune() {
    const ids = new Set(o.auth.users().map((u) => u.id));
    const d = o.store.data;
    const before = d.subs.length + d.apps.length + Object.keys(d.rules).length + Object.keys(d.presence).length + Object.keys(d.snooze).length;
    d.subs = d.subs.filter((x) => ids.has(x.userId));
    d.apps = d.apps.filter((x) => ids.has(x.userId));
    for (const k of Object.keys(d.snooze)) if (!ids.has(k)) delete d.snooze[k];
    for (const k of Object.keys(d.rules)) if (!ids.has(k)) delete d.rules[k];
    for (const k of Object.keys(d.presence)) if (!ids.has(k)) delete d.presence[k];
    if (d.subs.length + d.apps.length + Object.keys(d.rules).length + Object.keys(d.presence).length + Object.keys(d.snooze).length !== before) o.store.save();
  }
  prune();
  const now = o.now ?? (() => Date.now() / 1000);
  const rulesOf = (userId: string): Rules => o.store.data.rules[userId] ?? defaultRules();
  const presenceOf = (userId: string): Presence | undefined => {
    const p = o.store.data.presence[userId];
    return p?.state ? { state: p.state, at: p.at ?? 0 } : undefined;
  };

  /** Snoozed cameras of this person that are still snoozed (expired ones are dropped). */
  function snoozesOf(userId: string): Record<string, number> {
    const all = o.store.data.snooze[userId];
    if (!all) return {};
    const t = now();
    const live = Object.fromEntries(Object.entries(all).filter(([, until]) => until > t));
    if (Object.keys(live).length !== Object.keys(all).length) {
      if (Object.keys(live).length) o.store.data.snooze[userId] = live;
      else delete o.store.data.snooze[userId];
      o.store.save();
    }
    return live;
  }
  const snoozed = (userId: string, camera: string) => camera in snoozesOf(userId);

  /** Would this person be told about an alert on `camera` right now? */
  function wants(userId: string, camera: string): boolean {
    if (!camerasFor(o.auth.user(userId), o.cameras).has(camera)) return false;
    if (snoozed(userId, camera)) return false;
    const everyone = o.auth.users().map((u) => presenceOf(u.id));
    return shouldAlert({ rules: rulesOf(userId), camera, me: presenceOf(userId), everyone, t: now(), timeZone: o.timeZone });
  }

  /** What one push says, for every channel. */
  interface Message {
    title: string;
    body: string;
    url: string;
    tag: string;
    camera: string;
    momentId: string;
    /** Its picture is this track's, not the moment key's (NotifyPayload.track). */
    track?: string;
    urgent?: boolean;
  }
  // Aim, ignore-suggestion, daily recap and picture-less test notices carry a made-up id (aim-…, suggest-…, recap-…, test-…): no picture, no moment actions.
  const isMoment = (id: string) => !/^(aim|suggest|test|recap|health)-/.test(id);
  const signed = (m: Message) => {
    if (!isMoment(m.momentId)) return {};
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const id = encodeURIComponent(m.momentId);
    const track = m.track ? `&track=${encodeURIComponent(m.track)}` : "";
    return {
      image: `${base}/api/push/image/${id}?exp=${exp}${track}&sig=${signImage(o.store.data.imageKey, m.momentId, exp, m.track)}`,
      clip: `${base}/api/push/clip/${id}?exp=${exp}&sig=${signClip(o.store.data.imageKey, m.momentId, exp)}`,
    };
  };

  async function deliverWeb(subs: Sub[], m: Message): Promise<number> {
    if (!subs.length) return 0;
    const body = m.urgent
      ? { title: m.title, body: m.body, url: m.url, tag: m.tag, urgent: true }
      : { title: m.title, body: m.body, url: m.url, tag: m.tag, ...(isMoment(m.momentId) ? { image: signed(m).image } : {}) };
    let ok = 0;
    const gone: string[] = [];
    await Promise.all(
      subs.map(async (s) => {
        try {
          await send({ endpoint: s.endpoint, keys: s.keys }, JSON.stringify(body), { vapidDetails, TTL: 900, urgency: "high", timeout: 10_000 });
          ok++;
        } catch (err) {
          const code = (err as { statusCode?: number }).statusCode;
          if (code === 404 || code === 410) gone.push(s.id); // unsubscribed or expired: forget the device
          log(`${s.device}: ${code ?? ""} ${err instanceof Error ? err.message : err}`);
        }
      }),
    );
    if (gone.length) {
      o.store.data.subs = o.store.data.subs.filter((s) => !gone.includes(s.id));
      o.store.save();
    }
    return ok;
  }

  async function deliverApps(devices: AppDevice[], m: Message): Promise<number> {
    const apns = o.apns;
    if (!apns || !devices.length) return 0;
    // The app's extensions fetch these from outside any page, so a relative link (no publicUrl) is left out: text only.
    const links = m.urgent || !base ? {} : signed(m);
    let ok = 0;
    let changed = false;
    await Promise.all(
      devices.map(async (d) => {
        const notice: AppNotice = {
          title: m.title, body: m.body, camera: m.camera, tag: m.tag, url: m.url, ...links,
          moment: isMoment(m.momentId) ? m.momentId : undefined,
          admin: !!o.auth.user(d.userId)?.admin, urgent: m.urgent, critical: apns.critical,
        };
        const { headers, body } = apnsRequest(notice, now());
        try {
          const env = d.env;
          const r = await sendDevice(apns.send, d, headers, body);
          if (env !== d.env) changed = true;
          if (r.status === 200) ok++;
          else {
            log(`${d.device} (app): ${r.status} ${r.reason ?? ""}`);
            if (tokenGone(r)) {
              o.store.data.apps = o.store.data.apps.filter((x) => x.id !== d.id || x.token !== d.token);
              changed = true;
            }
          }
        } catch (err) {
          log(`${d.device} (app): ${err instanceof Error ? err.message : err}`);
        }
      }),
    );
    if (changed) o.store.save();
    return ok;
  }

  /** Every web and app device of the people `who` picks. Resolves to the devices reached and how many were tried. */
  async function deliver(who: (userId: string) => boolean, m: Message): Promise<{ ok: number; tried: number; subs: Sub[]; apps: AppDevice[] }> {
    const subs = o.store.data.subs.filter((s) => o.auth.user(s.userId) && who(s.userId));
    const apps = o.apns ? o.store.data.apps.filter((d) => o.auth.user(d.userId) && who(d.userId)) : [];
    const [web, app] = await Promise.all([deliverWeb(subs, m), deliverApps(apps, m)]);
    return { ok: web + app, tried: subs.length + apps.length, subs, apps };
  }
  const stillThere = (r: { subs: Sub[]; apps: AppDevice[] }) => r.subs.some((s) => o.store.data.subs.includes(s)) || r.apps.some((d) => o.store.data.apps.includes(d));
  const message = (p: NotifyPayload, urgent?: boolean): Message => ({
    title: p.title, body: p.message, url: p.url, tag: `${p.camera}:${p.label}`, camera: p.camera, momentId: p.moment_id, urgent,
    ...(p.track ? { track: p.track } : {}),
  });

  /**
   * The notifier's channel: everyone with notifications on (web or app) who sees this camera and wants its alerts.
   * Resolves to the devices reached (0 = nobody wants this one right now). Throws if none of them got it; permanently
   * (no retry) when every one of them has unsubscribed.
   */
  const passes = (userId: string, p: NotifyPayload) =>
    (o.filters ?? []).every((f) => {
      try {
        return f(userId, p);
      } catch (err) {
        log(`${p.camera} ${p.moment_id}: a filter failed, sending: ${err instanceof Error ? err.message : err}`);
        return true;
      }
    });

  async function sendAlert(p: NotifyPayload): Promise<number> {
    const r = await deliver((id) => wants(id, p.camera) && passes(id, p), message(p));
    if (!r.tried) return 0;
    log(`${p.camera} ${p.moment_id}: "${p.title}" to ${r.ok}/${r.tried} devices`);
    if (!r.ok && !stillThere(r)) throw permanent("every device has unsubscribed");
    if (!r.ok) throw new Error("no device took the push");
    return r.ok;
  }

  /**
   * One person's own alert (watches.ts, "alerts described in words"; aim.ts): to their devices if they can see the
   * camera, it isn't snoozed, and their quiet hours and the alert's `when` (always / when I'm away / when nobody's
   * home) allow it. Their per-camera rules don't apply: the alert is its own rule. Resolves false when nothing was sent.
   */
  async function sendTo(userId: string, p: NotifyPayload, when: Exclude<Rules["cameras"][string], "off">): Promise<boolean> {
    const u = o.auth.user(userId);
    if (!u || !camerasFor(u, o.cameras).has(p.camera) || snoozed(userId, p.camera)) return false;
    const everyone = o.auth.users().map((x) => presenceOf(x.id));
    const rules: Rules = { cameras: { [p.camera]: when }, quiet: rulesOf(userId).quiet };
    if (!shouldAlert({ rules, camera: p.camera, me: presenceOf(userId), everyone, t: now(), timeZone: o.timeZone })) return false;
    const r = await deliver((id) => id === userId, message(p));
    if (!r.tried) return false;
    log(`${p.camera} ${p.moment_id}: "${p.title}" to ${u.name}: ${r.ok}/${r.tried} devices`);
    return r.ok > 0;
  }

  /**
   * One person's notice that is about no camera (recap.ts, the evening recap): to that person's devices unless their
   * quiet hours are on now. No camera rules, snoozes or filters (none is about a camera); no picture.
   */
  async function sendNotice(userId: string, n: { id: string; title: string; body: string; url: string; tag: string }): Promise<{ quiet: true } | { quiet: false; ok: number; tried: number }> {
    const u = o.auth.user(userId);
    if (!u) return { quiet: false, ok: 0, tried: 0 };
    if (inQuietHours(rulesOf(userId).quiet, now(), o.timeZone)) return { quiet: true };
    const r = await deliver((id) => id === userId, { title: n.title, body: n.body, url: n.url, tag: n.tag, camera: "", momentId: n.id });
    if (r.tried) log(`${n.id}: "${n.title}" to ${u.name}: ${r.ok}/${r.tried} devices`);
    return { quiet: false, ok: r.ok, tried: r.tried };
  }

  /**
   * A smoke or CO alarm (alarms.ts): to every device of everyone who can see the camera, whatever their camera rules,
   * snoozes, quiet hours or home/away say. The notification stays on screen until it's dismissed (web), and is
   * critical on the app when the install has Apple's entitlement (notify.apns.critical). Throws if no device took it.
   */
  async function sendUrgent(p: NotifyPayload): Promise<number> {
    const r = await deliver((id) => camerasFor(o.auth.user(id), o.cameras).has(p.camera), message(p, true));
    if (!r.tried) throw new Error("nobody who sees this camera has notifications on");
    log(`${p.camera} ${p.moment_id}: URGENT "${p.title}" to ${r.ok}/${r.tried} devices`);
    if (!r.ok) throw new Error("no device took the push");
    return r.ok;
  }

  const phone = phoneCheckIns(o, now, log);
  const r = express.Router();
  const me = (req: Request) => (req as Authed).user!;

  if (o.phoneEnabled) {
    r.post("/check-in/selected", (req, res) => {
      const selected = phone.matches(me(req).id, req.body);
      res.set("cache-control", "no-store").json({ selected, serverTime: selected ? now() : undefined });
    });
    r.post("/check-in", (req, res) => {
      const status = phone.accept(me(req).id, req.body);
      res.status(status).json({ ok: status === 200 });
    });
  }

  r.get("/key", (_req, res) => res.json({ publicKey: o.store.data.vapid.publicKey }));

  r.get("/status", (req, res) => {
    prune();
    const u = me(req);
    const endpoint = typeof req.query.endpoint === "string" ? req.query.endpoint : "";
    const apnsToken = typeof req.query.apns === "string" ? req.query.apns.toLowerCase() : "";
    const pres = o.store.data.presence[u.id];
    const others = o.auth.users().filter((x) => x.id !== u.id).map((x) => presenceOf(x.id));
    res.json({
      subscribed: o.store.data.subs.some((s) => s.userId === u.id && s.endpoint === endpoint),
      appRegistered: !!apnsToken && o.store.data.apps.some((d) => d.userId === u.id && d.token === apnsToken),
      appAlerts: !!o.apns, // false: this install has no APNs key, the app gets nothing
      devices: [
        ...o.store.data.subs.filter((s) => s.userId === u.id).map((s) => ({ id: s.id, kind: "web", device: s.device, created: s.created, here: !!endpoint && s.endpoint === endpoint })),
        ...o.store.data.apps.filter((d) => d.userId === u.id).map((d) => ({ id: d.id, kind: "app", device: d.device, created: d.created, here: !!apnsToken && d.token === apnsToken })),
      ],
      rules: rulesOf(u.id),
      snoozes: snoozesOf(u.id), // camera -> until
      presence: { linked: !!pres?.tokenHash, state: pres?.state ?? null, at: pres?.at ?? null, source: pres?.state ? (pres.source ?? "link") : null },
      othersReporting: others.filter(Boolean).length, // people whose phones report home/away
      othersHome: others.filter((x) => x?.state === "home").length,
    });
  });

  const Subscription = z.object({ endpoint: z.string().max(1000).refine(isPushService), keys: z.object({ p256dh: z.string().max(200), auth: z.string().max(100) }) });

  r.post("/subscribe", (req, res) => {
    const body = z.object({ subscription: Subscription, device: z.string().max(60) }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "subscription required" });
    const u = me(req);
    const { endpoint, keys } = body.data.subscription;
    o.store.data.subs = o.store.data.subs.filter((s) => s.endpoint !== endpoint); // one entry per device
    o.store.data.subs.push({ id: randomUUID(), userId: u.id, endpoint, keys, device: body.data.device, created: Math.floor(Date.now() / 1000) });
    o.store.save();
    res.json({ ok: true });
  });

  r.post("/unsubscribe", (req, res) => {
    const body = z.object({ endpoint: z.string().max(1000) }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "endpoint required" });
    const u = me(req);
    o.store.data.subs = o.store.data.subs.filter((s) => !(s.userId === u.id && s.endpoint === body.data.endpoint));
    o.store.save();
    res.json({ ok: true });
  });

  // The iPhone app: its APNs token, one entry per token (a phone that changes hands moves to whoever signed in).
  const Token = z.string().regex(/^[0-9a-fA-F]{16,200}$/).transform((t) => t.toLowerCase());
  r.post("/apns/register", (req, res) => {
    const body = z
      .object({ token: Token, previous: Token.optional(), env: z.enum(["sandbox", "production"]), device: z.string().trim().min(1).max(60), app: z.string().max(30).default("") })
      .safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "token (hex), env (sandbox|production) and device required" });
    const u = me(req);
    const { token, env, device, app } = body.data;
    const prior = o.store.data.apps.find(d => d.token === body.data.previous);
    const previous = prior?.userId === u.id ? prior : undefined;
    // A transfer with the old credential can retire a selection, never inherit it across accounts.
    if (prior && !previous && prior.id === o.store.data.phone?.id) phone.select({ id: null, hours: o.store.data.phone.hours });
    const existing = o.store.data.apps.find(d => d.token === token);
    // Never carry a selection to a token already owned by another registration.
    const had = existing ?? previous;
    if (previous && previous !== existing) o.store.data.apps = o.store.data.apps.filter(d => d !== previous);
    o.store.data.apps = o.store.data.apps.filter((d) => d.token !== token);
    o.store.data.apps.push({ id: had?.userId === u.id ? had.id : randomUUID(), userId: u.id, token, env, device, app, created: had?.userId === u.id ? had.created : Math.floor(Date.now() / 1000) });
    o.store.save();
    res.json({ ok: true, appAlerts: !!o.apns });
  });

  r.post("/apns/unregister", (req, res) => {
    const body = z.object({ token: Token }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "token required" });
    const u = me(req);
    o.store.data.apps = o.store.data.apps.filter((d) => !(d.userId === u.id && d.token === body.data.token));
    o.store.save();
    res.json({ ok: true });
  });

  // Snooze one camera's alerts for this person (the app's "Snooze 1 hour" button; minutes 0 = resume now). Their web
  // pushes and app alerts both stop; smoke / CO alarms never do.
  r.post("/snooze", (req, res) => {
    const body = z.object({ camera: z.string().max(64), minutes: z.number().int().min(0).max(SNOOZE_MAX_MIN) }).safeParse(req.body);
    const u = me(req);
    if (!body.success || !camerasFor(u, o.cameras).has(body.data.camera)) return res.status(400).json({ error: `camera (one you see) and minutes (0-${SNOOZE_MAX_MIN})` });
    const mine = { ...snoozesOf(u.id) };
    if (body.data.minutes) mine[body.data.camera] = Math.floor(now()) + body.data.minutes * 60;
    else delete mine[body.data.camera];
    if (Object.keys(mine).length) o.store.data.snooze[u.id] = mine;
    else delete o.store.data.snooze[u.id];
    o.store.save();
    log(`snooze: ${u.name} ${body.data.camera} ${body.data.minutes ? `${body.data.minutes} min` : "off"}`);
    res.json({ snoozes: mine });
  });

  // Settings → Notifications: stop alerts to one of your devices (web or app), or to all but this one (`keep` = this
  // device's endpoint or APNs token, or none). A device that was removed can turn alerts back on from its own Settings.
  r.post("/devices/:id/remove", (req, res) => {
    const u = me(req);
    const before = o.store.data.subs.length + o.store.data.apps.length;
    o.store.data.subs = o.store.data.subs.filter((s) => !(s.userId === u.id && s.id === req.params.id));
    o.store.data.apps = o.store.data.apps.filter((d) => !(d.userId === u.id && d.id === req.params.id));
    if (o.store.data.subs.length + o.store.data.apps.length === before) return res.status(404).json({ error: "Already off" });
    o.store.save();
    res.json({ ok: true });
  });

  r.post("/devices/remove-others", (req, res) => {
    const body = z.object({ keep: z.string().max(1000).default("") }).safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "bad request" });
    const u = me(req);
    const keep = body.data.keep;
    const before = o.store.data.subs.length + o.store.data.apps.length;
    o.store.data.subs = o.store.data.subs.filter((s) => s.userId !== u.id || (!!keep && s.endpoint === keep));
    o.store.data.apps = o.store.data.apps.filter((d) => d.userId !== u.id || (!!keep && d.token === keep.toLowerCase()));
    o.store.save();
    res.json({ removed: before - o.store.data.subs.length - o.store.data.apps.length });
  });

  const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
  r.post("/rules", (req, res) => {
    const body = z
      .object({
        cameras: z.record(z.string(), z.enum(MODES as [string, ...string[]])).optional(),
        quiet: z.object({ on: z.boolean(), from: HHMM, to: HHMM }).optional(),
      })
      .safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "cameras: {id: always|away|nobody|off}, quiet: {on, from, to}" });
    const u = me(req);
    const cur = rulesOf(u.id);
    const cams = Object.fromEntries(Object.entries(body.data.cameras ?? {}).filter(([c]) => o.cameras.includes(c))) as Rules["cameras"];
    const next: Rules = { cameras: { ...cur.cameras, ...cams }, quiet: body.data.quiet ?? cur.quiet };
    o.store.data.rules[u.id] = next;
    o.store.save();
    res.json({ rules: next });
  });

  // Your personal location link: the phone's own automation calls <link>/home and <link>/away. Only the hash is kept;
  // a new link replaces the old one.
  r.post("/presence/link", (req, res) => {
    const u = me(req);
    const t = randomBytes(24).toString("base64url");
    o.store.data.presence[u.id] = { ...o.store.data.presence[u.id], tokenHash: sha256(t) }; // state comes with the first report
    o.store.save();
    // The phone's automation needs a whole address: without publicUrl, the one this page was opened on.
    res.json({ link: `${base || String(req.headers.origin ?? `${req.protocol}://${req.headers.host}`)}/api/presence/${t}` });
  });

  // Turning the link off forgets what it reported; what the app reports (signed in, below) stays.
  r.post("/presence/unlink", (req, res) => {
    const u = me(req);
    const p = o.store.data.presence[u.id];
    if (p?.source === "app" && p.state) o.store.data.presence[u.id] = { state: p.state, at: p.at, source: "app" };
    else delete o.store.data.presence[u.id];
    o.store.save();
    res.json({ ok: true });
  });

  // The iPhone app's geofence (docs/ios-app.md): home/away with the person's session instead of a link. The link, if
  // any, keeps working; whichever reports last wins.
  r.post("/presence", (req, res) => {
    const body = z.object({ state: z.enum(["home", "away"]) }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "state: home or away" });
    const u = me(req);
    const at = reportAs(u.id, body.data.state, "app");
    res.json({ ok: true, state: body.data.state, at });
  });

  // A test to this person's own devices only; with `apns` (the app's own token) to that iPhone alone. It carries the
  // newest moment the person can see, so the picture and clip load as on a real alert.
  r.post("/test", async (req, res) => {
    const u = me(req);
    const body = z.object({ apns: Token.optional() }).safeParse(req.body ?? {});
    if (!body.success) return res.status(400).json({ error: "apns: the app's push token" });
    const token = body.data.apns?.toLowerCase();
    const device = token ? o.store.data.apps.find((d) => d.userId === u.id && d.token === token) : undefined;
    if (token && !device) return res.status(400).json({ error: "This iPhone isn't registered for alerts" });
    if (device && !o.apns) return res.status(400).json({ error: "App alerts are off on this Porchlight" });
    let latest: { id: string; camera: string } | undefined;
    try {
      latest = await o.latestMoment?.(camerasFor(u, o.cameras));
    } catch {
      latest = undefined; // a test without a picture still tests the channel
    }
    const m: Message = {
      title: "Porchlight", body: latest ? "Notifications work on this device. The picture is the last moment." : "Notifications work on this device.",
      url: latest ? `${base}/moments/${encodeURIComponent(latest.id)}` : `${base}/`, tag: "test", camera: latest?.camera ?? "", momentId: latest?.id ?? "test-push",
    };
    const r = device ? { ok: await deliverApps([device], m), tried: 1 } : await deliver((id) => id === u.id, m);
    if (!r.tried) return res.status(400).json({ error: "This account has no device with notifications on" });
    log(`test to ${u.name}: ${r.ok}/${r.tried} ${device ? "(this iPhone)" : "devices"}${latest ? `, moment ${latest.id}` : ""}`);
    res.json({ sent: r.ok, devices: r.tried });
  });

  /** The phone reports home/away (no session: the link is the secret). */
  function report(token: string, state: "home" | "away"): boolean {
    const h = sha256(token);
    const entry = Object.entries(o.store.data.presence).find(([, p]) => p.tokenHash && timingSafeEqual(Buffer.from(p.tokenHash), Buffer.from(h)));
    if (!entry || !o.auth.user(entry[0])) return false;
    reportAs(entry[0], state, "link");
    return true;
  }

  function reportAs(userId: string, state: "home" | "away", source: "app" | "link"): number {
    const at = Math.floor(now());
    o.store.data.presence[userId] = { ...o.store.data.presence[userId], state, at, source };
    o.store.save();
    log(`presence: ${o.auth.user(userId)!.name} ${state} (${source === "app" ? "app" : "link"})`);
    return at;
  }

  return { phone, router: r, sendAlert, sendTo, sendUrgent, sendNotice, report, wantsAlert: (id: string, p: NotifyPayload) => wants(id, p.camera) && passes(id, p), publicKey: o.store.data.vapid.publicKey };
}

/** The open (no session) snapshot route for notification images; needs a valid, unexpired signature. */
export function pushImageRoute(store: PushStore, snapshot: (momentId: string, res: Response, track?: string) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const exp = Number(req.query.exp);
    const sig = typeof req.query.sig === "string" ? req.query.sig : "";
    const track = typeof req.query.track === "string" && req.query.track ? req.query.track : undefined;
    if (!checkImage(store.data.imageKey, id, exp, sig, undefined, track)) return res.status(404).end();
    await snapshot(id, res, track);
  };
}
/** The same for the app's notification clip (its own signature). */
export function pushClipRoute(store: PushStore, clip: (momentId: string, res: Response) => Promise<unknown>) {
  return signedRoute(checkClip, store, clip);
}
function signedRoute(check: typeof checkClip, store: PushStore, fn: (momentId: string, res: Response) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const exp = Number(req.query.exp);
    const sig = typeof req.query.sig === "string" ? req.query.sig : "";
    if (!check(store.data.imageKey, id, exp, sig)) return res.status(404).end();
    await fn(id, res);
  };
}
