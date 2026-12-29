import { sendDevice, tokenGone } from "./apns.js";
import { z } from "zod";
import type { PushOptions } from "./push.js";

// Separate from alert rules and Shortcuts. The registration id changes on removal or transfer.
export interface PhoneSettings {
  id: string | null;
  hours: number;
  since: number;
  last?: { at: number; state: "home" | "away" };
  observed?: number; // high-water mark includes explicit unknowns
  invalid?: boolean;
  stopped?: boolean;
  nonce?: string;
  nudged?: number;
  retryAt?: number;
  awaiting?: boolean;
}

export const Selection = z.strictObject({ id: z.string().nullable(), hours: z.number().int().min(2).max(24) });
const device = z.strictObject({ token: z.string().regex(/^[a-f0-9]{16,200}$/i).transform(t => t.toLowerCase()) });
const report = device.extend({ stopped: z.literal(true).optional(), state: z.enum(["home", "away", "unknown"]), nonce: z.uuid().optional(), at: z.number().positive() });

export function phoneCheckIns(o: PushOptions, now: () => number, log: (line: string) => void) {
  const data = o.store.data;
  const selected = () => data.apps.find(d => d.id === data.phone?.id && o.auth.user(d.userId));
  function settings() {
    return {
      lastCheckIn: selected() ? data.phone?.observed ?? data.phone?.last?.at ?? null : null,
      reporting: read().state !== "unknown",
      id: selected()?.id ?? null,
      hours: data.phone?.hours ?? 3,
      devices: data.apps.filter(d => o.auth.user(d.userId)).map(d => ({
        id: d.id, name: o.auth.user(d.userId)!.name + " · " + d.device, created: d.created,
      })),
    };
  }
  function select(choice: z.infer<typeof Selection>) {
    if (choice.id !== null && !data.apps.some(d => d.id === choice.id && o.auth.user(d.userId))) return false;
    if (data.phone?.id === choice.id) {
      const phone = data.phone;
      if (phone.last && now() - phone.last.at >= Math.min(choice.hours, phone.hours) * 3600) phone.invalid = true;
      phone.hours = choice.hours;
    } else {
      data.phone = { ...choice, since: now(), nudged: data.phone?.nudged };
      log(choice.id ? "phone selection open_s=0" : "phone selection cleared");
    }
    o.store.save();
    return true;
  }
  function matches(user: string, body: unknown) {
    const p = device.safeParse(body);
    const d = selected();
    return !!p.success && d?.userId === user && d.token === p.data.token;
  }
  function accept(user: string, body: unknown) {
    const p = report.safeParse(body);
    const phone = data.phone;
    if (!p.success || (p.data.stopped && p.data.state !== "unknown") || p.data.at > now() + 30) return 400;
    if (!phone || !matches(user, { token: p.data.token })) return 403;
    const { state, at, nonce } = p.data;
    const previous = phone.last?.at;
    const observed = phone.observed ?? previous;
    if (at < phone.since || (observed !== undefined && at <= observed) || (nonce && nonce === phone.nonce)) return 204;
    phone.observed = at;
    phone.nonce = nonce;
    phone.stopped = p.data.stopped;
    phone.invalid = state === "unknown";
    if (state !== "unknown") {
      phone.last = { state, at };
      log("phone check-in gap_s=" + (previous === undefined ? "first" : Math.round(at - previous)) + " open_s=" + Math.max(0, Math.floor(now() - at)));
    }
    if (phone.awaiting && phone.nudged !== undefined && at >= phone.nudged) {
      log("phone nudge followed=yes");
      phone.awaiting = false;
      delete phone.retryAt;
    }
    o.store.save();
    return 200;
  }
  function read() {
    const phone = data.phone;
    const last = phone?.last;
    if (!selected() || !phone || !last || last.at > now() + 30) return { state: "unknown" as const, lastConfirmedAt: null };
    return {
      state: phone.invalid || now() - last.at >= phone.hours * 3600 ? "unknown" as const : last.state,
      lastConfirmedAt: new Date(last.at * 1000).toISOString(),
    };
  }
  async function nudge() {
    const d = selected();
    const phone = data.phone;
    if (!d || !phone || phone.stopped || !o.apns) return;
    const t = now();
    if (!phone.invalid && phone.last && t - phone.last.at < 3600) return;
    const retry = phone.retryAt !== undefined && t >= phone.retryAt && t < phone.retryAt + 300;
    if (!retry && phone.nudged !== undefined && t - phone.nudged < 3600) return;
    if (phone.awaiting && !retry) log("phone nudge followed=no");
    delete phone.retryAt;
    phone.nudged = t;
    phone.awaiting = true;
    o.store.save();
    log("phone nudge attempt open_s=" + Math.floor(t - (phone.last?.at ?? phone.since)));
    const env = d.env;
    try {
      const result = await sendDevice(o.apns.send, d, {
        "apns-push-type": "background", "apns-priority": "5", "apns-expiration": String(Math.floor(t + 3000)), "apns-collapse-id": "phone-check-in",
      }, JSON.stringify({ aps: { "content-available": 1 }, checkIn: true }));
      if (data.phone !== phone || selected() !== d) return;
      if (env !== d.env) o.store.save();
      if (result.status !== 200) {
        const reasons = ["BadDeviceToken", "Unregistered", "DeviceTokenNotForTopic", "TooManyRequests", "ExpiredProviderToken",
          "InvalidProviderToken", "BadTopic", "TopicDisallowed", "Forbidden", "InternalServerError", "ServiceUnavailable", "Shutdown"];
        const reason = result.reason && reasons.includes(result.reason) ? result.reason : "unspecified";
        log("phone nudge refused " + result.status + " " + reason);
        if (tokenGone(result)) select({ id: null, hours: phone.hours });
      }
    } catch {
      log("phone nudge unreachable");
      if (!retry && phone.awaiting && data.phone === phone && selected() === d) {
        phone.retryAt = t + 60;
        o.store.save();
      }
    }
  }
  return { settings, select, matches, accept, read, nudge };
}
