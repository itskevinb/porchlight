import { isIP } from "node:net";
import { createHash, createHmac, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { chownSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import express, { type NextFunction, type Request, type Response } from "express";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { z } from "zod";
import { clientAddress, fromLan } from "./homenet.js";
import { noAudit, type AuditEntry, type AuditFn } from "./audit.js";

// Sign-in (2026-10-16): passkeys, or a password plus an authenticator code; accounts by invite link.
// - Passkeys (Face ID / Touch ID) on the HTTPS name; password + 6-digit authenticator code everywhere as the backup.
// - Accounts come from invite links (admin page or `auth-cli.js invite`); the invitee sets a password and adds the code.
// - Sessions: random token in an HttpOnly cookie, only its SHA-256 kept on disk; 90 days, renewed on use.
// - State lives in one JSON file (0600), re-read when its mtime changes so the CLI can edit it while the app runs.

const DAY = 86400;
export const SESSION_DAYS = 90;
const INVITE_HOURS = 72;
const MAX_FLOWS = 1_000;
// The session cookie's name. An install that ran under another name keeps its own (config auth.cookie), so a rename
// doesn't sign everybody out.
export let COOKIE = "porchlight_session";
export function setCookieName(name: string) {
  COOKIE = name;
}

export interface Passkey {
  id: string; // credential id, base64url
  publicKey: string; // base64url
  counter: number;
  transports?: string[];
  name: string;
  created: number;
}

export interface User {
  id: string;
  name: string; // sign-in name, lowercase
  display: string;
  admin: boolean;
  passwordHash?: string;
  totpSecret?: string; // base32
  lastTotpStep?: number; // a code is good once
  passkeys: Passkey[];
  created: number;
  cameras?: string[]; // which cameras this person sees; absent = all. Admins always see all.
  clock?: "12" | "24"; // how times are shown (Settings → Display); absent = 24-hour
  tiles?: string[]; // Now page camera order (camera ids, first = top left); absent = config order
}

/** Camera ids a user may see (all of them for admins, for accounts without a list, and with auth off). */
export function camerasFor(u: User | undefined, all: string[]): Set<string> {
  if (!u || u.admin || !u.cameras) return new Set(all);
  return new Set(all.filter((id) => u.cameras!.includes(id)));
}

interface Session {
  hash: string; // sha256(token)
  userId: string;
  created: number;
  lastSeen: number;
  expires: number;
  device: string;
}

interface Invite {
  hash: string;
  userId: string;
  expires: number;
  totpSecret: string; // offered on the setup page, saved once confirmed with a code
}

interface AuthData {
  users: User[];
  sessions: Session[];
  invites: Invite[];
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const token = () => randomBytes(32).toString("base64url");
const nowS = () => Math.floor(Date.now() / 1000);

// ---------- passwords (scrypt) ----------

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password.normalize("NFKC"), salt, 32, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64url")}$${hash.toString("base64url")}`;
}

export function checkPassword(password: string, stored: string | undefined): boolean {
  // Unknown user: still spend the scrypt time, so timing doesn't reveal which names exist.
  const parts = (stored ?? `scrypt$${SCRYPT.N}$8$1$${"A".repeat(22)}$${"A".repeat(43)}`).split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, salt, hash] = parts;
  const want = Buffer.from(hash, "base64url");
  const got = scryptSync(password.normalize("NFKC"), Buffer.from(salt, "base64url"), want.length, { N: Number(n), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem });
  return timingSafeEqual(got, want) && stored !== undefined;
}

// ---------- TOTP (RFC 6238: SHA-1, 30 s, 6 digits) ----------

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const b of buf) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function unbase32(s: string): Buffer {
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const c of s.replace(/=+$/, "").toUpperCase()) {
    const i = B32.indexOf(c);
    if (i < 0) continue;
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function totpAt(secret: string, step: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac("sha1", unbase32(secret)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1_000_000).padStart(6, "0");
}

/** The time step a code matches (±1 step for clock drift), or null. */
export function totpStep(secret: string, code: string, t = Date.now() / 1000): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const now = Math.floor(t / 30);
  for (const s of [now, now - 1, now + 1]) {
    if (timingSafeEqual(Buffer.from(totpAt(secret, s)), Buffer.from(code))) return s;
  }
  return null;
}

export const totpUri = (secret: string, name: string) =>
  `otpauth://totp/Porchlight:${encodeURIComponent(name)}?secret=${secret}&issuer=Porchlight&period=30&digits=6&algorithm=SHA1`;

// ---------- store ----------

export class AuthStore {
  private data: AuthData = { users: [], sessions: [], invites: [] };
  private mtime = 0;

  constructor(private file: string | null) {
    this.reload();
  }

  private reload() {
    if (!this.file) return;
    try {
      const m = statSync(this.file).mtimeMs;
      if (m === this.mtime) return;
      this.data = { users: [], sessions: [], invites: [], ...JSON.parse(readFileSync(this.file, "utf8")) };
      this.mtime = m;
    } catch {
      // no file yet: no accounts
    }
  }

