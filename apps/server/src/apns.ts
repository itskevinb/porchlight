import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import { connect, type ClientHttp2Session } from "node:http2";

// Apple Push (APNs) for the iPhone app (2026-11, docs/ios-app.md), next to Web Push: token auth with the team's .p8
// key (ES256 JWT), HTTP/2 to Apple. One connection per environment, kept open and remade when Apple closes it.
// Debug builds of the app register "sandbox" tokens (Xcode installs), TestFlight and App Store builds "production".

export type ApnsEnv = "sandbox" | "production";
export const APNS_HOSTS: Record<ApnsEnv, string> = { sandbox: "https://api.sandbox.push.apple.com", production: "https://api.push.apple.com" };

export interface ApnsResult {
  status: number;
  reason?: string; // Apple's reason on a failure ("BadDeviceToken", "Unregistered", …)
}
/** One notification to one device token. Never throws for Apple's answers; throws only when Apple can't be reached. */
export type ApnsSend = (env: ApnsEnv, token: string, headers: Record<string, string>, body: string) => Promise<ApnsResult>;

/** The provider token Apple wants in `authorization: bearer …`: ES256 over {alg, kid}.{iss, iat}. */
export function apnsJwt(key: KeyObject, keyId: string, teamId: string, iat: number): string {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const head = `${b64({ alg: "ES256", kid: keyId })}.${b64({ iss: teamId, iat: Math.floor(iat) })}`;
  const sig = createSign("SHA256").update(head).sign({ key, dsaEncoding: "ieee-p1363" }).toString("base64url");
  return `${head}.${sig}`;
}

/** The .p8 file's text (PKCS#8 PEM, P-256). Throws with a plain message when it isn't one. */
export function readApnsKey(pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new Error("the APNs key isn't a .p8 private key");
  }
  if (key.asymmetricKeyType !== "ec") throw new Error("the APNs key isn't an EC (.p8) key");
  return key;
}

/**
 * Apple answers that mean this token will never work again: forget the device. `BadDeviceToken` is first retried on
 * the other environment by push.ts (a debug build's token sent to production fails this way).
 */
export const tokenGone = (r: ApnsResult) => r.status === 410 || (r.status === 400 && (r.reason === "BadDeviceToken" || r.reason === "Unregistered"));

export interface ApnsSenderOptions {
  key: KeyObject;
  keyId: string;
  teamId: string;
  now?: () => number; // seconds
  timeoutMs?: number;
  hosts?: Record<ApnsEnv, string>; // tests: a local HTTP/2 server
  connectOptions?: Parameters<typeof connect>[1];
}

export function createApnsSender(o: ApnsSenderOptions): ApnsSend & { close: () => void } {
  const now = o.now ?? (() => Date.now() / 1000);
  const hosts = o.hosts ?? APNS_HOSTS;
  const timeout = o.timeoutMs ?? 10_000;
  // Apple refuses a token older than an hour and too-frequent new ones (TooManyProviderTokenUpdates): one per 50 min.
  let jwt: { token: string; at: number } | null = null;
  const bearer = () => {
    const t = now();
    if (!jwt || t - jwt.at > 50 * 60) jwt = { token: apnsJwt(o.key, o.keyId, o.teamId, t), at: t };
    return jwt.token;
  };
  const sessions = new Map<ApnsEnv, ClientHttp2Session>();
  const session = (env: ApnsEnv) => {
    const s = sessions.get(env);
    if (s && !s.closed && !s.destroyed) return s;
    const fresh = connect(hosts[env], o.connectOptions);
    fresh.on("error", () => sessions.delete(env)); // the request sees its own error; the next send reconnects
    fresh.on("close", () => sessions.get(env) === fresh && sessions.delete(env));
    fresh.on("goaway", () => sessions.get(env) === fresh && sessions.delete(env));
    fresh.unref(); // an idle connection never keeps the app alive
    sessions.set(env, fresh);
    return fresh;
  };

  const send = ((env, token, headers, body) =>
    new Promise<ApnsResult>((resolve, reject) => {
      if (!/^[0-9a-f]{16,200}$/.test(token)) return resolve({ status: 400, reason: "BadDeviceToken" });
      let s: ClientHttp2Session;
      try {
        s = session(env);
      } catch (err) {
        return reject(err);
      }
      const req = s.request({
        ":method": "POST",
        ":path": `/3/device/${token}`,
        authorization: `bearer ${bearer()}`,
        "content-type": "application/json",
        ...headers,
      });
      let status = 0;
      let data = "";
      req.setEncoding("utf8");
      req.setTimeout(timeout, () => req.close());
      req.on("response", (h) => (status = Number(h[":status"])));
      req.on("data", (c: string) => (data += c));
      req.on("error", reject);
      req.on("close", () => {
        if (!status) return reject(new Error("APNs didn't answer"));
        let reason: string | undefined;
        try {
          reason = data ? (JSON.parse(data) as { reason?: string }).reason : undefined;
        } catch {
          reason = undefined;
        }
        resolve({ status, reason });
      });
      req.end(body);
    })) as ApnsSend & { close: () => void };
  send.close = () => {
    for (const s of sessions.values()) s.close();
    sessions.clear();
  };
  return send;
}

