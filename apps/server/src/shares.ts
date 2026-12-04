import { createHash, randomBytes, randomUUID } from "node:crypto";
import express, { type Request, type Response, type Router } from "express";
import { z } from "zod";
import { adminOnly } from "./admin.js";
import { noAudit, type AuditFn } from "./audit.js";
import { Limiter, type Authed } from "./auth.js";
import type { CameraConfig } from "./config.js";
import { clientAddress } from "./homenet.js";
import { aboutBuild } from "./about.js";
import { loadJson, saveJson } from "./jsonfile.js";
import type { Moment } from "./moments.js";

// Share a clip (docs/features-2026-12.md, "Share a clip"): an admin makes a link to one moment's clip or snapshot that
// works without an account until it expires or is revoked. Off unless the config has "shares": {"enabled": true}.
//
// - The link is <publicUrl>/s/<token>: 24 random bytes as base64url, shown once. Only its SHA-256 is kept, and a link
//   is found by looking that hash up, so the token is never compared byte by byte (nothing to time) and a copy of
//   shares.json opens nothing.
// - Unknown, expired and revoked links all answer the same 404; misses count per address and 20 in 15 minutes get 429.
//   Under /s/ there is only /s/<token> (a small page, no script, nothing of the app) and /s/<token>/media; anything
//   else is 404.
// - Indoor cameras can't be shared (rule 7: their frames never leave the house), checked at creation and again at
//   every view. A moment still happening can't be shared yet (its clip isn't whole): share it once it has ended.
// - What a link serves comes from the same media path as the moment page (source.media via the app's `serve`), so
//   anything done to clips and snapshots there (privacy masks) reaches shares too.
// - Deleting a moment revokes its links (app.ts delete route). Records go 30 days after they expire or are revoked.

export const HOURS = [1, 6, 24, 72, 168] as const;
const KEEP_S = 30 * 86400;
const TOKEN = /^[A-Za-z0-9_-]{32}$/;

export interface ShareRecord {
  id: string;
  tokenHash: string; // sha256 hex of the token; the token itself is never stored
  momentId: string;
  camera: string;
  kind: "clip" | "snapshot";
  title: string;
  start: number; // the moment's span, to drop its cached clip on revoke
  end: number;
  created: number;
  expires: number;
  createdBy: { id: string; name: string };
  revoked: number | null;
  views: number;
  lastViewed: number | null;
}

/** The API shape (docs/features-2026-12.md `Share`): no hash, no span. */
export type Share = Omit<ShareRecord, "tokenHash" | "start" | "end">;

const hashOf = (token: string) => createHash("sha256").update(token).digest("hex");
const ended = (s: ShareRecord) => Math.max(s.expires, s.revoked ?? 0);

export class ShareStore {
  private shares: ShareRecord[] = [];
  private byHash = new Map<string, ShareRecord>();

  private loaded = false;

  constructor(private file: string | null, private now = () => Date.now() / 1000) {}

  /** Read on first use, so an install with the feature off never touches the file. A damaged file is set aside and
   * reads as empty (jsonfile.ts): every link stops working, which fails closed. */
  private load() {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.file) return;
    const raw = loadJson<{ shares?: ShareRecord[] }>(this.file);
    this.shares = (raw?.shares ?? []).filter((s) => typeof s?.tokenHash === "string" && typeof s.id === "string");
    this.prune();
  }

  private prune() {
    const t = this.now();
    this.shares = this.shares.filter((s) => ended(s) > t - KEEP_S);
    this.byHash = new Map(this.shares.map((s) => [s.tokenHash, s]));
  }

  private save() {
    this.prune();
    if (this.file) saveJson(this.file, { shares: this.shares });
  }

  create(o: { moment: Moment; kind: "clip" | "snapshot"; hours: number; by: { id: string; name: string } }): { share: ShareRecord; token: string } {
    this.load();
    const token = randomBytes(24).toString("base64url");
    const t = Math.floor(this.now());
    const share: ShareRecord = {
      id: randomUUID(),
      tokenHash: hashOf(token),
      momentId: o.moment.id,
      camera: o.moment.cameraId,
      kind: o.kind,
      title: o.moment.title,
      start: o.moment.start,
      end: o.moment.end ?? o.moment.start,
      created: t,
      expires: t + o.hours * 3600,
      createdBy: o.by,
      revoked: null,
      views: 0,
      lastViewed: null,
    };
    this.shares.push(share);
    this.save();
    return { share, token };
  }

  /** The live share for a token, or null (unknown, expired and revoked look the same). */
  open(token: string): ShareRecord | null {
    this.load();
    if (!TOKEN.test(token)) return null;
    const s = this.byHash.get(hashOf(token));
    return s && this.live(s) ? s : null;
  }

  live(s: ShareRecord): boolean {
    return s.revoked === null && s.expires > this.now();
  }

  viewed(s: ShareRecord) {
    s.views++;
    s.lastViewed = Math.floor(this.now());
    this.save();
  }

  get(id: string): ShareRecord | undefined {
    this.load();
    return this.shares.find((s) => s.id === id);
  }

  /** Active first (newest first), then the expired and revoked ones of the last 30 days. */
  list(): ShareRecord[] {
    this.load();
    this.prune();
    const newest = (a: ShareRecord, b: ShareRecord) => b.created - a.created;
    const active = this.shares.filter((s) => this.live(s)).sort(newest);
    const old = this.shares.filter((s) => !this.live(s)).sort(newest);
    return [...active, ...old];
  }

  /** The share and whether this call revoked it (false: it already was). */
  revoke(id: string): { share: ShareRecord; now: boolean } | null {
    this.load();
    const s = this.shares.find((x) => x.id === id);
    if (!s) return null;
    if (s.revoked !== null) return { share: s, now: false };
    s.revoked = Math.floor(this.now());
    this.save();
    return { share: s, now: true };
  }

  /** A deleted moment's links stop at once. */
  revokeMoment(momentId: string): ShareRecord[] {
    this.load();
    const t = Math.floor(this.now());
    const hit = this.shares.filter((s) => s.momentId === momentId && s.revoked === null);
    for (const s of hit) s.revoked = t;
    if (hit.length) this.save();
    return hit;
  }
}

