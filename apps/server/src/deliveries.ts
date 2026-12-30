import { cameraVision, retryAt, type SolKey } from "./vision.js";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadJson, saveJson } from "./jsonfile.js";
import { z } from "zod/v4";
import { claudeMaySee, type CameraConfig } from "./config.js";
import { clockAt, dayAt, reminderPrompt, type Package, type PackageTracker } from "./packages.js";
import { minutesAt } from "./rules.js";
import { forCamera, type ByCamera } from "./claudemodel.js";
import { isTransient } from "./describer.js";
import { metrics } from "./metrics.js";
import type { Moment } from "./moments.js";
import type { MomentSource } from "./source.js";
import type { VerdictStore } from "./verdicts.js";

// Delivery check. The detector has no package class (COCO has none), so instead: when a real person has left a
// camera with `deliveries: true` (the porch), compare a frame from just before they arrived with one from just after
// they left, and ask Claude whether a package was left or taken. Outdoor cameras only (frames go to Claude).
// Every pair is kept with Claude's answer: that is the training set for a real package detector later. With a camera's
// `packageFrames`, each package it saw left also gets a picture every so often while it sits there (stay frames,
// docs/parcels-plan.md): shadow data only, never sent to Claude, never pushed.

export const DeliveryResult = z.object({
  left: z.boolean(),
  taken: z.boolean(),
  description: z.string(),
});
export type DeliveryResult = z.infer<typeof DeliveryResult>;

export interface Delivery extends DeliveryResult {
  status: "done" | "failed" | "no_frames";
  at: number;
  model: string;
  retryAt?: number;
  attempts: number;
  /** The visit's camera and end (stored since 2026-12; packages.ts orders checks by it). */
  camera?: string;
  end?: number;
}

export interface DeliveryJudge {
  model: string;
  /** `prompt` replaces the delivery question (the evening "still there?" check, packages.ts). */
  judge(i: { before: Buffer; after: Buffer; cameraNote: string; prompt?: string }): Promise<DeliveryResult & { model?: string }>;
}

export function deliveryPrompt(cameraNote: string): string {
  return [
    `These are two frames from a home security camera covering ${cameraNote}. Image 1 is from just before someone came`,
    `by; image 2 is from just after they left. Night frames are infrared.`,
    `Set left to true only if a package, parcel, box, padded envelope, bag or flat-pack is on the porch or at the door in`,
    `image 2 that was not there in image 1. Set taken to true only if one that was there in image 1 is gone in image 2.`,
    `Ignore people, pets, vehicles, lighting and decorations. If nothing changed, both are false.`,
    `Set description to one plain sentence (at most 20 words) on what was left or taken, or "Nothing left or taken."`,
  ].join(" ");
}

export function claudeDeliveryJudge(apiKey: string, model = "claude-haiku-5-5", solKey?: SolKey): DeliveryJudge {
  const check = cameraVision(apiKey, model, solKey);
  return {
    model,
    async judge({ before, after, cameraNote, prompt }) {
      const text = prompt ?? deliveryPrompt(cameraNote);
      return check(prompt ? "reminder" : "delivery", DeliveryResult, [before, after], text);
    },
  };
}

const KEEP_DAYS = 90;

/** Results (deliveries.json) plus the frame pairs (dataset/<day>/<moment>-before|after.jpg + .json). */
export class DeliveryStore {
  private map = new Map<string, Delivery>();
  /** Bumped on every change (packages.ts caches what it works out from the checks). */
  version = 0;

  constructor(private dir: string | null) {
    if (!dir) return;
    for (const [k, v] of Object.entries(loadJson<Record<string, Delivery>>(path.join(dir, "deliveries.json")) ?? {})) this.map.set(k, v);
  }

  get(id: string): Delivery | undefined {
    return this.map.get(id);
  }

  entries(): [string, Delivery][] {
    return [...this.map];
  }

  /** The "after" picture kept for a check (dataset/<UTC day of the visit's start>/<id>-after.jpg), if any. */
  afterFrame(id: string, start: number): Buffer | null {
    if (!this.dir) return null;
    try {
      return readFileSync(path.join(this.dir, "dataset", new Date(start * 1000).toISOString().slice(0, 10), `${id}-after.jpg`));
    } catch {
      return null;
    }
  }