  private save() {
    const t = nowS();
    this.data.sessions = this.data.sessions.filter((s) => s.expires > t);
    this.data.invites = this.data.invites.filter((i) => i.expires > t);
    if (!this.file) return;
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 1), { mode: 0o600 });
    // Run as root (auth-cli through `docker compose exec`, or by hand on a server): give the file to whoever owns the
    // state folder, or the app (an unprivileged user) can no longer read its own accounts.
    if (process.getuid?.() === 0) {
      const dir = statSync(path.dirname(this.file));
      if (dir.uid !== 0) chownSync(tmp, dir.uid, dir.gid);
    }
    renameSync(tmp, this.file);
    this.mtime = statSync(this.file).mtimeMs;
  }

  users(): User[] {
    this.reload();
    return this.data.users;
  }

  private setupCode: string | null = null;
  /**
   * First run: while there are no accounts, a one-time code (in the log and in <auth file>.first-run, 0600) lets
   * whoever installed it create the first admin from the browser. Null once anyone exists.
   */
  firstRunCode(): string | null {
    if (this.users().length > 0) {
      if (this.setupCode && this.file) rmSync(`${this.file}.first-run`, { force: true });
      this.setupCode = null;
      return null;
    }
    if (!this.setupCode) {
      const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I
      const b = randomBytes(8);
      const c = [...b].map((x) => abc[x % abc.length]).join("");
      this.setupCode = `${c.slice(0, 4)}-${c.slice(4)}`;
      if (this.file) writeFileSync(`${this.file}.first-run`, this.setupCode + "\n", { mode: 0o600 });
      console.log(`FIRST RUN: no accounts yet. Open the app and enter this setup code to create the first admin: ${this.setupCode}`);
    }
    return this.setupCode;
  }

  user(id: string): User | undefined {
    return this.users().find((u) => u.id === id);
  }

  byName(name: string): User | undefined {
    return this.users().find((u) => u.name === name.trim().toLowerCase());
  }

  updateUser(id: string, fn: (u: User) => void) {
    const u = this.user(id);
    if (!u) return;
    fn(u);
    this.save();
  }

  /** New account (no way in yet) plus its invite link token. */
  addUser(name: string, display: string, admin: boolean, cameras?: string[]): { user: User; invite: string } {
    const n = name.trim().toLowerCase();
    if (!/^[a-z0-9._-]{2,32}$/.test(n)) throw new Error("name: 2-32 letters, digits, . _ -");
    if (this.byName(n)) throw new Error(`there's already an account called ${n}`);
    const user: User = { id: randomUUID(), name: n, display: display.trim() || n, admin, passkeys: [], created: nowS(), ...(cameras && !admin ? { cameras } : {}) };
    this.data.users.push(user);
    return { user, invite: this.invite(user.id) };
  }

  removeUser(id: string) {
    this.reload();
    this.data.users = this.data.users.filter((u) => u.id !== id);
    this.data.sessions = this.data.sessions.filter((s) => s.userId !== id);
    this.data.invites = this.data.invites.filter((i) => i.userId !== id);
    this.save();
  }

  /** A setup link token (replaces any earlier one for this user). */
  invite(userId: string): string {
    this.reload();
    const t = token();
    this.data.invites = this.data.invites.filter((i) => i.userId !== userId);
    this.data.invites.push({ hash: sha256(t), userId, expires: nowS() + INVITE_HOURS * 3600, totpSecret: base32(randomBytes(20)) });
    this.save();
    return t;
  }

  findInvite(t: string): (Invite & { user: User }) | null {
    this.reload();
    const i = this.data.invites.find((x) => x.hash === sha256(t) && x.expires > nowS());
    const user = i && this.user(i.userId);
    return i && user ? { ...i, user } : null;
  }

  useInvite(t: string) {
    this.data.invites = this.data.invites.filter((x) => x.hash !== sha256(t));
    this.save();
  }

  startSession(userId: string, device: string): string {
    this.reload();
    const t = token();
    const now = nowS();
    this.data.sessions.push({ hash: sha256(t), userId, created: now, lastSeen: now, expires: now + SESSION_DAYS * DAY, device: device.slice(0, 120) });
    this.save();
    return t;
  }

  /** The signed-in user for a session token; renews the session (at most hourly). `renewed` = re-send the cookie. */
  session(t: string | undefined): { user: User; renewed: boolean } | null {
    if (!t) return null;
    this.reload();
    const now = nowS();
    const s = this.data.sessions.find((x) => x.hash === sha256(t));
    if (!s || s.expires <= now) return null;
    const user = this.user(s.userId);
    if (!user) return null;
    let renewed = false;
    if (now - s.lastSeen > 3600) {
      s.lastSeen = now;
      s.expires = now + SESSION_DAYS * DAY;
      this.save();
      renewed = true;
    }
    return { user, renewed };
  }

  endSession(t: string) {
    this.reload();
    this.data.sessions = this.data.sessions.filter((s) => s.hash !== sha256(t));
    this.save();
  }

  endAllSessions(userId: string) {
    this.reload();
    this.data.sessions = this.data.sessions.filter((s) => s.userId !== userId);
    this.save();
  }

  /** This person's sessions, newest use first. `id` is a short piece of the token's hash: enough to pick one, useless to sign in. */
  sessionsOf(userId: string): { id: string; hash: string; device: string; created: number; lastSeen: number }[] {
    this.reload();
    return this.data.sessions
      .filter((s) => s.userId === userId && s.expires > nowS())
      .sort((a, b) => b.lastSeen - a.lastSeen)
      .map((s) => ({ id: s.hash.slice(0, 16), hash: s.hash, device: s.device, created: s.created, lastSeen: s.lastSeen }));
  }

  /** Ends one of this person's sessions by its short id; false when there's no such session of theirs. */
  endSessionById(userId: string, id: string): boolean {
    this.reload();
    const before = this.data.sessions.length;
    this.data.sessions = this.data.sessions.filter((s) => !(s.userId === userId && s.hash.slice(0, 16) === id));
    if (this.data.sessions.length === before) return false;
    this.save();
    return true;
  }

  /** Signs this person out everywhere but the session `keep` (a token). Returns how many ended. */
  endOtherSessions(userId: string, keep: string): number {
    this.reload();
    const k = sha256(keep);
    const before = this.data.sessions.length;
    this.data.sessions = this.data.sessions.filter((s) => s.userId !== userId || s.hash === k);
    this.save();
    return before - this.data.sessions.length;
  }

  sessionCount(userId: string): number {
    this.reload();
    return this.data.sessions.filter((s) => s.userId === userId && s.expires > nowS()).length;
  }

  findPasskey(id: string): { user: User; key: Passkey } | null {
    for (const user of this.users()) {
      const key = user.passkeys.find((k) => k.id === id);
      if (key) return { user, key };
    }
    return null;
  }
}

