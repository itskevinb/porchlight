import path from "node:path";
import express, { type NextFunction, type Request, type Response, type Router } from "express";
import { z } from "zod";
import type { AskFn, LookSearch } from "./app.js";
import type { ApiKeyRecord, ApiKeyStore, Scope } from "./apikeys.js";
import { AskBusy } from "./asker.js";
import { Limiter } from "./auth.js";
import { routeOf, type AuditFn } from "./audit.js";
import type { CameraConfig } from "./config.js";
import type { Feedback } from "./feedback.js";
import { clientAddress, fromOutside } from "./homenet.js";
import { metrics } from "./metrics.js";
import { summarize, type Moment } from "./moments.js";
import { MAX_PAUSE_MINUTES, PauseBudget, type Pause } from "./pause.js";
import { ALARM_KINDS, HEALTH_VALUES, STATE_KINDS, type CameraState, type Presence, type PresenceEvent } from "./presence.js";
import { buildRecap, dayBounds, dayOf, validDay } from "./recap.js";
import { listSegments, playlist, REL, spans } from "./recordings.js";
import { SearchUnavailable } from "./search.js";
import type { StarStore } from "./stars.js";

// /api/v1: the documented, stable API (docs/api-design.md §6, §10, §11). Separate from the web app's own /api, which
// can change freely. Every route but the OpenAPI document needs an API key (apikeys.ts) as `Authorization: Bearer`,
// never in the query string. The key's cameras filter everything; a key works from outside the house (anything that came
// through Caddy) only when it was made to. Each route needs one scope (OPS below, which the OpenAPI document lists too).
//
// The owner's answers (2026-11-30, docs/api-design.md §9), held here:
// - No face names, ever: moments are built with names off (no `who`, the detector's title), Ask has no history tool.
//   A people:read scope can come later if an automation needs one.
// - Indoor cameras give state only (presence, health, pauses, alarms): no moments, pictures, footage, search or Ask.
// - Pictures follow the privacy masks: a camera with one gives no live frame and no recordings here (both unmasked);
//   moment pictures and clips are masked where they are made (detector, clips.ts).
// - Changes (control, pause, ask, search) are audit-logged one line each when answered, with what changed and the
//   status (refusals too); reads one line per key and route per 10 min.
// - A key's pause is alerts only and at most 24 h per camera per week: no key can stop a camera or delete footage.

// ---- schemas (the responses are built through them, and the OpenAPI document is generated from them) ----

const Check = z.enum(["verified", "unsure", "no_answer", "not_checked"]).describe(
  "verified / unsure = Claude's verdict; no_answer = Claude didn't answer within the timeout (5 s), present anyway; not_checked = a camera or label Claude doesn't check",
);
const KindState = z
  .object({
    on: z.boolean().describe("present now (including the hold after the last one left)"),
    since: z.number().nullable().describe("unix seconds: when it turned on (while on) or off; null = not since the app started"),
    moment: z.string().nullable().describe("the moment it is about (its page: <publicUrl>/moments/<id>)"),
    check: Check.nullable(),
    lastSeen: z.number().nullable().describe("unix seconds: now while in view, the last track's end while held"),
    clearAt: z.number().nullable().describe("unix seconds: while held after the last one left, when it clears"),
  })
  .describe("One kind on one camera");
const Health = z.enum(HEALTH_VALUES as unknown as [string, ...string[]]);
const CameraStateS = z.object({
  camera: z.string(),
  name: z.string(),
  indoor: z.boolean(),
  person: KindState,
  vehicle: KindState,
  animal: KindState,
  activity: KindState.describe("anything at all in view (same Claude gate, no zone)"),
  health: Health,
  smoke: KindState.optional().describe("only on cameras that listen for alarms: a smoke alarm heard (no Claude check; Porchlight's own urgent push is the real alert)"),
  co: KindState.optional().describe("only on cameras that listen for alarms: a CO alarm heard"),
});
export const StateResponse = z.object({ at: z.number(), cameras: z.array(CameraStateS) });
export const CamerasResponse = z.object({
  cameras: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      indoor: z.boolean(),
      streams: z.object({ tile: z.string(), full: z.string() }).describe("go2rtc stream names: rtsp://<porchlight>:8554/<name> (never the camera itself)"),
    }),
  ),
});
export const HealthResponse = z.object({ at: z.number(), cameras: z.array(z.object({ camera: z.string(), health: Health })) });
const PhoneResponse = z.object({
  state: z.enum(["home", "away", "unknown"]),
  lastConfirmedAt: z.iso.datetime().nullable().describe("Observation time, retained on expiry, null until confirmed"),
});
const ErrorS = z.object({ error: z.string() });
const PresenceEventS = z.object({ at: z.number(), camera: z.string(), kind: z.enum(STATE_KINDS as unknown as [string, ...string[]]), state: KindState });
const MomentEventS = z.object({
  at: z.number(),
  camera: z.string(),
  event: z.enum(["arrived", "left"]),
  moment: z.string(),
  label: z.string(),
  check: Check,
});
const HealthEventS = z.object({ at: z.number(), camera: z.string(), health: Health });
const AlarmEventS = z.object({ at: z.number(), camera: z.string(), kind: z.enum(ALARM_KINDS as unknown as [string, ...string[]]), state: KindState });


// ---- phase 2 (read) and 3 (control) schemas ----