  set(id: string, d: Delivery, frames?: { before: Buffer; after: Buffer; camera: string; start: number }): void {
    this.map.set(id, d);
    this.version++;
    if (!this.dir) return;
    const cutoff = Date.now() / 1000 - KEEP_DAYS * 86400;
    for (const [k, v] of this.map) if (v.at < cutoff) this.map.delete(k);
    saveJson(path.join(this.dir, "deliveries.json"), Object.fromEntries(this.map));
    if (frames) {
      const day = new Date(frames.start * 1000).toISOString().slice(0, 10);
      const dayDir = path.join(this.dir, "dataset", day);
      mkdirSync(dayDir, { recursive: true });
      writeFileSync(path.join(dayDir, `${id}-before.jpg`), frames.before);
      writeFileSync(path.join(dayDir, `${id}-after.jpg`), frames.after);
      const { left, taken, description, model, at } = d;
      writeFileSync(path.join(dayDir, `${id}.json`), JSON.stringify({ moment: id, camera: frames.camera, start: frames.start, left, taken, description, model, at }));
      this.prune(cutoff);
    }
  }

  /**
   * A stay frame: dataset/<UTC day the package was left>/<id>-stay-<unix second>.jpg. The file is the record (rule 4):
   * whether a slot is done is read from the folder, so a restart neither loses nor repeats one.
   */
  private stayFile(id: string, since: number, t: number): string {
    return path.join(this.dir!, "dataset", new Date(since * 1000).toISOString().slice(0, 10), `${id}-stay-${Math.round(t)}.jpg`);
  }

  hasStay(id: string, since: number, t: number): boolean {
    return !!this.dir && existsSync(this.stayFile(id, since, t));
  }

  /** Written whole or not at all (a tmp file renamed), so a reader never gets half a picture. */
  saveStay(id: string, since: number, t: number, jpg: Buffer): void {
    if (!this.dir) return;
    const f = this.stayFile(id, since, t);
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(`${f}.tmp`, jpg);
    renameSync(`${f}.tmp`, f);
  }

  /** Free bytes where the dataset lives (null when unknown or in memory). */
  freeBytes(): number | null {
    if (!this.dir) return null;
    try {
      const s = statfsSync(this.dir);
      return Number(s.bavail) * Number(s.bsize);
    } catch {
      return null;
    }
  }

  /** A deleted moment: its result, its before/after pictures and its stay frames go. */
  forget(id: string, start: number) {
    if (!this.map.delete(id)) return;
    this.version++;
    if (!this.dir) return;
    saveJson(path.join(this.dir, "deliveries.json"), Object.fromEntries(this.map));
    const dayDir = path.join(this.dir, "dataset", new Date(start * 1000).toISOString().slice(0, 10));
    for (const f of [`${id}-before.jpg`, `${id}-after.jpg`, `${id}.json`]) rmSync(path.join(dayDir, f), { force: true });
    // stay frames sit under the day the package was left (the visit's end): the start's day or, past midnight UTC, the next
    for (const day of [start, start + 86400].map((t) => new Date(t * 1000).toISOString().slice(0, 10))) {
      let names: string[];
      try {
        names = readdirSync(path.join(this.dir, "dataset", day));
      } catch {
        continue;
      }
      for (const n of names) if (n.startsWith(`${id}-stay-`)) rmSync(path.join(this.dir, "dataset", day, n), { force: true });
    }
  }

  /**
   * Stay frames are kept past the 90 days until this time (unix seconds, 0 = no longer than the pairs): they are
   * training data collected over months, and the first ones would otherwise go about the day collecting ends, before
   * they're copied off. index.ts sets it to the latest camera's `until` + STAY_KEEP_AFTER_DAYS.
   */
  keepStayUntil = 0;

  /**
   * Day folders older than the cutoff go; their stay frames only once keepStayUntil has passed. Also run by the stay
   * pass, which can write first.
   */
  prune(cutoff: number, t = Date.now() / 1000) {
    if (!this.dir) return;
    const root = path.join(this.dir, "dataset");
    if (!existsSync(root)) return;
    const oldest = new Date(cutoff * 1000).toISOString().slice(0, 10);
    const keepStay = t < this.keepStayUntil;
    // Never throws: it runs right after a delivery check is stored (set), and a throw there would mark a done check
    // failed. A day that can't be read or removed (a stray file, a permission) is skipped and tried again next prune.
    let days: string[];
    try {
      days = readdirSync(root);
    } catch {
      return;
    }
    for (const day of days) {
      if (day >= oldest) continue;
      try {
        if (!keepStay) {
          rmSync(path.join(root, day), { recursive: true, force: true });
          continue;
        }
        const names = readdirSync(path.join(root, day));
        for (const n of names) if (!n.includes("-stay-")) rmSync(path.join(root, day, n), { force: true });
        if (names.every((n) => !n.includes("-stay-"))) rmSync(path.join(root, day), { recursive: true, force: true });
      } catch {
        continue;
      }
    }
  }
}

