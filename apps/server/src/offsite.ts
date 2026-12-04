import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CameraConfig, Config } from "./config.js";
import { metrics } from "./metrics.js";
import type { Moment } from "./moments.js";
import { b2Authorize, hideObject, putFile, type B2Key, type S3Target } from "./s3.js";
import type { MomentSource } from "./source.js";

// Off-site copies of important clips (2026-10-18; which moments: 2026-12): every alert moment on an outdoor
// recorded camera, and with offsite.important also every moment with a person or every starred one (stars.ts), goes to an S3
// bucket (Backblaze B2 on the reference install) in two-minute pieces, the first as soon as its two minutes are
// recorded, so a long visit is already off-site while it's still going on. Hushed moments are copied too (Claude drops
// some real people, rule 6). Indoor cameras never are (rule 7). The bucket key can write but not delete: after keepDays
// the app hides each copy (S3 delete by name = a B2 hide, which needs only writeFiles) and the bucket's lifecycle rule
// purges hidden files (14 days on the reference install), so anything that takes over the house can at worst hide
// copies, and they stay recoverable until the purge.

export const PART_SECONDS = 120;
const LEAD = 10; // seconds before the moment
const TAIL = 10; // and after it
const SETTLE = 25; // recording segments are 10 s: wait until the last one is closed
const MAX_PARTS = 15; // 30 minutes per moment at most
const LOOKBACK = 24 * 3600; // after downtime, catch up on a day of alerts
const BACKOFF = [60, 300, 900, 3600];
const CUT_TRIES = 4; // a part ffmpeg fails to cut this many times running is skipped (t, +1, +5, +15 min)

export interface Part {
  key: string | null; // null: nothing was recorded for that stretch
  bytes: number;
  cutFailed?: true; // ffmpeg failed CUT_TRIES times on it: skipped, not copied
  at: number;
  hidden?: number; // when it was hidden after keepDays
  hideFails?: number; // hides that failed in a row
  hideRetryAt?: number; // the next try, after a backoff
}

export interface OffsiteRecord {
  camera: string;
  start: number;
  parts: Part[];
  done: boolean;
  fails: number; // failed uploads in a row
  cutFails?: number; // failed ffmpeg cuts of the next part in a row
  retryAt?: number;
  error?: string;
  deleted?: boolean; // the moment was deleted: hide its copies now (deleted.ts)
}

export class OffsiteStore {
  private map = new Map<string, OffsiteRecord>();

  constructor(private file: string | null) {
    if (!file) return;
    try {
      for (const [id, r] of Object.entries(JSON.parse(readFileSync(file, "utf8")) as Record<string, OffsiteRecord>)) this.map.set(id, r);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  get(id: string): OffsiteRecord | undefined {
    return this.map.get(id);
  }

  /** Every record, for the expiry sweep (the file is the list of what's in the bucket: rule 4). */
  entries(): [string, OffsiteRecord][] {
    return [...this.map];
  }

  set(id: string, r: OffsiteRecord, now: number): void {
    this.map.set(id, r);
    // forgotten only once nothing of it is left to hide, and well after the moment fell out of the catch-up window
    for (const [k, v] of this.map) if (v.start < now - 2 * LOOKBACK && v.done && v.parts.every((p) => !p.key || p.hidden)) this.map.delete(k);
    if (!this.file) return;
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.map)));
    renameSync(tmp, this.file);
  }
}

export interface Important {
  alerts: boolean;
  people: boolean;
  starred: boolean;
}
export const ALERTS_ONLY: Important = { alerts: true, people: false, starred: false };

/** Is this moment one to copy? Its camera is checked apart (offsiteCameras: never indoor). Hushed moments count. */
export function isImportant(m: Pick<Moment, "id" | "severity" | "objects">, imp: Important, starred: (id: string) => boolean): boolean {
  return (imp.alerts && m.severity === "alert") || (imp.people && m.objects.includes("person")) || (imp.starred && starred(m.id));
}