const VerdictS = z.object({ status: z.enum(["verified", "hushed", "unsure"]), actual: z.string(), description: z.string() });
export const MomentS = z
  .object({
    id: z.string(),
    camera: z.string(),
    cameraName: z.string(),
    start: z.number().describe("unix seconds"),
    end: z.number().nullable().describe("unix seconds; null while it is still happening"),
    severity: z.enum(["alert", "detection"]),
    reviewed: z.boolean(),
    objects: z.array(z.string()),
    zones: z.array(z.string()),
    title: z.string().describe("never a person's name"),
    verdict: VerdictS.nullable().describe("Claude's check, or a Mark incorrect (status hushed); null while pending, or where Claude doesn't check. Hushed moments stay listed"),
    starred: z.boolean(),
    delivery: z.object({ left: z.boolean(), taken: z.boolean(), description: z.string() }).optional(),
    package: z.object({ state: z.enum(["waiting", "taken", "still_there"]), since: z.number(), until: z.number().optional() }).optional(),
    loiter: z.object({ seconds: z.number() }).optional(),
    unusual: z.object({ score: z.number(), why: z.string() }).optional(),
    crossed: z.array(z.string()).optional(),
    links: z
      .object({ page: z.string().nullable(), snapshot: z.string(), thumb: z.string(), clip: z.string() })
      .describe("page: the moment in the app (a person signs in); the others are /api/v1 paths (media:read)"),
  })
  .describe("A moment: what one camera saw while activity went on");
const ScoredMomentS = MomentS.extend({ score: z.number().describe("how well it matched, higher is better") });
export const MomentsResponse = z.object({ moments: z.array(MomentS) });
export const MomentResponse = z.object({ moment: MomentS });
export const ScoredResponse = z.object({ moments: z.array(ScoredMomentS) });
export const SummaryResponse = z.object({
  since: z.number(),
  total: z.number(),
  unreviewed: z.number(),
  hushed: z.number(),
  objects: z.record(z.string(), z.number()),
});
export const RecapResponse = z.object({
  day: z.string(),
  timeZone: z.string(),
  from: z.number(),
  to: z.number(),
  line: z.string().describe("the evening push's line: \"2 people, 1 delivery\""),
  counts: z.record(z.string(), z.number()),
  cameras: z.array(z.object({ id: z.string(), name: z.string(), moments: z.number() })),
  moments: z.array(
    z.object({
      id: z.string(),
      camera: z.string(),
      cameraName: z.string(),
      start: z.number(),
      end: z.number().nullable(),
      title: z.string(),
      objects: z.array(z.string()),
      severity: z.enum(["alert", "detection"]),
      hushed: z.boolean(),
      unusual: z.object({ score: z.number(), why: z.string() }).optional(),
      delivery: z.object({ left: z.boolean(), taken: z.boolean(), description: z.string() }).optional(),
    }),
  ),
});
export const SpansResponse = z.object({ spans: z.array(z.object({ start: z.number(), end: z.number() })) });
const PauseS = z.object({
  camera: z.string(),
  paused: z.enum(["watch", "alerts"]).nullable().describe("watch: not watched and not kept (only a home pause does that); alerts: recorded and listed, no pushes; null: not paused"),
  why: z.enum(["home", "timed"]).nullable().describe("home: the camera's pause while its people are home (resume can't lift it); timed: one made through the API"),
  until: z.number().nullable().describe("unix seconds when a timed pause ends by itself"),
  by: z.string().nullable(),
});
export const PausesResponse = z.object({ cameras: z.array(PauseS) });
export const PauseResponse = z.object({ pause: PauseS });
export const StarResponse = z.object({ starred: z.boolean() });
export const ReviewedResponse = z.object({ marked: z.number() });
export const HushResponse = z.object({ hush: z.object({ why: z.enum(["marked", "lookalike"]), score: z.number().optional() }).nullable() });
export const AskResponse = z.object({
  answer: z.string(),
  moments: z.array(MomentS).describe("the moments the answer cites; empty unless the key also has moments:read"),
  since: z.number(),
});

const SearchBody = z.object({ q: z.string().trim().min(2).max(200), camera: z.string().optional(), days: z.number().min(1).max(14).default(7) }).strict();
const ReviewedBody = z.object({ ids: z.array(z.string().regex(/^[A-Za-z0-9._-]{1,80}$/)).min(1).max(200) }).strict();
const PauseBody = z
  .object({ minutes: z.number().int().min(1).max(MAX_PAUSE_MINUTES) })
  .strict()
  .describe("No pushes for this camera that long; it is still watched, recorded and listed (a key can't stop a camera or delete footage). At most 24 h per camera in any 7 days, all keys together (429 says what's left). Smoke / CO alarms are never paused");
const AskBody = z.object({ question: z.string().trim().min(3).max(300) }).strict();

// ---- every route: method, path (OpenAPI style), scope, what it answers ----

type Body = { kind: "json"; schema: z.ZodType } | { kind: "binary"; type: string; description: string } | { kind: "sse" } | { kind: "m3u8" };
interface Op {
  method: "get" | "post" | "delete";
  path: string;
  scope: Scope;
  summary: string;
  ok: Body;
  query?: { name: string; description: string; required?: boolean }[];
  body?: z.ZodType;
}
const json = (schema: z.ZodType): Body => ({ kind: "json", schema });
const jpeg = (description: string): Body => ({ kind: "binary", type: "image/jpeg", description });

