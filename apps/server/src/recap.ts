import express, { type Request, type Router } from "express";
import { z } from "zod";
import { camerasFor, type AuthStore, type Authed } from "./auth.js";
import type { CameraConfig } from "./config.js";
import { loadJson, saveJson } from "./jsonfile.js";
import { isAlarm, type Moment } from "./moments.js";
import { minutesAt } from "./rules.js";

// The daily recap (batch A, 2026-12): one evening push per person at the time they pick ("3 people, 2 deliveries,
// nothing unusual"), opening a timeline of the day (/recap?day=). Off for everyone until they turn it on.
//
// Sending never re-arms at a wall-clock instant (rule 3): a plain poll every minute compares each person's time with
// the house clock, and the day already sent is kept per person on disk, so a restart never sends it twice. A recap more
// than LATE minutes behind its time (the app was down) is skipped, and one that falls in the person's quiet hours waits
// until they end, inside the same window.

export interface RecapSetting {
  on: boolean;
  at: string; // "HH:MM", house time
  last?: string; // the last day sent (or skipped): YYYY-MM-DD
}
interface RecapData {
  people: Record<string, RecapSetting>;
}

export const DEFAULT_AT = "20:00";
/** Minutes after its time that a recap still goes out; later than that it's skipped for the day. */
export const LATE = 120;

export class RecapStore {
  data: RecapData;
  constructor(private file: string | null) {
    const d = file ? loadJson<RecapData>(file) : undefined;
    this.data = { people: d?.people && typeof d.people === "object" ? d.people : {} };
  }
  of(userId: string): RecapSetting {
    return this.data.people[userId] ?? { on: false, at: DEFAULT_AT };
  }
  save() {
    if (this.file) saveJson(this.file, this.data);
  }
}

// ---- days in the house's time zone ----

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** YYYY-MM-DD of `t` in the house time zone. */
export function dayOf(t: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(t * 1000));
}

/** How far the zone's wall clock is ahead of UTC at `t`, in seconds. */
function offsetAt(t: number, timeZone: string): number {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" })
      .formatToParts(new Date(t * 1000))
      .map((x) => [x.type, x.value]),
  );
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) / 1000 - Math.floor(t);
}

/** Local midnight that starts `day`, and the next one (23 or 25 hours later across a clock change). */
export function dayBounds(day: string, timeZone: string): { from: number; to: number } {
  const [y, m, d] = day.split("-").map(Number);
  const midnight = (dd: number) => {
    const guess = Date.UTC(y, m - 1, dd) / 1000;
    const first = guess - offsetAt(guess, timeZone);
    return guess - offsetAt(first, timeZone);
  };
  return { from: midnight(d), to: midnight(d + 1) };
}