type Frame = Buffer | null | "missing";
const MAX_ATTEMPTS = 3;
/** Stay frames: at most this many a pass (each is an ffmpeg run on the recording, beside the clip queue). */
const STAY_PER_PASS = 3;
/** Never take stay frames once the disk holding them has less than this free (a small system disk fills up). */
export const STAY_MIN_FREE = 2 * 1024 ** 3;
/** Slots older than this are left alone: the recording is likely gone (the porch keeps 5 days). */
const STAY_LOOKBACK = 4 * 86400;
/** Stay frames are kept this long after collecting ends (`until`), so they can be copied off for training. */
export const STAY_KEEP_AFTER_DAYS = 60;

/** The time collecting stops for `until` (a UTC date: its midnight UTC); NaN for a date that doesn't exist. */
export function stayStop(until: string): number {
  const stop = Date.parse(`${until}T00:00:00Z`) / 1000;
  return Number.isFinite(stop) && new Date(stop * 1000).toISOString().slice(0, 10) === until ? stop : NaN;
}

export function createDeliveryChecker(o: {
  cameras: CameraConfig[];
  source: MomentSource;
  verdicts: VerdictStore;
  store: DeliveryStore;
  judge: ByCamera<DeliveryJudge>; // per camera: claudemodel.ts
  frameAt: (camera: CameraConfig, t: number) => Promise<Frame>;
  /** Package pictures' frames: never delay anything else ("busy" = try next pass; clips.ts frameWhenIdle). Default frameAt. */
  stayFrameAt?: (camera: CameraConfig, t: number) => Promise<Buffer | null | "busy">;
  maxPerHour: number;
  /** `sat`: for a pick-up, how long the newest package it took had been there (seconds; packages.ts). */
  onDelivery?: (m: Moment, cam: CameraConfig, d: Delivery & { sat?: number }, after: Buffer) => Promise<unknown>;
  /** Open packages per camera, worked out from the checks (packages.ts). */
  packages?: PackageTracker;
  /**
   * "Package still there" at `at` (HH:MM, house time): each package left that day before then and not seen taken gets
   * one Claude check (its after picture vs a frame from now) and, if still there, one push per camera. Absent = off.
   */
  reminder?: { at: string; timeZone: string; onReminder: (m: Moment, cam: CameraConfig, pkgs: Package[]) => Promise<unknown> };
  now?: () => number;
  log?: (msg: string) => void;
}) {
  const now = o.now ?? (() => Date.now() / 1000);
  const log = o.log ?? ((m: string) => console.log(`[delivery] ${m}`));
  const cams = new Map(o.cameras.filter((c) => c.deliveries && claudeMaySee(c) && c.record).map((c) => [c.id, c]));
  const calls: number[] = [];
  /** Stay slots that found no picture (no recording, ffmpeg failed): not tried again until a restart. */
  const stayTried = new Set<string>();
  /** The last pass found the disk low (logged once when collecting stops, once when it resumes). */
  let lowDisk = false;

  /** A real person came and went, long enough ago that the "after" frame is recorded. */
  function due(m: Moment): boolean {
    if (m.end === null || now() - m.end < 20 || !m.objects.includes("person")) return false;
    const v = o.verdicts.get(m.id);
    if (!v || v.checked !== "person") return false;
    // a real person, or one Claude mistook for the parcel they carried (before the 2026-10-15 prompt fix)
    if (v.status !== "verified" && v.status !== "unsure" && !(v.status === "hushed" && v.actual === "package")) return false;
    const d = o.store.get(m.id);
    return !d || (d.status === "failed" && (d.retryAt ?? 0) <= now() && d.attempts < MAX_ATTEMPTS);
  }

  async function check(m: Moment, cam: CameraConfig) {
    const prior = o.store.get(m.id);
    const attempts = (prior?.attempts ?? 0) + 1;
    const base = { at: now(), model: forCamera(o.judge, cam).model, attempts, camera: cam.id, end: m.end! };
    let before: Frame, after: Frame;
    try {
      [before, after] = [await o.frameAt(cam, m.start - 5), await o.frameAt(cam, m.end! + 10)];
    } catch (err) {
      // Recorded as a failed try, so MAX_ATTEMPTS ends it: a throw used to end the whole pass before anything was
      // stored, and the same moment was tried again every 10 s for 6 h, holding up the ones behind it (CORE-15)
      const msg = err instanceof Error ? err.message : String(err);
      o.store.set(m.id, { ...base, status: "failed", left: false, taken: false, description: `frames: ${msg}`.slice(0, 200) });
      log(`${cam.id} ${m.id}: couldn't get the frames: ${msg}`);
      return;
    }
    if (!Buffer.isBuffer(before) || !Buffer.isBuffer(after)) {
      // The recorder publishes a segment only once closed. Retry on later passes, never reopening
      // historical no_frames decisions. Neither the model budget nor a notification is used here.
      const reason = (f: Frame) => f === "missing" ? "segment missing" : f ? "ok" : "extraction failed";
      const description = `before: ${reason(before)}, after: ${reason(after)}`;
      const retry = attempts < MAX_ATTEMPTS;
      o.store.set(m.id, { ...base, status: retry ? "failed" : "no_frames", left: false, taken: false, description,
        retryAt: retry ? now() + 10 : undefined });
      log(`${cam.id} ${m.id}: ${description} (${retry ? "retrying" : "no_frames"})`);
      return;
    }
    while (calls.length && calls[0] < now() - 3600) calls.shift();
    calls.push(now());
    try {
      const r = await forCamera(o.judge, cam).judge({ before, after, cameraNote: cam.note ?? cam.name.toLowerCase() });
      const d: Delivery = { ...base, status: "done", ...r, description: r.description.trim() };
      o.store.set(m.id, d, { before, after, camera: cam.id, start: m.start });
      metrics.deliveries.inc({ result: r.left ? "left" : r.taken ? "taken" : "nothing" });
      log(`${cam.id} ${m.id}: left=${r.left} taken=${r.taken} (${d.model})`);
      const sat = r.taken ? o.packages?.satFor(m.id) : undefined;
      if ((r.left || r.taken) && o.onDelivery) await o.onDelivery(m, cam, { ...d, sat }, after).catch((e) => log(`${cam.id} ${m.id}: notify failed: ${e}`));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      o.store.set(m.id, { ...base, status: "failed", left: false, taken: false, description: msg.slice(0, 200), retryAt: retryAt(err, attempts, now()), attempts: isTransient(err) ? attempts : MAX_ATTEMPTS });
      metrics.deliveries.inc({ result: "failed" });
      log(`${cam.id} ${m.id}: failed: ${msg}`);
    }
  }

  /** A delivery check / reminder pass is running: package pictures wait for it to end. */
  let checking = 0;

  async function tick(): Promise<number> {
    checking++;
    try {
      return await checkPass();
    } finally {
      checking--;
    }
  }

  async function checkPass(): Promise<number> {
    if (!cams.size) return 0;
    const ms = await o.source.list({ cameras: [...cams.values()], after: now() - 6 * 3600, limit: 300 });
    const todo = ms.filter((m) => cams.has(m.cameraId) && due(m)).sort((a, b) => a.start - b.start);
    let n = 0;
    for (const m of todo) {
      while (calls.length && calls[0] < now() - 3600) calls.shift();
      if (calls.length >= o.maxPerHour) break;
      await check(m, cams.get(m.cameraId)!);
      n++;
    }
    n += await remind();
    return n;
  }

  /**
   * Stay frames (docs/parcels-plan.md, section 7): for each package a camera with `packageFrames` saw left, a frame from
   * the recording every `everyMinutes` after it was left, while it is open (not seen taken), for at most `hours`.
   * No Claude call and no push: pictures only. Slots are taken once their minute is recorded (60 s later), at most
   * STAY_PER_PASS a pass, and never while the disk has less than STAY_MIN_FREE. Returns the number saved.
   */
  async function stay(): Promise<number> {
    const tr = o.packages;
    if (!tr || checking) return 0;
    const t = now();
    const slots: { p: Package; at: number; cam: CameraConfig }[] = [];
    for (const cam of cams.values()) {
      const pf = cam.packageFrames;
      if (!pf) continue;
      const stop = stayStop(pf.until); // the schema refuses a date that doesn't exist; this is the second line
      if (!Number.isFinite(stop)) continue;
      for (const p of tr.leftSince(cam.id, t - STAY_LOOKBACK - pf.hours * 3600)) {
        if (p.since >= stop) continue;
        const end = Math.min(p.until ?? Infinity, p.since + pf.hours * 3600, t - 60);
        for (let at = p.since + pf.everyMinutes * 60; at <= end; at += pf.everyMinutes * 60) {
          if (at < t - STAY_LOOKBACK || stayTried.has(`${p.id}:${at}`) || o.store.hasStay(p.id, p.since, at)) continue;
          slots.push({ p, at, cam });
        }
      }
    }
    if (!slots.length) return 0;
    const free = o.store.freeBytes();
    if (free !== null && free < STAY_MIN_FREE) {
      metrics.packageFrames.inc({ result: "low_disk" });
      if (!lowDisk) log(`package pictures stopped: ${(free / 1024 ** 3).toFixed(1)} GB free, under ${STAY_MIN_FREE / 1024 ** 3} GB`);
      lowDisk = true;
      return 0;
    }
    if (lowDisk) log(`package pictures resumed: ${free === null ? "free space unknown" : `${(free / 1024 ** 3).toFixed(1)} GB free`}`);
    lowDisk = false;
    slots.sort((a, b) => a.at - b.at);
    let saved = 0;
    const cut = o.stayFrameAt ?? o.frameAt;
    for (const { p, at, cam } of slots.slice(0, STAY_PER_PASS)) {
      if (checking) break; // a delivery check started meanwhile: the rest next pass, untouched
      let jpg: Frame | "busy" = null;
      try {
        jpg = await cut(cam, at);
        if (jpg === "busy") break; // a clip or a delivery check is cutting: this slot next pass, untouched
      } catch (err) {
        stayTried.add(`${p.id}:${at}`);
        metrics.packageFrames.inc({ result: "failed" });
        log(`${cam.id} ${p.id}: package picture failed: ${err instanceof Error ? err.message : err}`);
        continue;
      }
      if (!jpg || jpg === "missing") {
        stayTried.add(`${p.id}:${at}`);
        metrics.packageFrames.inc({ result: "no_recording" });
        continue;
      }
      // the moment was deleted while the frame was cut: its pictures went with it, never write one back
      if (!o.store.get(p.id)) continue;
      try {
        o.store.saveStay(p.id, p.since, at, jpg);
      } catch (err) {
        // not cut again every pass for a write that keeps failing (a full or read-only disk): next app start
        stayTried.add(`${p.id}:${at}`);
        metrics.packageFrames.inc({ result: "failed" });
        log(`${cam.id} ${p.id}: package picture not written: ${err instanceof Error ? err.message : err}`);
        continue;
      }
      metrics.packageFrames.inc({ result: "saved" });
      saved++;
    }
    if (saved) o.store.prune(now() - KEEP_DAYS * 86400, now());
    return saved;
  }

  /** The package pictures' own pass: never inside tick, so it never holds up a delivery check or the reminder. */
  async function stayTick(): Promise<number> {
    // a failing pass (a full disk) is logged and tried again next pass
    return stay().catch((e) => (log(`package pictures failed: ${e instanceof Error ? e.message : e}`), 0));
  }

  const budgetLeft = () => {
    while (calls.length && calls[0] < now() - 3600) calls.shift();
    return calls.length < o.maxPerHour;
  };

  /**
   * The evening reminder. Runs on the checker's own interval and compares the house time (rule 3: no timer armed at a
   * wall-clock instant): from `at` until 2 h after it. Each check's outcome is saved before anything is pushed, so a
   * restart neither asks Claude twice nor pushes twice. Returns the number of Claude calls made.
   */
  async function remind(): Promise<number> {
    const r = o.reminder;
    const tr = o.packages;
    if (!r || !tr) return 0;
    const t = now();
    const [h, mi] = r.at.split(":").map(Number);
    const target = h * 60 + mi;
    const late = minutesAt(t, r.timeZone) - target;
    if (late < 0 || late > 120) return 0;
    const today = dayAt(t, r.timeZone);
    let n = 0;
    for (const cam of cams.values()) {
      if (!cam.notify?.labels.includes("package")) continue; // nobody would get it: no Claude call either
      const left = tr.leftOn(cam.id, today, r.timeZone).filter((p) => minutesAt(p.since, r.timeZone) < target);
      // taken before the check started: nothing to remind about
      const mine = left.filter((p) => p.until === undefined || tr.reminder(p.id));
      let waiting = false;
      for (const p of mine) {
        const prior = tr.reminder(p.id);
        if (prior && (prior.result === "there" || prior.result === "gone" || prior.attempts >= MAX_ATTEMPTS)) continue;
        if ((prior?.retryAt ?? 0) > now()) { waiting = true; continue; }
        if (!budgetLeft()) {
          waiting = true;
          break;
        }
        await confirm(p, cam, prior?.attempts ?? 0, today);
        n++;
        if (tr.reminder(p.id)?.result === "failed" && tr.reminder(p.id)!.attempts < MAX_ATTEMPTS) waiting = true;
      }
      if (waiting) continue; // the rest next pass; one push once every package is answered
      const there = mine.filter((p) => tr.reminder(p.id)?.result === "there" && !tr.reminder(p.id)!.pushed);
      if (!there.length) continue;
      for (const p of there) tr.setReminder(p.id, { ...tr.reminder(p.id)!, pushed: true }); // before the push: never twice
      const m = await o.source.get(there[there.length - 1].id);
      if (!m) {
        log(`${cam.id}: package reminder not sent, its moment is gone`);
        continue;
      }
      await r.onReminder(m, cam, there).catch((e) => log(`${cam.id}: package reminder failed: ${e}`));
    }
    return n;
  }

  /** One Claude call: the package's after picture vs a frame from now. Not answered = no push (a guess would be noise). */
  async function confirm(p: Package, cam: CameraConfig, tries: number, day: string) {
    const t = now();
    const rec = (result: "there" | "gone" | "failed", note: string, attempts = tries + 1, retryAt?: number) =>
      o.packages!.setReminder(p.id, { day, at: t, result, retryAt, attempts, pushed: false, note: note.slice(0, 200) });
    let before: Frame = null;
    let current: Frame = null;
    try {
      const m = await o.source.get(p.id);
      before = (m && o.store.afterFrame(p.id, m.start)) || (await o.frameAt(cam, p.since + 10));
      current = await o.frameAt(cam, t - 30);
    } catch (err) {
      rec("failed", `frames: ${err instanceof Error ? err.message : err}`);
      return;
    }
    if (!Buffer.isBuffer(before) || !Buffer.isBuffer(current)) {
      rec("failed", "no recording to compare");
      log(`${cam.id} ${p.id}: package reminder: no recording to compare`);
      return;
    }
    calls.push(now());
    try {
      const a = await forCamera(o.judge, cam).judge({ before, after: current, cameraNote: cam.note ?? cam.name.toLowerCase(), prompt: reminderPrompt(cam.note ?? cam.name.toLowerCase()) });
      rec(a.taken ? "gone" : "there", a.description.trim());
      metrics.deliveries.inc({ result: a.taken ? "reminder_gone" : "reminder_there" });
      log(`${cam.id} ${p.id}: package left at ${clockAt(p.since, o.reminder!.timeZone)} ${a.taken ? "is gone" : "is still there"}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      rec("failed", msg, isTransient(err) ? tries + 1 : MAX_ATTEMPTS, retryAt(err, tries + 1, now()));
      metrics.deliveries.inc({ result: "failed" });
      log(`${cam.id} ${p.id}: package reminder check failed: ${msg}`);
    }
  }

  function start(everyMs = 10_000): () => void {
    let running = false;
    const t = setInterval(() => {
      if (running) return;
      running = true;
      tick()
        .catch((e) => log(`pass failed: ${e instanceof Error ? e.message : e}`))
        .finally(() => (running = false));
    }, everyMs);
    // package pictures on their own pass, half a period after the checks' (same interval, rule 3: nothing armed at a
    // wall-clock instant), so the two never start in the same timer turn; it also waits while a check pass runs
    let picturing = false;
    let s: ReturnType<typeof setInterval> | null = null;
    const offset = [...cams.values()].some((c) => c.packageFrames)
      ? setTimeout(() => {
          s = setInterval(() => {
            if (picturing) return;
            picturing = true;
            void stayTick().finally(() => (picturing = false));
          }, everyMs);
        }, everyMs / 2)
      : null;
    return () => {
      clearInterval(t);
      if (offset) clearTimeout(offset);
      if (s) clearInterval(s);
    };
  }

  return { tick, stayTick, start };
}