export const toShare = ({ tokenHash: _h, start: _s, end: _e, ...rest }: ShareRecord): Share => rest;

const CreateBody = z.object({
  momentId: z.string().regex(/^[A-Za-z0-9._-]{1,80}$/),
  kind: z.enum(["clip", "snapshot"]),
  hours: z.number().refine((h) => (HOURS as readonly number[]).includes(h)).optional(),
});

export interface ShareOptions {
  store: ShareStore;
  cameras: () => CameraConfig[];
  /** notify.publicUrl, else auth.publicUrl; none = links can't be made. */
  publicUrl?: string;
  /** Any moment by id (every camera: shares are made by admins), or null. */
  moment: (id: string) => Promise<Moment | null>;
  /** Serve the moment's clip or snapshot the way the moment page does (source.media + byte ranges). */
  serve: (res: Response, m: Moment, kind: "clip" | "snapshot", cache: string) => Promise<unknown>;
  /** A revoked share's cached clip goes. */
  dropCached?: (s: ShareRecord) => void;
  isAdmin: (req: Request) => boolean;
  audit?: AuditFn;
  timeZone?: string;
  misses?: Limiter;
}

export function shareRoutes(o: ShareOptions): { api: Router; pub: Router; revokeMoment: (momentId: string) => void } {
  const audit = o.audit ?? noAudit;
  const indoor = (camera: string) => o.cameras().find((c) => c.id === camera)?.indoor ?? true; // unknown camera: refuse
  const who = (req: Request) => {
    const u = (req as Authed).user;
    return u ? { id: u.id, name: u.name } : { id: "admin", name: "admin" };
  };
  const ip = (req: Request) => clientAddress(req) || null;
  const wrap = (fn: (req: Request, res: Response) => Promise<unknown>) => (req: Request, res: Response) => {
    fn(req, res).catch((err) => {
      console.error(`shares: ${req.method} ${req.baseUrl}: ${err instanceof Error ? err.message : err}`); // never the URL: it holds the token
      if (!res.headersSent) res.status(502).end();
    });
  };

  // --- admins, behind the session (mounted at /api/shares) ---
  const api = express.Router();
  const gate = adminOnly(o.isAdmin, "Only an admin can share clips");

  api.post(
    "/",
    gate,
    wrap(async (req, res) => {
      const body = CreateBody.safeParse(req.body);
      if (!body.success) return res.status(400).json({ error: "momentId, kind (clip or snapshot) and hours (1, 6, 24, 72 or 168)" });
      if (!o.publicUrl) return res.status(400).json({ error: "This install has no public address (notify.publicUrl or auth.publicUrl), so a link can't be made" });
      const m = await o.moment(body.data.momentId);
      if (!m) return res.status(404).json({ error: "not found" });
      if (indoor(m.cameraId)) return res.status(400).json({ error: "Indoor cameras can't be shared: their pictures never leave the house" });
      if (m.end === null) return res.status(400).json({ error: "This moment is still happening: share it once it has ended" });
      const by = who(req);
      const { share, token } = o.store.create({ moment: m, kind: body.data.kind, hours: body.data.hours ?? 24, by });
      audit({ kind: "share_created", user: by, ip: ip(req), camera: share.camera, momentId: share.momentId, shareId: share.id, detail: `${share.kind}, ${body.data.hours ?? 24} h` });
      res.status(201).set("cache-control", "no-store").json({ share: toShare(share), url: `${o.publicUrl.replace(/\/+$/, "")}/s/${token}` });
    }),
  );

  api.get("/", gate, (_req, res) => {
    res.set("cache-control", "no-store").json({ shares: o.store.list().map(toShare) });
  });

  api.delete("/:id", gate, (req, res) => {
    const r = o.store.revoke(String(req.params.id));
    if (!r) return res.status(404).json({ error: "not found" });
    const s = r.share;
    if (r.now) {
      o.dropCached?.(s);
      audit({ kind: "share_revoked", user: who(req), ip: ip(req), camera: s.camera, momentId: s.momentId, shareId: s.id });
    }
    res.json({ ok: true });
  });

  // --- public, no session (mounted at /s) ---
  const pub = express.Router({ caseSensitive: true, strict: true });
  const misses = o.misses ?? new Limiter(20, 15 * 60);
  const headers = (res: Response) =>
    res.set({
      "referrer-policy": "no-referrer",
      "x-robots-tag": "noindex, nofollow, noarchive",
      "cache-control": "private, no-store", // a revoke takes effect at once: nothing kept to replay
    });
  const missed = (req: Request, res: Response) => {
    misses.fail(clientAddress(req) || "?");
    headers(res).status(404).type("text/plain").send("This link doesn't work. It may have expired or been turned off.");
  };
  /** The live share and its moment, or an answer already sent (429 / 404). */
  const find = async (req: Request, res: Response) => {
    const addr = clientAddress(req) || "?";
    if (misses.blocked(addr)) {
      headers(res).status(429).type("text/plain").send("Too many tries. Wait a few minutes.");
      return null;
    }
    const s = o.store.open(String(req.params.token));
    const m = s && !indoor(s.camera) ? await o.moment(s.momentId) : null;
    if (!s || !m || m.cameraId !== s.camera) {
      missed(req, res);
      return null;
    }
    return { s, m };
  };

  pub.get(
    "/:token",
    wrap(async (req, res) => {
      const hit = await find(req, res);
      if (!hit) return;
      const { s, m } = hit;
      o.store.viewed(s);
      audit({ kind: "share_viewed", user: null, ip: ip(req), camera: s.camera, momentId: s.momentId, shareId: s.id });
      const camera = o.cameras().find((c) => c.id === s.camera)?.name ?? "Camera";
      headers(res).type("html").send(page({ token: String(req.params.token), kind: s.kind, title: m.title, camera, at: s.start, expires: s.expires, timeZone: o.timeZone }));
    }),
  );

  pub.get(
    "/:token/media",
    wrap(async (req, res) => {
      const hit = await find(req, res);
      if (!hit) return;
      headers(res);
      res.set("content-disposition", "inline");
      // the span as it was shared: tracks that join the moment later aren't in the link (review 2026-12)
      await o.serve(res, { ...hit.m, start: hit.s.start, end: hit.s.end }, hit.s.kind, "private, no-store");
    }),
  );

  // Nothing else under /s/: no listing, no other files
  pub.use((req, res) => missed(req, res));

  return {
    api,
    pub,
    revokeMoment: (momentId) => {
      for (const s of o.store.revokeMoment(momentId)) {
        o.dropCached?.(s);
        audit({ kind: "share_revoked", user: null, ip: null, camera: s.camera, momentId: s.momentId, shareId: s.id, detail: "moment deleted" });
      }
    },
  };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function when(t: number, timeZone?: string) {
  try {
    return new Date(t * 1000).toLocaleString("en-CA", { timeZone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  } catch {
    return new Date(t * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  }
}

/** The share page: inline style only (the app's CSP allows that, not inline script), no script, nothing of the app.
 * Its one outside link is the source code of this build (AGPL-3.0 section 13: whoever opens a link uses Porchlight). */
export function page(p: { token: string; kind: "clip" | "snapshot"; title: string; camera: string; at: number; expires: number; timeZone?: string; build?: ReturnType<typeof aboutBuild> }): string {
  const build = p.build ?? aboutBuild();
  const media = `/s/${p.token}/media`; // the token is base64url: nothing to escape
  const body =
    p.kind === "clip"
      ? `<video src="${media}" controls playsinline preload="metadata"></video>`
      : `<img src="${media}" alt="${esc(p.title)}">`;
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive">
<meta name="referrer" content="no-referrer">
<title>${esc(p.title)} · ${esc(p.camera)}</title>
<style>
:root{color-scheme:light dark;--bg:#f6f4ef;--fg:#1d1b18;--mute:#6b665d}
@media (prefers-color-scheme:dark){:root{--bg:#121110;--fg:#efece6;--mute:#a39d92}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.4 -apple-system,system-ui,sans-serif}
main{max-width:960px;margin:0 auto;padding:16px}
h1{font-size:20px;margin:0 0 4px}
p{margin:0 0 12px;color:var(--mute);font-size:14px}
video,img{display:block;width:100%;height:auto;border-radius:10px;background:#000}
footer{margin-top:12px;color:var(--mute);font-size:13px}
a{color:inherit}
</style>
</head><body><main>
<h1>${esc(p.title)}</h1>
<p>${esc(p.camera)} · ${esc(when(p.at, p.timeZone))}</p>
${body}
<footer>Shared from Porchlight · works until ${esc(when(p.expires, p.timeZone))} · <a href="${media}" download>Download</a></footer>
<footer>Porchlight${build.version ? ` ${esc(build.version)}` : ""} is free software under the GNU AGPL v3 · <a href="${esc(build.source)}" rel="noopener noreferrer">Source code</a></footer>
</main></body></html>
`;
}
