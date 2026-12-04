// Porchlight service worker: Web Push only (no offline cache). Payload from apps/server/src/push.ts:
// { title, body, url, tag, image?, urgent? }. Tapping opens the moment, reusing an open Porchlight window when there is one.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: "Porchlight", body: event.data ? event.data.text() : "" };
  }
  const title = data.title || "Porchlight";
  event.waitUntil(
    self.registration.showNotification(title, {
      body: data.body || "",
      tag: data.tag, // a newer alert from the same camera and kind replaces the older one
      renotify: Boolean(data.tag),
      requireInteraction: Boolean(data.urgent), // smoke / CO alarms stay on screen until dismissed
      vibrate: data.urgent ? [400, 200, 400, 200, 400] : undefined,
      icon: "/icon-512.png",
      badge: "/badge-96.png", // Android status bar: monochrome
      image: data.image, // the snapshot (Android/desktop Chrome; iPhone shows text only)
      timestamp: Date.now(),
      data: { url: data.url || "/" },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || "/", self.location.origin);
  // Only ever open Porchlight's own pages
  const target = url.origin === self.location.origin ? url.href : self.location.origin + "/";
  event.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const w of wins) {
        if (new URL(w.url).origin === self.location.origin) {
          await w.focus().catch(() => {}); // a refused focus must not swallow the tap
          return w.navigate(target).catch(() => self.clients.openWindow(target));
        }
      }
      return self.clients.openWindow(target);
    })(),
  );
});

// The push service rotated or expired this device's subscription (Firefox/Chrome key changes, iOS expiring a web push
// registration). Without this the phone silently stops getting alerts: subscribe again with the same VAPID key and
// hand the new one to Porchlight (same origin, so the session cookie goes along), dropping the old endpoint.
self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil(resubscribe(event.oldSubscription, event.newSubscription).catch((e) => console.warn("push resubscribe:", e)));
});

async function resubscribe(old, fresh) {
  let sub = fresh;
  if (!sub) {
    let key = old && old.options ? old.options.applicationServerKey : null;
    if (!key) {
      const r = await fetch("/api/push/key", { credentials: "same-origin", headers: { accept: "application/json" } });
      if (!r.ok) throw new Error(`key: Porchlight answered ${r.status}`);
      key = keyBytes((await r.json()).publicKey);
    }
    sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  }
  await postJSON("/api/push/subscribe", { subscription: sub.toJSON(), device: deviceName() });
  if (old && old.endpoint && old.endpoint !== sub.endpoint) await postJSON("/api/push/unsubscribe", { endpoint: old.endpoint }).catch(() => {});
}

async function postJSON(url, body) {
  const r = await fetch(url, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`${url}: Porchlight answered ${r.status}`);
}

// Same as src/push.ts.
function keyBytes(base64url) {
  const b64 = (base64url + "=".repeat((4 - (base64url.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function deviceName() {
  const ua = self.navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android phone";
  if (/Macintosh/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows PC";
  return "Browser";
}
