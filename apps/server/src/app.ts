import express, { type NextFunction, type Request, type Response } from "express";
import { existsSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { Config } from "./config.js";
import { countedBy, summarize, type Moment } from "./moments.js";
import type { Media, MomentSource } from "./source.js";
import type { DeliveryStore } from "./deliveries.js";
import { CameraZones, type ZoneStore } from "./zones.js";
import { privacyPolygons } from "./privacy.js";
import type { VerdictStore } from "./verdicts.js";
import { AskBusy, type HistoryFn, type LookFn } from "./asker.js";
import { aboutBuild } from "./about.js";
import { appIds, authRoutes, camerasFor, Limiter, readCookie, relatedOrigins, requireSession, type AuthStore, type Authed, type User } from "./auth.js";
import { pushClipRoute, pushImageRoute, type PushStore } from "./push.js";
import { isAdmin } from "./admin.js";
import type { Router } from "express";
import { metrics, render } from "./metrics.js";
import { securityHeaders } from "./headers.js";
import { listSegments, mediaTime, playlist, REL, runs, spans } from "./recordings.js";
import { SearchUnavailable, type SearchFn } from "./search.js";
import { FaceError, FacesUnavailable, titleWithNames, type FaceService } from "./faces.js";
import { historySync, type History } from "./history.js";
import type { Feedback } from "./feedback.js";
import { offStatus, type Offsite, type OffsiteStatus } from "./offsite.js";
import { appTimeZone } from "./site.js";
import { starRoutes, type StarStore } from "./stars.js";
import { CLOUDFLARE_SETTING, clientAddress, fromCloudflare, fromOutside as outsideTheHouse, LAN_SETTING, lanAddresses, proxyTrust, type HomeNet } from "./homenet.js";
import { originCheck } from "./origin.js";
import { AddedStore, streamsOf } from "./camerasetup.js";
import { eraseRequest, type DeletedStore, type EraseRequest } from "./deleted.js";
import { dropClips } from "./clips.js";
import { pipeUpstream } from "./passthrough.js";
import { shareRoutes, type ShareStore } from "./shares.js";
import { auditOf, auditRequests, noAudit, type AuditFn } from "./audit.js";
import type { V1Inner } from "./apiv1.js";

const ID = /^[A-Za-z0-9._-]{1,80}$/;
const FRAME_WIDTHS = new Set(["320", "480", "640", "960"]);

async function fetchFrame(url: string): Promise<Buffer | null> {
  const r = await fetch(url, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
  if (!r?.ok) return null;
  return Buffer.from(await r.arrayBuffer());
}

/** Recent frames by key: a request inside the window (or while one is on its way) shares that frame. */
export class FrameCache {
  private entries = new Map<string, { at: number; frame: Promise<Buffer | null> }>();
  constructor(private ttlMs: number, private now = () => Date.now()) {}
  get(key: string, load: () => Promise<Buffer | null>): Promise<Buffer | null> {
    const e = this.entries.get(key);
    if (e && this.now() - e.at < this.ttlMs) return e.frame;
    const frame = load().catch(() => null);
    this.entries.set(key, { at: this.now(), frame });
    // a failure isn't kept: the next request tries again
    void frame.then((f) => !f && this.entries.get(key)?.frame === frame && this.entries.delete(key));
    return frame;
  }
}

export type AskFn = (question: string, cameraIds?: string[], clock12?: boolean) => Promise<{ answer: string; moments: Moment[]; considered: number; since: number }>;
export type LookSearch = (text: string, cameras: string[], days?: number) => Promise<{ moment: Moment; score: number }[]>;

/** What createApp is built from: the config and moments, then every optional part this install has. */
export interface AppParts {
  config: Config;
  source: MomentSource;
  verdicts?: VerdictStore;
  /** maxPerHour: this Ask's own hourly cap (absent = ask.maxPerHour); /api/v1 makes a second one, without names. */
  makeAsk?: (moments: (after: number, cameras: Set<string>) => Promise<Moment[]>, look?: LookFn, history?: HistoryFn, maxPerHour?: number) => AskFn;
  zones?: ZoneStore;
  deliveries?: DeliveryStore;
  search?: SearchFn;
  auth?: AuthStore;
  push?: { store: PushStore; router: Router; report: (token: string, state: "home" | "away") => boolean };
  setup?: Record<string, Router>; // admin settings routers by path (camerasetup.ts, site.ts): admin-only, checked inside
  faces?: FaceService;
  history?: History;
  feedback?: Feedback;
  offsite?: Pick<Offsite, "of"> & { status?: () => OffsiteStatus };
  stars?: StarStore; // starred moments (stars.ts): POST/DELETE /api/moments/:id/star
  home?: HomeNet;
  /** More flags on every moment the app hands out (unusual, known car, loitering...): each returns the moment, changed or not. */
  decorators?: ((m: Moment) => Moment)[];
  deletes?: {
    store: DeletedStore;
    erase: (r: EraseRequest) => void; // queue for the eraser (systemd) or erase now (Docker)
    forgetOffsite?: (id: string) => void;
  };
  shares?: { store: ShareStore; audit?: AuditFn }; // used only with config.shares.enabled
  /** The audit log (audit.ts): sign-ins, watching, settings changes; the same fn goes to the parts that share clips. */
  audit?: AuditFn;
  /** /api/v1 (apiv1.ts): API keys, not sessions, so it is mounted ahead of the session check. Absent = off. Built at
   *  the end of createApp from what the app has (moments without names, pictures, search...): `inner`. */
  v1?: (inner: V1Inner) => Router;
  /** Home Assistant over MQTT is set up (homeassistant.ts): Settings shows its page even with the API off. */
  homeAssistant?: boolean;
}

export function createApp(parts: AppParts) {
  const { config, source, verdicts, makeAsk, zones, deliveries, search, auth, push, setup, faces, history, feedback, offsite, stars, home, deletes, decorators } = parts;
  const sharesOn = !!config.shares?.enabled && !!parts.shares;
  const audit = parts.audit ?? noAudit;
  const note = auditOf(audit);
  const app = express();
  app.disable("x-powered-by");
  app.use(securityHeaders({ reportOnly: config.csp === "report-only" }));
  const trust = proxyTrust(config.auth?.trustProxy ?? "loopback");
  const lan = lanAddresses(config.auth?.lan);
  for (const n of [...trust.notes, ...lan.notes]) console.warn(`[auth] ${n}`);
  app.set("trust proxy", trust.trust);
  app.set(LAN_SETTING, lan.isLan);
  app.set(CLOUDFLARE_SETTING, !!config.auth?.cloudflare);
  // A proxy that isn't trusted: cookies lose Secure, HSTS is off and every client shares one address (HTTP-17). A
  // Cloudflare header that doesn't count: auth.cloudflare off, or the hop isn't one of Cloudflare's addresses (2.1).
  // Each said once.
  const said = new Set<string>();
  const once = (key: string, line: string) => {
    if (said.has(key)) return;
    said.add(key);
    console.warn(line);
  };
  app.use((req, _res, next) => {
    const trusted = (app.get("trust proxy fn") as (a: string, i: number) => boolean)(req.socket.remoteAddress ?? "", 0);
    if (req.headers["x-forwarded-for"] && !trusted)
      once("proxy", `[auth] X-Forwarded-For from ${req.socket.remoteAddress}, which auth.trustProxy doesn't trust: add it if it is your proxy (Docker: docker/README.md, "Behind a reverse proxy")`);
    else if (req.headers["cf-connecting-ip"] && trusted && req.ip !== req.socket.remoteAddress) {
      if (!config.auth?.cloudflare && fromCloudflare(req.ip ?? ""))
        once("cf-off", `[auth] requests come through Cloudflare (${req.ip}) but auth.cloudflare is off: every visitor counts as a Cloudflare address. Turn it on if Cloudflare is in front of your proxy`);
      else if (config.auth?.cloudflare && !fromCloudflare(req.ip ?? ""))
        once("cf-range", `[auth] CF-Connecting-IP from ${req.ip}, which isn't one of Cloudflare's addresses: ignored (a direct visitor, or a new Cloudflare range: see homenet.ts)`);
    }
    next();
  });
  // Content-policy reports: one log line each, a few per minute at most. Cloudflare's analytics beacon is injected by
  // the proxy in front of some installs, not by this app; blocking it is intended, so it isn't logged.
  const cspReports = new Limiter(30, 600);
  app.post("/api/csp-report", express.json({ type: ["application/csp-report", "application/json", "application/reports+json"], limit: "8kb" }), (req, res) => {
    const ip = clientAddress(req) || "?"; // req.ip is a Cloudflare edge address for everything from outside (HTTP-5)
    if (!cspReports.blocked(ip)) {
      cspReports.fail(ip);
      const r = (req.body?.["csp-report"] ?? req.body) as Record<string, unknown>;
      const blocked = String(r?.["blocked-uri"] ?? "?");
      if (!blocked.startsWith("https://static.cloudflareinsights.com/")) console.log(`[csp] ${String(r?.["violated-directive"] ?? r?.["effective-directive"] ?? "?")} blocked ${blocked} on ${String(r?.["document-uri"] ?? "?")}`);
    }
    res.status(204).end();
  });
  // Changes only from our own pages (origin.ts): every non-GET request and the live-view socket (upgrade.ts). Not the
  // two kinds of caller that carry no cookie and may send any Origin: the phones' presence links (Shortcuts,
  // MacroDroid) and the sign-in peers' servers (a bearer token).
  const originOk = originCheck([...(config.auth?.origins ?? []), config.auth?.publicUrl, config.notify?.publicUrl]);
  app.use((req, res, next) => {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();
    if (/^\/api\/(presence|auth\/peer)\//.test(req.path) || originOk(req)) return next();
    res.status(403).json({ error: "This request didn't come from Porchlight's own page" });
  });
  app.use(express.json({ limit: "16kb" }));
  // Settings changes into the audit log: route and ids once the answer is a success, never the body (audit.ts)
  if (parts.audit) app.use(auditRequests(parts.audit, auth ? (req) => auth.session(readCookie(req.headers.cookie))?.user : undefined));

  const byId = new Map(config.cameras.map((c) => [c.id, c]));

  /** names false: no face names (`who`, and the title as the detector's moment has it): /api/v1 hands out no names. */
  function withVerdict(m: Moment, names = true): Moment {
    return decorate(checked(m, names));
  }

  // A decorator that throws leaves the moment as it was: a flag is never worth a 500 on the moment list.
  function decorate(m: Moment): Moment {
    for (const d of decorators ?? []) {
      try {
        m = d(m);
      } catch (err) {
        console.error(`[app] decorator failed on ${m.id}: ${err instanceof Error ? err.message : err}`);
      }
    }
    return m;
  }

  function checked(m: Moment, names = true): Moment {
    // the verifier's list of alert tracks (verifier.ts personDue) stays on the server: never in a moment sent out
    if (m.alertTracks) {
      m = { ...m };
      delete m.alertTracks;
    }
    const off = offsite?.of(m.id);
    if (off) m = { ...m, offsite: off };
    if (stars?.has(m.id)) m = { ...m, starred: true };
    const v = verdicts?.get(m.id);
    const d = deliveries?.get(m.id);
    if (d?.status === "done" && (d.left || d.taken)) {
      m = {
        ...m,
        title: d.left ? "Package delivered" : "Package picked up",
        objects: ["package", ...m.objects.filter((o) => o !== "package")],
        delivery: { left: d.left, taken: d.taken, description: d.description },
      };
    }
    const who = names && faces && byId.get(m.cameraId)?.faces ? faces.who(m.eventIds) : [];
    if (who.length && !m.delivery) m = { ...m, who, title: titleWithNames(m.title, who) };
    else if (who.length) m = { ...m, who };
    // Marked incorrect by an admin, or a look-alike of one (feedback.ts): hushed whatever Claude said
    const hush = feedback?.hushOf(m.id);
    // passing by or at the door says nothing about a thing that isn't a person (rule 6: no flag on a fake)
    if (m.approach && (hush || v?.status === "hushed")) {
      m = { ...m };
      delete m.approach;
    }
    if (hush) return { ...m, verdict: { status: "hushed", actual: hush.why === "marked" ? "marked_incorrect" : "looks_like_marked", description: v && v.status !== "failed" ? v.description : "" } };
    if (!v || v.status === "failed") return m;
    return { ...m, verdict: { status: v.status, actual: v.actual, description: v.description } };
  }

  const allIds = config.cameras.map((c) => c.id);
  /** Cameras the signed-in person may see (all with auth off). Everything camera-shaped goes through this. */
  const seen = (req: Request): Set<string> => camerasFor((req as Authed).user, allIds);
  const admin = (req: Request) => isAdmin(auth, req);

  // go2rtc stream name -> camera, so live view and frames follow the same per-person access.
  const streamCamera = new Map<string, string>();
  for (const c of config.cameras) for (const s of [c.live.tile, c.live.full, c.record?.stream, c.detect?.stream]) if (s) streamCamera.set(s, c.id);
  // Cameras added in the app but not running in this process yet (Settings → Cameras shows a frame while it applies).
  const addedStore = new AddedStore(config.stateDir);
  const addedStreams = (): Set<string> => {
    try {
      return new Set(addedStore.read().cameras.flatMap((a) => Object.values(streamsOf(a)).filter((x): x is string => !!x)));
    } catch {
      return new Set();
    }
  };
  /**
   * May this user watch go2rtc stream `src`? Only stream names this install defines, admins included: go2rtc dials any
   * URL it is handed as src (a second client wedges the porch_cam camera: rule 1, HTTP-4). Cameras' streams follow the
   * person's cameras; streams of cameras still being added: admins only.
   */
  const canWatch = (user: User | undefined, src: string | null): boolean => {
    if (!src) return false;
    const cam = streamCamera.get(src);
    if (cam) return !auth || camerasFor(user, allIds).has(cam);
    return (!auth || !!user?.admin) && addedStreams().has(src);
  };

  async function moments(q: { after?: number; before?: number; limit: number; camera?: string }, allowed: Set<string>, names = true): Promise<Moment[]> {
    const cameras = (q.camera ? [byId.get(q.camera)!] : config.cameras).filter((c) => allowed.has(c.id));
    if (!cameras.length) return [];
    return (await source.list({ after: q.after, before: q.before, limit: q.limit, cameras })).map((m) => withVerdict(m, names));
  }

  // History (history.ts): kept in step with the moments; the event files cover 14 days, the sync stays inside that.
  const HISTORY_WINDOW_DAYS = 13;
  const syncHistory = history
    ? historySync({ history, moments: (after) => moments({ after, limit: 100_000 }, new Set(allIds)), windowDays: HISTORY_WINDOW_DAYS, log: console.error })
    : async () => {};

  async function oneMoment(id: string, allowed: Set<string>, names = true): Promise<Moment | null> {
    if (!ID.test(id)) return null;
    const m = await source.get(id);
    return m && allowed.has(m.cameraId) ? withVerdict(m, names) : null;
  }

  async function send(res: Response, media: Media, type: string, cache: string) {
    if (!media) return res.status(404).end();
    if ("response" in media) return pipe(res, media.response, cache);
    res.sendFile(media.file, { headers: { "content-type": type, "cache-control": cache } }, (err) => {
      if (err && !res.headersSent) res.status(404).end();
    });
  }

  const pipe = (res: Response, upstream: globalThis.Response, cache?: string) => pipeUpstream(res, upstream, cache);

  const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response, next: NextFunction) => {
    fn(req, res).catch((err) => {
      if (err instanceof SearchUnavailable) return next(err); // answered by searchDown (below), like every other route
      console.error(req.method, req.path, err instanceof Error ? err.message : err);
      if (!res.headersSent) res.status(502).json({ error: "upstream unavailable" });
    });
  };

  app.get("/healthz", (_req, res) => {
    res.json({ ok: true });
  });

  // Prometheus and the watchdog's inside agent ask the LAN address directly; anything that came through Caddy
  // (X-Forwarded-For) or from an address that isn't private (a port forward, IPv6: no header) is from outside and gets
  // neither the metrics nor which cameras are recording (SEC-6, public review 2.3).
  const fromOutside = (req: Request) => !!auth && outsideTheHouse(req);
  app.get("/metrics", (req, res) => {
    if (fromOutside(req)) return res.status(404).end();
    res.type("text/plain; version=0.0.4").send(render());
  });

  // Outcome health per recorded camera (homelab-watchdog's inside agent: json_min on cameras.<id>.ok, asked at the LAN
  // address, never through Caddy). The public probe uses /healthz.
  app.get("/api/health", (req, res) => {
    if (fromOutside(req)) return res.status(404).end();
    const now = Date.now() / 1000;
    const cameras: Record<string, { ok: number; newest_segment_age_s: number | null }> = {};
    for (const c of config.cameras) {
      if (!c.record) continue;
      const segs = listSegments(path.join(config.recordingsDir, c.id), now - 600, now + 60);
      const newest = segs.length ? segs[segs.length - 1].start + segs[segs.length - 1].duration : null;
      const age = newest === null ? null : Math.max(0, Math.round(now - newest));
      cameras[c.id] = { ok: age !== null && age < 120 ? 1 : 0, newest_segment_age_s: age };
    }
    res.json({ cameras });
  });

  // The documented API (apiv1.ts): its own keys (Authorization: Bearer), never a session cookie. Its routes are added
  // at the end (they use what the app builds below); mounted here, ahead of the session check.
  const v1Mount = express.Router();
  if (parts.v1) app.use("/api/v1", v1Mount);

  // Sign-in (auth.ts): its own routes, then everything else under /api and /go2rtc needs a session.
  // Open: the web app's files (it shows the sign-in page), /healthz, /api/health and /metrics above.
  // Home/away from the phone's own automation (iPhone Shortcuts, Android MacroDroid): the personal link is the secret.
  // POST <link>/home or <link>/away; bad links are rate-limited per address.
  if (push) {
    const misses = new Limiter(20, 15 * 60);
    app.post("/api/presence/:token/:state", (req, res) => {
      const state = req.params.state;
      const ip = clientAddress(req) || "?"; // not req.ip: a Cloudflare edge address shared by strangers (HTTP-5)
      if (misses.blocked(ip)) return res.status(429).json({ error: "too many tries" });
      if ((state !== "home" && state !== "away") || !push.report(String(req.params.token), state)) {
        misses.fail(ip);
        return res.status(404).json({ error: "unknown link" });
      }
      res.json({ ok: true, state });
    });
  }

  // Notification pictures: fetched by the phone's OS without a session, so they carry an hour-long signature instead.
  if (push) {
    app.get(
      "/api/push/image/:id",
      wrap(pushImageRoute(push.store, async (id, res, track) => {
        const m = await oneMoment(id, new Set(allIds));
        if (!m) return res.status(404).end();
        // a push about another of its tracks (a person who joined a car's moment) shows that track's picture
        const about = track && m.eventIds.includes(track) ? { ...m, key: track } : m;
        await send(res, await source.media(about, "snapshot"), "image/jpeg", "private, max-age=3600");
      })),
    );
    // The iPhone app's notification plays the moment's clip (its content extension), signed the same way
    app.get(
      "/api/push/clip/:id",
      wrap(pushClipRoute(push.store, async (id, res) => {
        const m = await oneMoment(id, new Set(allIds));
        if (!m) return res.status(404).end();
        await send(res, await source.media(m, "clip"), "video/mp4", m.end === null ? "no-store" : "private, max-age=300");
      })),
    );
  }

  // Shared links (shares.ts): /s/<token> needs no session, the admins' /api/shares does (mounted below)
  const shares = sharesOn
    ? shareRoutes({
        store: parts.shares!.store,
        audit: parts.shares!.audit ?? audit, // the install's audit log unless the caller gave its own
        cameras: () => config.cameras,
        publicUrl: config.notify?.publicUrl ?? config.auth?.publicUrl,
        // the public page never names anyone: the title as the detector's moment has it, before faces add names
        moment: async (id) => {
          const m = await oneMoment(id, new Set(allIds));
          if (!m?.who) return m;
          const { who: _who, ...rest } = m;
          return m.delivery ? rest : { ...rest, title: (await source.get(id))?.title ?? "Activity" };
        },
        serve: async (res, m, kind, cache) => send(res, await source.media(m, kind), kind === "clip" ? "video/mp4" : "image/jpeg", cache),
        dropCached: (s) => dropClips(s.camera, Math.floor(s.start - 3), Math.ceil(s.end + 3)),
        isAdmin: admin,
        timeZone: config.ask.timeZone,
      })
    : null;
  if (shares) app.use("/s", shares.pub);

  // This build's version and source address (AGPL-3.0 section 13), open like the web shell: the sign-in page links it.
  const about = aboutBuild();
  app.get("/api/about", (_req, res) => {
    res.set("cache-control", "no-cache").json({ ...about, licence: "AGPL-3.0" });
  });

  if (auth && config.auth) {
    const peers = (config.auth.peers ?? []).filter((p): p is typeof p & { token: string } => !!p.token);
    // WebAuthn related origins: the other family apps whose sign-in pages may use this site's passkeys.
    app.get("/.well-known/webauthn", (_req, res) => {
      const origins = relatedOrigins(peers);
      if (!origins.length) return res.status(404).json({ error: "none" });
      res.setHeader("Cache-Control", "public, max-age=300");
      res.type("application/json").send(JSON.stringify({ origins }));
    });
    // iOS: the family apps' own iPhone apps (the photo app) may use these passkeys. Apple fetches this through its CDN.
    app.get("/.well-known/apple-app-site-association", (_req, res) => {
      const apps = [...new Set([...(config.auth!.apps ?? []), ...appIds(peers)])];
      if (!apps.length) return res.status(404).json({ error: "none" });
      res.setHeader("Cache-Control", "public, max-age=300");
      res.type("application/json").send(JSON.stringify({ webcredentials: { apps } }));
    });
    app.use("/api/auth", authRoutes({ store: auth, rpId: config.auth.rpId, origins: config.auth.origins, publicUrl: config.auth.publicUrl, cameras: allIds, peers, audit, timeZone: appTimeZone(config.ask.timeZone) }));
    app.use(["/api", "/go2rtc"], requireSession(auth));
  }
  if (push) app.use("/api/push", push.router);
  if (shares) app.use("/api/shares", shares.api);
  // Mark incorrect / undo (admins): POST /api/moments/:id/incorrect | /correct
  if (feedback) app.use("/api/moments", feedback.router((req, id) => oneMoment(id, seen(req)), admin));
  // Star / unstar (anyone who sees the camera): POST|DELETE /api/moments/:id/star
  if (stars) app.use("/api/moments", starRoutes(stars, (req, id) => oneMoment(id, seen(req))));
  // Off-site copies (admins): on or off and why, what is in the bucket, recent copies and failures
  app.get("/api/offsite/status", (req, res) => {
    if (!admin(req)) return res.status(403).json({ error: "Only an admin can see off-site copies" });
    res.set("cache-control", "no-store").json(offsite?.status?.() ?? offStatus("not set up on this install", config.offsite));
  });
  for (const [p, r] of Object.entries(setup ?? {})) app.use(p, r);

  // Per-person cameras: anything under /api/cameras/<id> (zones, recordings, playback, segments) is 404 for others.
  app.use("/api/cameras/:id", (req, res, next) => {
    if (!seen(req).has(String(req.params.id))) return res.status(404).json({ error: "not found" });
    next();
  });

  // What this install can do, for the app to show or explain (Ask and Claude checks need the owner's API key).
  app.get("/api/features", (_req, res) => {
    res.json({ claude: !!makeAsk, search: !!visualSearch, faces: !!faces && config.cameras.some((c) => c.faces), history: !!history, shares: sharesOn, api: !!parts.v1, homeAssistant: !!parts.homeAssistant });
  });

  // Where this request came from, for the Now page's Auto tiles (homenet.ts). Unknown (no home check) = away.
  app.get("/api/where", (req, res) => {
    res.set("cache-control", "no-store").json({ home: home?.atHome(req) ?? false });
  });

  // Camera status for the iPhone app's widget (signed in, cameras this person sees): for recorded cameras, how old
  // the newest recorded second is (the same outcome as /api/health, which is LAN-only and sessionless).
  app.get("/api/camera-status", (req, res) => {
    const allowed = seen(req);
    const now = Date.now() / 1000;
    res.set("cache-control", "no-store").json({
      cameras: config.cameras.filter((c) => allowed.has(c.id)).map((c) => {
        if (!c.record) return { id: c.id, recorded: false, ok: null, newestAge: null };
        const segs = listSegments(path.join(config.recordingsDir, c.id), now - 600, now + 60);
        const last = segs[segs.length - 1];
        const age = last ? Math.max(0, Math.round(now - (last.start + last.duration))) : null;
        // events-only cameras record only around activity: a quiet camera isn't a broken one
        const ok = c.record.eventsOnly ? null : age !== null && age < 120;
        return { id: c.id, recorded: true, eventsOnly: !!c.record.eventsOnly, ok, newestAge: age };
      }),
    });
  });

  app.get("/api/cameras", (req, res) => {
    const allowed = seen(req);
    res.json({
      cameras: config.cameras.filter((c) => allowed.has(c.id)).map((c) => ({
        id: c.id, name: c.name, tile: c.live.tile, full: c.live.full, indoor: c.indoor, recorded: Boolean(c.record),
        detect: c.detect?.stream ?? null, // the stream zones are drawn on (what the detector sees)
        faces: c.faces,
        privacy: zones ? privacyPolygons(zones.get(c.id)) : [], // the app blacks these out over live view (an overlay)
      })),
    });
  });

  const ListQuery = z.object({
    after: z.coerce.number().optional(),
    before: z.coerce.number().optional(),
    limit: z.coerce.number().int().min(1).max(2000).default(50),
    camera: z.string().optional(),
    label: z.string().max(40).optional(), // only what a summary chip counted (an object label, or "hushed")
  });

  // A window reaches back at most as far as the detector's event files (14 days; "since you last looked" after a long
  // absence asks for all of it). The source builds the whole window before slicing, so counting it all costs no more.
  const ALL = 100_000;

  app.get(
    "/api/moments",
    wrap(async (req, res) => {
      const q = ListQuery.safeParse(req.query);
      if (!q.success || (q.data.camera && !byId.has(q.data.camera))) return res.status(400).json({ error: "bad query" });
      const { label, ...rest } = q.data;
      if (!label) return res.json({ moments: await moments(rest, seen(req)) });
      const all = await moments({ ...rest, limit: ALL }, seen(req));
      res.json({ moments: all.filter((m) => countedBy(m, label)).slice(0, rest.limit) });
    }),
  );

  app.get(
    "/api/summary",
    wrap(async (req, res) => {
      const q = z.object({ since: z.coerce.number() }).safeParse(req.query);
      if (!q.success) return res.status(400).json({ error: "since required" });
      res.json({ since: q.data.since, ...summarize(await moments({ after: q.data.since, limit: ALL }, seen(req))) });
    }),
  );

  app.get(
    "/api/moments/:id",
    wrap(async (req, res) => {
      const m = await oneMoment(String(req.params.id), seen(req));
      if (!m) return res.status(404).json({ error: "not found" });
      res.json({ moment: m });
    }),
  );

  /** Moments whose close-ups look like this one's (its key detection), best first, 14 days; null = not indexed yet. */
  async function similarTo(m: Moment, allowed: Set<string>, names = true): Promise<(Moment & { score: number })[] | null> {
    if (!m.key || !search?.similar || !source.momentsForTracks) return [];
    const before = Date.now() / 1000;
    let hits;
    try {
      hits = await search.similar({ id: m.key, after: before - 14 * 86400, before, cameras: [...allowed], k: 200 });
      metrics.searches.inc({ result: "answered" });
    } catch (err) {
      metrics.searches.inc({ result: "failed" });
      throw err;
    }
    if (!hits) return null;
    const byTrack = await source.momentsForTracks(hits);
    const best = new Map<string, Moment & { score: number }>();
    for (const h of hits) {
      const x = byTrack.get(h.id);
      if (x && x.id !== m.id && !best.has(x.id)) best.set(x.id, { ...withVerdict(x, names), score: h.score });
    }
    return [...best.values()].slice(0, 30);
  }

  // More like this: moments whose close-ups look like this moment's own (its key detection), best first, 14 days.
  app.get(
    "/api/moments/:id/similar",
    wrap(async (req, res) => {
      if (!search?.similar || !source.momentsForTracks) return res.status(503).json({ error: "Search is off" });
      const allowed = seen(req);
      const m = await oneMoment(String(req.params.id), allowed);
      if (!m) return res.status(404).json({ error: "not found" });
      const found = await similarTo(m, allowed);
      if (!found) return res.status(409).json({ error: "This moment's close-up isn't indexed yet. Try again in a minute." });
      res.json({ moments: found });
    }),
  );

  app.get(
    "/api/moments/:id/snapshot.jpg",
    wrap(async (req, res) => {
      const m = await oneMoment(String(req.params.id), seen(req));
      if (!m) return res.status(404).end();
      await send(res, await source.media(m, "snapshot"), "image/jpeg", "private, max-age=60");
    }),
  );

  app.get(
    "/api/moments/:id/thumb.jpg",
    wrap(async (req, res) => {
      const m = await oneMoment(String(req.params.id), seen(req));
      if (!m) return res.status(404).end();
      await send(res, await source.media(m, "thumb"), "image/jpeg", "private, max-age=3600");
    }),
  );

  app.get(
    "/api/moments/:id/clip.mp4",
    wrap(async (req, res) => {
      const m = await oneMoment(String(req.params.id), seen(req));
      if (!m) return res.status(404).end();
      note(req, { kind: "watch_clip", camera: m.cameraId, momentId: m.id });
      await send(res, await source.media(m, "clip"), "video/mp4", m.end === null ? "no-store" : "private, max-age=300");
    }),
  );

  // Delete moments (admins): the moment, its footage (±3 s, whole 10 s segments) and its pictures. See deleted.ts.
  const DeleteBody = z.object({ ids: z.array(z.string().regex(ID)).min(1).max(200) });
  app.post(
    "/api/moments/delete",
    express.json({ limit: "32kb" }),
    wrap(async (req, res) => {
      if (!deletes) return res.status(404).json({ error: "Deleting isn't set up on this install" });
      if (!admin(req)) return res.status(403).json({ error: "Only an admin can delete moments" });
      const body = DeleteBody.safeParse(req.body);
      if (!body.success) return res.status(400).json({ error: "ids: 1 to 200 moment ids" });
      const allowed = seen(req);
      const by = (req as Authed).user?.name ?? "admin";
      const done: string[] = [];
      const skipped: { id: string; why: string }[] = [];
      for (const id of [...new Set(body.data.ids)]) {
        const m = await oneMoment(id, allowed);
        if (!m) {
          skipped.push({ id, why: "not found" });
          continue;
        }
        if (m.end === null) {
          skipped.push({ id, why: "still happening" }); // its recording is still being written
          continue;
        }
        const tracks = (await source.tracksOf?.(m)) ?? [];
        const eventIds = [...new Set([...m.eventIds, ...tracks.map((t) => t.id)])];
        const from = Math.floor(m.start - 3);
        const to = Math.ceil(m.end + 3);
        // Face close-ups of its tracks (named examples stay: they're managed in Settings → Faces)
        if (faces && tracks.length) {
          const rows = await faces.of(tracks.map((t) => t.id)).catch(() => []);
          const gone = rows.filter((r) => !r.example).map((r) => r.id);
          if (gone.length) await faces.delete(gone).catch((e) => console.error(`delete ${id}: faces: ${e instanceof Error ? e.message : e}`));
        }
        deletes.store.add(eventIds, { camera: m.cameraId, start: m.start, end: m.end, at: Date.now() / 1000, by });
        deletes.erase(eraseRequest(m.cameraId, from, to, tracks, config.soundDir, config.heardDir));
        dropClips(m.cameraId, from, to);
        deliveries?.forget(m.id, m.start);
        deletes.forgetOffsite?.(m.id);
        shares?.revokeMoment(m.id); // its shared links stop at once
        stars?.remove(m.id);
        done.push(m.id);
        console.log(`deleted ${m.cameraId} ${m.id} (${m.title}) by ${by}`);
      }
      if (done.length) history?.remove(done);
      res.json({ deleted: done, skipped });
    }),
  );

  app.post(
    "/api/moments/reviewed",
    wrap(async (req, res) => {
      const body = z.object({ ids: z.array(z.string().regex(ID)).min(1).max(200) }).safeParse(req.body);
      if (!body.success) return res.status(400).json({ error: "ids required" });
      // reviewed is shared by everyone: only moments on cameras this person sees (HTTP-9)
      const allowed = seen(req);
      const ids = allowed.size === allIds.length ? body.data.ids : (await Promise.all(body.data.ids.map((id) => oneMoment(id, allowed)))).filter((m) => !!m).map((m) => m!.id);
      if (ids.length) await source.markReviewed(ids);
      res.json({ ok: true });
    }),
  );

  // Visual search: "red pickup", "man with a box". CLIP ranks close-ups (search.ts); each hit becomes its moment,
  // best score per moment. Hushed moments stay in (the verdict demotes, never deletes). Used by the Moments search box
  // and by Ask's find_by_look tool. Throws SearchUnavailable when the CLIP service is down.
  const searchWith = (names: boolean): LookSearch | undefined =>
    search && source.momentsForTracks
      ? async (text: string, cameras: string[], days = 7): Promise<{ moment: Moment; score: number }[]> => {
          const before = Date.now() / 1000;
          if (!cameras.length) return [];
          let hits;
          try {
            hits = await search({ text, after: before - days * 86400, before, cameras, k: 200 });
            metrics.searches.inc({ result: "answered" });
          } catch (err) {
            metrics.searches.inc({ result: "failed" });
            throw err;
          }
          const byTrack = await source.momentsForTracks!(hits);
          const best = new Map<string, { moment: Moment; score: number }>();
          for (const h of hits) {
            const m = byTrack.get(h.id);
            if (m && !best.has(m.id)) best.set(m.id, { moment: withVerdict(m, names), score: h.score }); // hits come best first
          }
          return [...best.values()].slice(0, 30);
        }
      : undefined;
  const visualSearch = searchWith(true);

  // Ask: plain-words questions over the moment log (asker.ts). Off without an API key.
  const askHistory: HistoryFn | undefined = history
    ? (q) => {
        const query = { person: q.person, label: q.label, cameras: q.cameras, after: q.after, limit: q.limit };
        const rows = history.query(query);
        return {
          moments: rows.map((r) => ({ ...r, reviewed: true, eventIds: [] })),
          total: history.total(query),
          people: history.facets(q.cameras, q.after).people.map((p) => p.name),
        };
      }
    : undefined;
  const ask = makeAsk?.((after, cams) => moments({ after, limit: config.ask.maxLines }, cams), visualSearch, askHistory);
  app.post(
    "/api/ask",
    wrap(async (req, res) => {
      if (!ask) return res.status(503).json({ error: "Ask is off (no Claude API key)" });
      const body = z.object({ question: z.string().trim().min(3).max(300) }).safeParse(req.body);
      if (!body.success) return res.status(400).json({ error: "question required (3-300 characters)" });
      try {
        res.json(await ask(body.data.question, [...seen(req)], (req as Authed).user?.clock === "12"));
        metrics.asks.inc({ result: "answered" });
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

  app.post(
    "/api/search",
    wrap(async (req, res) => {
      if (!visualSearch) return res.status(503).json({ error: "Search is off" });
      const body = z
        .object({ q: z.string().trim().min(2).max(200), camera: z.string().optional(), days: z.number().min(1).max(14).default(7) })
        .safeParse(req.body);
      if (!body.success || (body.data.camera && !byId.has(body.data.camera))) return res.status(400).json({ error: "q required (2-200 characters)" });
      const allowed = seen(req);
      const found = await visualSearch(body.data.q, body.data.camera ? [body.data.camera].filter((c) => allowed.has(c)) : [...allowed], body.data.days);
      res.json({ moments: found.map((b) => ({ ...b.moment, score: b.score })) });
    }),
  );

  // History: moments by person, thing, camera and time, back further than the video (history.ts). Same camera access
  // as Moments. Rows whose video has aged out still open their moment page, which then says the moment is gone.
  if (history) {
    const HistoryQ = z.object({
      person: z.string().trim().min(1).max(40).optional(),
      label: z.string().regex(/^[a-z_]{1,30}$/).optional(),
      camera: z.string().optional(),
      after: z.coerce.number().optional(),
      before: z.coerce.number().optional(),
      hushed: z.enum(["0", "1"]).optional(),
      limit: z.coerce.number().int().min(1).max(500).default(100),
    });
    app.get("/api/history", (req, res) => {
      const q = HistoryQ.safeParse(req.query);
      if (!q.success || (q.data.camera && !byId.has(q.data.camera))) return res.status(400).json({ error: "bad query" });
      const allowed = [...seen(req)].filter((c) => !q.data.camera || c === q.data.camera);
      const { hushed, ...rest } = q.data;
      res.json({ moments: history.query({ ...rest, hushed: hushed === "1", cameras: allowed }) });
    });
    app.get("/api/history/facets", (req, res) => {
      const q = z.object({ days: z.coerce.number().min(1).max(400).default(30) }).safeParse(req.query);
      if (!q.success) return res.status(400).json({ error: "bad query" });
      res.json(history.facets([...seen(req)], Date.now() / 1000 - q.data.days * 86400));
    });
  }

  // Faces (faces.ts): who is in a moment, and naming faces. Seeing a moment's faces follows the moment's camera access;
  // naming, the list of unnamed faces and the people list are admin-only.
  if (faces) {
    const facesError = (res: Response, err: unknown) => {
      if (err instanceof FacesUnavailable) return res.status(503).json({ error: err.message });
      if (err instanceof FaceError) return res.status(err.status === 404 ? 404 : 400).json({ error: err.message });
      throw err;
    };
    const adminOnly = (req: Request, res: Response) => (admin(req) ? false : (res.status(403).json({ error: "Only an admin can name faces" }), true));
    const FaceIds = z.array(z.string().regex(ID)).min(1).max(200);

    app.get(
      "/api/moments/:id/faces",
      wrap(async (req, res) => {
        const m = await oneMoment(String(req.params.id), seen(req));
        if (!m) return res.status(404).json({ error: "not found" });
        if (!byId.get(m.cameraId)?.faces) return res.json({ faces: [], people: [] });
        try {
          const [rows, people] = await Promise.all([faces.of(m.eventIds), faces.people()]);
          // Admins name faces from the whole list; everyone else only needs the people seen here (HTTP-10)
          const here = new Set(rows.map((f) => f.person));
          const shown = admin(req) ? people : people.filter((p) => here.has(p.id));
          res.json({ faces: rows, people: shown.map((p) => ({ id: p.id, name: p.name, ignore: p.ignore })) });
        } catch (err) {
          facesError(res, err);
        }
      }),
    );

    app.get(
      "/api/moments/:id/faces/:face.jpg",
      wrap(async (req, res) => {
        const m = await oneMoment(String(req.params.id), seen(req));
        const face = String(req.params.face);
        if (!m || !ID.test(face) || !m.eventIds.some((e) => face.startsWith(`${e}-`))) return res.status(404).end();
        try {
          await pipe(res, await faces.crop(face), "private, max-age=86400");
        } catch (err) {
          facesError(res, err);
        }
      }),
    );

    app.get(
      "/api/faces/:face.jpg",
      wrap(async (req, res) => {
        if (adminOnly(req, res)) return;
        const face = String(req.params.face);
        if (!ID.test(face)) return res.status(404).end();
        try {
          await pipe(res, await faces.crop(face), "private, max-age=86400");
        } catch (err) {
          facesError(res, err);
        }
      }),
    );

    app.get(
      "/api/faces/people",
      wrap(async (req, res) => {
        if (adminOnly(req, res)) return;
        try {
          res.json({ people: await faces.people() });
        } catch (err) {
          facesError(res, err);
        }
      }),
    );

    // Recent visits with faces nobody is matched to yet, each with its moment (when it still has one)
    app.get(
      "/api/faces/unnamed",
      wrap(async (req, res) => {
        if (adminOnly(req, res)) return;
        const q = z.object({ days: z.coerce.number().min(1).max(14).default(7) }).safeParse(req.query);
        if (!q.success) return res.status(400).json({ error: "bad query" });
        const cams = config.cameras.filter((c) => c.faces).map((c) => c.id);
        if (!cams.length) return res.json({ visits: [] });
        try {
          const tracks = await faces.unnamed(Date.now() / 1000 - q.data.days * 86400, cams, 60);
          const byTrack = source.momentsForTracks ? await source.momentsForTracks(tracks.map((t) => ({ id: t.track, start: t.t }))) : new Map();
          res.json({
            visits: tracks.map((t) => ({ ...t, cameraName: byId.get(t.camera)?.name ?? t.camera, moment: byTrack.get(t.track)?.id ?? null })),
          });
        } catch (err) {
          facesError(res, err);
        }
      }),
    );

    app.post(
      "/api/faces/name",
      wrap(async (req, res) => {
        if (adminOnly(req, res)) return;
        const body = z
          .union([
            z.object({ faces: FaceIds, person: z.string().regex(ID) }),
            z.object({ faces: FaceIds, name: z.string().trim().min(1).max(40), ignore: z.boolean().default(false) }),
          ])
          .safeParse(req.body);
        if (!body.success) return res.status(400).json({ error: "faces and a person or a name required" });
        const { faces: ids, ...to } = body.data;
        try {
          res.json({ person: await faces.name(ids, to) });
          void syncHistory(HISTORY_WINDOW_DAYS); // names reach back over earlier visits
        } catch (err) {
          facesError(res, err);
        }
      }),
    );

    // Forget faces for good (a stranger, a bad picture): close-ups and vectors are deleted on the server
    app.post(
      "/api/faces/delete",
      wrap(async (req, res) => {
        if (adminOnly(req, res)) return;
        const body = z.object({ faces: FaceIds }).safeParse(req.body);
        if (!body.success) return res.status(400).json({ error: "faces required" });
        try {
          await faces.delete(body.data.faces);
          res.json({ ok: true });
          void syncHistory(HISTORY_WINDOW_DAYS);
        } catch (err) {
          facesError(res, err);
        }
      }),
    );

    app.post(
      "/api/faces/unname",
      wrap(async (req, res) => {
        if (adminOnly(req, res)) return;
        const body = z.object({ faces: FaceIds }).safeParse(req.body);
        if (!body.success) return res.status(400).json({ error: "faces required" });
        try {
          await faces.unname(body.data.faces);
          res.json({ ok: true });
          void syncHistory(HISTORY_WINDOW_DAYS);
        } catch (err) {
          facesError(res, err);
        }
      }),
    );

    app.post(
      "/api/faces/people/:id",
      wrap(async (req, res) => {
        if (adminOnly(req, res)) return;
        const id = String(req.params.id);
        const body = z.union([z.object({ name: z.string().trim().min(1).max(40) }), z.object({ delete: z.literal(true) })]).safeParse(req.body);
        if (!ID.test(id) || !body.success) return res.status(400).json({ error: "a new name, or delete" });
        try {
          await faces.person(id, body.data);
          res.json({ ok: true });
          void syncHistory(HISTORY_WINDOW_DAYS);
        } catch (err) {
          facesError(res, err);
        }
      }),
    );
  }

  // Zones (drawn in the app; the detector re-reads them). Points are normalised [x, y] in the camera frame.
  app.get("/api/cameras/:id/zones", (req, res) => {
    const id = String(req.params.id);
    if (!byId.has(id) || !zones) return res.status(404).json({ error: "not found" });
    res.json({ zones: zones.get(id) });
  });
  app.put("/api/cameras/:id/zones", (req, res) => {
    if (!admin(req)) return res.status(403).json({ error: "Only an admin can change zones" });
    const id = String(req.params.id);
    if (!byId.has(id) || !zones) return res.status(404).json({ error: "not found" });
    const body = CameraZones.safeParse((req.body as { zones?: unknown })?.zones);
    if (!body.success) return res.status(400).json({ error: body.error.issues[0]?.message ?? "bad zones" });
    zones.set(id, body.data);
    res.json({ zones: body.data });
  });

  // Playback of Porchlight's own recordings (cameras with `record`).
  const recorded = (id: string) => {
    const c = byId.get(id);
    return c?.record ? path.join(config.recordingsDir, c.id) : null;
  };
  const Range = z.object({ start: z.coerce.number(), end: z.coerce.number() }).refine((r) => r.end > r.start && r.end - r.start <= 6 * 3600);

  app.get("/api/cameras/:id/recordings", (req, res) => {
    const dir = recorded(String(req.params.id));
    const q = z.object({ after: z.coerce.number(), before: z.coerce.number() }).safeParse(req.query);
    if (!dir) return res.status(404).json({ error: "not recorded" });
    if (!q.success || q.data.before <= q.data.after || q.data.before - q.data.after > 7 * 86400) return res.status(400).json({ error: "after/before" });
    res.json({ spans: spans(listSegments(dir, q.data.after, q.data.before)) });
  });

  // Where to start playing for time t: a playlist from the segment containing t, plus the offset into it.
  app.get("/api/cameras/:id/vod", (req, res) => {
    const id = String(req.params.id);
    const dir = recorded(id);
    const q = z
      .object({ t: z.coerce.number(), span: z.coerce.number().min(60).max(6 * 3600).default(1800), lead: z.coerce.number().min(0).max(3 * 3600).default(0) })
      .safeParse(req.query);
    if (!dir) return res.status(404).json({ error: "not recorded" });
    if (!q.success) return res.status(400).json({ error: "t required" });
    const { t, span, lead } = q.data;
    const segs = listSegments(dir, t - lead - 30, t + span);
    const atT = segs.findIndex((s) => s.start + s.duration > t);
    if (atT < 0) return res.status(404).json({ error: "nothing recorded then" });
    note(req, { kind: "watch_recording", camera: id });
    // `lead`: start the playlist that much earlier so seeking back a little needs no reload. `runs` maps playlist
    // time to wall-clock time across the gaps of events-only footage (the client converts both ways with it).
    const first = segs.find((s) => s.start + s.duration > t - lead) ?? segs[atT];
    const end = Math.max(first.start + 60, Math.min(first.start + span, Math.ceil(Date.now() / 1000)));
    const pl = listSegments(dir, first.start, end).filter((s) => s.start >= first.start); // exactly what vod.m3u8 serves
    const rs = runs(pl);
    res.json({
      url: `/api/cameras/${encodeURIComponent(id)}/vod.m3u8?start=${first.start}&end=${end}`,
      start: first.start,
      end,
      offset: mediaTime(rs, t) ?? 0,
      runs: rs,
      continuous: rs.length === 1, // playlist time = wall-clock time - start throughout
    });
  });

  app.get("/api/cameras/:id/vod.m3u8", (req, res) => {
    const dir = recorded(String(req.params.id));
    const q = Range.safeParse(req.query);
    if (!dir) return res.status(404).end();
    if (!q.success) return res.status(400).end();
    const segs = listSegments(dir, q.data.start, q.data.end).filter((s) => s.start >= q.data.start);
    if (!segs.length) return res.status(404).end();
    note(req, { kind: "watch_recording", camera: String(req.params.id) });
    res.type("application/vnd.apple.mpegurl").setHeader("cache-control", "no-store").send(playlist(segs));
  });

  app.get(/^\/api\/cameras\/([a-z0-9_]+)\/segments\/(.+)$/, (req, res) => {
    const dir = recorded(String(req.params[0]));
    const rel = String(req.params[1]);
    if (!dir || !REL.test(rel)) return res.status(404).end();
    res.sendFile(path.join(dir, rel), { headers: { "content-type": "video/mp2t", "cache-control": "private, max-age=86400, immutable" } }, (err) => {
      if (err && !res.headersSent) res.status(404).end();
    });
  });

  // Live view: only go2rtc's player files and single frames are passed through here, never its config API. The stream
  // socket (/go2rtc/api/ws) is an upgrade, handled in index.ts (wsproxy.ts) after the same checks.
  const GO2RTC_FILES = new Set(["/video-stream.js", "/video-rtc.js"]);
  const frames = new FrameCache(1_500);
  app.get(
    "/go2rtc/*rest",
    wrap(async (req, res) => {
      const p = req.path.replace(/^\/go2rtc/, "");
      if (p === "/api/frame.jpeg") {
        const src = typeof req.query.src === "string" ? req.query.src : null;
        if (!src || !canWatch((req as Authed).user, src)) return res.status(404).end();
        note(req, { kind: "watch_live", camera: streamCamera.get(src) ?? src, detail: "snapshots" });
        // Snapshot tiles (Now page) ask for a small frame every few seconds: a fixed set of widths, and one go2rtc
        // decode per stream and width shared for a moment by every viewer asking at once.
        const w = typeof req.query.w === "string" && FRAME_WIDTHS.has(req.query.w) ? req.query.w : null;
        if (!w) return pipe(res, await fetch(`${config.go2rtcUrl}/api/frame.jpeg?src=${encodeURIComponent(src)}`, { signal: AbortSignal.timeout(15_000) }), "no-store");
        const jpeg = await frames.get(`${src}|${w}`, () => fetchFrame(`${config.go2rtcUrl}/api/frame.jpeg?src=${encodeURIComponent(src)}&w=${w}`));
        if (!jpeg) return res.status(502).end();
        return res.set({ "content-type": "image/jpeg", "cache-control": "no-store" }).send(jpeg);
      }
      // HLS (Safari away from home): go2rtc hands the player a playlist over the stream socket, which already passed
      // the session and camera checks; the playlist and segments are then fetched by that session's random id.
      const hls = /^\/api\/hls\/(playlist\.m3u8|segment\.(ts|m4s)|init\.mp4)$/.exec(p);
      if (hls) {
        const id = typeof req.query.id === "string" ? req.query.id : "";
        if (!/^[A-Za-z0-9]{6,40}$/.test(id)) return res.status(404).end();
        const n = typeof req.query.n === "string" && /^\d{1,9}$/.test(req.query.n) ? `&n=${req.query.n}` : "";
        return pipe(res, await fetch(`${config.go2rtcUrl}${p}?id=${id}${n}`, { signal: AbortSignal.timeout(15_000) }), "no-store");
      }
      if (!GO2RTC_FILES.has(p)) return res.status(404).end();
      await pipe(res, await fetch(`${config.go2rtcUrl}${p}`, { signal: AbortSignal.timeout(10_000) }), "private, max-age=3600");
    }),
  );
  app.all("/go2rtc/*rest", (_req, res) => res.status(404).end());

  if (existsSync(config.webDir)) {
    app.use(
      express.static(config.webDir, {
        index: false,
        maxAge: "1h",
        setHeaders: (res, file) => {
          // the service worker must update promptly (push handling lives there)
          if (file.endsWith(`${path.sep}sw.js`)) res.setHeader("cache-control", "no-cache");
          // the bundled libraries' licences (apps/web/vite.config.ts): shown in the browser, not downloaded as markdown
          if (file.endsWith(`${path.sep}licenses.md`)) res.setHeader("content-type", "text/plain; charset=utf-8");
        },
      }),
    );
    app.get(/^\/(?!api\/|go2rtc\/|healthz).*/, (_req, res) => {
      res.sendFile(path.join(config.webDir, "index.html"));
    });
  }

  // The one place a dead CLIP search service becomes an answer: 503 with its message ("Search isn't running"), which
  // the app shows as is. Routes and routers (feedback, watches, setup) just throw or next(err) it; never map it by hand.
  app.use(searchDown);

  /** The camera a go2rtc stream belongs to (the stream's own name for one still being added): for the audit log. */
  const cameraOf = (src: string) => streamCamera.get(src) ?? src;
  /** Every moment that started in [after, before) on these cameras, as the API hands them out (verdict, delivery, names, decorators). */
  const momentsBetween = (after: number, before: number, allowed: Set<string>) => moments({ after, before, limit: ALL }, allowed);

  /** Moments with their verdict as the app shows it (Claude's, or a Mark incorrect), without the decorators: presence.ts. */
  // verdictTrack: the track Claude's verdict is about, so presence applies it to that track only (a Mark incorrect has none)
  const checkedMoments = async (after: number, before: number) =>
    (await source.list({ after, before, limit: ALL, cameras: config.cameras })).map((m) => {
      const c: Moment & { verdictTrack?: string } = checked(m);
      const track = c.verdict && !feedback?.hushOf(m.id) ? verdicts?.get(m.id)?.track : undefined;
      if (track) c.verdictTrack = track;
      return c;
    });

  // /api/v1 (apiv1.ts): what its routes are built from. Never a face name: every moment and search hit is made
  // with names off, and its Ask has no history tool (history rows name people) and its own hourly cap.
  if (parts.v1) {
    const v1Search = searchWith(false);
    const inner: V1Inner = {
      moments: (q, allowed) => moments(q, allowed, false),
      moment: (id, allowed) => oneMoment(id, allowed, false),
      similar: search?.similar && source.momentsForTracks ? (m, allowed) => similarTo(m, allowed, false) : undefined,
      search: v1Search,
      media: async (res, m, kind) =>
        send(res, await source.media(m, kind), kind === "clip" ? "video/mp4" : "image/jpeg", kind === "clip" ? (m.end === null ? "no-store" : "private, max-age=300") : kind === "thumb" ? "private, max-age=3600" : "private, max-age=60"),
      // shared for 1.5 s like the Now tiles' frames, full size too: a key polling can't make go2rtc decode every request
      frame: (stream, w) => frames.get(`${stream}|${w ?? "full"}`, () => fetchFrame(`${config.go2rtcUrl}/api/frame.jpeg?src=${encodeURIComponent(stream)}${w ? `&w=${w}` : ""}`)),
      masked: (camera) => !!zones && privacyPolygons(zones.get(camera)).length > 0,
      markReviewed: (ids) => source.markReviewed(ids),
      stars,
      feedback,
      ask:
        makeAsk && (config.api?.askPerHour ?? 0) > 0
          ? makeAsk((after, cams) => moments({ after, limit: config.ask.maxLines }, cams, false), v1Search, undefined, config.api!.askPerHour)
          : undefined,
    };
    v1Mount.use(parts.v1(inner));
  }

  return { app, canWatch, originOk, syncHistory, cameraOf, momentsBetween, checkedMoments };
}

export function searchDown(err: unknown, _req: Request, res: Response, next: NextFunction) {
  if (!(err instanceof SearchUnavailable) || res.headersSent) return next(err);
  res.status(503).json({ error: err.message });
}
