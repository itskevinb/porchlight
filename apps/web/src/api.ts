import type { Run } from "./scrub";
import { useCallback, useEffect, useRef, useState } from "react";
import { registerReset } from "./reset";
import { http } from "./http";

// Mirrors apps/server: /api/cameras and the Moment shape from moments.ts.

export interface Camera {
  id: string;
  name: string;
  tile: string; // go2rtc stream for grid tiles
  full: string; // go2rtc stream for the camera page
  indoor: boolean;
  recorded: boolean; // Porchlight records it continuously (playback available)
  detect: string | null; // go2rtc stream the detector reads (zones are drawn on it)
  faces?: boolean; // face recognition on
  /** Privacy zones (normalised polygons): drawn solid black over live view, snapshot tiles and playback. The stream
   * itself isn't masked; clips, snapshots and close-ups come masked from the server. */
  privacy?: [number, number][][];
}

export interface Zone {
  id: string;
  kind: "zone" | "mask" | "privacy" | "line"; // mask = ignore area (decorations, the clock); privacy = ignore area, blacked out; line = 2 points, alerts on crossing
  name: string;
  points: [number, number][]; // normalised 0..1, x then y
  labels: string[]; // which objects count; empty = all
  alert: boolean;
  minSize: number; // smallest object that counts, as a fraction of the frame height (0 = any)
  dwellSeconds: number; // alert zones: how long it must stay before it alerts (0 = at once)
  sensitivity?: "normal" | "high" | "highest"; // lower detector bar inside the zone (absent = normal)
  direction?: "both" | "left" | "right"; // lines: which crossings count, seen walking from the 1st point to the 2nd (absent = both)
}

export interface Moment {
  id: string;
  cameraId: string;
  cameraName: string;
  start: number;
  end: number | null;
  severity: "alert" | "detection";
  reviewed: boolean;
  objects: string[];
  zones: string[];
  title: string;
  eventIds: string[];
  /** Porch delivery check: set when a package was left or taken during this visit. */
  delivery?: { left: boolean; taken: boolean; description: string };
  /** A package left here and what became of it (server packages.ts): on the visit that left it, or the one that took it. */
  package?: { state: "waiting" | "taken" | "still_there"; since: number; until?: number };
  /** Claude's second-stage check (outdoor cameras): absent while pending. "hushed" = judged not real; kept, dimmed. */
  verdict?: { status: "verified" | "hushed" | "unsure"; actual: string; description: string };
  /** Named people recognised in it (face recognition), best match first. */
  who?: string[];
  /** Someone stayed in view this long (cameras with loitering alerts on): seconds. */
  loiter?: { seconds: number };
  /** Passing by on the street, coming to the house or at the door, by size in the picture (server approach.ts). `left`: then walked off. */
  approach?: { label: "passing" | "coming" | "at_door" | "unknown"; left?: true };
  /** Off-site copy of the clip: parts uploaded, the last upload, until when the bucket keeps them. */
  offsite?: { parts: number; at: number; until: number; done: boolean; failing: boolean };
  /** Starred by someone in the house (stars.ts). */
  starred?: true;
  /** Rare for this camera at this time of day (when the install has it on): how rare, 0..1, and why. */
  unusual?: { score: number; why: string };
}

export interface Summary {
  since: number;
  total: number;
  unreviewed: number;
  hushed: number; // left out of `objects`
  objects: Record<string, number>;
}

const getJSON = <T,>(url: string) => http<T>(url, { notFound: "Not found" });

export function momentsUrl(q: { camera?: string; after?: number; before?: number; limit?: number; label?: string }): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined) p.set(k, String(v));
  return `/api/moments?${p}`;
}

