import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Shown } from "../src/api";

// auth.ts patches window.fetch at import, so each test loads it fresh with a fake server behind `window.fetch`.
type Answer = { status: number; body: unknown };
let answers: Record<string, Answer | (() => Answer)>;

function fakeFetch(input: RequestInfo | URL) {
  const url = String(input);
  const a = answers[url.split("?")[0]];
  if (!a) return Promise.reject(new TypeError("Failed to fetch"));
  const { status, body } = typeof a === "function" ? a() : a;
  return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
}

const user = (id: string) => ({ id, name: id, display: id, admin: false, hasPassword: true, passkeys: [], passkeysHere: false, devices: 0, cameras: [], clock: "24", tiles: [] });

async function load() {
  vi.resetModules();
  vi.stubGlobal("window", { fetch: fakeFetch, isSecureContext: false });
  const auth = await import("../src/auth");
  const api = await import("../src/api");
  return { auth, api };
}

/** Puts `value` in useData's cache under `key`, then reads back what a fresh failing load would still show. */
async function cached(api: typeof import("../src/api"), key: string) {
  let shown: Shown<string> | undefined;
  await api.loadKey<string>(key, () => Promise.reject(new Error("down")), () => key, (f) => (shown = f({ key: null, data: undefined, error: null })));
  return shown?.data;
}

beforeEach(() => {
  answers = { "/api/auth/site": { status: 200, body: {} } };
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("sign-out drops what the previous person saw (WEB-2)", () => {
  it("clears useData's cache when a session ends with a 401 on an /api/auth action (WEB-25)", async () => {
    const { auth, api } = await load();
    answers["/api/auth/me"] = { status: 200, body: { user: user("avery") } };
    await auth.loadMe();
    expect(auth.authState().kind).toBe("in");
    await api.loadKey("moments", async () => "avery's indoor moments", () => "moments", () => {});
    expect(await cached(api, "moments")).toBe("avery's indoor moments");

    answers["/api/auth/sessions"] = { status: 401, body: { error: "Sign in first" } };
    await expect(auth.sessions.list()).rejects.toThrow("Sign in first");
    expect(auth.authState().kind).toBe("out");
    expect(await cached(api, "moments")).toBeUndefined();
  });

  it("a wrong password (not a lost session) doesn't sign anyone out", async () => {
    const { auth } = await load();
    answers["/api/auth/me"] = { status: 200, body: { user: user("avery") } };
    await auth.loadMe();
    answers["/api/auth/sessions"] = { status: 401, body: { error: "Wrong password" } };
    await expect(auth.sessions.list()).rejects.toThrow();
    expect(auth.authState().kind).toBe("in");
  });

  it("clears the cache when a different person signs in, keeps it for the same person", async () => {
    const { auth, api } = await load();
    answers["/api/auth/me"] = { status: 200, body: { user: user("avery") } };
    await auth.loadMe();
    await api.loadKey("cameras", async () => "avery's cameras", () => "cameras", () => {});
    await auth.loadMe();
    expect(await cached(api, "cameras")).toBe("avery's cameras");
    answers["/api/auth/me"] = { status: 200, body: { user: user("riley") } };
    await auth.loadMe();
    expect(await cached(api, "cameras")).toBeUndefined();
  });
});

describe("start-up (WEB-7)", () => {
  it("says when /api/auth/me can't be reached, and recovers on the retry", async () => {
    vi.useFakeTimers();
    const { auth } = await load();
    await auth.loadMe(); // no answer for /api/auth/me: fetch rejects
    expect(auth.authState()).toEqual({ kind: "loading", failed: true });
    answers["/api/auth/me"] = { status: 200, body: { user: user("avery") } };
    await vi.advanceTimersByTimeAsync(5000);
    expect(auth.authState().kind).toBe("in");
  });
});

describe("passkeys only where the server checks them (public review 3.2)", () => {
  async function onLocalhost(site: unknown) {
    vi.resetModules();
    answers["/api/auth/site"] = { status: 200, body: site };
    // http://localhost is a secure context with the WebAuthn API, but not one of auth.origins
    vi.stubGlobal("window", { fetch: fakeFetch, isSecureContext: true, PublicKeyCredential: function PublicKeyCredential() {} });
    const auth = await import("../src/auth");
    await auth.siteLoaded;
    return auth;
  }

  it("a secure context alone doesn't offer passkeys: the server must say this address takes them", async () => {
    const auth = await onLocalhost({ passkeysHere: false });
    expect(auth.passkeysPossible()).toBe(false);
    expect(auth.passkeysPossible(user("avery").passkeysHere)).toBe(false); // the setup page, after the invite
  });

  it("an older server that doesn't say (or a failed /site) means no passkeys", async () => {
    expect((await onLocalhost({ publicUrl: "https://porchlight.example.com" })).passkeysPossible()).toBe(false);
  });

  it("a failed /site (a deploy's restart) is asked again, so the passkey button comes back without a reload", async () => {
    vi.useFakeTimers();
    let calls = 0;
    answers["/api/auth/site"] = () => (++calls === 1 ? { status: 502, body: {} } : { status: 200, body: { passkeysHere: true } });
    vi.resetModules();
    vi.stubGlobal("window", { fetch: fakeFetch, isSecureContext: true, PublicKeyCredential: function PublicKeyCredential() {} });
    const fresh = await import("../src/auth");
    await fresh.siteLoaded;
    expect(fresh.passkeysPossible()).toBe(false);
    const answered = fresh.siteAnswered();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await answered).toBe(true);
    expect(fresh.passkeysPossible()).toBe(true);
    expect(calls).toBe(2);
  });

  it("stops asking once the sign-in page has gone", async () => {
    vi.useFakeTimers();
    answers["/api/auth/site"] = { status: 502, body: {} };
    vi.resetModules();
    vi.stubGlobal("window", { fetch: fakeFetch, isSecureContext: true, PublicKeyCredential: function PublicKeyCredential() {} });
    const auth = await import("../src/auth");
    let alive = true;
    const answered = auth.siteAnswered(() => alive);
    await vi.advanceTimersByTimeAsync(5000);
    alive = false;
    await vi.advanceTimersByTimeAsync(5000);
    expect(await answered).toBe(false);
  });

  it("behind a proxy the app doesn't trust (or one rewriting Host), the browser's own origin decides (PR 71 review)", async () => {
    const behind = async (origin: string) => {
      vi.resetModules();
      answers["/api/auth/site"] = { status: 200, body: { publicUrl: "https://cams.example.com", origins: ["https://cams.example.com"], passkeysHere: false } };
      vi.stubGlobal("window", { fetch: fakeFetch, isSecureContext: true, PublicKeyCredential: function PublicKeyCredential() {}, location: { origin } });
      const auth = await import("../src/auth");
      await auth.siteLoaded;
      return auth.passkeysPossible();
    };
    expect(await behind("https://cams.example.com")).toBe(true); // the server saw http://app:8090, the browser knows better
    expect(await behind("http://localhost:8090")).toBe(false);
    expect(await behind("https://cams.example.com.evil.test")).toBe(false);
  });

  it("offers them on an address in auth.origins", async () => {
    const auth = await onLocalhost({ publicUrl: "https://porchlight.example.com", passkeysHere: true });
    expect(auth.passkeysPossible()).toBe(true);
    expect(auth.publicHost()).toBe("porchlight.example.com");
  });
});