export function validDay(day: string): boolean {
  if (!DAY_RE.test(day)) return false;
  const [y, m, d] = day.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

// ---- what a day held ----

export interface RecapMoment {
  id: string;
  cameraId: string;
  cameraName: string;
  start: number;
  end: number | null;
  title: string;
  objects: string[];
  severity: Moment["severity"];
  hushed: boolean;
  who?: string[];
  unusual?: { score: number; why: string };
  delivery?: { left: boolean; taken: boolean; description: string };
}

export interface Counts {
  moments: number;
  people: number;
  deliveries: number;
  pickups: number;
  cars: number;
  animals: number;
  unusual: number;
  hushed: number;
  alarms: number;
  indoor: number;
}

export interface Recap {
  day: string;
  timeZone: string;
  from: number;
  to: number;
  line: string;
  counts: Counts;
  who: string[];
  cameras: { id: string; name: string; moments: number }[];
  moments: RecapMoment[];
}

const ANIMALS = new Set(["dog", "cat", "animal", "bird", "horse", "sheep", "cow", "bear"]);

const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;

/**
 * The recap line. Smoke / CO alarms first; then people, deliveries, pickups and cars on outdoor cameras (indoor
 * cameras see the family all day, so they'd drown out who came by); then whether anything was unusual.
 * Hushed moments count in none of these (rule 6: they're listed and counted apart).
 */
export function recapLine(c: Counts, unusualOn: boolean): string {
  const parts: string[] = [];
  if (c.alarms) parts.push(n(c.alarms, "alarm heard", "alarms heard"));
  if (c.people) parts.push(n(c.people, "person", "people"));
  if (c.deliveries) parts.push(n(c.deliveries, "delivery", "deliveries"));
  if (c.pickups) parts.push(n(c.pickups, "pickup", "pickups"));
  if (c.cars) parts.push(n(c.cars, "car", "cars"));
  if (!parts.length) parts.push(c.moments ? "nobody came by" : "nothing seen");
  if (unusualOn) parts.push(c.unusual ? n(c.unusual, "unusual moment", "unusual moments") : "nothing unusual");
  const line = parts.join(", ");
  return line[0].toUpperCase() + line.slice(1);
}

/**
 * One day's recap from that day's (decorated) moments on the cameras a person may see. Every moment is in the
 * timeline, oldest first; the counts are of outdoor moments that weren't hushed (people and cars: alerts only), apart from `moments`, `hushed`,
 * `alarms` (any camera) and `indoor`. `unusualOn`: whether the unusual check runs on this install (else the line
 * doesn't claim "nothing unusual").
 */
export function buildRecap(o: { day: string; timeZone: string; from: number; to: number; moments: Moment[]; cameras: CameraConfig[]; unusualOn?: boolean }): Recap {
  const byId = new Map(o.cameras.map((c) => [c.id, c]));
  const ms = o.moments.filter((m) => m.start >= o.from && m.start < o.to && byId.has(m.cameraId)).sort((a, b) => a.start - b.start);
  const c: Counts = { moments: ms.length, people: 0, deliveries: 0, pickups: 0, cars: 0, animals: 0, unusual: 0, hushed: 0, alarms: 0, indoor: 0 };
  const names = new Map<string, number>();
  const perCam = new Map<string, number>();
  for (const m of ms) {
    perCam.set(m.cameraId, (perCam.get(m.cameraId) ?? 0) + 1);
    if (m.verdict?.status === "hushed") {
      c.hushed++;
      continue;
    }
    if (isAlarm(m)) c.alarms++;
    for (const w of m.who ?? []) names.set(w, (names.get(w) ?? 0) + 1);
    if (byId.get(m.cameraId)!.indoor) {
      c.indoor++;
      continue;
    }
    if (m.unusual) c.unusual++;
    if (m.delivery?.left) c.deliveries++;
    else if (m.delivery?.taken) c.pickups++;
    // people and cars: alert moments only (the porch zones, the yard's alert zones), not every pass in the street or
    // the family crossing the yard (11-26 on the reference install: 31 people and 22 cars counted from detections, 2 from alerts)
    else if (m.severity === "alert" && m.objects.includes("person")) c.people++;
    if (m.severity === "alert" && m.objects.includes("car")) c.cars++;
    if (m.objects.some((x) => ANIMALS.has(x))) c.animals++;
  }
  return {
    day: o.day,
    timeZone: o.timeZone,
    from: o.from,
    to: o.to,
    line: recapLine(c, !!o.unusualOn),
    counts: c,
    who: [...names.entries()].sort((a, b) => b[1] - a[1]).map(([w]) => w),
    cameras: o.cameras.filter((x) => perCam.has(x.id)).map((x) => ({ id: x.id, name: x.name, moments: perCam.get(x.id)! })),
    moments: ms.map((m) => ({
      id: m.id, cameraId: m.cameraId, cameraName: m.cameraName, start: m.start, end: m.end, title: m.title, objects: m.objects, severity: m.severity,
      hushed: m.verdict?.status === "hushed",
      ...(m.who?.length ? { who: m.who } : {}),
      ...(m.unusual ? { unusual: m.unusual } : {}),
      ...(m.delivery ? { delivery: m.delivery } : {}),
    })),
  };
}

// ---- the service: routes + the evening push ----

export type Notice = { id: string; title: string; body: string; url: string; tag: string };
export type NoticeResult = { quiet: true } | { quiet: false; ok: number; tried: number };

export interface RecapOptions {
  store: RecapStore;
  auth?: AuthStore;
  cameras: CameraConfig[];
  timeZone: string;
  /** Decorated moments that started in [after, before) on these cameras (createApp's momentsBetween). */
  moments: (after: number, before: number, allowed: Set<string>) => Promise<Moment[]>;
  /** One person's notice (push.sendNotice); absent = no push on this install, the page still works. */
  send?: (userId: string, n: Notice) => Promise<NoticeResult>;
  publicUrl?: string;
  unusualOn?: () => boolean;
  now?: () => number;
  log?: (msg: string) => void;
}

const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const mins = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

export function createRecap(o: RecapOptions) {
  const now = o.now ?? (() => Date.now() / 1000);
  const log = o.log ?? ((m: string) => console.log(`[recap] ${m}`));
  const allIds = o.cameras.map((c) => c.id);
  const base = (o.publicUrl ?? "").replace(/\/$/, "");

  async function recapFor(allowed: Set<string>, day: string): Promise<Recap> {
    const { from, to } = dayBounds(day, o.timeZone);
    const cams = o.cameras.filter((c) => allowed.has(c.id));
    const moments = cams.length ? await o.moments(from, to, allowed) : [];
    return buildRecap({ day, timeZone: o.timeZone, from, to, moments, cameras: cams, unusualOn: o.unusualOn?.() });
  }

  let busy = false;
  /** One look at the clock: everyone whose time has come today and who hasn't had today's recap gets it. */
  async function tick(): Promise<void> {
    if (busy || !o.send) return;
    busy = true;
    try {
      const t = now();
      const today = dayOf(t, o.timeZone);
      const m = minutesAt(t, o.timeZone);
      for (const [userId, s] of Object.entries(o.store.data.people)) {
        if (!s.on || s.last === today || m < mins(s.at)) continue;
        const user = o.auth?.user(userId);
        if (o.auth && !user) continue; // a removed account gets nothing
        if (m - mins(s.at) > LATE) {
          s.last = today;
          o.store.save();
          log(`${user?.name ?? userId}: ${today} skipped, ${m - mins(s.at)} min late`);
          continue;
        }
        // Marked sent before it goes: a crash between the two loses one recap rather than sending it twice
        const prev = s.last;
        s.last = today;
        o.store.save();
        try {
          const r = await recapFor(camerasFor(user, allIds), today);
          const res = await o.send(userId, {
            id: `recap-${today}`, title: "Today at home", body: r.line, url: `${base}/recap?day=${today}`, tag: "recap",
          });
          if (res.quiet) {
            s.last = prev; // their quiet hours: again next minute, inside the window
            o.store.save();
          } else log(`${user?.name ?? userId}: ${today} "${r.line}" to ${res.ok}/${res.tried} devices`);
        } catch (err) {
          log(`${user?.name ?? userId}: ${today} failed: ${err instanceof Error ? err.message : err}`);
        }
      }
    } finally {
      busy = false;
    }
  }

  let timer: NodeJS.Timeout | undefined;
  function start(everyMs = 60_000) {
    if (timer) return;
    timer = setInterval(() => void tick(), everyMs);
    timer.unref();
  }
  function stop() {
    if (timer) clearInterval(timer);
    timer = undefined;
  }

  const r = express.Router();
  const me = (req: Request) => (req as Authed).user;
  const seen = (req: Request) => camerasFor(me(req), allIds);
  const who = (req: Request) => me(req)?.id ?? "";

  r.get("/", async (req, res, next) => {
    try {
      const q = z.object({ day: z.string().optional() }).safeParse(req.query);
      const day = q.success ? (q.data.day ?? dayOf(now(), o.timeZone)) : "";
      if (!validDay(day)) return res.status(400).json({ error: "day: YYYY-MM-DD" });
      res.set("cache-control", "no-store").json(await recapFor(seen(req), day));
    } catch (err) {
      next(err);
    }
  });

  const shown = (s: RecapSetting) => ({ on: s.on, at: s.at });
  r.get("/settings", (req, res) => {
    res.json(shown(o.store.of(who(req))));
  });

  // No .default() here: a body with only `on` keeps the time (FEAT-1)
  const Change = z.object({ on: z.boolean().optional(), at: HHMM.optional() }).strict();
  r.put("/settings", (req, res) => {
    const body = Change.safeParse(req.body);
    if (!body.success || !who(req)) return res.status(400).json({ error: "on: true|false, at: HH:MM" });
    const next: RecapSetting = { ...o.store.of(who(req)), ...body.data };
    o.store.data.people[who(req)] = next;
    o.store.save();
    res.json(shown(next));
  });

  return { router: r as Router, tick, start, stop, recapFor };
}
