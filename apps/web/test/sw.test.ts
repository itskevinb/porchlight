/// <reference types="node" />
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

// public/sw.js, loaded with a fake `self`. Nothing here reaches a push service or sends a push.
type Handler = (e: unknown) => void;
const SRC = readFileSync(join(__dirname, "../public/sw.js"), "utf8");

function load(opts: { fetch?: (url: string, init?: RequestInit) => Promise<Response>; windows?: unknown[] } = {}) {
  const handlers: Record<string, Handler> = {};
  const calls: { url: string; body: unknown }[] = [];
  const subscribed: unknown[] = [];
  const opened: string[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (opts.fetch) return opts.fetch(url, init);
    return new Response("{}", { status: 200 });
  };
  const self = {
    addEventListener: (type: string, h: Handler) => (handlers[type] = h),
    location: { origin: "https://porch.example" },
    navigator: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X)" },
    registration: {
      pushManager: {
        subscribe: async (o: unknown) => {
          subscribed.push(o);
          return { endpoint: "https://push.example/new", toJSON: () => ({ endpoint: "https://push.example/new", keys: { p256dh: "p", auth: "a" } }) };
        },
      },
    },
    clients: { matchAll: async () => opts.windows ?? [], openWindow: async (u: string) => opened.push(u), claim: async () => {} },
    skipWaiting: () => {},
  };
  runInNewContext(SRC, { self, fetch, atob, URL, Uint8Array, Response, console });
  async function fire(type: string, extra: object) {
    let done: Promise<unknown> = Promise.resolve();
    handlers[type]({ ...extra, waitUntil: (p: Promise<unknown>) => (done = p) });
    await done;
  }
  return { handlers, calls, subscribed, opened, fire };
}

describe("sw.js pushsubscriptionchange (WEB-5)", () => {
  it("subscribes again with the old subscription's VAPID key and sends the new one to the subscribe endpoint", async () => {
    const sw = load();
    const key = new Uint8Array([4, 1, 2, 3]).buffer;
    await sw.fire("pushsubscriptionchange", { oldSubscription: { endpoint: "https://push.example/old", options: { applicationServerKey: key } }, newSubscription: null });
    expect(sw.subscribed).toEqual([{ userVisibleOnly: true, applicationServerKey: key }]);
    expect(sw.calls).toEqual([
      { url: "/api/push/subscribe", body: { subscription: { endpoint: "https://push.example/new", keys: { p256dh: "p", auth: "a" } }, device: "iPhone" } },
      { url: "/api/push/unsubscribe", body: { endpoint: "https://push.example/old" } },
    ]);
  });

  it("uses the browser's new subscription when it hands one over", async () => {
    const sw = load();
    const fresh = { endpoint: "https://push.example/fresh", toJSON: () => ({ endpoint: "https://push.example/fresh", keys: { p256dh: "p", auth: "a" } }) };
    await sw.fire("pushsubscriptionchange", { oldSubscription: null, newSubscription: fresh });
    expect(sw.subscribed).toEqual([]);
    expect(sw.calls.map((c) => c.url)).toEqual(["/api/push/subscribe"]);
  });

  it("asks Porchlight for the key when the old subscription is gone", async () => {
    const sw = load({
      fetch: async (url) => new Response(url === "/api/push/key" ? JSON.stringify({ publicKey: "BAEC" }) : "{}", { status: 200 }),
    });
    await sw.fire("pushsubscriptionchange", {});
    expect(sw.calls.map((c) => c.url)).toEqual(["/api/push/key", "/api/push/subscribe"]);
    const sent = (sw.subscribed[0] as { applicationServerKey: Uint8Array }).applicationServerKey;
    expect([...sent]).toEqual([4, 1, 2]);
  });
});

describe("sw.js notificationclick (WEB-10)", () => {
  it("still opens the moment when focusing the window is refused", async () => {
    const navigated: string[] = [];
    const win = { url: "https://porch.example/", focus: () => Promise.reject(new Error("not allowed")), navigate: async (u: string) => navigated.push(u) };
    const sw = load({ windows: [win] });
    await sw.fire("notificationclick", { notification: { close: () => {}, data: { url: "/moments/m1" } } });
    expect(navigated).toEqual(["https://porch.example/moments/m1"]);
  });
});
