import { appendFile, appendFileSync, chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import type { Authed, User } from "./auth.js";
import { clientAddress, pickClient } from "./homenet.js";
import { metrics } from "./metrics.js";

// Audit log (docs/features-2026-12.md): who signed in, watched, changed settings or shared a clip. One JSON line per
// event, one file per UTC day in <stateDir>/audit (0600), kept `days` days by file name (rule 4: retention from the
// filesystem). It records and never alerts or changes behaviour: a failed write is counted, never thrown.
//
// Never in it: bodies, query strings, passwords, codes, invite / session / presence / share tokens, camera addresses or
// logins. Routes are written as their path with any token-shaped part replaced (`routeOf`); test/audit.test.ts signs
// in, uses an invite and a presence link and saves a camera with a password, then greps every audit file for them.

export type AuditKind =
  | "signin"
  | "signin_failed"
  | "signout"
  | "watch_live"
  | "watch_recording"
  | "watch_clip"
  | "settings"
  | "zones"
  | "share_created"
  | "share_revoked"
  | "share_viewed"
  | "api";

export const AUDIT_KINDS: readonly AuditKind[] = [
  "signin", "signin_failed", "signout", "watch_live", "watch_recording", "watch_clip", "settings", "zones", "share_created", "share_revoked", "share_viewed", "api",
];

export interface AuditEntry {
  kind: AuditKind;
  user?: { id: string; name: string } | null;
  ip?: string | null;
  camera?: string;
  momentId?: string;
  shareId?: string;
  /** Short and secret-free: a route ("PUT /api/cameras/porch/zones"), a sign-in method. Never a body, token or URL. */
  detail?: string;
}

/** Record one event; never throws, never blocks the request. */
export type AuditFn = (e: AuditEntry) => void;

export const noAudit: AuditFn = () => {};

/** One stored line: `at` in UNIX seconds (milliseconds kept, so paging by `before` rarely meets a tie). */
export interface AuditEvent {
  at: number;
  kind: AuditKind;
  user: { id: string; name: string } | null;
  ip: string | null;
  camera?: string;
  momentId?: string;
  shareId?: string;
  detail?: string;
}

const DAY = 86400;
const FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
/** Watching the same camera (or clip) again within this long is the same viewing: one line. */
export const WATCH_DEDUPE_S = 600;
const WATCH_KINDS = new Set<AuditKind>(["watch_live", "watch_recording", "watch_clip"]);

/** An API key's request that changes something: never deduplicated. */
const API_CHANGE = /^(POST|PUT|PATCH|DELETE) /;

const dayOf = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
const dayStart = (day: string) => Date.parse(`${day}T00:00:00Z`) / 1000;

const clip = (s: unknown, n: number) => (typeof s === "string" && s ? s.slice(0, n) : undefined);

export interface AuditOptions {
  dir: string;
  /** Days kept (by file name). */
  days: number;
  /** Per UTC day; past it, events are counted as dropped (metric) instead of written. */
  maxBytesPerDay?: number;
  /** How long a line may wait in memory before it's appended (it is also written on exit and before every read). */
  flushMs?: number;
  now?: () => number;
  log?: (msg: string) => void;
}

export class AuditLog {
  readonly dir: string;
  private days: number;
  private cap: number;
  private flushMs: number;
  private now: () => number;
  private log: (msg: string) => void;
  private queue: string[] = []; // lines with their day: "<day>\t<json>"
  private timer: NodeJS.Timeout | null = null;
  private writing: Promise<void> = Promise.resolve();
  private sizes = new Map<string, number>(); // bytes per day file, written or queued
  private dropped = new Map<string, number>();
  private failedSizes = new Map<string, number>(); // bytes of signin_failed per day: at most a quarter of the cap
  private seen = new Map<string, number>(); // watch dedupe: key -> last at

  constructor(o: AuditOptions) {
    this.dir = o.dir;
    this.days = o.days;
    this.cap = o.maxBytesPerDay ?? 4 * 1024 * 1024;
    this.flushMs = o.flushMs ?? 1000;
    this.now = o.now ?? (() => Date.now() / 1000);
    this.log = o.log ?? ((m) => console.error(m));
  }

  /** The AuditFn: shape, dedupe, cap, queue. Never throws. */
  record: AuditFn = (e) => {
    try {
      const at = Math.round(this.now() * 1000) / 1000;
      const user = e.user ? { id: String(e.user.id).slice(0, 64), name: String(e.user.name).slice(0, 64) } : null;
      const ev: AuditEvent = { at, kind: e.kind, user, ip: clip(e.ip, 64) ?? null };
      const camera = clip(e.camera, 80);
      const momentId = clip(e.momentId, 120);
      const shareId = clip(e.shareId, 80);
      const detail = clip(e.detail, 200);
      if (camera) ev.camera = camera;
      if (momentId) ev.momentId = momentId;
      if (shareId) ev.shareId = shareId;
      if (detail) ev.detail = detail;
      if (WATCH_KINDS.has(e.kind) || (e.kind === "api" && !API_CHANGE.test(detail ?? ""))) {
        // an API key's reads (apiv1.ts): one line per key and route per 10 minutes, like a viewing; its changes
        // (POST / DELETE: a pause, a mark, a star) every time
        const k = `${e.kind}|${user?.id ?? ip(ev)}|${camera ?? ""}|${momentId ?? ""}|${e.kind === "watch_live" || e.kind === "api" ? (detail ?? "") : ""}`;
        const last = this.seen.get(k);
        if (last !== undefined && at - last < WATCH_DEDUPE_S) return;
        if (this.seen.size >= 5000) for (const [x, t] of this.seen) if (at - t >= WATCH_DEDUPE_S) this.seen.delete(x);
        this.seen.set(k, at);
      }
      const day = dayOf(at);
      const line = JSON.stringify(ev) + "\n";
      const size = this.sizeOf(day);
      const len = Buffer.byteLength(line);
      // Failed sign-ins come from anyone on the internet: they get a quarter of the day's cap, so a flood of them can't
      // push out the sign-ins, settings changes and views that follow (review 2026-12)
      const failed = e.kind === "signin_failed" ? (this.failedSizes.get(day) ?? 0) : 0;
      if (size + len > this.cap || (e.kind === "signin_failed" && failed + len > this.cap / 4)) {
        const n = (this.dropped.get(day) ?? 0) + 1;
        this.dropped.set(day, n);
        metrics.audit.inc({ result: "dropped" });
        if (n === 1) this.log(`audit: ${day} reached ${this.cap} bytes; further events that day are counted, not written`);
        return;
      }
      this.sizes.set(day, size + len);
      if (e.kind === "signin_failed") this.failedSizes.set(day, failed + len);
      this.queue.push(`${day}\t${line}`);
      if (!this.timer) {
        this.timer = setTimeout(() => void this.flush(), this.flushMs);
        this.timer.unref();
      }
    } catch (err) {
      metrics.audit.inc({ result: "failed" });
      this.log(`audit: not recorded: ${err instanceof Error ? err.message : err}`);
    }
  };

  /** Events dropped by the day cap, per day (since this process started). */
  droppedOn(day: string): number {
    return this.dropped.get(day) ?? 0;
  }

  private sizeOf(day: string): number {
    let s = this.sizes.get(day);
    if (s === undefined) {
      try {
        s = statSync(path.join(this.dir, `${day}.jsonl`)).size;
      } catch {
        s = 0;
      }
      if (this.sizes.size > 8) this.sizes.clear(); // only today (and a late yesterday) matter
      if (this.failedSizes.size > 8) this.failedSizes.clear();
      this.sizes.set(day, s);
    }
    return s;
  }

  private take(): Map<string, string> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const byDay = new Map<string, string>();
    for (const q of this.queue) {
      const i = q.indexOf("\t");
      const day = q.slice(0, i);
      byDay.set(day, (byDay.get(day) ?? "") + q.slice(i + 1));
    }
    this.queue = [];
    return byDay;
  }

  private ensureDir() {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  /** Append what's waiting, off the request path. */
  flush(): Promise<void> {
    const byDay = this.take();
    if (!byDay.size) return this.writing;
    this.writing = this.writing.then(
      () =>
        new Promise<void>((resolve) => {
          try {
            this.ensureDir();
          } catch (err) {
            this.failed(byDay, err);
            return resolve();
          }
          let left = byDay.size;
          for (const [day, text] of byDay) {
            appendFile(path.join(this.dir, `${day}.jsonl`), text, { mode: 0o600 }, (err) => {
              if (err) this.failed(new Map([[day, text]]), err);
              else metrics.audit.inc({ result: "written" }, lines(text));
              if (--left === 0) resolve();
            });
          }
        }),
    );
    return this.writing;
  }

  /** Append what's waiting now (on exit, before a read). An append is a single write: a line in flight isn't lost. */
  flushSync(): void {
    const byDay = this.take();
    if (!byDay.size) return;
    try {
      this.ensureDir();
    } catch (err) {
      return this.failed(byDay, err);
    }
    for (const [day, text] of byDay) {
      try {
        appendFileSync(path.join(this.dir, `${day}.jsonl`), text, { mode: 0o600 });
        metrics.audit.inc({ result: "written" }, lines(text));
      } catch (err) {
        this.failed(new Map([[day, text]]), err);
      }
    }
  }

  private failed(byDay: Map<string, string>, err: unknown) {
    let n = 0;
    for (const t of byDay.values()) n += lines(t);
    metrics.audit.inc({ result: "failed" }, n);
    this.log(`audit: ${n} events not written: ${err instanceof Error ? err.message : err}`);
  }

  private files(): string[] {
    try {
      return readdirSync(this.dir).filter((f) => FILE.test(f)).sort();
    } catch {
      return [];
    }
  }

  /** Delete day files older than `days` (by name). Returns the names removed. */
  prune(): string[] {
    const keepFrom = dayOf(this.now() - (this.days - 1) * DAY);
    const gone: string[] = [];
    for (const f of this.files()) {
      if (f.slice(0, 10) >= keepFrom) continue;
      try {
        rmSync(path.join(this.dir, f), { force: true });
        gone.push(f);
      } catch (err) {
        this.log(`audit: couldn't remove ${f}: ${err instanceof Error ? err.message : err}`);
      }
    }
    for (const d of this.dropped.keys()) if (d < keepFrom) this.dropped.delete(d);
    return gone;
  }

  /** Start: tighten the folder, prune now and hourly, write what's waiting when the process ends. */
  start(): void {
    try {
      this.ensureDir();
      chmodSync(this.dir, 0o700);
    } catch (err) {
      this.log(`audit: ${this.dir}: ${err instanceof Error ? err.message : err}`);
    }
    this.prune();
    setInterval(() => this.prune(), 3600_000).unref();
    process.once("exit", () => this.flushSync());
    for (const sig of ["SIGTERM", "SIGINT"] as const) {
      // systemd stops the app with SIGTERM: write the queue, then exit the way Node would have, unless another part
      // of the app handles the signal itself (it then decides when to exit, and "exit" above writes the rest)
      // Re-raised rather than process.exit(143): systemd counts death by SIGTERM as a clean stop, exit status 143 as a
      // failure (review 2026-12). With no listener left, Node gives the signal its default action.
      process.once(sig, () => {
        this.flushSync();
        if (process.listenerCount(sig) === 0) process.kill(process.pid, sig);
      });
    }
  }

  /**
   * Newest first, older than `before`. Reads whole day files backward, at most `maxFiles` of them per call (bounded
   * work); `next` is the `before` for the next page, null once nothing older is left. A page never splits events that
   * share one `at`.
   */
  read(q: { before?: number; limit?: number; user?: string; kinds?: AuditKind[]; maxFiles?: number }): { events: AuditEvent[]; next: number | null } {
    this.flushSync();
    const limit = Math.min(200, Math.max(1, q.limit ?? 100));
    const before = q.before ?? Infinity;
    const kinds = q.kinds?.length ? new Set(q.kinds) : null;
    const files = this.files()
      .filter((f) => dayStart(f.slice(0, 10)) < before)
      .reverse();
    const out: AuditEvent[] = [];
    let scanned = 0;
    for (const f of files) {
      if (scanned >= (q.maxFiles ?? 31)) return { events: out, next: dayStart(files[scanned - 1].slice(0, 10)) };
      scanned++;
      let text = "";
      try {
        text = readFileSync(path.join(this.dir, f), "utf8");
      } catch {
        continue;
      }
      const day: AuditEvent[] = [];
      for (const l of text.split("\n")) {
        if (!l) continue;
        try {
          const e = JSON.parse(l) as AuditEvent;
          if (typeof e.at !== "number" || !(e.at < before)) continue;
          if (kinds && !kinds.has(e.kind)) continue;
          if (q.user && e.user?.id !== q.user) continue;
          day.push(e);
        } catch {
          // a torn last line (power cut mid-append): skip it
        }
      }
      day.reverse().sort((a, b) => b.at - a.at); // lines are in the order written: the later of a tie comes first
      for (const e of day) {
        if (out.length >= limit && e.at !== out[out.length - 1].at) return { events: out, next: out[out.length - 1].at };
        out.push(e);
      }
    }
    return { events: out, next: null };
  }
}

const ip = (e: AuditEvent) => e.ip ?? "?";
const lines = (t: string) => t.split("\n").length - 1;

// ---------- what a request was ----------

/** A long token-shaped path part: base64url / hex secrets, never an id worth keeping (uuids are kept). */
const TOKENISH = /^[A-Za-z0-9_-]{24,}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Path parts that are secrets by position: /api/auth/invite/<token>, /api/presence/<token>, /s/<token>. */
const SECRET_AFTER = [/^\/api\/auth\/invite\/[^/]+/, /^\/api\/presence\/[^/]+/, /^\/s\/[^/]+/, /^\/api\/auth\/sessions\/[^/]+/];

/** "PUT /api/cameras/porch/zones": the request's path, tokens taken out, never its query or body. */
export function routeOf(method: string, p: string): string {
  let s = p.split("?")[0].slice(0, 300);
  for (const re of SECRET_AFTER) s = s.replace(re, (m) => m.slice(0, m.lastIndexOf("/") + 1) + ":token");
  s = s
    .split("/")
    .map((part) => {
      let d = part;
      try {
        d = decodeURIComponent(part);
      } catch {
        return ":bad";
      }
      return TOKENISH.test(d) && !UUID.test(d) ? ":token" : part;
    })
    .join("/");
  return `${method} ${s}`;
}

/**
 * Non-GET /api requests that aren't settings: sign-ins and sign-outs (their own kinds), presence reports, push
 * subscription refreshes at every app start, marking moments seen, Ask, search, previews and tests that change
 * nothing, and the browser's own content-policy reports.
 */
export const NOT_SETTINGS: RegExp[] = [
  /^\/api\/csp-report$/,
  /^\/api\/v1\//, // API keys: their own lines (kind api), written by apiv1.ts with the key's name
  /^\/api\/presence\//,
  /^\/api\/push\/(presence|subscribe|apns\/register|test)$/,
  /^\/api\/moments\/reviewed$/,
  /^\/api\/(ask|search)$/,
  /^\/api\/watches\/preview$/,
  /^\/api\/setup\/cameras\/test$/,
  /^\/api\/auth\/(login|logout|logout-others|logout-everywhere|passkey\/start|passkey\/finish|passkey\/register\/start)$/,
  /^\/api\/auth\/(invite|peer|sessions)\//,
];

const ZONES = /^\/api\/cameras\/([^/]+)\/zones$/;

const who = (u: User | undefined | null) => (u ? { id: u.id, name: u.name } : null);

/**
 * Middleware (mounted ahead of the routes): every successful non-GET under /api that is a setting becomes one line,
 * written when the response finishes. `userOf` finds the person for routes ahead of the session gate (/api/auth).
 */
export function auditRequests(audit: AuditFn, userOf?: (req: Request) => User | undefined) {
  return (req: Request, res: Response, next: NextFunction) => {
    const m = req.method;
    if (m === "GET" || m === "HEAD" || m === "OPTIONS") return next();
    const p = req.path;
    if (!p.startsWith("/api/") || NOT_SETTINGS.some((re) => re.test(p))) return next();
    let early: User | undefined;
    try {
      early = p.startsWith("/api/auth/") ? userOf?.(req) : undefined;
    } catch {
      early = undefined;
    }
    res.on("finish", () => {
      try {
        if (res.statusCode >= 400) return;
        const zone = m === "PUT" ? ZONES.exec(p) : null;
        audit({
          kind: zone ? "zones" : "settings",
          user: who((req as Authed).user ?? early),
          ip: clientAddress(req) || null,
          ...(zone ? { camera: decodeURIComponent(zone[1]) } : {}),
          detail: routeOf(m, p),
        });
      } catch {
        // outside any handler here: a throw would end the process
      }
    });
    next();
  };
}

/** One event from inside a route (watching, a sign-in): who and where from, off the request. */
export function auditOf(audit: AuditFn) {
  return (req: Request, e: Omit<AuditEntry, "ip" | "user"> & { user?: AuditEntry["user"] }) =>
    audit({ user: who((req as Authed).user), ...e, ip: clientAddress(req) || null });
}

/**
 * Who opened a live-view socket: Express never sees an upgrade, so this is clientAddress for a bare request, with the
 * same trust: a proxy's headers count only when the socket came from it (`trusted`, the app's own "trust proxy"), and
 * Cloudflare's only with auth.cloudflare on and from a Cloudflare address (homenet.ts pickClient).
 */
export function upgradeAddress(req: IncomingMessage, trusted: (addr: string, i: number) => boolean, cloudflare = false): string | null {
  const remote = req.socket.remoteAddress ?? "";
  if (!remote || !trusted(remote, 0)) return pickClient(remote, undefined, false).slice(0, 64) || null;
  // the nearest address the trusted hops didn't vouch for, as Express's req.ip picks it
  const hops = [remote, ...String(req.headers["x-forwarded-for"] ?? "").split(",").map((x) => x.trim()).filter(Boolean).reverse()];
  let i = 0;
  while (i < hops.length - 1 && trusted(hops[i], i)) i++;
  return pickClient(hops[i], req.headers["cf-connecting-ip"], cloudflare && i > 0).slice(0, 64) || null;
}

// ---------- GET /api/audit (admins) ----------

const Query = z.object({
  before: z.coerce.number().positive().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  user: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional(),
  kind: z
    .string()
    .max(300)
    .optional()
    .transform((s, ctx) => {
      if (!s) return undefined;
      const ks = s.split(",");
      if (ks.some((k) => !AUDIT_KINDS.includes(k as AuditKind))) {
        ctx.addIssue({ code: "custom", message: "kind" });
        return z.NEVER;
      }
      return ks as AuditKind[];
    }),
});

export function auditRoutes(log: AuditLog, isAdmin: (req: Request) => boolean) {
  const r = express.Router();
  r.get("/", (req, res) => {
    if (!isAdmin(req)) return res.status(403).json({ error: "Only an admin can see the audit log" });
    const q = Query.safeParse(req.query);
    if (!q.success) return res.status(400).json({ error: "before, limit (1-200), user, kind" });
    const { kind, ...rest } = q.data;
    res.set("cache-control", "no-store").json(log.read({ ...rest, kinds: kind }));
  });
  return r;
}