/** Every push goes to the app's topic (its bundle id) unless it names its own: a Live Activity's is `<bundle id>.push-type.liveactivity`. */
export const withTopic = (send: ApnsSend, topic: string): ApnsSend => (env, token, headers, body) => send(env, token, { "apns-topic": topic, ...headers }, body);

export interface AppNotice {
  title: string;
  body: string;
  camera: string;
  tag: string; // replaces an earlier one with the same tag (the web push tag)
  url: string;
  moment?: string; // a real moment (not an aim or suggestion notice): the actions and the picture need one
  image?: string; // signed snapshot link (the service extension attaches it)
  clip?: string; // signed clip link (the content extension plays it)
  admin: boolean; // gets Mark incorrect
  urgent?: boolean; // smoke / CO
  critical?: boolean; // urgent through Critical Alerts (needs Apple's entitlement in the app)
}

/** Headers and JSON body of one APNs alert. Categories match the app's: MOMENT, MOMENT_ADMIN, ALARM, NOTICE. */
export function apnsRequest(n: AppNotice, now: number): { headers: Record<string, string>; body: string } {
  const category = n.urgent ? "ALARM" : !n.moment ? "NOTICE" : n.admin ? "MOMENT_ADMIN" : "MOMENT";
  const critical = !!(n.urgent && n.critical);
  const aps: Record<string, unknown> = {
    alert: { title: n.title, body: n.body },
    sound: critical ? { critical: 1, name: "default", volume: 1 } : "default",
    "interruption-level": critical ? "critical" : "time-sensitive",
    "thread-id": n.camera,
    category,
    "relevance-score": n.urgent ? 1 : 0.5,
  };
  if (n.image || n.clip) aps["mutable-content"] = 1;
  const body: Record<string, unknown> = { aps, camera: n.camera, url: n.url };
  if (n.moment) body.moment = n.moment;
  if (n.image) body.image = n.image;
  if (n.clip) body.clip = n.clip;
  const headers: Record<string, string> = {
    "apns-push-type": "alert",
    "apns-priority": "10",
    "apns-expiration": String(Math.floor(now) + (n.urgent ? 3600 : 900)), // same 15 min as Web Push's TTL
    "apns-collapse-id": Buffer.from(n.tag).subarray(0, 64).toString(),
  };
  return { headers, body: JSON.stringify(body) };
}

/** Debug and distribution builds can disagree about the environment. Remember a successful correction. */
export async function sendDevice(send: ApnsSend, device: { env: ApnsEnv; token: string }, headers: Record<string, string>, body: string) {
  const first = await send(device.env, device.token, headers, body);
  if (first.status !== 400 || first.reason !== "BadDeviceToken") return first;
  const other = device.env === "sandbox" ? "production" : "sandbox";
  const again = await send(other, device.token, headers, body);
  if (again.status !== 200) return first;
  device.env = other;
  return again;
}
