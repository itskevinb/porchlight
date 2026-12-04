import Database from "better-sqlite3";
import type { Moment } from "./moments.js";

// History: one SQLite file with what happened (moments, the people named in them, the things seen, Claude's words,
// deliveries), so questions like "when was Alex on the porch" or "deliveries last month" are one query, and the
// record outlives the video (KEEP_DAYS, while recordings age out after days). It is an index, not the source: the
// detector's event files, verdicts, deliveries and face matches stay the truth, and the app re-syncs from them
// (sync() below), so a lost or corrupt file is rebuilt with what the files still have.

export const KEEP_DAYS = 400;

export interface HistoryQuery {
  person?: string; // a named person, or "*" for anyone named
  label?: string; // person, dog, car, package, ...
  cameras: string[]; // what the asker may see
  after?: number;
  before?: number;
  hushed?: boolean; // include hushed moments (default: no)
  limit?: number;
}

export interface HistoryRow {
  id: string;
  cameraId: string;
  cameraName: string;
  start: number;
  end: number | null;
  title: string;
  objects: string[];
  zones: string[];
  who: string[];
  severity: "alert" | "detection";
  verdict?: { status: "verified" | "hushed" | "unsure"; actual: string; description: string };
  delivery?: { left: boolean; taken: boolean; description: string };
}

interface Stored {
  id: string;
  camera: string;
  camera_name: string;
  start: number;
  end: number | null;
  title: string;
  objects: string;
  zones: string;
  who: string;
  severity: string;
  verdict: string | null;
  delivery: string | null;
}

export class History {
  private db: Database.Database;