/** Cameras whose alerts are copied: outdoor and recorded, from the config's list if it has one. */
export function offsiteCameras(cameras: CameraConfig[], only?: string[]): CameraConfig[] {
  return cameras.filter((c) => !c.indoor && c.record && (!only || only.includes(c.id)));
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "moment";

/** porchlight/front_porch/2026-10-18/14-02-31-person-in-driveway.mp4 (house time), then -part2, -part3 … */
export function objectKey(prefix: string, m: Pick<Moment, "cameraId" | "start" | "title">, part: number, timeZone: string): string {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date(m.start * 1000))
      .map((x) => [x.type, x.value]),
  );
  return `${prefix}${m.cameraId}/${p.year}-${p.month}-${p.day}/${p.hour}-${p.minute}-${p.second}-${slug(m.title)}${part ? `-part${part + 1}` : ""}.mp4`;
}

/** Where part k of a moment starts and ends, and whether it can be cut yet. null: the moment has no part k. */
export function partWindow(m: Pick<Moment, "start" | "end">, k: number, now: number): { start: number; end: number; ready: boolean } | null {
  if (k >= MAX_PARTS) return null;
  const s0 = Math.floor(m.start - LEAD);
  const last = m.end === null ? Infinity : Math.ceil(m.end + TAIL);
  const start = s0 + k * PART_SECONDS;
  if (start >= last) return null;
  const end = Math.min(start + PART_SECONDS, last);
  return { start, end, ready: now >= end + SETTLE };
}

export interface OffsiteOptions {
  cameras: CameraConfig[]; // already filtered by offsiteCameras
  source: MomentSource;
  store: OffsiteStore;
  /** Called with a part's clip file once its upload was tried (index.ts deletes it: see copy()). */
  uploaded?: (file: string) => void;
  /** A clip file of the camera's recording between two wall-clock times (clips.ts cutClip), null when nothing is
   * recorded; throws when the cut failed (retried). */
  clip: (cam: CameraConfig, start: number, end: number) => Promise<string | null>;
  put: (key: string, file: string, meta: Record<string, string>) => Promise<unknown>;
  hide: (key: string) => Promise<unknown>;
  prefix: string;
  timeZone: string;
  keepDays: number;
  /** Which moments go (default: alerts only, as before 2026-12). */
  important?: Important;
  /** Starred moments (stars.ts); needed for important.starred and starredKeepDays. */
  stars?: StarLookup;
  /** How long a starred moment's copy is kept (default keepDays). */
  starredKeepDays?: number;
  bucket?: string; // for the status page
  now?: () => number;
  log?: (msg: string) => void;
}

/** What offsite.ts reads of the stars (stars.ts StarStore). */
export interface StarLookup {
  has(id: string): boolean;
  entries(): [string, { camera: string; start: number }][];
}

export interface OffsiteStatus {
  enabled: boolean;
  reason: string | null; // why it's off
  bucket: string | null;
  prefix: string | null;
  keepDays: number;
  starredKeepDays: number;
  important: Important;
  pending: number;
  lastSuccess: number | null;
  lastError: string | null;
  failuresLastHour: number;
  copies: { moments: number; parts: number; bytes: number }; // in the bucket now (not hidden)
  recent: { momentId: string; camera: string; start: number; parts: number; done: boolean; bytes: number; keptUntil: number; failing: boolean; starred: boolean }[];
}

/** The status page's answer while copies are off (no config, no key, B2 unreachable at start). */
export function offStatus(reason: string, cfg: Config["offsite"] | undefined): OffsiteStatus {
  const keepDays = cfg?.keepDays ?? 30;
  return {
    enabled: false,
    reason,
    bucket: cfg?.bucket ?? null,
    prefix: cfg?.prefix ?? null,
    keepDays,
    starredKeepDays: cfg?.starredKeepDays ?? keepDays,
    important: cfg?.important ?? ALERTS_ONLY,
    pending: 0,
    lastSuccess: null,
    lastError: null,
    failuresLastHour: 0,
    copies: { moments: 0, parts: 0, bytes: 0 },
    recent: [],
  };
}

const RECENT = 30;

