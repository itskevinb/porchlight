import { chmodSync } from "node:fs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import express, { type Request } from "express";
import { z } from "zod";
import { Selection, type phoneCheckIns } from "./phone.js";
import type { Authed } from "./auth.js";
import { loadJson, saveJson } from "./jsonfile.js";

// API keys for /api/v1 (docs/api-design.md §6): made by admins in Settings → API and Home Assistant, shown once as
// `pl_` + 32 random bytes. Only the key's SHA-256 is kept (<stateDir>/api-keys.json, 0600), like share and presence
// links. Each key has scopes, cameras (null = all), and works only from the house's network unless `remote` says
// otherwise. Unknown, revoked and expired keys all get the same 401. Revoking ends the key's open event streams at once; expiry ends them by the next heartbeat (apiv1.ts).

// docs/api-design.md §6 and §11. Reads (phases 1-2), then the ones that change something (phase 3), each its own choice.
// Indoor cameras give state only through any key: presence, health, pauses; never moments, pictures or footage.
export const SCOPES = ["state:read", "moments:read", "media:read", "recordings:read", "control", "pause", "ask", "phone:read"] as const;
export type Scope = (typeof SCOPES)[number];
export const SCOPE_NAMES: Record<Scope, string> = {
  "phone:read": "Selected phone’s home or away status and confirmation time (independent of cameras)",
  "state:read": "Who is there, camera health, pauses and the live event stream",
  "moments:read": "Moments, the day's recap and search (outdoor cameras, no names)",
  "media:read": "Pictures and clips of those moments, and a live frame (outdoor cameras)",
  "recordings:read": "Recorded footage (outdoor cameras)",
  control: "Star, mark seen, mark incorrect or correct",
  pause: "Pause a camera's alerts for a while (24 h a week at most), and resume it",
  ask: "Ask questions in plain words (uses Claude, a few an hour)",
};
export const EXPIRY_DAYS = [30, 90, 365] as const;

const TOKEN = /^pl_[A-Za-z0-9_-]{43}$/;
const KEEP_S = 30 * 86400; // revoked and expired keys stay listed this long
/** lastUsed is written to the file at most this often (it changes on every request). */
const TOUCH_SAVE_S = 300;

export interface ApiKeyRecord {
  id: string;
  name: string;
  tokenHash: string; // sha256 hex; the key itself is never stored
  hint: string; // its last 4 characters, to tell keys apart
  scopes: Scope[];
  cameras: string[] | null;
  remote: boolean;
  created: number;
  createdBy: { id: string; name: string };
  expires: number | null;
  revoked: number | null;
  lastUsed: number | null;
  lastFrom: string | null;
}

/** What the API and the Settings page see: no hash. */
export type ApiKey = Omit<ApiKeyRecord, "tokenHash">;

const hashOf = (token: string) => createHash("sha256").update(token).digest("hex");
const ended = (k: ApiKeyRecord) => Math.max(k.revoked ?? 0, k.expires ?? 0);
export const publicKey = ({ tokenHash: _h, ...k }: ApiKeyRecord): ApiKey => k;

export class ApiKeyStore {
  private keys: ApiKeyRecord[] = [];
  private byHash = new Map<string, ApiKeyRecord>();
  private loaded = false;
  private savedAt = 0;
  private revokeListeners = new Set<(id: string) => void>();

  constructor(private file: string | null, private now = () => Date.now() / 1000) {}