export const OPS: Op[] = [
  { method: "get", path: "/phone", scope: "phone:read", summary: "Selected phone, independent of alert settings", ok: json(PhoneResponse) },
  // phase 1: state:read
  { method: "get", path: "/cameras", scope: "state:read", summary: "The key's cameras", ok: json(CamerasResponse) },
  { method: "get", path: "/state", scope: "state:read", summary: "Who is at each camera now (and smoke / CO where a camera listens)", ok: json(StateResponse) },
  { method: "get", path: "/health", scope: "state:read", summary: "Camera health", ok: json(HealthResponse) },
  {
    method: "get",
    path: "/events",
    scope: "state:read",
    summary: "Live events (Server-Sent Events)",
    ok: { kind: "sse" },
    query: [
      { name: "cameras", description: "comma-separated camera ids (default: all of the key's)" },
      { name: "types", description: "comma-separated: presence, moment, health, alarm (default: all)" },
    ],
  },
  { method: "get", path: "/pauses", scope: "state:read", summary: "What is paused on each camera, why, and until when", ok: json(PausesResponse) },
  // phase 2: moments:read
  {
    method: "get",
    path: "/moments",
    scope: "moments:read",
    summary: "Moments, newest first (14 days; outdoor cameras)",
    ok: json(MomentsResponse),
    query: [
      { name: "after", description: "unix seconds: started at or after" },
      { name: "before", description: "unix seconds: started before" },
      { name: "camera", description: "one camera id" },
      { name: "label", description: "only moments with this object (person, car, dog, package...), hushed ones left out; or hushed: only those" },
      { name: "limit", description: "1-500, default 50" },
    ],
  },
  { method: "get", path: "/moments/{id}", scope: "moments:read", summary: "One moment", ok: json(MomentResponse) },
  { method: "get", path: "/moments/{id}/similar", scope: "moments:read", summary: "Moments that look like this one (visual search, 14 days)", ok: json(ScoredResponse) },
  {
    method: "get",
    path: "/summary",
    scope: "moments:read",
    summary: "Counts since a time: total, not yet seen, hushed, per object",
    ok: json(SummaryResponse),
    query: [{ name: "since", description: "unix seconds (at most 14 days back)", required: true }],
  },
  { method: "get", path: "/recap", scope: "moments:read", summary: "A day's recap (outdoor cameras, no names)", ok: json(RecapResponse), query: [{ name: "day", description: "YYYY-MM-DD in the house's time zone (default today)" }] },
  { method: "post", path: "/search", scope: "moments:read", summary: "Find moments by what they look like (\"a red pickup\")", ok: json(ScoredResponse), body: SearchBody },
  // phase 2: media:read
  { method: "get", path: "/moments/{id}/snapshot.jpg", scope: "media:read", summary: "The moment's picture", ok: jpeg("JPEG, privacy masks applied") },
  { method: "get", path: "/moments/{id}/thumb.jpg", scope: "media:read", summary: "The moment's close-up", ok: jpeg("JPEG") },
  { method: "get", path: "/moments/{id}/clip.mp4", scope: "media:read", summary: "The moment's clip", ok: { kind: "binary", type: "video/mp4", description: "MP4 with byte ranges, privacy masks applied" } },
  {
    method: "get",
    path: "/cameras/{id}/frame.jpeg",
    scope: "media:read",
    summary: "A live frame from Porchlight's restream (never the camera itself); none for a camera with a privacy mask",
    ok: jpeg("JPEG"),
    query: [{ name: "w", description: "320, 480, 640 or 960 (shared for 1.5 s by everyone asking); absent: full size" }],
  },
  // phase 2: recordings:read
  {
    method: "get",
    path: "/cameras/{id}/recordings",
    scope: "recordings:read",
    summary: "What is recorded: unbroken spans",
    ok: json(SpansResponse),
    query: [
      { name: "after", description: "unix seconds", required: true },
      { name: "before", description: "unix seconds (at most 7 days after `after`)", required: true },
    ],
  },
  {
    method: "get",
    path: "/cameras/{id}/vod.m3u8",
    scope: "recordings:read",
    summary: "An HLS playlist of the recording (segments: send the same Authorization header)",
    ok: { kind: "m3u8" },
    query: [
      { name: "start", description: "unix seconds", required: true },
      { name: "end", description: "unix seconds (at most 6 h after start)", required: true },
    ],
  },
  { method: "get", path: "/cameras/{id}/segments/{path}", scope: "recordings:read", summary: "One 10 s segment of a playlist", ok: { kind: "binary", type: "video/mp2t", description: "MPEG-TS" } },
  // phase 3: control
  { method: "post", path: "/moments/{id}/star", scope: "control", summary: "Star a moment (for the whole house)", ok: json(StarResponse) },
  { method: "delete", path: "/moments/{id}/star", scope: "control", summary: "Unstar it", ok: json(StarResponse) },
  { method: "post", path: "/moments/reviewed", scope: "control", summary: "Mark moments seen", ok: json(ReviewedResponse), body: ReviewedBody },
  { method: "post", path: "/moments/{id}/incorrect", scope: "control", summary: "Mark incorrect: hush it and its look-alikes (never deletes it)", ok: json(HushResponse) },
  { method: "post", path: "/moments/{id}/correct", scope: "control", summary: "Undo a Mark incorrect, or keep a look-alike as real", ok: json(HushResponse) },
  // phase 3: pause
  { method: "post", path: "/cameras/{id}/pause", scope: "pause", summary: "Pause a camera's alerts for 1 minute to 24 hours (24 h per camera per week at most)", ok: json(PauseResponse), body: PauseBody },
  { method: "post", path: "/cameras/{id}/resume", scope: "pause", summary: "End this camera's timed pause now (a home pause stays)", ok: json(PauseResponse) },
  // phase 3: ask
  { method: "post", path: "/ask", scope: "ask", summary: "Ask about what the cameras saw, in plain words (one Claude call; outdoor cameras, no names)", ok: json(AskResponse), body: AskBody },
];

/** "GET /moments/{id}": every route the router serves (the contract test walks the router against this). */
export const ROUTES = OPS.map((op) => `${op.method.toUpperCase()} ${op.path}`);

