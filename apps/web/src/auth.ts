import { useSyncExternalStore } from "react";
import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { setClock12 } from "./format";
import { setHouseZone } from "./zone";
import { http } from "./http";
import { resetClientState } from "./reset";

// Client side of Porchlight's sign-in (server: apps/server/src/auth.ts). The session is an HttpOnly cookie, so pictures,
// clips and the live-view socket carry it on their own; this file tracks who's signed in for the UI.

export interface Me {
  id: string;
  name: string;
  display: string;
  admin: boolean;
  hasPassword: boolean;
  passkeys: { id: string; name: string; created: number }[];
  passkeysHere: boolean; // this address can use passkeys (the HTTPS name)
  devices: number;
  cameras: string[]; // what this person can see
  clock: "12" | "24";
  tiles: string[]; // Now page camera order (ids); empty = the install's order
  timeZone?: string | null; // the house's: every time shown is in it (zone.ts, WEB-19); absent from an older server
}

// `failed`: the server couldn't be reached (or answered an error) at start; the app says so and keeps trying.
type State = { kind: "loading"; failed?: boolean } | { kind: "out" } | { kind: "in"; me: Me };

let state: State = { kind: "loading" };
let lastUser: string | null = null; // who the in-memory caches belong to
const listeners = new Set<() => void>();
function set(s: State) {
  // Signed out (or a 401), or someone else signed in: nothing cached for the previous person stays (WEB-2).
  if (s.kind === "out" || (s.kind === "in" && lastUser !== null && lastUser !== s.me.id)) resetClientState();
  if (s.kind === "out") lastUser = null;
  if (s.kind === "in") lastUser = s.me.id;
  state = s;
  if (s.kind === "in") {
    setClock12(s.me.clock === "12");
    setHouseZone(s.me.timeZone);
  }
  listeners.forEach((l) => l());
}

/** A 401 "Sign in first" from any API (the session ended or expired) drops back to the sign-in page. */
function sessionGone(status: number, error: string | undefined) {
  if (status === 401 && error === "Sign in first" && state.kind === "in") set({ kind: "out" });
}

export const authState = (): State => state;

export function useAuth(): State {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}

