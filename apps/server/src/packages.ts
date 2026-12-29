import path from "node:path";
import { loadJson, saveJson } from "./jsonfile.js";
import type { Delivery, DeliveryStore } from "./deliveries.js";
import type { Moment } from "./moments.js";

// Package tracking on top of the delivery check (deliveries.ts). A visit whose check says "left" opens a package on
// that camera; a later visit's check that says "taken" closes every package that camera has had open for less than
// OPEN_HOURS. The open/closed state is never stored: it is worked out again from deliveries.json (the checks, in
// time order), so it survives a restart and needs no rebuild. Only the evening reminder's outcome is kept
// (packages.json next to deliveries.json): whether the confirm check found the package still there, and whether the
// reminder went out, so a restart never sends it twice.
//
// Why 24 h: the porch camera rarely sees a package being taken in (the 90-day replay: 17 left, 7 "taken" checks, 13
// of the 17 never seen taken; eval/packages_replay.py). A "taken" days later is mostly something else (a decoration
// gone) and would have said "picked up after 3 days".

export const OPEN_HOURS = 24;
const KEEP_DAYS = 90;

export interface Package {
  /** The moment the package was left in. */
  id: string;
  camera: string;
  /** When it was left (the visit's end). */
  since: number;
  /** When it was found gone: a later visit's check, or the evening confirm. */
  until?: number;
  /** The visit that took it, or "confirm" when the evening check found it gone. */
  takenBy?: string;
  description: string;
  /** The evening check found it still there. */
  stillThere?: boolean;
}

export interface Reminder {
  /** House day the reminder was for (YYYY-MM-DD). */
  day: string;
  at: number;
  /** there / gone: Claude's answer; failed: no answer after the tries (no push). */
  result: "there" | "gone" | "failed" | "pending";
  retryAt?: number;
  attempts: number;
  pushed: boolean;
  note?: string;
}

/** When a check happened: the visit's end when stored (since 2026-12), else the time of the check. */
const timeOf = (d: Delivery) => d.end ?? d.at;

export class PackageTracker {
  private reminders: Record<string, Reminder>;
  private cache: { key: string; byLeft: Map<string, Package>; byTaker: Map<string, Package[]> } | null = null;
  private rev = 0;

  /**
   * `defaultCamera`: the camera of a check stored before checks named theirs (every one so far was the porch's).
   * `dir`: where packages.json goes (the deliveries folder); null = in memory (tests).
   */
  constructor(
    private store: DeliveryStore,
    private dir: string | null,
    private defaultCamera: string | undefined,
    private now: () => number = () => Date.now() / 1000,
  ) {
    this.reminders = (dir && loadJson<{ reminders?: Record<string, Reminder> }>(path.join(dir, "packages.json"))?.reminders) || {};
  }

  private build() {
    const key = `${this.store.version}:${this.rev}`;
    if (this.cache?.key === key) return this.cache;
    const byLeft = new Map<string, Package>();
    const byTaker = new Map<string, Package[]>();
    const open = new Map<string, Package[]>();
    type Ev = { kind: "check"; id: string; d: Delivery; t: number; camera: string } | { kind: "gone"; id: string; t: number };
    const events: Ev[] = [];
    for (const [id, d] of this.store.entries()) {
      const camera = d.camera ?? this.defaultCamera;
      if (d.status === "done" && (d.left || d.taken) && camera) events.push({ kind: "check", id, d, t: timeOf(d), camera });
    }
    // the evening check that found one gone closes it then
    for (const [id, r] of Object.entries(this.reminders)) if (r.result === "gone") events.push({ kind: "gone", id, t: r.at });
    events.sort((a, b) => a.t - b.t);
    for (const e of events) {
      if (e.kind === "gone") {
        const p = byLeft.get(e.id);
        if (p && p.until === undefined) {
          Object.assign(p, { until: e.t, takenBy: "confirm" });
          open.set(p.camera, (open.get(p.camera) ?? []).filter((x) => x !== p));
        }
        continue;
      }
      const fresh = (open.get(e.camera) ?? []).filter((p) => e.t - p.since <= OPEN_HOURS * 3600);
      if (e.d.taken && fresh.length) {
        for (const p of fresh) Object.assign(p, { until: e.t, takenBy: e.id });
        byTaker.set(e.id, fresh);
        open.set(e.camera, []);
      } else open.set(e.camera, fresh);
      if (e.d.left) {
        const p: Package = { id: e.id, camera: e.camera, since: e.t, description: e.d.description };
        if (this.reminders[e.id]?.result === "there") p.stillThere = true;
        byLeft.set(e.id, p);
        open.get(e.camera)!.push(p);
      }
    }
    this.cache = { key, byLeft, byTaker };
    return this.cache;
  }