/** The OpenAPI 3.1 document: paths from OPS, schemas from zod. */
export function openapi() {
  const s = (x: z.ZodType) => z.toJSONSchema(x, { target: "draft-2020-12", io: "input", unrepresentable: "any" });
  const err = (description: string) => ({ description, content: { "application/json": { schema: s(ErrorS) } } });
  const errors = {
    "401": err("No key, or an unknown, revoked or expired one"),
    "403": err("The key lacks the scope, or works only from the house's network"),
    "429": err("Too many unknown keys from this address (or, for Ask, too many questions this hour)"),
  };
  const ok = (b: Body) => {
    if (b.kind === "json") return { description: "OK", content: { "application/json": { schema: s(b.schema) } } };
    if (b.kind === "binary") return { description: b.description, content: { [b.type]: { schema: { type: "string", format: "binary" } } } };
    if (b.kind === "m3u8") return { description: "HLS playlist; segment URIs are relative (segments/…)", content: { "application/vnd.apple.mpegurl": { schema: { type: "string" } } } };
    return {
      description:
        "text/event-stream. First `state` (as /state), then `presence`, `moment` (arrived / left), `health` and `alarm` as they happen; a `: ping` comment every 15 s. Reconnect any time: the first event is always the full state.",
      content: {
        "text/event-stream": {
          schema: { type: "string" },
          "x-events": { state: s(StateResponse), presence: s(PresenceEventS), moment: s(MomentEventS), health: s(HealthEventS), alarm: s(AlarmEventS) },
        },
      },
    };
  };
  const paths: Record<string, Record<string, unknown>> = {};
  for (const op of OPS) {
    const params = [
      ...[...op.path.matchAll(/\{(\w+)\}/g)].map((m) => ({ name: m[1], in: "path", required: true, schema: { type: "string" } })),
      ...(op.query ?? []).map((q) => ({ name: q.name, in: "query", required: !!q.required, schema: { type: "string" }, description: q.description })),
    ];
    paths[op.path] ??= {};
    paths[op.path][op.method] = {
      summary: op.summary,
      security: [{ apiKey: [] }],
      "x-scope": op.scope,
      ...(params.length ? { parameters: params } : {}),
      ...(op.body ? { requestBody: { required: true, content: { "application/json": { schema: s(op.body) } } } } : {}),
      responses: { "200": ok(op.ok), ...errors },
    };
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "Porchlight API",
      version: "1",
      description:
        "Presence, camera health, moments, pictures, recordings and a few controls. Keys: Settings → API and Home Assistant (admins), each with its scopes (x-scope on every operation) and cameras. Indoor cameras give state only; no route ever names a person.",
    },
    servers: [{ url: "/api/v1" }],
    components: { securitySchemes: { apiKey: { type: "http", scheme: "bearer", description: "pl_… key from Settings; never in a query string" } } },
    paths,
  };
}

// ---- the router ----

type Keyed = Request & { apiKey: ApiKeyRecord; apiCameras: Set<string> };

/** What the app hands the router (createApp builds it): moments without names, pictures, search and the stores. */
export interface V1Inner {
  moments: (q: { after?: number; before?: number; limit: number; camera?: string }, allowed: Set<string>) => Promise<Moment[]>;
  moment: (id: string, allowed: Set<string>) => Promise<Moment | null>;
  /** null = its close-up isn't indexed yet; absent = search off. Throws SearchUnavailable when the service is down. */
  similar?: (m: Moment, allowed: Set<string>) => Promise<(Moment & { score: number })[] | null>;
  search?: LookSearch;
  media: (res: Response, m: Moment, kind: "snapshot" | "thumb" | "clip") => Promise<unknown>;
  /** A frame of a go2rtc stream (never a camera), w = one of the fixed widths or null for full size. */
  frame: (stream: string, w: string | null) => Promise<Buffer | null>;
  /** The camera has a privacy mask (recordings and live frames are unmasked, so neither is served). */
  masked: (camera: string) => boolean;
  markReviewed: (ids: string[]) => Promise<void>;
  stars?: Pick<StarStore, "add" | "remove">;
  feedback?: Pick<Feedback, "mark" | "unmark" | "keepReal" | "hushOf">;
  ask?: AskFn;
}

export interface ApiV1Options {
  phone?: () => z.infer<typeof PhoneResponse>;
  store: ApiKeyStore;
  presence: Pick<Presence, "state" | "subscribe">;
  cameras: CameraConfig[];
  audit: AuditFn;
  /** Recordings (cameras with `record`) and the recap's day. */
  recordingsDir?: string;
  timeZone?: string;
  /** Moment page links (links.page): the app's public address. */
  publicUrl?: string;
  /** Timed pauses (pause.ts); absent = the pause routes answer 503. */
  pause?: Pick<Pause, "status" | "pauseFor" | "resume" | "leftMinutes">;
  unusualOn?: () => boolean;
  now?: () => number;
  heartbeatMs?: number;
}

const FRAME_WIDTHS = new Set(["320", "480", "640", "960"]);
const MOMENT_ID = /^[A-Za-z0-9._-]{1,80}$/;

/** The router, once the app hands over what it has (createApp calls this at its end). */
export function apiV1(o: ApiV1Options): (inner: V1Inner) => Router {
  return (inner) => buildRouter(o, inner);
}