export const api = {
  cameras: () => getJSON<{ cameras: Camera[] }>("/api/cameras").then((r) => r.cameras),
  moments: (q: Parameters<typeof momentsUrl>[0]) => getJSON<{ moments: Moment[] }>(momentsUrl(q)).then((r) => r.moments),
  summary: (since: number) => getJSON<Summary>(`/api/summary?since=${Math.floor(since)}`),
  recordings: (camera: string, after: number, before: number) =>
    getJSON<{ spans: { start: number; end: number }[] }>(
      `/api/cameras/${encodeURIComponent(camera)}/recordings?after=${Math.floor(after)}&before=${Math.ceil(before)}`,
    ).then((r) => r.spans),
  // A playlist from `lead` s before t to `span` s after its start (2 h either side), so nearby seeks need no reload.
  vod: (camera: string, t: number, span = 4 * 3600, lead = 2 * 3600) =>
    getJSON<{ url: string; start: number; end: number; offset: number; continuous: boolean; runs: Run[] }>(
      `/api/cameras/${encodeURIComponent(camera)}/vod?t=${Math.floor(t)}&span=${span}&lead=${lead}`,
    ),
  // History (the server's database): moments by person or thing, back further than the video
  history: (q: { person?: string; label?: string; limit?: number }) =>
    getJSON<{ moments: Omit<Moment, "reviewed" | "eventIds">[] }>(`/api/history?${new URLSearchParams(Object.entries(q).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]))}`).then((r) =>
      r.moments.map((m): Moment => ({ ...m, reviewed: true, eventIds: [] })),
    ),
  facets: (days = 400) => getJSON<{ people: { name: string; count: number; last: number }[]; labels: { label: string; count: number }[] }>(`/api/history/facets?days=${days}`),
  moment: (id: string) => getJSON<{ moment: Moment }>(`/api/moments/${encodeURIComponent(id)}`).then((r) => r.moment),
  zones: (camera: string) => getJSON<{ zones: Zone[] }>(`/api/cameras/${encodeURIComponent(camera)}/zones`).then((r) => r.zones),
  async saveZones(camera: string, zones: Zone[]): Promise<Zone[]> {
    const body = await http<{ zones?: Zone[] }>(`/api/cameras/${encodeURIComponent(camera)}/zones`, { method: "PUT", body: { zones } });
    if (!body.zones) throw new Error("Porchlight answered 200");
    return body.zones;
  },
  /** Delete moments for good (admins): the moment, its video and its pictures. Moments still happening are skipped. */
  async deleteMoments(ids: string[]): Promise<{ deleted: string[]; skipped: { id: string; why: string }[] }> {
    const out = { deleted: [] as string[], skipped: [] as { id: string; why: string }[] };
    for (let i = 0; i < ids.length; i += 200) {
      const b = await http<{ deleted?: string[]; skipped?: { id: string; why: string }[] }>("/api/moments/delete", { method: "POST", body: { ids: ids.slice(i, i + 200) } });
      out.deleted.push(...(b.deleted ?? []));
      out.skipped.push(...(b.skipped ?? []));
    }
    forgetMoments(out.deleted);
    return out;
  },
  async markReviewed(ids: string[]): Promise<void> {
    for (let i = 0; i < ids.length; i += 200) {
      await http("/api/moments/reviewed", { method: "POST", body: { ids: ids.slice(i, i + 200) } });
    }
  },
};

export interface AskAnswer {
  answer: string;
  moments: Moment[];
  considered: number; // how many moments Claude read
  since: number; // how far back that reached
}

/** Ask a question about what the cameras saw. Errors carry the server's message (limit reached, Ask off). */
export const ask = (question: string) => http<AskAnswer>("/api/ask", { method: "POST", body: { question } });

/** Visual search: moments whose close-ups look like the words ("white pickup", "man with a box"), best first. */
export const searchMoments = (q: string, days = 7) => http<{ moments: Moment[] }>("/api/search", { method: "POST", body: { q, days } }).then((r) => r.moments);

// Face recognition (apps/server/src/faces.ts). A visit = one detector track; naming names all its faces.
export interface FaceRow {
  id: string;
  track: string;
  camera: string;
  t: number;
  w: number;
  example: string | null; // named example of this person
  person: string | null; // who it is (named or matched)
}
export interface FacePerson {
  id: string;
  name: string;
  ignore: boolean; // "Not a person"
  faces?: string[]; // examples (Settings only)
}
export interface FaceVisit {
  track: string;
  camera: string;
  cameraName: string;
  t: number;
  moment: string | null;
  faces: FaceRow[];
}

const send = <T,>(url: string, body: unknown) => http<T>(url, { method: "POST", body });