  get(id: string): Package | undefined {
    return this.build().byLeft.get(id);
  }

  /** Packages on `camera` still open now (left in the last OPEN_HOURS, not seen taken). */
  open(camera: string): Package[] {
    const t = this.now();
    return [...this.build().byLeft.values()].filter((p) => p.camera === camera && p.until === undefined && t - p.since <= OPEN_HOURS * 3600);
  }

  /** Every package left on `camera` since `t`, open or not, oldest first (the stay frames in deliveries.ts). */
  leftSince(camera: string, t: number): Package[] {
    return [...this.build().byLeft.values()].filter((p) => p.camera === camera && p.since >= t).sort((a, b) => a.since - b.since);
  }

  /** Every package left on `camera` on house day `day`, oldest first, whatever became of it. */
  leftOn(camera: string, day: string, timeZone: string): Package[] {
    return [...this.build().byLeft.values()].filter((p) => p.camera === camera && dayAt(p.since, timeZone) === day).sort((a, b) => a.since - b.since);
  }

  /** The packages a visit took, oldest first. */
  takenIn(id: string): Package[] {
    return this.build().byTaker.get(id) ?? [];
  }

  /** How long the newest package a visit took had sat there, in seconds (the picked-up push says it). */
  satFor(id: string): number | undefined {
    const ps = this.takenIn(id);
    if (!ps.length) return undefined;
    return ps[0].until! - Math.max(...ps.map((p) => p.since));
  }

  /** The moment's `package` field: on the visit that left it (waiting / still there / taken) or the one that took it. */
  decorate(m: Moment): Moment {
    const took = this.takenIn(m.id);
    if (took.length) return { ...m, package: { state: "taken", since: Math.max(...took.map((p) => p.since)), until: took[0].until } };
    const p = this.get(m.id);
    if (!p) return m;
    if (p.until !== undefined) return { ...m, package: { state: "taken", since: p.since, until: p.until } };
    if (this.now() - p.since > OPEN_HOURS * 3600) return m; // lost track of it: say nothing rather than guess
    return { ...m, package: { state: p.stillThere ? "still_there" : "waiting", since: p.since } };
  }

  reminder(id: string): Reminder | undefined {
    return this.reminders[id];
  }

  setReminder(id: string, r: Reminder): void {
    this.reminders[id] = r;
    this.rev++;
    const cutoff = this.now() - KEEP_DAYS * 86400;
    for (const [k, v] of Object.entries(this.reminders)) if (v.at < cutoff) delete this.reminders[k];
    if (this.dir) saveJson(path.join(this.dir, "packages.json"), { reminders: this.reminders });
  }
}

/** "3 min", "5 h", "2 days": how long a package sat, for a push. */
export function howLong(seconds: number): string {
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))} min`;
  if (seconds < 48 * 3600) return `${Math.round(seconds / 3600)} h`;
  return `${Math.round(seconds / 86400)} days`;
}

/** The house's calendar day of `t` (YYYY-MM-DD). */
export function dayAt(t: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(t * 1000));
}

/** "3:26 PM" in the house's time zone. */
export function clockAt(t: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(new Date(t * 1000));
}

export function reminderPrompt(cameraNote: string): string {
  return [
    `These are two frames from a home security camera covering ${cameraNote}. Image 1 is from just after a package was`,
    `left; image 2 is from now, hours later. Either may be at night (infrared) or lit differently, and the camera may`,
    `have shifted a little. Set taken to true only if the package, parcel, box or bag that was left in image 1 is`,
    `clearly gone in image 2. If it is still there, or you can't tell, set taken to false. Always set left to false.`,
    `Set description to one plain sentence (at most 20 words) on what you see where it was left.`,
  ].join(" ");
}