// ---------- brute-force limits ----------

export class Limiter {
  private hits = new Map<string, number[]>();
  constructor(
    private max: number,
    private windowS: number,
  ) {}
  blocked(key: string, t = Date.now() / 1000): boolean {
    const list = (this.hits.get(key) ?? []).filter((x) => x > t - this.windowS);
    if (list.length) this.hits.set(key, list);
    else this.hits.delete(key);
    return list.length >= this.max;
  }
  fail(key: string, t = Date.now() / 1000) {
    // keys are whatever was typed or wherever it came from: sweep the expired ones before the map grows large (HTTP-7)
    if (this.hits.size >= 10_000) for (const k of [...this.hits.keys()]) this.blocked(k, t);
    this.hits.set(key, [...(this.hits.get(key) ?? []), t]);
  }
  clear(key: string) {
    this.hits.delete(key);
  }
  get size() {
    return this.hits.size;
  }
}

/**
 * Misses per key with a growing wait instead of a hard lock: the first `free` cost nothing, then each one doubles
 * the wait before the next try (base, 2 x base, ... up to maxS). An hour without a miss forgets the key.
 */
export class Backoff {
  private misses = new Map<string, { n: number; last: number }>();
  constructor(
    private free: number,
    private baseS: number,
    private maxS: number,
  ) {}
  /** Seconds until `key` may try again (0 = now). */
  waitS(key: string, t = Date.now() / 1000): number {
    const e = this.misses.get(key);
    if (!e) return 0;
    if (t - e.last > 3600) {
      this.misses.delete(key);
      return 0;
    }
    if (e.n < this.free) return 0;
    return Math.max(0, e.last + Math.min(this.maxS, this.baseS * 2 ** (e.n - this.free)) - t);
  }
  fail(key: string, t = Date.now() / 1000) {
    if (this.misses.size >= 10_000) for (const [k, v] of this.misses) if (t - v.last > 3600) this.misses.delete(k);
    const e = this.misses.get(key);
    this.misses.set(key, { n: (e && t - e.last <= 3600 ? e.n : 0) + 1, last: t });
  }
  clear(key: string) {
    this.misses.delete(key);
  }
}

// ---------- HTTP ----------

/**
 * Another family app that signs people in with these accounts (the audiobook app, 2026-10-21). It has its own sign-in page
 * and sessions; its server asks this one to check a password + code or a passkey, using a shared secret token.
 * Passkeys stay registered to this rpId; the peer's origins are listed in /.well-known/webauthn so browsers allow
 * them there (WebAuthn related origins).
 */
export interface Peer {
  name: string;
  origins: string[];
  token: string;
  /** Its native iPhone apps (TEAMID.bundle.id), for /.well-known/apple-app-site-association. */
  apps?: string[];
}

export interface AuthOptions {
  store: AuthStore;
  rpId: string; // passkeys belong to this host name (cameras.example.com)
  origins: string[]; // where passkey ceremonies may happen (https://cameras.example.com)
  publicUrl?: string; // base for invite links; absent = the address the admin's browser used (a Docker install on the LAN)
  cameras: string[]; // every camera id, for per-person access
  peers?: Peer[];
  /** Sign-ins, failed sign-ins and sign-outs (audit.ts). Never a password, code or token. */
  audit?: AuditFn;
  /** The house's time zone (`ask.timeZone`, Settings → This install; `appTimeZone`: none while it is only UTC), given
   *  to anyone signed in so the apps show times in house time (WEB-19). Never on the open `/site`: it says roughly
   *  where the house is. */
  timeZone?: string;
}

/** The origins other than our own that may use our passkeys: the body of /.well-known/webauthn. */
export const relatedOrigins = (peers: Peer[] | undefined) => [...new Set((peers ?? []).flatMap((p) => p.origins))];

/** Every peer's iPhone apps: the body of /.well-known/apple-app-site-association (webcredentials). */
export const appIds = (peers: Peer[] | undefined) => [...new Set((peers ?? []).flatMap((p) => p.apps ?? []))];

/**
 * Where a peer's passkey sign-ins may come from. A native iPhone app's passkey reports our own rpId as its origin
 * (`https://<rpId>`, not the peer's address), so a peer with apps also accepts that one. Only for checking a
 * sign-in: passkeys are still only ever added on web pages.
 */
export const peerOrigins = (p: Peer, rpId: string) => (p.apps?.length ? [...new Set([...p.origins, `https://${rpId}`])] : p.origins);

export function readCookie(header: string | undefined, name: string = COOKIE): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return undefined; // a bad escape (%E0) is no session, not an error (HTTP-1)
      }
    }
  }
  return undefined;
}