  constructor(file: string) {
    this.db = new Database(file);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("synchronous = NORMAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS moments (
        id TEXT PRIMARY KEY, camera TEXT NOT NULL, camera_name TEXT NOT NULL, start REAL NOT NULL, "end" REAL,
        title TEXT NOT NULL, objects TEXT NOT NULL, zones TEXT NOT NULL, who TEXT NOT NULL, severity TEXT NOT NULL,
        hushed INTEGER NOT NULL DEFAULT 0, verdict TEXT, delivery TEXT, synced REAL NOT NULL);
      CREATE INDEX IF NOT EXISTS moments_start ON moments(start);
      CREATE TABLE IF NOT EXISTS moment_people (moment TEXT NOT NULL, name TEXT NOT NULL, start REAL NOT NULL,
        PRIMARY KEY (moment, name));
      CREATE INDEX IF NOT EXISTS moment_people_name ON moment_people(name, start);
      CREATE TABLE IF NOT EXISTS moment_labels (moment TEXT NOT NULL, label TEXT NOT NULL, start REAL NOT NULL,
        PRIMARY KEY (moment, label));
      CREATE INDEX IF NOT EXISTS moment_labels_label ON moment_labels(label, start);
    `);
  }

  /** Writes these moments as they are now (names, verdicts and deliveries change after the fact). */
  upsert(moments: Moment[], now = Date.now() / 1000) {
    const put = this.db.prepare(`INSERT INTO moments (id, camera, camera_name, start, "end", title, objects, zones, who, severity, hushed, verdict, delivery, synced)
      VALUES (@id, @camera, @camera_name, @start, @end, @title, @objects, @zones, @who, @severity, @hushed, @verdict, @delivery, @synced)
      ON CONFLICT(id) DO UPDATE SET camera=excluded.camera, camera_name=excluded.camera_name, start=excluded.start, "end"=excluded."end",
        title=excluded.title, objects=excluded.objects, zones=excluded.zones, who=excluded.who, severity=excluded.severity,
        hushed=excluded.hushed, verdict=excluded.verdict, delivery=excluded.delivery, synced=excluded.synced`);
    const clearPeople = this.db.prepare("DELETE FROM moment_people WHERE moment = ?");
    const clearLabels = this.db.prepare("DELETE FROM moment_labels WHERE moment = ?");
    const person = this.db.prepare("INSERT OR IGNORE INTO moment_people (moment, name, start) VALUES (?, ?, ?)");
    const label = this.db.prepare("INSERT OR IGNORE INTO moment_labels (moment, label, start) VALUES (?, ?, ?)");
    this.db.transaction((ms: Moment[]) => {
      for (const m of ms) {
        put.run({
          id: m.id, camera: m.cameraId, camera_name: m.cameraName, start: m.start, end: m.end, title: m.title,
          objects: JSON.stringify(m.objects), zones: JSON.stringify(m.zones), who: JSON.stringify(m.who ?? []), severity: m.severity,
          hushed: m.verdict?.status === "hushed" ? 1 : 0, verdict: m.verdict ? JSON.stringify(m.verdict) : null,
          delivery: m.delivery ? JSON.stringify(m.delivery) : null, synced: now,
        });
        clearPeople.run(m.id);
        clearLabels.run(m.id);
        for (const n of m.who ?? []) person.run(m.id, n, m.start);
        for (const o of new Set(m.objects)) label.run(m.id, o, m.start);
      }
    })(moments);
  }

  /** Moments in a synced window that the files no longer have (merged away, pruned) are dropped. */
  /** Rows in [after, before] on `cameras` whose id the files no longer have. Only cameras the read returned moments for:
   * a camera removed from the config, or a folder that couldn't be read, keeps its history (FEAT-15). */
  forgetMissing(after: number, before: number, present: Set<string>, cameras: Set<string>) {
    const ids = this.db.prepare("SELECT id, camera FROM moments WHERE start >= ? AND start <= ?").all(after, before) as { id: string; camera: string }[];
    const gone = ids.filter((r) => cameras.has(r.camera) && !present.has(r.id)).map((r) => r.id);
    this.remove(gone);
  }

  prune(before: number) {
    const ids = this.db.prepare("SELECT id FROM moments WHERE start < ?").all(before) as { id: string }[];
    this.remove(ids.map((r) => r.id));
  }

  /** Pruned moments, and deleted ones (deleted.ts) at once whatever their age. */
  remove(ids: string[]) {
    const stmts = ["DELETE FROM moments WHERE id = ?", "DELETE FROM moment_people WHERE moment = ?", "DELETE FROM moment_labels WHERE moment = ?"].map((s) => this.db.prepare(s));
    this.db.transaction(() => {
      for (const id of ids) for (const s of stmts) s.run(id);
    })();
  }

  query(q: HistoryQuery): HistoryRow[] {
    if (!q.cameras.length) return [];
    const { where, args } = this.where(q);
    const rows = this.db
      .prepare(`SELECT m.* FROM moments m WHERE ${where} ORDER BY m.start DESC LIMIT ?`)
      .all(...args, Math.max(1, Math.min(2000, q.limit ?? 200))) as Stored[];
    return rows.map(toRow);
  }

  /** How many moments match (no limit). */
  total(q: HistoryQuery): number {
    if (!q.cameras.length) return 0;
    const { where, args } = this.where(q);
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM moments m WHERE ${where}`).get(...args) as { n: number }).n;
  }

  private where(q: HistoryQuery): { where: string; args: unknown[] } {
    const where = [`m.camera IN (${q.cameras.map(() => "?").join(",")})`];
    const args: unknown[] = [...q.cameras];
    if (q.after !== undefined) (where.push("m.start >= ?"), args.push(q.after));
    if (q.before !== undefined) (where.push("m.start <= ?"), args.push(q.before));
    if (!q.hushed) where.push("m.hushed = 0");
    if (q.person === "*") where.push("EXISTS (SELECT 1 FROM moment_people p WHERE p.moment = m.id)");
    else if (q.person) (where.push("EXISTS (SELECT 1 FROM moment_people p WHERE p.moment = m.id AND p.name = ? COLLATE NOCASE)"), args.push(q.person));
    if (q.label) (where.push("EXISTS (SELECT 1 FROM moment_labels l WHERE l.moment = m.id AND l.label = ?)"), args.push(q.label));
    return { where: where.join(" AND "), args };
  }

  /** Who and what was seen, with counts, for filter chips and Ask. */
  facets(cameras: string[], after: number): { people: { name: string; count: number; last: number }[]; labels: { label: string; count: number }[] } {
    if (!cameras.length) return { people: [], labels: [] };
    const inCams = `m.camera IN (${cameras.map(() => "?").join(",")})`;
    const people = this.db
      .prepare(`SELECT p.name AS name, COUNT(*) AS count, MAX(p.start) AS last FROM moment_people p JOIN moments m ON m.id = p.moment
        WHERE ${inCams} AND p.start >= ? AND m.hushed = 0 GROUP BY p.name ORDER BY count DESC`)
      .all(...cameras, after) as { name: string; count: number; last: number }[];
    const labels = this.db
      .prepare(`SELECT l.label AS label, COUNT(*) AS count FROM moment_labels l JOIN moments m ON m.id = l.moment
        WHERE ${inCams} AND l.start >= ? AND m.hushed = 0 GROUP BY l.label ORDER BY count DESC`)
      .all(...cameras, after) as { label: string; count: number }[];
    return { people, labels };
  }

  /**
   * Camera, start, things seen and whether Claude checked it as real, for every moment since `after` that wasn't
   * hushed, oldest first (unusual.ts learns from these).
   */
  sightings(after: number): { camera: string; start: number; objects: string[]; checked: boolean }[] {
    const rows = this.db
      .prepare("SELECT camera, start, objects, json_extract(verdict, '$.status') AS status FROM moments WHERE start >= ? AND hushed = 0 ORDER BY start")
      .all(after) as { camera: string; start: number; objects: string; status: string | null }[];
    return rows.map((r) => ({ camera: r.camera, start: r.start, objects: JSON.parse(r.objects) as string[], checked: r.status === "verified" || r.status === "unsure" }));
  }

  count(): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM moments").get() as { n: number }).n;
  }

  close() {
    this.db.close();
  }
}

