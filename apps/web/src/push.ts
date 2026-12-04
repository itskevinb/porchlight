import { http } from "./http";
import { publicHost } from "./auth";

// Web Push in the app: register the service worker (public/sw.js), subscribe this device, and the Settings controls.
// iPhone: only from the home-screen app (Safari tabs can't get push). Android/desktop Chrome: works in the browser too.

export const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

/** Why this page can't get push, in plain words (null = it can). */
export function pushBlocker(): string | null {
  if (!window.isSecureContext)
    return `This address (${location.host}) isn't HTTPS, and browsers only allow notifications on HTTPS. ${publicHost() ? `Open https://${publicHost()} instead` : "Open Porchlight's HTTPS address instead"} (and add that to your Home Screen).`;
  if (needsHomeScreen()) return "On iPhone, open Porchlight from its Home Screen icon (Share, then Add to Home Screen) to turn notifications on.";
  const missing = [!("serviceWorker" in navigator) && "service workers", !("PushManager" in window) && "push", !("Notification" in window) && "notifications"].filter(Boolean);
  if (missing.length) {
    const ios = /iPhone|iPad/.test(navigator.userAgent);
    return ios
      ? `This Home Screen app is missing ${missing.join(" and ")}. Remove the Porchlight icon, open ${publicHost() ? `https://${publicHost()}` : "Porchlight's HTTPS address"} in Safari, and add it to the Home Screen again (iOS 16.4 or later).`
      : `This browser is missing ${missing.join(" and ")}. Use Chrome, Edge, Firefox or Safari.`;
  }
  return null;
}

/** iPhone/iPad Safari outside the home-screen app: push needs "Add to Home Screen" first. */
export const needsHomeScreen = () =>
  /iPhone|iPad/.test(navigator.userAgent) && !(navigator as Navigator & { standalone?: boolean }).standalone && !matchMedia("(display-mode: standalone)").matches;

export function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.register("/sw.js").catch((e) => console.warn("service worker:", e));
}

function keyBytes(base64url: string): Uint8Array {
  const b64 = (base64url + "=".repeat((4 - (base64url.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function deviceName(): string {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android phone";
  if (/Macintosh/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows PC";
  return "Browser";
}

const call = <T,>(url: string, body?: unknown) => http<T>(url, { method: body === undefined ? "GET" : "POST", body });

async function registration() {
  return (await navigator.serviceWorker.getRegistration()) ?? (await navigator.serviceWorker.register("/sw.js"));
}

export type Mode = "always" | "away" | "nobody" | "off";
export interface Rules {
  cameras: Record<string, Mode>; // absent = always
  quiet: { on: boolean; from: string; to: string };
}

export interface PushStatus {
  here: boolean; // this device gets alerts
  permission: NotificationPermission;
  devices: { id: string; device: string; created: number; here: boolean }[];
  rules: Rules;
  presence: { linked: boolean; state: "home" | "away" | null; at: number | null; source?: "app" | "link" | null }; // source: the iPhone app or the link
  othersReporting: number;
  othersHome: number;
}

export async function pushStatus(): Promise<PushStatus> {
  // A browser that can't run the service worker still lists (and can remove) the person's other devices.
  const sub = pushSupported() ? await registration().then((r) => r.pushManager.getSubscription()).catch(() => null) : null;
  const st = await call<Omit<PushStatus, "here" | "permission"> & { subscribed: boolean }>(`/api/push/status?endpoint=${encodeURIComponent(sub?.endpoint ?? "")}`);
  const { subscribed, ...rest } = st;
  return { ...rest, here: !!sub && subscribed, permission: pushSupported() ? Notification.permission : "denied" };
}

/** Ask permission (must come from a tap) and subscribe this device. */
/** Whether a subscription was made with this server key (unknown, as some browsers report it, counts as yes). */
export function sameKey(had: ArrayBuffer | null, key: Uint8Array): boolean {
  if (!had) return true;
  const a = new Uint8Array(had);
  return a.length === key.length && a.every((x, i) => x === key[i]);
}

export async function enablePush(): Promise<void> {
  if (await Notification.requestPermission() !== "granted") throw new Error("Notifications are blocked for Porchlight in this device's settings.");
  const { publicKey } = await call<{ publicKey: string }>("/api/push/key");
  const reg = await registration();
  await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (sub && !sameKey(sub.options?.applicationServerKey ?? null, keyBytes(publicKey))) {
    await sub.unsubscribe(); // made with keys the server no longer has: pushes to it would never arrive (WEB-6)
    sub = null;
  }
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) as BufferSource });
  await call("/api/push/subscribe", { subscription: sub.toJSON(), device: deviceName() });
}

export async function disablePush(): Promise<void> {
  const sub = await (await registration()).pushManager.getSubscription();
  if (!sub) return;
  await call("/api/push/unsubscribe", { endpoint: sub.endpoint });
  await sub.unsubscribe();
}

/** Stop alerts to one of your devices (it can turn them back on from its own Settings). */
export const removePushDevice = (id: string) => call<{ ok: true }>(`/api/push/devices/${encodeURIComponent(id)}/remove`, {});

/** Stop alerts to all your devices but this one. */
export async function removeOtherPushDevices(): Promise<number> {
  const sub = pushSupported() ? await registration().then((r) => r.pushManager.getSubscription()).catch(() => null) : null;
  return (await call<{ removed: number }>("/api/push/devices/remove-others", { keep: sub?.endpoint ?? "" })).removed;
}

export const testPush = () => call<{ sent: number; devices: number }>("/api/push/test", {});
export const setRules = (patch: Partial<Rules>) => call<{ rules: Rules }>("/api/push/rules", patch);
export const presenceLink = () => call<{ link: string }>("/api/push/presence/link", {});
export const presenceUnlink = () => call<{ ok: true }>("/api/push/presence/unlink", {});

/** "Only when unusual" per camera (the server's unusual.ts): the cameras it judges, and those you take only unusual alerts from. */
export interface UnusualPrefs {
  cameras: string[];
  only: string[];
}
/** null: this install has "unusual for this time" off (or it couldn't be read): no switch is shown. */
export const unusualPrefs = () => call<UnusualPrefs>("/api/unusual").catch(() => null);
export const setOnlyUnusual = (camera: string, only: boolean) => call<{ only: string[] }>("/api/unusual", { camera, only });