export function createOffsite(o: OffsiteOptions) {
  const now = o.now ?? (() => Date.now() / 1000);
  const log = o.log ?? ((m: string) => console.log(`[offsite] ${m}`));
  const byId = new Map(o.cameras.map((c) => [c.id, c]));
  const important = o.important ?? ALERTS_ONLY;
  const starredKeepDays = o.starredKeepDays ?? o.keepDays;
  const starred = (id: string) => !!o.stars?.has(id);
  /** Days a moment's copy is kept: longer for a starred one while it stays starred (only if stars are copied). */
  const keepOf = (id: string) => (important.starred && starred(id) ? Math.max(o.keepDays, starredKeepDays) : o.keepDays);
  const failures: number[] = []; // upload and hide failures, for the status page (last hour)
  let lastError: string | null = null;
  let pending = 0;
  const failed = (t: number, error: string) => {
    failures.push(t);
    while (failures.length && failures[0] < t - 3600) failures.shift();
    lastError = error;
  };
  // The newest copy across a restart (else this start): PorchlightOffsiteStuck reads its age while work is pending
  let lastSuccess = Math.max(0, ...o.store.entries().flatMap(([, r]) => r.parts.filter((p) => p.key).map((p) => p.at)));
  metrics.offsiteEnabled.set({}, 1);
  metrics.offsiteLastSuccess.set({}, lastSuccess || now());
  metrics.offsiteOldestPending.set({}, 0);
  // set at start too: a first pass that hangs must still trip PorchlightOffsiteStuck (the gauge was absent until a
  // pass finished, and the rule's "and" found nothing; review 2026-12)
  metrics.offsiteLastPass.set({}, now());

  /** Cut and upload whatever parts of this moment are ready. False when an upload failed (try later). */
  async function copy(m: Moment, cam: CameraConfig, t: number): Promise<boolean> {
    const r: OffsiteRecord = o.store.get(m.id) ?? { camera: cam.id, start: m.start, parts: [], done: false, fails: 0 };
    if (r.done || (r.retryAt && t < r.retryAt)) return true;
    for (;;) {
      const k = r.parts.length;
      const w = partWindow(m, k, t);
      if (!w) {
        r.done = m.end !== null || k >= MAX_PARTS;
        if (r.done) o.store.set(m.id, r, t);
        return true;
      }
      if (!w.ready) return true;
      const key = objectKey(o.prefix, m, k, o.timeZone);
      let cutting = true;
      try {
        // null: nothing recorded for that stretch. A failed or killed ffmpeg throws instead, and is retried (FEAT-4)
        const file = await o.clip(cam, w.start, w.end);
        cutting = false;
        if (!file) {
          r.parts.push({ key: null, bytes: 0, at: t });
          metrics.offsiteUploads.inc({ result: "no_recording" });
        } else {
          const bytes = statSync(file).size;
          try {
            await o.put(key, file, { moment: m.id, camera: cam.id, start: new Date(w.start * 1000).toISOString(), title: m.title });
          } finally {
            // the clip cache lives in the unit's private /tmp, a tmpfs on Debian 13 and charged to MemoryMax: a catch-up
            // pass of parts kept 10 minutes each could fill it (review 2026-12). A part is never played back.
            o.uploaded?.(file);
          }
          r.parts.push({ key, bytes, at: t });
          metrics.offsiteUploads.inc({ result: "uploaded" });
          metrics.offsiteBytes.inc({}, bytes);
          metrics.offsiteLastSuccess.set({}, t);
          lastSuccess = t;
          lastError = null;
          log(`${cam.id} ${m.id}: ${key} (${Math.round(bytes / 1024)} KB)`);
          if (o.store.get(m.id)?.deleted) Object.assign(r, { deleted: true, done: true }); // deleted while it uploaded (FEAT-10)
        }
        r.fails = 0;
        delete r.cutFails;
        delete r.retryAt;
        delete r.error;
        o.store.set(m.id, r, t);
        if (r.done) return true;
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        if (cutting) {
          // a recording ffmpeg can't cut (a broken segment) mustn't hold back the moment's later parts forever
          r.cutFails = (r.cutFails ?? 0) + 1;
          if (r.cutFails >= CUT_TRIES) {
            r.parts.push({ key: null, bytes: 0, at: t, cutFailed: true });
            delete r.cutFails;
            o.store.set(m.id, r, t);
            metrics.offsiteUploads.inc({ result: "cut_failed" });
            log(`${cam.id} ${m.id}: ${key} couldn't be cut ${CUT_TRIES} times, skipped: ${error}`);
            continue;
          }
        } else {
          r.fails++;
          failed(t, error);
        }
        r.error = error;
        if (cutting) lastError = `couldn't cut ${key}: ${error}`;
        const n = cutting ? r.cutFails! : r.fails;
        r.retryAt = t + BACKOFF[Math.min(n - 1, BACKOFF.length - 1)];
        o.store.set(m.id, r, t);
        metrics.offsiteUploads.inc({ result: cutting ? "cut_retry" : "failed" });
        log(`${cam.id} ${m.id}: ${key} ${cutting ? "cut" : "upload"} failed (${n}), again in ${r.retryAt - t} s: ${error}`);
        return cutting; // only a failed upload means the bucket may be unreachable
      }
    }
  }

  /** Hide copies older than keepDays (starredKeepDays for a starred one). A part whose hide fails waits its own backoff
   * while the others go on (FEAT-9); three failures in one pass end the pass (the bucket is unreachable: don't hammer it). */
  async function expire(t: number): Promise<number> {
    let n = 0;
    let hideFails = 0;
    for (const [id, r] of o.store.entries()) {
      if (hideFails >= 3) break;
      if (r.start > t - keepOf(id) * 86400 && !r.deleted) continue;
      const due = r.parts.filter((p) => p.key && !p.hidden);
      if (!due.length) {
        if (!r.done) {
          r.done = true; // never finished (no more retries after a day): nothing more will go
          o.store.set(id, r, t);
        }
        continue;
      }
      let changed = false;
      for (const p of due) {
        if (p.hideRetryAt && t < p.hideRetryAt) continue;
        if (hideFails >= 3) break;
        changed = true;
        try {
          await o.hide(p.key!);
          p.hidden = t;
          delete p.hideFails;
          delete p.hideRetryAt;
          n++;
          metrics.offsiteUploads.inc({ result: "hidden" });
        } catch (err) {
          hideFails++;
          const error = err instanceof Error ? err.message : String(err);
          failed(t, `hiding ${p.key}: ${error}`);
          p.hideFails = (p.hideFails ?? 0) + 1;
          p.hideRetryAt = t + BACKOFF[Math.min(p.hideFails - 1, BACKOFF.length - 1)];
          metrics.offsiteUploads.inc({ result: "hide_failed" });
          log(`${r.camera} ${id}: hiding ${p.key} failed (${p.hideFails}), again in ${p.hideRetryAt - t} s: ${error}`);
        }
      }
      if (changed) o.store.set(id, r, t);
    }
    if (n) log(`hid ${n} copies past their keep time (${o.keepDays} days${important.starred && starredKeepDays !== o.keepDays ? `, starred ${starredKeepDays}` : ""})`);
    return n;
  }

  async function tick(): Promise<{ uploaded: number; pending: number }> {
    const t = now();
    await expire(t);
    const moments = (await o.source.list({ cameras: o.cameras, after: t - LOOKBACK, limit: 5000 })).filter((m) => byId.has(m.cameraId) && isImportant(m, important, starred));
    // A moment starred after the catch-up day, while its camera still has the recording: fetched by id, once copied no more
    if (important.starred && o.stars) {
      const have = new Set(moments.map((m) => m.id));
      for (const [id, s] of o.stars.entries()) {
        const cam = byId.get(s.camera);
        if (!cam || have.has(id) || s.start >= t - LOOKBACK || s.start < t - (cam.record?.days ?? 0) * 86400 || o.store.get(id)?.done) continue;
        const m = await o.source.get(id);
        if (m && m.cameraId === cam.id) moments.push(m);
      }
    }
    moments.sort((a, b) => a.start - b.start); // oldest first
    let uploaded = 0;
    let passFails = 0;
    for (const m of moments) {
      const before = o.store.get(m.id)?.parts.filter((p) => p.key).length ?? 0;
      const ok = await copy(m, byId.get(m.cameraId)!, t);
      uploaded += (o.store.get(m.id)?.parts.filter((p) => p.key).length ?? 0) - before;
      // Two failed uploads in this pass: the bucket is unreachable, don't hammer it. (It counted one moment's failures
      // in a row, so after an outage every waiting moment was tried once per pass, each up to the 2-minute timeout.)
      if (!ok && ++passFails >= 2) break;
    }
    const waiting = moments.filter((m) => !o.store.get(m.id)?.done);
    pending = waiting.length;
    // PorchlightOffsiteBehind: how long the oldest part that is recorded (and closed) has waited to go
    let oldest = 0;
    for (const m of waiting) {
      const w = partWindow(m, o.store.get(m.id)?.parts.length ?? 0, t);
      if (w?.ready) oldest = Math.max(oldest, t - (w.end + SETTLE));
    }
    metrics.offsitePending.set({}, pending);
    metrics.offsiteOldestPending.set({}, Math.round(oldest));
    metrics.offsiteLastPass.set({}, now());
    return { uploaded, pending };
  }

  /** A deleted moment: nothing more is uploaded and its copies are hidden on the next pass, whatever their age. */
  function forget(id: string) {
    const t = now();
    // none yet: a tombstone, so a first part still uploading is hidden too (FEAT-10); forgotten after two days
    const r = o.store.get(id) ?? { camera: "", start: t, parts: [], done: true, fails: 0 };
    r.deleted = true;
    r.done = true;
    o.store.set(id, r, t);
  }

  /** For the Moment page: how much of it is off-site, and until when. */
  function of(id: string): { parts: number; at: number; until: number; done: boolean; failing: boolean } | undefined {
    const r = o.store.get(id);
    const up = r?.parts.filter((p) => p.key && !p.hidden) ?? [];
    if (!r || (!up.length && (!r.error || r.parts.some((p) => p.hidden)))) return undefined;
    const at = up.length ? up[up.length - 1].at : 0;
    return { parts: up.length, at, until: r.start + keepOf(id) * 86400, done: r.done, failing: !!r.error };
  }

  /** GET /api/offsite/status (admins): what is in the bucket and how the copying is going. */
  function status(): OffsiteStatus {
    const t = now();
    while (failures.length && failures[0] < t - 3600) failures.shift();
    const copies = { moments: 0, parts: 0, bytes: 0 };
    const rows: OffsiteStatus["recent"] = [];
    for (const [id, r] of o.store.entries()) {
      if (r.deleted) continue;
      const up = r.parts.filter((p) => p.key && !p.hidden);
      const bytes = up.reduce((s, p) => s + p.bytes, 0);
      if (up.length) Object.assign(copies, { moments: copies.moments + 1, parts: copies.parts + up.length, bytes: copies.bytes + bytes });
      if (up.length || (!r.done && r.error)) rows.push({ momentId: id, camera: r.camera, start: r.start, parts: up.length, done: r.done, bytes, keptUntil: r.start + keepOf(id) * 86400, failing: !!r.error, starred: starred(id) });
    }
    return {
      enabled: true,
      reason: null,
      bucket: o.bucket ?? null,
      prefix: o.prefix,
      keepDays: o.keepDays,
      starredKeepDays,
      important,
      pending,
      lastSuccess: lastSuccess || null,
      lastError,
      failuresLastHour: failures.length,
      copies,
      recent: rows.sort((a, b) => b.start - a.start).slice(0, RECENT),
    };
  }

  function start(intervalMs = 30_000): () => void {
    let running = false;
    const timer = setInterval(() => {
      if (running) return;
      running = true;
      tick()
        .catch((err) => log(`pass failed: ${err instanceof Error ? err.message : err}`))
        .finally(() => (running = false));
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  return { tick, start, of, forget, status };
}

export type Offsite = ReturnType<typeof createOffsite>;

/** The capabilities of a B2 key that could delete or reconfigure what is in the bucket: the key should have none. */
const RISKY = ["deleteFiles", "bypassGovernance", "writeBuckets", "deleteBuckets", "writeKeys", "deleteKeys", "writeBucketRetentions", "writeFileRetentions", "writeFileLegalHolds"];

export interface OffsiteStart {
  offsite: Offsite | null;
  reason: string | null; // why it's off
  failed?: boolean; // set up (config + key) but refused: porchlight_offsite_start_failed
  status: () => OffsiteStatus;
}

/**
 * Off-site copies as the config and credentials say (index.ts). Without the config section, an outdoor recorded camera
 * or the key it is off and makes no network call at all. With a key and no endpoint/bucket in the config, they come
 * from b2_authorize_account (a B2 key restricted to one bucket). Throws when B2 can't be reached (the caller retries).
 * Off on purpose (no section, no camera, no key at all) leaves `porchlight_offsite_start_failed` at 0; set up but
 * refused (a throw: B2 refused or unreachable, an unreadable offsite.json; or half a key, a key that can't write, no
 * bucket) sets it to 1, so PorchlightOffsiteStartFailed fires instead of copies silently never starting (finding 19).
 */
export async function offsiteFromConfig(d: OffsiteFromConfig): Promise<OffsiteStart> {
  metrics.offsiteStartFailed.set({}, 0);
  try {
    const s = await startFromConfig(d);
    if (s.failed) metrics.offsiteStartFailed.set({}, 1);
    return s;
  } catch (err) {
    metrics.offsiteEnabled.set({}, 0);
    metrics.offsiteStartFailed.set({}, 1);
    throw err;
  }
}

interface OffsiteFromConfig {
  cfg: Config["offsite"] | undefined;
  cameras: CameraConfig[];
  keyId: string | null;
  key: string | null;
  source: MomentSource;
  store: () => OffsiteStore; // opened only when copies go on
  clip: OffsiteOptions["clip"];
  uploaded?: OffsiteOptions["uploaded"];
  timeZone: string;
  stars?: StarLookup;
  authorize?: (keyId: string, key: string) => Promise<B2Key>;
  now?: () => number;
  log?: (msg: string) => void;
  warn?: (msg: string) => void;
}

async function startFromConfig(d: OffsiteFromConfig): Promise<OffsiteStart> {
  const log = d.log ?? console.log;
  const off = (reason: string, failed = false): OffsiteStart => {
    metrics.offsiteEnabled.set({}, 0);
    log(`off-site copies off (${reason})`);
    return { offsite: null, reason, failed, status: () => offStatus(reason, d.cfg) };
  };
  const o = d.cfg;
  if (!o) return off("no offsite section in the config");
  const cams = offsiteCameras(d.cameras, o.cameras);
  if (!cams.length) return off("no outdoor recorded camera");
  if (!d.keyId && !d.key) return off("no OFFSITE_KEY_ID / OFFSITE_KEY credential");
  if (!d.keyId || !d.key) return off(`only half a key: no ${d.keyId ? "OFFSITE_KEY" : "OFFSITE_KEY_ID"} credential`, true);
  let { endpoint, region, bucket } = o;
  let prefix = o.prefix;
  if (!endpoint || !bucket) {
    const k = await (d.authorize ?? b2Authorize)(d.keyId, d.key);
    endpoint ??= k.endpoint;
    region ??= k.region ?? undefined;
    bucket ??= k.bucket ?? undefined;
    if (k.namePrefix && !prefix.startsWith(k.namePrefix)) prefix = k.namePrefix;
    const risky = k.capabilities.filter((c) => RISKY.includes(c));
    log(`off-site key: ${k.capabilities.join(",")}${k.namePrefix ? `, prefix ${k.namePrefix}` : ""}`);
    if (risky.length) (d.warn ?? console.warn)(`WARNING: the off-site key can ${risky.join(", ")}: copies could be deleted from the house. Make a key with writeFiles only.`);
    if (!k.capabilities.includes("writeFiles")) return off("the key can't write files: give it writeFiles", true);
  }
  region ??= endpoint ? /^s3\.([a-z0-9-]+)\.backblazeb2\.com$/.exec(new URL(endpoint).hostname)?.[1] : undefined;
  if (!endpoint || !region || !bucket) return off("no endpoint, region or bucket: set them, or use a B2 key restricted to one bucket", true);
  const target: S3Target = { endpoint, region, bucket, accessKeyId: d.keyId, secretAccessKey: d.key };
  const imp = o.important ?? ALERTS_ONLY;
  const offsite = createOffsite({
    cameras: cams,
    source: d.source,
    store: d.store(),
    clip: d.clip,
    uploaded: d.uploaded,
    put: (key, file, meta) => putFile(target, key, file, { contentType: "video/mp4", meta }),
    hide: (key) => hideObject(target, key),
    prefix,
    timeZone: d.timeZone,
    keepDays: o.keepDays,
    important: imp,
    stars: d.stars,
    starredKeepDays: o.starredKeepDays,
    bucket,
    now: d.now,
    log: d.log ? (m) => d.log!(`[offsite] ${m}`) : undefined,
  });
  const what = [imp.alerts && "alerts", imp.people && "people", imp.starred && "starred"].filter(Boolean).join(", ") || "nothing";
  log(`off-site copies on for ${cams.map((c) => c.id).join(", ")} (${what}) → ${bucket}/${prefix} (${region}), hidden after ${o.keepDays} days`);
  return { offsite, reason: null, status: offsite.status };
}