function toRow(r: Stored): HistoryRow {
  return {
    id: r.id,
    cameraId: r.camera,
    cameraName: r.camera_name,
    start: r.start,
    end: r.end,
    title: r.title,
    objects: JSON.parse(r.objects),
    zones: JSON.parse(r.zones),
    who: JSON.parse(r.who),
    severity: r.severity === "alert" ? "alert" : "detection",
    ...(r.verdict ? { verdict: JSON.parse(r.verdict) } : {}),
    ...(r.delivery ? { delivery: JSON.parse(r.delivery) } : {}),
  };
}

/**
 * Keeps the history in step with the moments: the last day every minute (new moments, fresh verdicts), the whole
 * window the files cover every 15 minutes and after any face naming (names reach back). Returns the sync function.
 */
export function historySync(o: { history: History; moments: (after: number) => Promise<Moment[]>; windowDays: number; log?: (s: string) => void }) {
  let running: { days: number; p: Promise<void> } | null = null;
  let queued: { days: number; p: Promise<void> } | null = null;
  // A sync asked for while one runs: covered when it's no wider; otherwise one more runs afterwards, as wide as the
  // widest asked for meanwhile (FEAT-14: a 13-day sync after a face naming was dropped during the 1-minute 1-day one).
  const sync = (days = 1): Promise<void> => {
    if (!running) {
      const r = { days, p: run(days).finally(() => (running = null)) };
      running = r;
      return r.p;
    }
    if (!queued && days <= running.days) return running.p;
    if (queued) queued.days = Math.max(queued.days, days);
    else {
      const q: { days: number; p: Promise<void> } = { days, p: running.p.then(() => ((queued = null), sync(q.days))) };
      queued = q;
    }
    return queued.p;
  };
  return sync;

  function run(days: number): Promise<void> {
    return (async () => {
      const now = Date.now() / 1000;
      const after = now - Math.min(days, o.windowDays) * 86400;
      try {
        const ms = await o.moments(after);
        o.history.upsert(ms, now);
        // Drop what the files no longer have (the newest hour may still be merging). Never on an empty read: a
        // detector folder that couldn't be read must not wipe the history.
        if (ms.length) o.history.forgetMissing(after, now - 3600, new Set(ms.map((m) => m.id)), new Set(ms.map((m) => m.cameraId)));
        if (days >= o.windowDays) o.history.prune(now - KEEP_DAYS * 86400);
      } catch (err) {
        o.log?.(`history sync failed: ${err instanceof Error ? err.message : err}`);
      }
    })();
  }
}