export const faces = {
  ofMoment: (id: string) => getJSON<{ faces: FaceRow[]; people: FacePerson[] }>(`/api/moments/${encodeURIComponent(id)}/faces`),
  momentCrop: (moment: string, face: string) => `/api/moments/${encodeURIComponent(moment)}/faces/${encodeURIComponent(face)}.jpg`,
  crop: (face: string) => `/api/faces/${encodeURIComponent(face)}.jpg`,
  people: () => getJSON<{ people: FacePerson[] }>("/api/faces/people").then((r) => r.people),
  unnamed: (days = 7) => getJSON<{ visits: FaceVisit[] }>(`/api/faces/unnamed?days=${days}`).then((r) => r.visits),
  name: (ids: string[], to: { person: string } | { name: string; ignore?: boolean }) => send<{ person: { id: string; name: string } }>("/api/faces/name", { faces: ids, ...to }),
  unname: (ids: string[]) => send<{ ok: true }>("/api/faces/unname", { faces: ids }),
  delete: (ids: string[]) => send<{ ok: true }>("/api/faces/delete", { faces: ids }),
  rename: (id: string, name: string) => send<{ ok: true }>(`/api/faces/people/${encodeURIComponent(id)}`, { name }),
  remove: (id: string) => send<{ ok: true }>(`/api/faces/people/${encodeURIComponent(id)}`, { delete: true }),
};

// Familiar faces in alerts (apps/server/src/familiar.ts): who is family (admins mark them), and my own
// "don't alert me when only family is seen" (off by default). 404 when no camera recognises faces.
export const familiar = {
  get: () => getJSON<{ family: string[]; skip: boolean; names: boolean }>("/api/familiar"),
  setSkip: (skip: boolean) => http<{ skip: boolean }>("/api/familiar/me", { method: "PUT", body: { skip } }),
  setFamily: (person: string, family: boolean) => http<{ family: boolean }>(`/api/familiar/people/${encodeURIComponent(person)}`, { method: "PUT", body: { family } }),
};

export const media = {
  thumb: (id: string) => `/api/moments/${encodeURIComponent(id)}/thumb.jpg`,
  snapshot: (id: string) => `/api/moments/${encodeURIComponent(id)}/snapshot.jpg`,
  clip: (id: string) => `/api/moments/${encodeURIComponent(id)}/clip.mp4`,
  frame: (stream: string) => `/go2rtc/api/frame.jpeg?src=${encodeURIComponent(stream)}`,
};

// Last good result per key, so going back to a page renders at once (and the browser can restore scroll).
const cache = new Map<string, unknown>();
registerReset(() => cache.clear());

/** Deleted moments leave every cached list at once, so going back to a page doesn't show them for a moment. */
export function forgetMoments(ids: string[]) {
  const gone = new Set(ids);
  for (const [k, v] of cache) {
    if (Array.isArray(v) && v.some((x) => x && typeof x === "object" && "id" in x && gone.has((x as { id: string }).id)))
      cache.set(k, v.filter((x) => !gone.has((x as { id: string }).id)));
  }
}

/** What useData shows, tagged with the key it belongs to: a value for another key is never shown. */
export interface Shown<T> {
  key: string | null;
  data: T | undefined;
  error: string | null;
}

const fresh = <T,>(key: string | null): Shown<T> => ({ key, data: key ? (cache.get(key) as T | undefined) : undefined, error: null });

/**
 * One fetch for `key`. The cache always takes the answer; the screen (`update`) only while `key` is still the one
 * shown (`current()`), so a slow answer for the previous person chip or scrub window can't replace the new one's.
 */
export async function loadKey<T>(key: string, fn: () => Promise<T>, current: () => string | null, update: (f: (s: Shown<T>) => Shown<T>) => void) {
  const mine = (s: Shown<T>) => (s.key === key ? s : fresh<T>(key));
  try {
    const v = await fn();
    cache.set(key, v);
    if (current() === key) update(() => ({ key, data: v, error: null }));
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    if (current() === key) update((s) => ({ ...mine(s), error })); // the last good data stays
  }
}

/**
 * Loads `key` with `fn`, refreshing every `everyMs` while the tab is visible. Keeps showing the last good data
 * when a refresh fails, so a server blip doesn't blank the page.
 */