// Any API call answered 401 (session ended elsewhere, or expired) drops back to the sign-in page.
const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => {
  const r = await realFetch(input, init);
  const url = typeof input === "string" ? input : input instanceof URL ? input.pathname : input.url;
  if (r.status === 401 && /^(\/|https?:\/\/[^/]+\/)(api|go2rtc)\//.test(url) && !url.includes("/api/auth/") && state.kind === "in") set({ kind: "out" });
  return r;
};

// sessionGone: Settings actions on /api/auth/* after the session ended (WEB-25)
const post = <T,>(url: string, body: unknown = {}, method = "POST") =>
  http<T>(url, { method, body: method === "DELETE" || method === "GET" ? undefined : body, fetch: realFetch, onError: sessionGone });

// This install's HTTPS address (config auth.publicUrl), for "passkeys and notifications work on ..." hints, and whether
// the server accepts passkeys from the address this page is on (auth.origins).
let siteHost: string | null = null;
let sitePasskeys = false;
let siteOk = false; // /site has answered; until then passkeys aren't offered and siteAnswered keeps asking
let siteAgain: Promise<void> | null = null;
export const publicHost = () => siteHost;
/** This page's own origin is one of auth.origins: the browser's view, whatever a proxy did to Host or the scheme. */
const isOurOrigin = (origins: string[] | undefined) => {
  const here = typeof window !== "undefined" ? window.location?.origin : undefined;
  return !!here && !!origins?.includes(here);
};
const fetchSite = () =>
  realFetch("/api/auth/site")
    .then((r) => (r.ok ? (r.json() as Promise<{ publicUrl?: string; origins?: string[]; passkeysHere?: boolean }>) : Promise.reject(new Error(`site ${r.status}`))))
    .then((s) => {
      siteHost = s.publicUrl ? new URL(s.publicUrl).host : null;
      sitePasskeys = s.passkeysHere === true || isOurOrigin(s.origins);
      siteOk = true;
    })
    .catch(() => {});
/** The first /site answer or failure: loadMe waits for it, so the sign-in page usually starts with the right buttons. */
export const siteLoaded = fetchSite();

/**
 * Resolves true once /site has answered, asking again every 5 s after a failure: a 502 while the app restarts in a deploy
 * mustn't hide the passkey button until a reload. False once `alive` says the page asking has gone.
 */
export async function siteAnswered(alive: () => boolean = () => true): Promise<boolean> {
  await siteLoaded;
  while (!siteOk) {
    await new Promise((r) => setTimeout(r, 5000));
    if (!alive()) return false;
    if (!siteOk) await (siteAgain ??= fetchSite().finally(() => (siteAgain = null)));
  }
  return true;
}

let retry: ReturnType<typeof setTimeout> | undefined;

/** Who's signed in. Called at start, and again by "Try again" (or every 5 s) while the server can't be reached. */
let meAt = 0; // when /me last answered, for backInView

export async function loadMe() {
  clearTimeout(retry);
  await siteLoaded;
  try {
    const r = await realFetch("/api/auth/me", { headers: { accept: "application/json" } });
    if (r.status === 401) return set({ kind: "out" });
    if (!r.ok) throw new Error(String(r.status));
    meAt = Date.now();
    set({ kind: "in", me: ((await r.json()) as { user: Me }).user });
  } catch {
    // server unreachable or failing: App says so (with Try again) and this tries again shortly on its own
    if (state.kind === "loading") set({ kind: "loading", failed: true });
    clearTimeout(retry);
    retry = setTimeout(loadMe, 5000);
  }
}

const signedIn = (r: { user: Me }) => {
  set({ kind: "in", me: r.user });
  return r.user;
};

/** 12- or 24-hour clock for this person (every device they sign in on, and Ask's answers). */
/** The Now page's camera order for this person (every device they sign in on). */
/** The app shown again (another tab, back from the home screen): /me again, at most once a minute, so a house zone or
 *  clock changed elsewhere since the page loaded shows without a reload. */
export function backInView(now = Date.now()) {
  if (state.kind === "in" && now - meAt >= 60_000) void loadMe();
}

export const setTileOrder = (tiles: string[]) => post<{ user: Me }>("/api/auth/me", { tiles }, "PATCH").then(signedIn);
export const setClock = (clock: "12" | "24") => post<{ user: Me }>("/api/auth/me", { clock }, "PATCH").then(signedIn);

/**
 * Passkeys need a secure context, the browser API, and an address the server checks them against: this page's origin
 * in auth.origins (from /site), or the server says so (`here`: the signed-in person's `passkeysHere`). http://localhost
 * is a secure context but not one of auth.origins, so a passkey made there is refused (public review 3.2).
 */
export const passkeysPossible = (here = false) => (here || sitePasskeys) && window.isSecureContext && "PublicKeyCredential" in window;

export async function signInWithPasskey(): Promise<Me> {
  const { flow, options } = await post<{ flow: string; options: Parameters<typeof startAuthentication>[0]["optionsJSON"] }>("/api/auth/passkey/start");
  const response = await startAuthentication({ optionsJSON: options });
  return signedIn(await post("/api/auth/passkey/finish", { flow, response }));
}

export async function signInWithPassword(name: string, password: string, code: string): Promise<Me> {
  return signedIn(await post("/api/auth/login", { name, password, code }));
}

export async function addPasskey(): Promise<Me> {
  const { flow, options } = await post<{ flow: string; options: Parameters<typeof startRegistration>[0]["optionsJSON"] }>("/api/auth/passkey/register/start");
  const response = await startRegistration({ optionsJSON: options });
  return signedIn(await post("/api/auth/passkey/register/finish", { flow, response }));
}

export async function removePasskey(id: string): Promise<Me> {
  return signedIn(await post(`/api/auth/passkeys/${encodeURIComponent(id)}`, undefined, "DELETE"));
}

export async function signOut(everywhere = false) {
  await post(everywhere ? "/api/auth/logout-everywhere" : "/api/auth/logout");
  set({ kind: "out" });
}

export interface SignedIn {
  id: string;
  device: string; // "iPhone · Safari"
  created: number;
  lastSeen: number;
  here: boolean;
}

export const sessions = {
  list: () => post<{ sessions: SignedIn[] }>("/api/auth/sessions", undefined, "GET").then((r) => r.sessions),
  end: (id: string) => post<{ ok: true }>(`/api/auth/sessions/${encodeURIComponent(id)}`, undefined, "DELETE"),
  endOthers: () => post<{ ended: number }>("/api/auth/logout-others"),
};

export interface Invite {
  name: string;
  display: string;
  totpSecret: string;
  totpUri: string;
}

export const getInvite = (token: string) => http<Invite>(`/api/auth/invite/${encodeURIComponent(token)}`, { fetch: realFetch });

export async function finishInvite(token: string, password: string, code: string): Promise<Me> {
  return signedIn(await post(`/api/auth/invite/${encodeURIComponent(token)}`, { password, code }));
}

export interface Person {
  id: string;
  name: string;
  display: string;
  admin: boolean;
  ready: boolean;
  passkeys: number;
  devices: number;
  cameras: string[] | null; // null = all cameras (admins, and anyone set to "all")
}

export const people = {
  list: () => post<{ users: Person[] }>("/api/auth/users", undefined, "GET").then((r) => r.users),
  add: (name: string, display: string, admin: boolean, cameras: string[] | null) =>
    post<{ id: string; link: string; expiresHours: number }>("/api/auth/users", { name, display, admin, cameras }),
  update: (id: string, patch: { display?: string; admin?: boolean; cameras?: string[] | null }) => post(`/api/auth/users/${encodeURIComponent(id)}`, patch, "PATCH"),
  reset: (id: string) => post<{ link: string; expiresHours: number }>(`/api/auth/users/${encodeURIComponent(id)}/invite`),
  remove: (id: string) => post(`/api/auth/users/${encodeURIComponent(id)}`, undefined, "DELETE"),
};