function buildRouter(o: ApiV1Options, inner: V1Inner): Router {
  const now = o.now ?? (() => Date.now() / 1000);
  const r = express.Router();
  const misses = new Limiter(20, 15 * 60);
  const presenceIds = new Set(o.presence.state().map((s) => s.camera));
  const byId = new Map(o.cameras.map((c) => [c.id, c]));
  const doc = openapi();
  const base = (o.publicUrl ?? "").replace(/\/$/, "");
  const streams = new Map<string, Set<() => void>>(); // key id → its open event streams' closers
  o.store.onRevoke((id) => {
    for (const close of streams.get(id) ?? []) close();
  });

  r.get("/openapi.json", (_req, res) => {
    res.set("cache-control", "no-store").json(doc);
  });

  /** Bearer key → scope, network and audit. */
  const keyed = (scope: Scope) => (req: Request, res: Response, next: NextFunction) => {
    const ip = clientAddress(req) || "?";
    if (misses.blocked(ip)) {
      metrics.apiRequests.inc({ result: "limited" });
      return res.status(429).json({ error: "Too many unknown keys from this address: wait 15 minutes" });
    }
    const m = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization ?? ""));
    const key = m ? o.store.find(m[1]) : null;
    if (!key) {
      misses.fail(ip);
      metrics.apiRequests.inc({ result: "unknown_key" });
      return res.status(401).set("www-authenticate", 'Bearer realm="porchlight"').json({ error: "Unknown, revoked or expired API key (Authorization: Bearer pl_…)" });
    }
    // the route as asked (tokens taken out), segments as one line per camera: a playlist reads one every 10 s
    const route = routeOf(req.method, `/api/v1${req.path}`).replace(/\/segments\/.*$/, "/segments");
    const camera = /^\/cameras\/([a-z0-9_]+)\//.exec(req.path)?.[1];
    const line = (detail: string) => o.audit({ kind: "api", user: { id: `apikey:${key.id}`, name: `${key.name} (API key)` }, ip, detail, ...(camera && byId.has(camera) ? { camera } : {}) });
    // A change (anything but GET) is written once it is answered: what it did (the route's note) and the status, so a
    // refused one (403, 400, 404, 409, 429) never reads like one that happened. Never the body.
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.on("finish", () => {
        try {
          const note = typeof res.locals.auditNote === "string" ? ` (${res.locals.auditNote})` : "";
          line(`${route}${note} → ${res.statusCode}`);
        } catch {
          // outside any handler: a throw would end the process
        }
      });
    }
    // through the proxy or from an address that isn't private = from outside the house (the test /metrics uses)
    if (!key.remote && fromOutside(req)) {
      metrics.apiRequests.inc({ result: "refused" });
      return res.status(403).json({ error: "This key works only from the house's network" });
    }
    if (!key.scopes.includes(scope)) {
      metrics.apiRequests.inc({ result: "refused" });
      return res.status(403).json({ error: `This key doesn't have ${scope}` });
    }
    metrics.apiRequests.inc({ result: "ok" });
    o.store.touch(key, ip);
    if (req.method === "GET" || req.method === "HEAD") line(route);
    (req as Keyed).apiKey = key;
    (req as Keyed).apiCameras = new Set(key.cameras ? key.cameras.filter((c) => byId.has(c)) : o.cameras.map((c) => c.id));
    next();
  };

  const visible = (req: Request, rows: CameraState[]) => rows.filter((s) => (req as Keyed).apiCameras.has(s.camera));
  /** Cameras whose moments, pictures and footage this key may have: its cameras, indoor ones left out (state only). */
  const readable = (req: Request) => new Set([...(req as Keyed).apiCameras].filter((c) => !byId.get(c)?.indoor));
  const keyOf = (req: Request) => (req as Keyed).apiKey;

  /** Async routes: a dead search service goes to the app's one 503 (searchDown); anything else is logged, then 502. */
  const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch((err) => {
      if (err instanceof SearchUnavailable) return next(err);
      console.error(`[api] ${req.method} ${req.path}: ${err instanceof Error ? err.message : err}`);
      if (!res.headersSent) res.status(502).json({ error: "upstream unavailable" });
    });
  };

  const toV1 = (m: Moment): z.infer<typeof MomentS> => {
    const api = `/api/v1/moments/${encodeURIComponent(m.id)}`;
    return MomentS.parse({
      id: m.id,
      camera: m.cameraId,
      cameraName: m.cameraName,
      start: m.start,
      end: m.end,
      severity: m.severity,
      reviewed: m.reviewed,
      objects: m.objects,
      zones: m.zones,
      title: m.title,
      verdict: m.verdict ?? null,
      starred: !!m.starred,
      ...(m.delivery ? { delivery: m.delivery } : {}),
      ...(m.package ? { package: m.package } : {}),
      ...(m.loiter ? { loiter: m.loiter } : {}),
      ...(m.unusual ? { unusual: m.unusual } : {}),
      ...(m.crossed?.length ? { crossed: m.crossed } : {}),
      links: { page: base ? `${base}/moments/${encodeURIComponent(m.id)}` : null, snapshot: `${api}/snapshot.jpg`, thumb: `${api}/thumb.jpg`, clip: `${api}/clip.mp4` },
    });
  };
  const noStore = (res: Response) => res.set("cache-control", "no-store");
  const momentOr404 = async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const m = MOMENT_ID.test(id) ? await inner.moment(id, readable(req)) : null;
    if (!m) res.status(404).json({ error: "No such moment for this key" });
    return m;
  };
  const bad = (res: Response, e: z.ZodError) => res.status(400).json({ error: e.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") });

  // ---- phase 1: state:read ----

  r.get("/phone", keyed("phone:read"), (_req, res) => {
    res.set("cache-control", "no-store").json(PhoneResponse.parse(o.phone?.() ?? { state: "unknown", lastConfirmedAt: null }));
  });

  r.get("/cameras", keyed("state:read"), (req, res) => {
    const allowed = (req as Keyed).apiCameras;
    const body = CamerasResponse.parse({
      cameras: o.cameras.filter((c) => allowed.has(c.id)).map((c) => ({ id: c.id, name: c.name, indoor: c.indoor, streams: { tile: c.live.tile, full: c.live.full } })),
    });
    noStore(res).json(body);
  });

  r.get("/state", keyed("state:read"), (req, res) => {
    noStore(res).json(StateResponse.parse({ at: now(), cameras: visible(req, o.presence.state()) }));
  });

  r.get("/health", keyed("state:read"), (req, res) => {
    const rows = visible(req, o.presence.state()).map((s) => ({ camera: s.camera, health: s.health }));
    noStore(res).json(HealthResponse.parse({ at: now(), cameras: rows }));
  });

  r.get("/pauses", keyed("state:read"), (req, res) => {
    const cams = o.cameras.filter((c) => (req as Keyed).apiCameras.has(c.id));
    const rows = cams.map((c) => o.pause?.status(c.id) ?? { camera: c.id, paused: null, why: null, until: null, by: null });
    noStore(res).json(PausesResponse.parse({ cameras: rows }));
  });

  r.get("/events", keyed("state:read"), (req, res) => {
    const key = keyOf(req);
    const asked = typeof req.query.cameras === "string" ? new Set(req.query.cameras.split(",")) : null;
    const allowed = new Set([...(req as Keyed).apiCameras].filter((c) => presenceIds.has(c) && (!asked || asked.has(c))));
    const types = typeof req.query.types === "string" ? new Set(req.query.types.split(",")) : null;
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
    let id = 0;
    const send = (event: string, data: unknown) => res.write(`id: ${++id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send("state", { at: now(), cameras: o.presence.state().filter((s) => allowed.has(s.camera)) });
    // Revoking ends the stream at once (onRevoke above); a key that expires while a stream is open ends it here:
    // nothing more is sent after its expiry, and an idle stream closes at the next heartbeat.
    const live = () => {
      if (o.store.live(key)) return true;
      close();
      return false;
    };
    const unsubscribe = o.presence.subscribe((e: PresenceEvent) => {
      if (!allowed.has(e.camera) || (types && !types.has(e.type))) return;
      if (!live()) return;
      const { type, ...data } = e;
      send(type, data);
    });
    const ping = setInterval(() => live() && res.write(": ping\n\n"), o.heartbeatMs ?? 15_000);
    ping.unref?.();
    let open = true;
    const close = () => {
      if (!open) return;
      open = false;
      clearInterval(ping);
      unsubscribe();
      streams.get(key.id)?.delete(close);
      res.end();
    };
    if (!streams.has(key.id)) streams.set(key.id, new Set());
    streams.get(key.id)!.add(close);
    req.on("close", close);
  });

  // ---- phase 2: moments:read ----

  const ListQ = z.object({
    after: z.coerce.number().optional(),
    before: z.coerce.number().optional(),
    limit: z.coerce.number().int().min(1).max(500).default(50),
    camera: z.string().optional(),
    label: z.string().regex(/^[a-z_]{1,40}$/).optional(),
  });
  // the event files hold 14 days: a label filter counts the whole window before it slices (as the app's own list does)
  const ALL = 100_000;

  r.get(
    "/moments",
    keyed("moments:read"),
    wrap(async (req, res) => {
      const q = ListQ.safeParse(req.query);
      if (!q.success) return bad(res, q.error);
      const allowed = readable(req);
      if (q.data.camera && !allowed.has(q.data.camera)) return res.status(404).json({ error: "No such camera for this key" });
      const { label, limit, ...rest } = q.data;
      let ms = await inner.moments({ ...rest, limit: label ? ALL : limit }, allowed);
      if (label) ms = ms.filter((m) => (label === "hushed" ? m.verdict?.status === "hushed" : m.verdict?.status !== "hushed" && m.objects.includes(label))).slice(0, limit);
      noStore(res).json(MomentsResponse.parse({ moments: ms.map(toV1) }));
    }),
  );

  r.get(
    "/moments/:id",
    keyed("moments:read"),
    wrap(async (req, res) => {
      const m = await momentOr404(req, res);
      if (m) noStore(res).json(MomentResponse.parse({ moment: toV1(m) }));
    }),
  );

  r.get(
    "/moments/:id/similar",
    keyed("moments:read"),
    wrap(async (req, res) => {
      if (!inner.similar) return res.status(503).json({ error: "Search is off" });
      const m = await momentOr404(req, res);
      if (!m) return;
      const allowed = readable(req);
      const found = await inner.similar(m, allowed);
      if (!found) return res.status(409).json({ error: "This moment's close-up isn't indexed yet. Try again in a minute." });
      // the search service is asked for these cameras only; checked again here, so an indoor hit never leaves
      noStore(res).json(ScoredResponse.parse({ moments: found.filter((x) => allowed.has(x.cameraId)).map((x) => ({ ...toV1(x), score: x.score })) }));
    }),
  );

  r.get(
    "/summary",
    keyed("moments:read"),
    wrap(async (req, res) => {
      const q = z.object({ since: z.coerce.number().min(0) }).safeParse(req.query);
      if (!q.success) return bad(res, q.error);
      const since = Math.max(q.data.since, now() - 14 * 86400);
      noStore(res).json(SummaryResponse.parse({ since, ...summarize(await inner.moments({ after: since, limit: ALL }, readable(req))) }));
    }),
  );

  r.get(
    "/recap",
    keyed("moments:read"),
    wrap(async (req, res) => {
      const tz = o.timeZone ?? "UTC";
      const day = typeof req.query.day === "string" ? req.query.day : dayOf(now(), tz);
      if (!validDay(day)) return res.status(400).json({ error: "day: YYYY-MM-DD" });
      const { from, to } = dayBounds(day, tz);
      const allowed = readable(req);
      const cams = o.cameras.filter((c) => allowed.has(c.id));
      const ms = cams.length ? await inner.moments({ after: from, before: to, limit: ALL }, allowed) : [];
      const rc = buildRecap({ day, timeZone: tz, from, to, moments: ms, cameras: cams, unusualOn: o.unusualOn?.() });
      const { who: _who, moments, ...rest } = rc; // never names (the moments had none anyway)
      noStore(res).json(
        RecapResponse.parse({
          ...rest,
          moments: moments.map(({ who: _w, cameraId, ...m }) => ({ ...m, camera: cameraId })),
        }),
      );
    }),
  );

  r.post(
    "/search",
    keyed("moments:read"),
    wrap(async (req, res) => {
      if (!inner.search) return res.status(503).json({ error: "Search is off" });
      const b = SearchBody.safeParse(req.body ?? {});
      if (!b.success) return bad(res, b.error);
      const allowed = readable(req);
      if (b.data.camera && !allowed.has(b.data.camera)) return res.status(404).json({ error: "No such camera for this key" });
      const cams = b.data.camera ? [b.data.camera] : [...allowed];
      const found = (await inner.search(b.data.q, cams, b.data.days)).filter((x) => cams.includes(x.moment.cameraId));
      noStore(res).json(ScoredResponse.parse({ moments: found.map((x) => ({ ...toV1(x.moment), score: x.score })) }));
    }),
  );

  // ---- phase 2: media:read ----

  for (const kind of ["snapshot", "thumb", "clip"] as const) {
    r.get(
      `/moments/:id/${kind}.${kind === "clip" ? "mp4" : "jpg"}`,
      keyed("media:read"),
      wrap(async (req, res) => {
        const m = await momentOr404(req, res);
        if (m) await inner.media(res, m, kind);
      }),
    );
  }

  /** A camera this key may see pictures or footage of: outdoor, its own, not privacy-masked. Else answered, null. */
  const pictureCamera = (req: Request, res: Response): CameraConfig | null => {
    const c = byId.get(String(req.params.id));
    if (!c || !readable(req).has(c.id)) {
      res.status(404).json({ error: "No such camera for this key" });
      return null;
    }
    if (inner.masked(c.id)) {
      res.status(409).json({ error: "This camera has a privacy mask: its live picture and recordings aren't masked, so they aren't served here" });
      return null;
    }
    return c;
  };

  r.get(
    "/cameras/:id/frame.jpeg",
    keyed("media:read"),
    wrap(async (req, res) => {
      const c = pictureCamera(req, res);
      if (!c) return;
      const w = typeof req.query.w === "string" ? req.query.w : null;
      if (w !== null && !FRAME_WIDTHS.has(w)) return res.status(400).json({ error: "w: 320, 480, 640 or 960" });
      // small frames from the tile stream (a sub stream where there is one), full size from the full one
      const jpeg = await inner.frame(w && Number(w) <= 640 ? c.live.tile : c.live.full, w);
      if (!jpeg) return res.status(502).json({ error: "No frame from the restream" });
      res.set({ "content-type": "image/jpeg", "cache-control": "no-store" }).send(jpeg);
    }),
  );

  // ---- phase 2: recordings:read ----

  const recordedDir = (req: Request, res: Response): string | null => {
    const c = pictureCamera(req, res);
    if (!c) return null;
    if (!c.record || !o.recordingsDir) {
      res.status(404).json({ error: "This camera isn't recorded" });
      return null;
    }
    return path.join(o.recordingsDir, c.id);
  };

  r.get("/cameras/:id/recordings", keyed("recordings:read"), (req, res) => {
    const q = z.object({ after: z.coerce.number(), before: z.coerce.number() }).refine((x) => x.before > x.after && x.before - x.after <= 7 * 86400, "before after `after`, at most 7 days").safeParse(req.query);
    if (!q.success) return bad(res, q.error);
    const dir = recordedDir(req, res);
    if (!dir) return;
    noStore(res).json(SpansResponse.parse({ spans: spans(listSegments(dir, q.data.after, q.data.before)) }));
  });

  r.get("/cameras/:id/vod.m3u8", keyed("recordings:read"), (req, res) => {
    const q = z.object({ start: z.coerce.number(), end: z.coerce.number() }).refine((x) => x.end > x.start && x.end - x.start <= 6 * 3600, "end after start, at most 6 h").safeParse(req.query);
    if (!q.success) return bad(res, q.error);
    const dir = recordedDir(req, res);
    if (!dir) return;
    const segs = listSegments(dir, q.data.start, q.data.end).filter((s) => s.start >= q.data.start);
    if (!segs.length) return res.status(404).json({ error: "Nothing recorded then" });
    res.type("application/vnd.apple.mpegurl").set("cache-control", "no-store").send(playlist(segs));
  });

  r.get(/^\/cameras\/([a-z0-9_]+)\/segments\/(.+)$/, (req, res, next) => {
    req.params.id = String((req.params as Record<string, string>)[0]);
    keyed("recordings:read")(req, res, () => {
      const dir = recordedDir(req, res);
      if (!dir) return;
      const rel = String((req.params as Record<string, string>)[1]);
      if (!REL.test(rel)) return res.status(404).end();
      res.sendFile(path.join(dir, rel), { headers: { "content-type": "video/mp2t", "cache-control": "private, max-age=86400, immutable" } }, (err) => {
        if (err && !res.headersSent) res.status(404).end();
        else if (err) next(err);
      });
    });
  });

  // ---- phase 3: control (one audit line each) ----

  const by = (req: Request) => `${keyOf(req).name} (API key)`;

  r.post(
    "/moments/reviewed",
    keyed("control"),
    wrap(async (req, res) => {
      const b = ReviewedBody.safeParse(req.body ?? {});
      if (!b.success) return bad(res, b.error);
      const allowed = readable(req);
      const ids = (await Promise.all([...new Set(b.data.ids)].map((id) => inner.moment(id, allowed)))).filter((m): m is Moment => !!m).map((m) => m.id);
      res.locals.auditNote = `${ids.length} of ${b.data.ids.length}${ids.length ? `: ${ids.slice(0, 5).join(", ")}${ids.length > 5 ? ", …" : ""}` : ""}`;
      if (ids.length) await inner.markReviewed(ids);
      res.json(ReviewedResponse.parse({ marked: ids.length }));
    }),
  );

  for (const method of ["post", "delete"] as const) {
    r[method](
      "/moments/:id/star",
      keyed("control"),
      wrap(async (req, res) => {
        if (!inner.stars) return res.status(503).json({ error: "Stars aren't set up on this install" });
        const m = await momentOr404(req, res);
        if (!m) return;
        if (method === "post") inner.stars.add(m.id, { by: `apikey:${keyOf(req).id}`, camera: m.cameraId, start: m.start });
        else inner.stars.remove(m.id);
        res.json(StarResponse.parse({ starred: method === "post" }));
      }),
    );
  }

  r.post(
    "/moments/:id/incorrect",
    keyed("control"),
    wrap(async (req, res) => {
      if (!inner.feedback) return res.status(503).json({ error: "Mark incorrect isn't set up on this install" });
      const m = await momentOr404(req, res);
      if (!m) return;
      try {
        await inner.feedback.mark(m, by(req));
      } catch (err) {
        if (err instanceof Error && /close-up|detection/.test(err.message)) return res.status(409).json({ error: err.message });
        throw err;
      }
      res.json(HushResponse.parse({ hush: inner.feedback.hushOf(m.id) }));
    }),
  );

  r.post(
    "/moments/:id/correct",
    keyed("control"),
    wrap(async (req, res) => {
      if (!inner.feedback) return res.status(503).json({ error: "Mark incorrect isn't set up on this install" });
      const m = await momentOr404(req, res);
      if (!m) return;
      if (!inner.feedback.unmark(m.id)) inner.feedback.keepReal(m.id); // not a mark: a look-alike kept real
      res.json(HushResponse.parse({ hush: inner.feedback.hushOf(m.id) }));
    }),
  );

  // ---- phase 3: pause, alerts only (indoor cameras too: it only quiets pushes) ----

  const pauseCamera = (req: Request, res: Response): string | null => {
    const id = String(req.params.id);
    if (!byId.has(id) || !(req as Keyed).apiCameras.has(id)) {
      res.status(404).json({ error: "No such camera for this key" });
      return null;
    }
    if (!o.pause) {
      res.status(503).json({ error: "Pausing isn't set up on this install" });
      return null;
    }
    return id;
  };

  r.post("/cameras/:id/pause", keyed("pause"), (req, res) => {
    const b = PauseBody.safeParse(req.body ?? {});
    if (!b.success) return bad(res, b.error);
    const id = pauseCamera(req, res);
    if (!id) return;
    res.locals.auditNote = `alerts ${b.data.minutes} min`;
    let st;
    try {
      st = o.pause!.pauseFor(id, b.data.minutes, by(req));
    } catch (err) {
      if (!(err instanceof PauseBudget)) throw err;
      res.locals.auditNote = `alerts ${b.data.minutes} min asked, ${err.leftMinutes} min left this week`;
      return res.status(429).json({ error: err.message, leftMinutes: err.leftMinutes });
    }
    console.log(`[api] ${by(req)} paused ${id} alerts for ${b.data.minutes} min (${o.pause!.leftMinutes(id)} min left this week)`);
    res.json(PauseResponse.parse({ pause: st }));
  });

  r.post("/cameras/:id/resume", keyed("pause"), (req, res) => {
    const id = pauseCamera(req, res);
    if (!id) return;
    const before = o.pause!.status(id);
    const st = o.pause!.resume(id);
    res.locals.auditNote = before.why === "timed" ? (st.why === "home" ? "timed pause ended, home pause stays" : "timed pause ended") : st.why === "home" ? "home pause stays" : "nothing to end";
    console.log(`[api] ${by(req)} resumed ${id}${st.why === "home" ? " (still paused: its people are home)" : ""}`);
    res.json(PauseResponse.parse({ pause: st }));
  });

  // ---- phase 3: ask (Claude; capped per hour for all keys together: api.askPerHour) ----

  r.post(
    "/ask",
    keyed("ask"),
    wrap(async (req, res) => {
      if (!inner.ask) return res.status(503).json({ error: "Ask is off for the API (no Claude key, or api.askPerHour is 0)" });
      const b = AskBody.safeParse(req.body ?? {});
      if (!b.success) return bad(res, b.error);
      try {
        const allowed = readable(req);
        // no outdoor camera: nothing to ask about, so no Claude call and none of the hour's questions spent
        if (!allowed.size) return res.status(404).json({ error: "This key has no outdoor cameras to ask about (indoor cameras give state only)" });
        const a = await inner.ask(b.data.question, [...allowed]);
        metrics.asks.inc({ result: "answered" });
        // the cited moments themselves only with moments:read: ask alone gives the answer, not the moment log
        const moments = keyOf(req).scopes.includes("moments:read") ? a.moments.filter((m) => allowed.has(m.cameraId)).map(toV1) : [];
        res.json(AskResponse.parse({ answer: a.answer, moments, since: a.since }));
      } catch (err) {
        if (err instanceof AskBusy) {
          metrics.asks.inc({ result: "limited" });
          return res.status(429).json({ error: err.message });
        }
        metrics.asks.inc({ result: "failed" });
        throw err;
      }
    }),
  );

  r.use((_req, res) => res.status(404).json({ error: "No such /api/v1 path (see /api/v1/openapi.json)" }));
  return r;
}