  /** Read on first use. A damaged file is set aside and reads as empty (jsonfile.ts): every key stops working. */
  private load() {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.file) return;
    const raw = loadJson<{ keys?: ApiKeyRecord[] }>(this.file);
    this.keys = (raw?.keys ?? []).filter((k) => typeof k?.tokenHash === "string" && typeof k.id === "string");
    this.index();
  }

  private index() {
    const t = this.now();
    this.keys = this.keys.filter((k) => !(k.revoked !== null || (k.expires !== null && k.expires <= t)) || ended(k) > t - KEEP_S);
    this.byHash = new Map(this.keys.map((k) => [k.tokenHash, k]));
  }

  private save() {
    this.index();
    this.savedAt = this.now();
    if (!this.file) return;
    saveJson(this.file, { keys: this.keys });
    chmodSync(this.file, 0o600);
  }

  live(k: ApiKeyRecord): boolean {
    return k.revoked === null && (k.expires === null || k.expires > this.now());
  }

  create(o: { name: string; scopes: Scope[]; cameras: string[] | null; remote: boolean; expiresDays: number | null; by: { id: string; name: string } }): { key: ApiKeyRecord; token: string } {
    this.load();
    const token = `pl_${randomBytes(32).toString("base64url")}`;
    const t = Math.floor(this.now());
    const key: ApiKeyRecord = {
      id: randomUUID(),
      name: o.name,
      tokenHash: hashOf(token),
      hint: token.slice(-4),
      scopes: [...new Set(o.scopes)],
      cameras: o.cameras,
      remote: o.remote,
      created: t,
      createdBy: o.by,
      expires: o.expiresDays ? t + o.expiresDays * 86400 : null,
      revoked: null,
      lastUsed: null,
      lastFrom: null,
    };
    this.keys.push(key);
    this.save();
    return { key, token };
  }

  /** The live key for a presented token, or null (unknown, revoked and expired look the same). */
  find(token: string): ApiKeyRecord | null {
    this.load();
    if (!TOKEN.test(token)) return null;
    const k = this.byHash.get(hashOf(token));
    return k && this.live(k) ? k : null;
  }

  get(id: string): ApiKeyRecord | undefined {
    this.load();
    return this.keys.find((k) => k.id === id);
  }

  touch(k: ApiKeyRecord, from: string | null) {
    k.lastUsed = Math.floor(this.now());
    k.lastFrom = from;
    if (this.now() - this.savedAt >= TOUCH_SAVE_S) this.save();
  }

  revoke(id: string): boolean {
    this.load();
    const k = this.keys.find((x) => x.id === id);
    if (!k || k.revoked !== null) return false;
    k.revoked = Math.floor(this.now());
    this.save();
    for (const fn of this.revokeListeners) fn(id);
    return true;
  }

  onRevoke(fn: (id: string) => void): () => void {
    this.revokeListeners.add(fn);
    return () => this.revokeListeners.delete(fn);
  }

  /** Working keys first (newest first), then the revoked and expired ones of the last 30 days. */
  list(): ApiKeyRecord[] {
    this.load();
    this.index();
    const newest = (a: ApiKeyRecord, b: ApiKeyRecord) => b.created - a.created;
    return [...this.keys.filter((k) => this.live(k)).sort(newest), ...this.keys.filter((k) => !this.live(k)).sort(newest)];
  }
}

const Create = z
  .object({
    name: z.string().trim().min(1).max(40),
    scopes: z.array(z.enum(SCOPES)).min(1).default(["state:read"]),
    cameras: z.array(z.string().regex(/^[a-z0-9_]+$/)).min(1).max(50).nullable().default(null),
    remote: z.boolean().default(false),
    expiresDays: z.union([z.literal(30), z.literal(90), z.literal(365)]).nullable().default(null),
  })
  .strict();

/**
 * Settings → API and Home Assistant (admins; mounted under the session like the other setup routers):
 *   GET    /           the keys (no hashes), the scopes and cameras to choose from, and the Home Assistant link's state
 *   POST   /           make a key: { key, token } (the token is shown this once)
 *   DELETE /:id        revoke it now (its open event streams end)
 */
export function apiKeyRoutes(o: {
  /** null = the API is off (api.enabled in the config): the page shows the Home Assistant link only. */
  store: ApiKeyStore | null;
  isAdmin: (req: Request) => boolean;
  cameras: () => { id: string; name: string }[];
  phone?: ReturnType<typeof phoneCheckIns>;
  status: () => unknown;
}) {
  const r = express.Router();
  r.use((req, res, next) => (o.isAdmin(req) ? next() : res.status(403).json({ error: "Only an admin can manage API keys" })));
  r.get("/", (_req, res) => {
    res.set("cache-control", "no-store").json({
      keys: o.store?.list().map(publicKey) ?? [],
      scopes: SCOPES.map((id) => ({ id, name: SCOPE_NAMES[id] })),
      cameras: o.cameras(),
      expiryDays: EXPIRY_DAYS,
      phone: o.phone?.settings(),
      status: o.status(),
    });
  });
  r.post("/phone", (req, res) => {
    const choice = Selection.safeParse(req.body);
    if (!o.store || !choice.success || !o.phone?.select(choice.data)) return res.status(400).json({ error: "Choose a registered phone and 2–24 hours" });
    res.json({ ok: true });
  });
  r.post("/", (req, res) => {
    if (!o.store) return res.status(409).json({ error: "The API is off on this install (api.enabled in the config)" });
    const p = Create.safeParse(req.body ?? {});
    if (!p.success) return res.status(400).json({ error: p.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") });
    const known = new Set(o.cameras().map((c) => c.id));
    const unknown = (p.data.cameras ?? []).filter((c) => !known.has(c));
    if (unknown.length) return res.status(400).json({ error: `No such camera: ${unknown.join(", ")}` });
    const u = (req as Authed).user;
    const { key, token } = o.store.create({ ...p.data, by: u ? { id: u.id, name: u.name } : { id: "local", name: "local" } });
    res.status(201).set("cache-control", "no-store").json({ key: publicKey(key), token });
  });
  r.delete("/:id", (req, res) => {
    if (!o.store?.revoke(String(req.params.id))) return res.status(404).json({ error: "No such working key" });
    res.json({ ok: true });
  });
  return r;
}