function setCookie(req: Request, res: Response, value: string, maxAge: number) {
  // Secure only over HTTPS (behind Caddy); the LAN address is plain HTTP and the cookie must still work there.
  const secure = req.protocol === "https" ? "; Secure" : "";
  res.append("set-cookie", `${COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`);
}

/** Who's asking, for the brute-force limits: Cloudflare's client IP when the request came through Caddy. */
const clientIp = (req: Request): string => clientAddress(req) || "?";

const device = (req: Request) => String(req.headers["user-agent"] ?? "unknown device");

export type Authed = Request & { user?: User };

const CameraList = z.array(z.string().max(64)).max(64).nullable();

const PasskeyFinish = z.object({ flow: z.string(), response: z.record(z.string(), z.unknown()) });

export function authRoutes(o: AuthOptions) {
  const r = express.Router();
  const perIp = new Limiter(20, 15 * 60);
  // Per account (HTTP-6): misses count per (name, address), so someone elsewhere can't lock a person out by typing
  // their name. 5 free, then 2 s, 4 s, ... up to 15 min between tries from that address. The per-name ceiling counts
  // every address but only holds back sign-ins from outside the house: one address can't reach it (perIp is 20 per
  // 15 min), and even many can never lock out a sign-in on the LAN.
  const perUserAt = new Backoff(5, 2, 15 * 60);
  const perUser = new Limiter(100, 15 * 60);
  // WebAuthn challenges by flow id, 5 minutes.
  // A flow with a userId adds a passkey to that account (peer = the family app that asked); without, it signs in.
  // At most MAX_FLOWS: starting one needs no sign-in, so a flood drops the oldest instead of growing the map (HTTP-7).
  const flows = new Map<string, { challenge: string; userId?: string; peer?: string; expires: number }>();
  const newFlow = (challenge: string, userId?: string, peer?: string) => {
    const now = nowS();
    for (const [k, v] of flows) if (v.expires < now) flows.delete(k);
    for (const k of flows.keys()) {
      if (flows.size < MAX_FLOWS) break;
      flows.delete(k); // Map order = oldest first
    }
    const id = token();
    flows.set(id, { challenge, userId, peer, expires: now + 300 });
    return id;
  };
  const takeFlow = (id: string) => {
    const f = flows.get(id);
    flows.delete(id);
    return f && f.expires >= nowS() ? f : null;
  };

  // Audit (audit.ts): who and from where; a failed try names the account only when one has that name, so a password
  // typed into the name box is never written down.
  const audit = o.audit ?? noAudit;
  const note = (req: Request, e: AuditEntry) => audit({ ...e, ip: clientAddress(req) || null });
  const tried = (name: string) => {
    const u = o.store.byName(name);
    return u ? { user: { id: u.id, name: u.name }, who: u.name } : { user: null, who: "an unknown name" };
  };
  const failed = (req: Request, method: string, status: number, name?: string) => {
    const t = name === undefined ? null : tried(name);
    const why = status === 429 ? "too many tries" : status === 400 ? "expired or malformed" : "didn't match";
    note(req, { kind: "signin_failed", user: t?.user ?? null, detail: `${method}${t ? ` as ${t.who}` : ""}: ${why}` });
  };

  function signIn(req: Request, res: Response, user: User, method: string) {
    // The session this browser had (if any) ends: its cookie is replaced, so it would linger as a ghost device (HTTP-12)
    const old = readCookie(req.headers.cookie);
    if (old) o.store.endSession(old);
    setCookie(req, res, o.store.startSession(user.id, device(req)), SESSION_DAYS * DAY);
    note(req, { kind: "signin", user: { id: user.id, name: user.name }, detail: method });
  }

  // The address this request was sent to, as the browser sees it (Origin on a POST, else protocol + Host).
  const addressOf = (req: Request) => String(req.headers.origin ?? `${req.protocol}://${req.headers.host}`);
  // Passkeys only work where the browser's origin is one we verify them against (auth.origins). A secure context alone
  // isn't enough: http://localhost is one, and a passkey made there fails the origin check (public review 3.2).
  const passkeysHere = (req: Request) => o.origins.includes(addressOf(req));

  const me = (u: User, req: Request) => ({
    id: u.id,
    name: u.name,
    display: u.display,
    admin: u.admin,
    hasPassword: !!u.passwordHash && !!u.totpSecret,
    passkeys: u.passkeys.map((k) => ({ id: k.id, name: k.name, created: k.created })),
    passkeysHere: passkeysHere(req),
    devices: o.store.sessionCount(u.id),
    cameras: [...camerasFor(u, o.cameras)],
    clock: u.clock ?? "24",
    tiles: u.tiles ?? [],
    timeZone: o.timeZone ?? null,
  });

  function requireUser(req: Authed, res: Response): User | null {
    const s = o.store.session(readCookie(req.headers.cookie));
    if (!s) {
      res.status(401).json({ error: "Sign in first" });
      return null;
    }
    return s.user;
  }

  // Public: the HTTPS address passkeys and notifications need, so the sign-in page can point people to it, and where
  // passkeys work (the sign-in and setup pages offer them only there). `origins` is what the browser compares its own
  // address with: behind a proxy the app doesn't trust, or one that rewrites Host, the request alone says plain http
  // on the wrong name (PR 71 review), while the browser's origin is exactly what the passkey check uses.
  r.get("/site", (req, res) => {
    res.json({ publicUrl: o.publicUrl, origins: o.origins, passkeysHere: passkeysHere(req) });
  });

  r.get("/me", (req, res) => {
    const u = requireUser(req, res);
    if (u) res.json({ user: me(u, req) });
  });

  // Your own display preferences (any signed-in person).
  r.patch("/me", (req, res) => {
    const u = requireUser(req, res);
    if (!u) return;
    const body = z
      .object({ clock: z.enum(["12", "24"]).optional(), tiles: z.array(z.string().regex(/^[A-Za-z0-9._-]{1,64}$/)).max(64).optional() })
      .refine((b) => b.clock || b.tiles, "nothing to change")
      .safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "clock: 12 or 24, or tiles: camera ids" });
    o.store.updateUser(u.id, (x) => {
      if (body.data.clock) x.clock = body.data.clock;
      if (body.data.tiles) x.tiles = [...new Set(body.data.tiles)]; // unknown ids are harmless: only cameras shown are sorted
    });
    res.json({ user: me(o.store.user(u.id)!, req) });
  });

  // First run (no accounts): the setup code from the log turns into the first admin and their setup link.
  o.store.firstRunCode();
  r.get("/first-run", (_req, res) => {
    res.json({ needed: o.store.users().length === 0 });
  });
  r.post("/first-run", (req, res) => {
    const body = z.object({ code: z.string().max(20), name: z.string().max(32), display: z.string().max(60) }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "setup code, name and display name" });
    const ip = clientIp(req);
    if (perIp.blocked(ip)) return res.status(429).json({ error: "Too many tries. Wait 15 minutes." });
    const want = o.store.firstRunCode();
    if (!want) return res.status(409).json({ error: "This install already has an admin. Sign in instead." });
    const got = body.data.code.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (got.length !== 8 || !timingSafeEqual(Buffer.from(got), Buffer.from(want.replace("-", "")))) {
      perIp.fail(ip);
      return res.status(401).json({ error: "That isn't the setup code. It's in the app's log (and in the file next to auth.json)." });
    }
    try {
      const { invite } = o.store.addUser(body.data.name, body.data.display, true);
      res.json({ token: invite });
    } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  type Checked = { user: User } | { status: number; error: string };
  const LoginBody = z.object({ name: z.string().max(64), password: z.string().max(200), code: z.string().max(10) });

  // Password + code. `ip` is the limiter key: the caller's address, or the peer's name plus the address it reports.
  // `lan`: that address is inside the house, which the per-name ceiling never holds back.
  function checkLogin(body: z.infer<typeof LoginBody>, ip: string, lan: boolean): Checked {
    const name = body.name.trim().toLowerCase();
    const at = `${name}|${ip}`;
    if (perIp.blocked(ip) || perUserAt.waitS(at) > 0 || (!lan && perUser.blocked(name))) return { status: 429, error: "Too many tries. Wait a few minutes." };
    const u = o.store.byName(name);
    const pwOk = checkPassword(body.password, u?.passwordHash);
    const step = u?.totpSecret ? totpStep(u.totpSecret, body.code.replace(/\s/g, "")) : null;
    if (!u || !pwOk || step === null || (u.lastTotpStep !== undefined && step <= u.lastTotpStep)) {
      perIp.fail(ip);
      perUserAt.fail(at);
      perUser.fail(name);
      return { status: 401, error: "That didn't match. Check the name, password and code." };
    }
    perUserAt.clear(at);
    o.store.updateUser(u.id, (x) => (x.lastTotpStep = step));
    return { user: u };
  }

  async function checkPasskey(raw: unknown, origins: string[], ip: string): Promise<Checked> {
    const body = PasskeyFinish.safeParse(raw);
    if (perIp.blocked(ip)) return { status: 429, error: "Too many tries. Wait 15 minutes." };
    const flow = body.success ? takeFlow(body.data.flow) : null;
    if (!body.success || !flow || flow.userId) return { status: 400, error: "That sign-in expired. Try again." };
    const response = body.data.response as unknown as AuthenticationResponseJSON;
    const found = o.store.findPasskey(String(response.id));
    if (!found) {
      perIp.fail(ip);
      return { status: 401, error: "This passkey isn't registered here (removed, or for another account)." };
    }
    try {
      const v = await verifyAuthenticationResponse({
        response,
        expectedChallenge: flow.challenge,
        expectedOrigin: origins,
        expectedRPID: o.rpId,
        credential: { id: found.key.id, publicKey: Buffer.from(found.key.publicKey, "base64url"), counter: found.key.counter, transports: found.key.transports },
        requireUserVerification: true,
      });
      if (!v.verified) throw new Error("not verified");
      o.store.updateUser(found.user.id, (u) => {
        const k = u.passkeys.find((x) => x.id === found.key.id);
        if (k) k.counter = v.authenticationInfo.newCounter;
      });
    } catch {
      perIp.fail(ip);
      return { status: 401, error: "The passkey didn't check out. Try again." };
    }
    return { user: found.user };
  }

  const passkeyOptions = async () => {
    const options = await generateAuthenticationOptions({ rpID: o.rpId, userVerification: "required" });
    return { flow: newFlow(options.challenge), options };
  };

  // Password + code (everywhere, including the plain-HTTP LAN address).
  r.post("/login", (req, res) => {
    const body = LoginBody.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "name, password and code" });
    const c = checkLogin(body.data, clientIp(req), fromLan(req));
    if (!("user" in c)) {
      failed(req, "password", c.status, body.data.name);
      return res.status(c.status).json({ error: c.error });
    }
    signIn(req, res, c.user, "password");
    res.json({ user: me(c.user, req) });
  });

  // Passkey sign-in: discoverable credentials, so no name to type.
  r.post("/passkey/start", async (_req, res) => {
    res.json(await passkeyOptions());
  });

  r.post("/passkey/finish", async (req, res) => {
    const c = await checkPasskey(req.body, o.origins, clientIp(req));
    if (!("user" in c)) {
      failed(req, "passkey", c.status);
      return res.status(c.status).json({ error: c.error });
    }
    signIn(req, res, c.user, "passkey");
    res.json({ user: me(c.user, req) });
  });

  // ---------- peers: other family apps checking sign-ins (server to server) ----------
  // Same accounts, limits and one-use codes as signing in here. A peer only learns who someone is (id, name,
  // display name, admin), never a password hash, secret or session of ours.
  const peerUser = (u: User) => ({ id: u.id, name: u.name, display: u.display, admin: u.admin });
  const peerMisses = new Limiter(20, 15 * 60);
  const peerOf = (req: Request): Peer | null => {
    const m = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ""));
    if (!m) return null;
    const got = createHash("sha256").update(m[1]).digest();
    return (o.peers ?? []).find((p) => p.token && timingSafeEqual(createHash("sha256").update(p.token).digest(), got)) ?? null;
  };
  const peer = express.Router();
  peer.use((req, res, next) => {
    const ip = clientIp(req);
    if (peerMisses.blocked(ip)) return res.status(429).json({ error: "too many tries" });
    const p = peerOf(req);
    if (!p) {
      peerMisses.fail(ip);
      return res.status(401).json({ error: "unknown peer" });
    }
    res.locals.peer = p;
    next();
  });
  // The address of the person signing in, as the peer saw it, so one person's typos don't lock out the household.
  // Never counted as the LAN for the per-name ceiling: the address is only the peer's word.
  const peerIp = (req: Request, res: Response) => `peer:${(res.locals.peer as Peer).name}:${String(req.body?.ip ?? "?").slice(0, 64)}`;
  const reply = (res: Response, c: Checked) => ("user" in c ? res.json({ user: peerUser(c.user) }) : res.status(c.status).json({ error: c.error }));
  // The peer's server is the address; the address it reports for the person is only its word, kept in the detail.
  const peerMethod = (req: Request, res: Response, how = "") => {
    const said = String(req.body?.ip ?? "");
    return `peer:${(res.locals.peer as Peer).name}${how}${isIP(said) ? ` for ${said}` : ""}`;
  };
  const peerNote = (req: Request, res: Response, c: Checked, how = "", name?: string) => {
    if ("user" in c) note(req, { kind: "signin", user: { id: c.user.id, name: c.user.name }, detail: peerMethod(req, res, how) });
    else failed(req, peerMethod(req, res, how), c.status, name);
  };

  peer.post("/login", (req, res) => {
    const body = LoginBody.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "name, password and code" });
    const c = checkLogin(body.data, peerIp(req, res), false);
    peerNote(req, res, c, "", body.data.name);
    reply(res, c);
  });
  peer.post("/passkey/start", async (_req, res) => {
    res.json(await passkeyOptions());
  });
  peer.post("/passkey/finish", async (req, res) => {
    const c = await checkPasskey(req.body, peerOrigins(res.locals.peer as Peer, o.rpId), peerIp(req, res));
    peerNote(req, res, c, " passkey");
    reply(res, c);
  });
  // A passkey made on the peer's own page (the chore app on a child's Android phone, 2026-10-23), for its origins. The
  // person types their password + code again first, so the peer alone can never add a passkey to anyone's account.
  peer.post("/passkey/register/start", async (req, res) => {
    const body = LoginBody.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "name, password and code" });
    const c = checkLogin(body.data, peerIp(req, res), false);
    if (!("user" in c)) {
      failed(req, peerMethod(req, res, " (to add a passkey)"), c.status, body.data.name);
      return res.status(c.status).json({ error: c.error });
    }
    res.json({ user: peerUser(c.user), ...(await registerOptions(c.user, (res.locals.peer as Peer).name)) });
  });
  peer.post("/passkey/register/finish", async (req, res) => {
    const p = res.locals.peer as Peer;
    const body = PasskeyFinish.extend({ device: z.string().max(400).optional() }).safeParse(req.body);
    const flow = body.success ? takeFlow(body.data.flow) : null;
    const u = flow?.userId ? o.store.user(flow.userId) : undefined;
    if (!body.success || !flow || flow.peer !== p.name || !u) return res.status(400).json({ error: "That took too long. Try again." });
    const err = await addPasskey(u, body.data.response, flow.challenge, p.origins, deviceName(body.data.device ?? ""));
    if (err) return res.status(400).json({ error: err });
    note(req, { kind: "settings", user: { id: u.id, name: u.name }, detail: `peer:${p.name} added a passkey` });
    res.json({ user: peerUser(u) });
  });
  // Every account, so a peer can set people up before they've signed in there (the chore app's crew). setUp = the
  // invite has been used (a password or a passkey exists).
  peer.get("/users", (_req, res) => {
    res.json({ users: o.store.users().map((u) => ({ ...peerUser(u), setUp: !!u.passwordHash || u.passkeys.length > 0 })) });
  });
  // Peers re-check now and then that an account still exists (removed here = signed out there).
  peer.get("/users/:id", (req, res) => {
    const u = o.store.user(String(req.params.id));
    if (!u) return res.status(404).json({ error: "no such account" });
    res.json({ user: peerUser(u) });
  });
  r.use("/peer", peer);

  // Add a passkey to an account: here (signed in) or for a peer (after a fresh password + code there).
  const registerOptions = async (u: User, peer?: string) => {
    const options = await generateRegistrationOptions({
      rpName: "Porchlight",
      rpID: o.rpId,
      userName: u.name,
      userDisplayName: u.display,
      userID: new TextEncoder().encode(u.id),
      attestationType: "none",
      excludeCredentials: u.passkeys.map((k) => ({ id: k.id, transports: k.transports })),
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
    return { flow: newFlow(options.challenge, u.id, peer), options };
  };
  async function addPasskey(u: User, response: unknown, challenge: string, origins: string[], name: string): Promise<string | null> {
    try {
      const v = await verifyRegistrationResponse({
        response: response as RegistrationResponseJSON,
        expectedChallenge: challenge,
        expectedOrigin: origins,
        expectedRPID: o.rpId,
        requireUserVerification: true,
      });
      if (!v.verified) throw new Error("not verified");
      const c = v.registrationInfo.credential;
      o.store.updateUser(u.id, (x) =>
        x.passkeys.push({
          id: c.id,
          publicKey: Buffer.from(c.publicKey).toString("base64url"),
          counter: c.counter,
          transports: c.transports,
          name,
          created: nowS(),
        }),
      );
      return null;
    } catch (err) {
      return `Couldn't add the passkey: ${err instanceof Error ? err.message : err}`;
    }
  }

  // Add a passkey to the signed-in account (on the HTTPS name only; browsers refuse elsewhere).
  r.post("/passkey/register/start", async (req, res) => {
    const u = requireUser(req, res);
    if (!u) return;
    res.json(await registerOptions(u));
  });

  r.post("/passkey/register/finish", async (req, res) => {
    const u = requireUser(req, res);
    if (!u) return;
    const body = PasskeyFinish.extend({ name: z.string().max(60).optional() }).safeParse(req.body);
    const flow = body.success ? takeFlow(body.data.flow) : null;
    if (!body.success || !flow || flow.userId !== u.id || flow.peer) return res.status(400).json({ error: "That took too long. Try again." });
    const err = await addPasskey(u, body.data.response, flow.challenge, o.origins, body.data.name?.trim() || deviceName(device(req)));
    if (err) return res.status(400).json({ error: err });
    res.json({ user: me(o.store.user(u.id)!, req) });
  });

  r.delete("/passkeys/:id", (req, res) => {
    const u = requireUser(req, res);
    if (!u) return;
    o.store.updateUser(u.id, (x) => (x.passkeys = x.passkeys.filter((k) => k.id !== req.params.id)));
    res.json({ user: me(o.store.user(u.id)!, req) });
  });

  r.post("/logout", (req, res) => {
    const t = readCookie(req.headers.cookie);
    const u = t ? o.store.session(t)?.user : undefined;
    if (t) o.store.endSession(t);
    if (u) note(req, { kind: "signout", user: { id: u.id, name: u.name }, detail: "this device" });
    setCookie(req, res, "", 0);
    res.json({ ok: true });
  });

  // Settings → Signed in: each device this person is signed in on, and signing out one or all the others.
  r.get("/sessions", (req, res) => {
    const u = requireUser(req, res);
    if (!u) return;
    const here = sha256(readCookie(req.headers.cookie) ?? "");
    res.json({
      sessions: o.store.sessionsOf(u.id).map((s) => ({ id: s.id, device: sessionLabel(s.device), created: s.created, lastSeen: s.lastSeen, here: s.hash === here })),
    });
  });

  r.delete("/sessions/:id", (req, res) => {
    const u = requireUser(req, res);
    if (!u) return;
    const id = String(req.params.id);
    if (sha256(readCookie(req.headers.cookie) ?? "").slice(0, 16) === id) return res.status(400).json({ error: "Use Sign out for this device" });
    if (!/^[0-9a-f]{16}$/.test(id) || !o.store.endSessionById(u.id, id)) return res.status(404).json({ error: "Already signed out" });
    note(req, { kind: "signout", user: { id: u.id, name: u.name }, detail: "another device" });
    res.json({ ok: true });
  });

  r.post("/logout-others", (req, res) => {
    const u = requireUser(req, res);
    if (!u) return;
    const ended = o.store.endOtherSessions(u.id, readCookie(req.headers.cookie)!);
    note(req, { kind: "signout", user: { id: u.id, name: u.name }, detail: `every other device (${ended})` });
    res.json({ ended });
  });

  r.post("/logout-everywhere", (req, res) => {
    const u = requireUser(req, res);
    if (!u) return;
    o.store.endAllSessions(u.id);
    note(req, { kind: "signout", user: { id: u.id, name: u.name }, detail: "everywhere" });
    setCookie(req, res, "", 0);
    res.json({ ok: true });
  });

  // Invite links: set a password and the authenticator code, then you're signed in.
  r.get("/invite/:token", (req, res) => {
    const i = o.store.findInvite(req.params.token);
    if (!i) return res.status(404).json({ error: "This link has expired or was already used. Ask for a new one." });
    res.json({ name: i.user.name, display: i.user.display, totpSecret: i.totpSecret, totpUri: totpUri(i.totpSecret, i.user.name) });
  });

  r.post("/invite/:token", (req, res) => {
    const i = o.store.findInvite(req.params.token);
    if (!i) {
      failed(req, "invite link", 400);
      return res.status(404).json({ error: "This link has expired or was already used. Ask for a new one." });
    }
    const body = z.object({ password: z.string().min(10).max(200), code: z.string().max(10) }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "The password needs at least 10 characters." });
    const step = totpStep(i.totpSecret, body.data.code.replace(/\s/g, ""));
    if (step === null) {
      failed(req, "invite link", 401, i.user.name);
      return res.status(400).json({ error: "That code didn't match. Check the authenticator app's clock and try the new code." });
    }
    o.store.updateUser(i.user.id, (u) => {
      u.passwordHash = hashPassword(body.data.password);
      u.totpSecret = i.totpSecret;
      u.lastTotpStep = step;
    });
    o.store.useInvite(req.params.token);
    o.store.endAllSessions(i.user.id); // a reset signs out the old devices
    const u = o.store.user(i.user.id)!;
    signIn(req, res, u, "invite link");
    res.json({ user: me(u, req) });
  });

  // People (admins).
  // auth.publicUrl when set (it works from anywhere); otherwise the address the admin is using, which is ours: every
  // POST passed the Origin check (origin.ts), so a link never points at a placeholder or someone else's site.
  const inviteUrl = (req: Request, t: string) => `${(o.publicUrl ?? addressOf(req)).replace(/\/$/, "")}/setup/${t}`;
  function requireAdmin(req: Request, res: Response): User | null {
    const u = requireUser(req, res);
    if (u && !u.admin) {
      res.status(403).json({ error: "Only an admin can manage people" });
      return null;
    }
    return u;
  }

  r.get("/users", (req, res) => {
    if (!requireAdmin(req, res)) return;
    res.json({
      users: o.store.users().map((u) => ({
        id: u.id, name: u.name, display: u.display, admin: u.admin, created: u.created,
        ready: !!u.passwordHash || u.passkeys.length > 0, passkeys: u.passkeys.length, devices: o.store.sessionCount(u.id),
        cameras: u.admin || !u.cameras ? null : u.cameras.filter((c) => o.cameras.includes(c)), // null = all
      })),
    });
  });

  r.post("/users", (req, res) => {
    if (!requireAdmin(req, res)) return;
    const body = z
      .object({ name: z.string().max(32), display: z.string().max(60), admin: z.boolean().default(false), cameras: CameraList.optional() })
      .safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "name and display name" });
    const unknown = body.data.cameras?.filter((c) => !o.cameras.includes(c)) ?? [];
    if (unknown.length) return res.status(400).json({ error: `no camera called ${unknown[0]}` });
    try {
      const { user, invite } = o.store.addUser(body.data.name, body.data.display, body.data.admin, body.data.cameras ?? undefined);
      res.json({ id: user.id, link: inviteUrl(req, invite), expiresHours: INVITE_HOURS });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  r.post("/users/:id/invite", (req, res) => {
    if (!requireAdmin(req, res)) return;
    if (!o.store.user(req.params.id)) return res.status(404).json({ error: "not found" });
    res.json({ link: inviteUrl(req, o.store.invite(req.params.id)), expiresHours: INVITE_HOURS });
  });

  // Change a person: display name, admin, cameras (null = all cameras, including ones added later).
  r.patch("/users/:id", (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const body = z.object({ display: z.string().min(1).max(60).optional(), admin: z.boolean().optional(), cameras: CameraList.optional() }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "display, admin or cameras" });
    if (!o.store.user(req.params.id)) return res.status(404).json({ error: "not found" });
    if (req.params.id === admin.id && body.data.admin === false) return res.status(400).json({ error: "You can't take away your own admin" });
    const unknown = body.data.cameras?.filter((c) => !o.cameras.includes(c)) ?? [];
    if (unknown.length) return res.status(400).json({ error: `no camera called ${unknown[0]}` });
    o.store.updateUser(req.params.id, (u) => {
      if (body.data.display !== undefined) u.display = body.data.display.trim();
      if (body.data.admin !== undefined) u.admin = body.data.admin;
      if (body.data.cameras === null) delete u.cameras;
      else if (body.data.cameras !== undefined) u.cameras = body.data.cameras;
    });
    res.json({ ok: true });
  });

  r.delete("/users/:id", (req, res) => {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    if (admin.id === req.params.id) return res.status(400).json({ error: "You can't remove yourself" });
    o.store.removeUser(req.params.id);
    res.json({ ok: true });
  });

  return r;
}