export function useData<T>(key: string | null, fn: () => Promise<T>, everyMs = 0) {
  const [state, setState] = useState<Shown<T>>(() => fresh<T>(key));
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const keyRef = useRef(key);
  keyRef.current = key;

  const load = useCallback(async () => {
    if (!key) return;
    await loadKey<T>(key, () => fnRef.current(), () => keyRef.current, setState);
  }, [key]);

  useEffect(() => {
    setState(fresh<T>(key));
    load();
    if (!everyMs) return;
    const t = setInterval(() => document.visibilityState === "visible" && load(), everyMs);
    const onVisible = () => document.visibilityState === "visible" && load();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [key, everyMs, load]);

  const setData = useCallback((next: T | undefined | ((d: T | undefined) => T | undefined)) => {
    setState((s) => {
      if (s.key !== keyRef.current) return s;
      return { ...s, data: typeof next === "function" ? (next as (d: T | undefined) => T | undefined)(s.data) : next };
    });
  }, []);

  // Right after a key change (before the effect runs) the state still holds the old key's: show the cache's instead.
  const shown = state.key === key ? state : fresh<T>(key);
  return { data: shown.data, error: shown.error, reload: load, setData };
}

export function useCameras() {
  return useData("cameras", api.cameras).data ?? [];
}

// Alerts described in words (apps/server/src/watches.ts): each person's own phrases, matched by look in the house;
// on cameras Claude checks, Claude confirms before the push.
export type WatchLevel = "strict" | "normal" | "loose";
export type WatchWhen = "always" | "away" | "nobody";
export interface Watch {
  id: string;
  text: string;
  cameras: string[]; // empty = every camera I can see
  level: WatchLevel;
  when: WatchWhen;
  on: boolean;
}
export interface WatchPreview {
  days: number;
  counts: Record<WatchLevel, number>; // moments each level would have matched (before Claude's check)
  capped: boolean; // more than the search returns: counts are at least these
  confirmed: string[]; // of the chosen cameras, the ones Claude double-checks
  moments: (Moment & { score: number; level: WatchLevel })[];
}
export interface WatchMatch {
  text: string;
  status: "confirmed" | "rejected" | "detected";
  description?: string;
  pushed?: boolean;
}

const call = <T,>(method: string, url: string, body?: unknown) => http<T>(url, { method, body });

export const watches = {
  list: () => getJSON<{ watches: Watch[]; confirmed: string[]; max: number }>("/api/watches"),
  add: (w: Omit<Watch, "id">) => call<{ watch: Watch }>("POST", "/api/watches", w).then((r) => r.watch),
  update: (id: string, w: Partial<Omit<Watch, "id">>) => call<{ watch: Watch }>("PATCH", `/api/watches/${encodeURIComponent(id)}`, w).then((r) => r.watch),
  remove: (id: string) => call<{ ok: true }>("DELETE", `/api/watches/${encodeURIComponent(id)}`),
  preview: (text: string, cameras: string[], level: WatchLevel) => call<WatchPreview>("POST", "/api/watches/preview", { text, cameras, level }),
  ofMoment: (id: string) => getJSON<{ matches: WatchMatch[] }>(`/api/watches/moment/${encodeURIComponent(id)}`).then((r) => r.matches),
};

/** More like this: moments whose close-ups look like this moment's, best first (14 days). */
export const similarMoments = (id: string) => call<{ moments: (Moment & { score: number })[] }>("GET", `/api/moments/${encodeURIComponent(id)}/similar`).then((r) => r.moments);

// Camera moved / covered (apps/server/src/aim.ts; checked by services/aim every 5 min). Admins only.
export interface AimCamera {
  id: string;
  name: string;
  status: "learning" | "ok" | "moved" | "covered" | "dark" | "unknown" | "lost"; // lost: no reference matched for a day
  since: number;
  checked: number;
  describe: string; // "Picture moved up 19%"
  still: string[]; // ignore areas left in place (the camera's clock)
  shift: { dx: number; dy: number } | null;
}
export const aim = {
  list: () => getJSON<{ cameras: AimCamera[] }>("/api/aim").then((r) => r.cameras),
  image: (camera: string, which: "baseline" | "latest", v: number) => `/api/aim/${encodeURIComponent(camera)}/${which}.jpg?v=${Math.floor(v)}`,
  shift: (camera: string) => call<{ zones: Zone[] }>("POST", `/api/aim/${encodeURIComponent(camera)}/shift`),
  keep: (camera: string) => call<{ ok: true }>("POST", `/api/aim/${encodeURIComponent(camera)}/keep`),
};

// Ignore-area suggestions (apps/server/src/suggest.ts, admins): the same spot hushed by Claude again and again.
export interface IgnoreSuggestion {
  id: string;
  camera: string;
  cameraName: string;
  label: string;
  box: [number, number, number, number]; // proposed ignore area, normalised x0, y0, x1, y1
  count: number;
  first: number;
  last: number;
  sample: { track: string; snapshot?: string; description: string };
  status: "pending" | "added" | "dismissed";
  at: number;
  decided?: number;
  by?: string;
  zone?: string;
}
export const ignoreSuggestions = {
  list: () => getJSON<{ suggestions: IgnoreSuggestion[] }>("/api/ignore-suggestions").then((r) => r.suggestions),
  frame: (id: string) => `/api/ignore-suggestions/${encodeURIComponent(id)}/frame.jpg`,
  add: (id: string) => call<{ suggestion: IgnoreSuggestion; zone: Zone }>("POST", `/api/ignore-suggestions/${encodeURIComponent(id)}/add`),
  dismiss: (id: string) => call<{ suggestion: IgnoreSuggestion }>("POST", `/api/ignore-suggestions/${encodeURIComponent(id)}/dismiss`),
};

// Mark incorrect (apps/server/src/feedback.ts, admins): the moment is hushed and look-alikes are hushed too (no push).
export const feedback = {
  incorrect: (id: string) => call<{ hush: unknown }>("POST", `/api/moments/${encodeURIComponent(id)}/incorrect`),
  correct: (id: string) => call<{ hush: unknown }>("POST", `/api/moments/${encodeURIComponent(id)}/correct`),
};

// Stars (apps/server/src/stars.ts): anyone who sees the camera; with offsite.important.starred the clip goes off-site.
export const stars = {
  set: (id: string, on: boolean) => call<{ starred: boolean }>(on ? "POST" : "DELETE", `/api/moments/${encodeURIComponent(id)}/star`).then((r) => r.starred),
};

// Off-site copies (apps/server/src/offsite.ts, admins): GET /api/offsite/status (docs/features-2026-12.md).
export interface OffsiteStatus {
  enabled: boolean;
  reason: string | null;
  bucket: string | null;
  prefix: string | null;
  keepDays: number;
  starredKeepDays: number;
  important: { alerts: boolean; people: boolean; starred: boolean };
  pending: number;
  lastSuccess: number | null;
  lastError: string | null;
  failuresLastHour: number;
  copies: { moments: number; parts: number; bytes: number };
  recent: { momentId: string; camera: string; start: number; parts: number; done: boolean; bytes: number; keptUntil: number; failing: boolean; starred: boolean }[];
}
export const offsite = {
  status: () => getJSON<OffsiteStatus>("/api/offsite/status"),
};

// Apple Home (apps/server/src/homekit.ts, admins): go2rtc's HomeKit cameras, their pairing, setup code and name.
export interface HomeKitCamera {
  id: string; // go2rtc stream
  name: string; // the name Apple Home offers when it's added
  camera: { id: string; name: string } | null;
  paired: number; // Apple devices paired (0 = ready to add)
  connected: number;
  setupCode: string | null; // only while unpaired
  setupUri: string | null; // X-HM://… for the QR code
}
export const homekit = {
  list: () => getJSON<{ cameras: HomeKitCamera[] }>("/api/homekit").then((r) => r.cameras),
  reset: (id: string) => call<{ cameras: HomeKitCamera[] }>("POST", `/api/homekit/${encodeURIComponent(id)}/reset`).then((r) => r.cameras),
  rename: (id: string, name: string) => call<{ cameras: HomeKitCamera[] }>("POST", `/api/homekit/${encodeURIComponent(id)}/name`, { name }).then((r) => r.cameras),
};

// Daily recap (apps/server/src/recap.ts; shape in docs/alerts-batch-a.md): one day in the house's time zone.
export interface RecapMoment {
  id: string;
  cameraId: string;
  cameraName: string;
  start: number;
  end: number | null;
  title: string;
  objects: string[];
  severity: "alert" | "detection";
  hushed: boolean;
  who?: string[];
  unusual?: { score: number; why: string };
  delivery?: { left: boolean; taken: boolean; description: string };
}
export interface Recap {
  day: string;
  timeZone: string;
  from: number;
  to: number;
  line: string;
  counts: { moments: number; people: number; deliveries: number; pickups: number; cars: number; animals: number; unusual: number; hushed: number; alarms: number; indoor: number };
  who: string[];
  cameras: { id: string; name: string; moments: number }[];
  moments: RecapMoment[];
}
export interface RecapSettings {
  on: boolean;
  at: string; // HH:MM, house time
}
export const recap = {
  day: (day?: string) => getJSON<Recap>(`/api/recap${day ? `?day=${encodeURIComponent(day)}` : ""}`),
  settings: () => getJSON<RecapSettings>("/api/recap/settings"),
  set: (s: Partial<RecapSettings>) => call<RecapSettings>("PUT", "/api/recap/settings", s),
};