/** "iPhone", "Mac", "Android phone" from a user agent, for naming passkeys. */
export function deviceName(ua: string): string {
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android phone";
  if (/Macintosh/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows PC";
  return "Passkey";
}

/** "iPhone · Safari", "Mac · Chrome": what a signed-in device is, from the browser's own description. */
export function sessionLabel(ua: string): string {
  // The iPhone app (apps/ios): CFNetwork's own agent, "Porchlight/<build> CFNetwork/… Darwin/…", names no device
  if (/^Porchlight\/\S+ CFNetwork\//.test(ua)) return "iPhone · Porchlight app";
  const what = deviceName(ua);
  const browser = /EdgiOS|Edg\//.test(ua) ? "Edge" : /FxiOS|Firefox\//.test(ua) ? "Firefox" : /CriOS|Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : null;
  const device = what === "Passkey" ? "Browser" : what;
  return browser && device !== "Browser" ? `${device} · ${browser}` : browser ?? device;
}

/** Gate for everything else: a valid session, or 401. Renews the cookie when the session is renewed. */
export function requireSession(store: AuthStore) {
  return (req: Authed, res: Response, next: NextFunction) => {
    const s = store.session(readCookie(req.headers.cookie));
    if (!s) return res.status(401).json({ error: "Sign in first" });
    if (s.renewed) setCookie(req, res, readCookie(req.headers.cookie)!, SESSION_DAYS * DAY);
    req.user = s.user;
    next();
  };
}
