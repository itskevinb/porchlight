import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadJson, saveJson } from "./jsonfile.js";
import { z } from "zod/v4";
import { claudeMaySee, type CameraConfig } from "./config.js";
import { clockAt, dayAt, reminderPrompt, type Package, type PackageTracker } from "./packages.js";
import { minutesAt } from "./rules.js";
import { isTransient } from "./describer.js";
import { metrics } from "./metrics.js";
import type { Moment } from "./moments.js";
import type { MomentSource } from "./source.js";
import type { VerdictStore } from "./verdicts.js";

// Delivery check. The detector has no package class (COCO has none), so instead: when a real person has left a
// camera with `deliveries: true` (the porch), compare a frame from just before they arrived with one from just after
// they left, and ask Claude whether a package was left or taken. Outdoor cameras only (frames go to Claude).
// Every pair is kept with Claude's answer: that is the training set for a real package detector later.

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
  attempts: number;
  /** The visit's camera and end (stored since 2026-12; packages.ts orders checks by it). */
  camera?: string;
  end?: number;
}

export interface DeliveryJudge {
  model: string;
  /** `prompt` replaces the delivery question (the evening "still there?" check, packages.ts). */
  judge(i: { before: Buffer; after: Buffer; cameraNote: string; prompt?: string }): Promise<DeliveryResult>;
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

export function claudeDeliveryJudge(apiKey: string, model = "claude-haiku-5-5"): DeliveryJudge {
  const client = new Anthropic({ apiKey, maxRetries: 2, timeout: 60_000 });
  const jpeg = (b: Buffer) => ({ type: "image" as const, source: { type: "base64" as const, media_type: "image/jpeg" as const, data: b.toString("base64") } });
  return {
    model,
    async judge({ before, after, cameraNote, prompt }) {
      const r = await client.messages.parse({
        model,
        max_tokens: 1024,
        output_config: { effort: "low", format: zodOutputFormat(DeliveryResult) },
        messages: [{ role: "user", content: [jpeg(before), jpeg(after), { type: "text", text: prompt ?? deliveryPrompt(cameraNote) }] }],
      });
      if (r.stop_reason === "refusal") throw new Error("refused");
      if (!r.parsed_output) throw new Error(`no parsed output (stop_reason ${r.stop_reason})`);
      return r.parsed_output;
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

  /** A deleted moment: its result and its before/after pictures go. */
  forget(id: string, start: number) {
    if (!this.map.delete(id)) return;
    this.version++;
    if (!this.dir) return;
    saveJson(path.join(this.dir, "deliveries.json"), Object.fromEntries(this.map));
    const dayDir = path.join(this.dir, "dataset", new Date(start * 1000).toISOString().slice(0, 10));
    for (const f of [`${id}-before.jpg`, `${id}-after.jpg`, `${id}.json`]) rmSync(path.join(dayDir, f), { force: true });
  }

  private prune(cutoff: number) {
    const root = path.join(this.dir!, "dataset");
    const oldest = new Date(cutoff * 1000).toISOString().slice(0, 10);
    for (const day of readdirSync(root)) if (day < oldest) rmSync(path.join(root, day), { recursive: true, force: true });
  }
}

const MAX_ATTEMPTS = 3;

export function createDeliveryChecker(o: {
  cameras: CameraConfig[];
  source: MomentSource;
  verdicts: VerdictStore;
  store: DeliveryStore;
  judge: DeliveryJudge;
  frameAt: (camera: CameraConfig, t: number) => Promise<Buffer | null>;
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

  /** A real person came and went, long enough ago that the "after" frame is recorded. */
  function due(m: Moment): boolean {
    if (m.end === null || now() - m.end < 20 || !m.objects.includes("person")) return false;
    const v = o.verdicts.get(m.id);
    if (!v || v.checked !== "person") return false;
    // a real person, or one Claude mistook for the parcel they carried (before the 2026-10-15 prompt fix)
    if (v.status !== "verified" && v.status !== "unsure" && !(v.status === "hushed" && v.actual === "package")) return false;
    const d = o.store.get(m.id);
    return !d || (d.status === "failed" && d.attempts < MAX_ATTEMPTS);
  }

  async function check(m: Moment, cam: CameraConfig) {
    const prior = o.store.get(m.id);
    const attempts = (prior?.attempts ?? 0) + 1;
    const base = { at: now(), model: o.judge.model, attempts, camera: cam.id, end: m.end! };
    let before: Buffer | null, after: Buffer | null;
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
    if (!before || !after) {
      o.store.set(m.id, { ...base, status: "no_frames", left: false, taken: false, description: "" });
      log(`${cam.id} ${m.id}: no recording around the visit`);
      return;
    }
    while (calls.length && calls[0] < now() - 3600) calls.shift();
    calls.push(now());
    try {
      const r = await o.judge.judge({ before, after, cameraNote: cam.note ?? cam.name.toLowerCase() });
      const d: Delivery = { ...base, status: "done", ...r, description: r.description.trim() };
      o.store.set(m.id, d, { before, after, camera: cam.id, start: m.start });
      metrics.deliveries.inc({ result: r.left ? "left" : r.taken ? "taken" : "nothing" });
      log(`${cam.id} ${m.id}: left=${r.left} taken=${r.taken} (${d.description})`);
      const sat = r.taken ? o.packages?.satFor(m.id) : undefined;
      if ((r.left || r.taken) && o.onDelivery) await o.onDelivery(m, cam, { ...d, sat }, after).catch((e) => log(`${cam.id} ${m.id}: notify failed: ${e}`));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      o.store.set(m.id, { ...base, status: "failed", left: false, taken: false, description: msg.slice(0, 200), attempts: isTransient(err) ? attempts : MAX_ATTEMPTS });
      metrics.deliveries.inc({ result: "failed" });
      log(`${cam.id} ${m.id}: failed: ${msg}`);
    }
  }

  async function tick(): Promise<number> {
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
    return n + (await remind());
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
    const rec = (result: "there" | "gone" | "failed", note: string, attempts = tries + 1) =>
      o.packages!.setReminder(p.id, { day, at: t, result, attempts, pushed: false, note: note.slice(0, 200) });
    let before: Buffer | null = null;
    let current: Buffer | null = null;
    try {
      const m = await o.source.get(p.id);
      before = (m && o.store.afterFrame(p.id, m.start)) || (await o.frameAt(cam, p.since + 10));
      current = await o.frameAt(cam, t - 30);
    } catch (err) {
      rec("failed", `frames: ${err instanceof Error ? err.message : err}`);
      return;
    }
    if (!before || !current) {
      rec("failed", "no recording to compare");
      log(`${cam.id} ${p.id}: package reminder: no recording to compare`);
      return;
    }
    calls.push(now());
    try {
      const a = await o.judge.judge({ before, after: current, cameraNote: cam.note ?? cam.name.toLowerCase(), prompt: reminderPrompt(cam.note ?? cam.name.toLowerCase()) });
      rec(a.taken ? "gone" : "there", a.description.trim());
      metrics.deliveries.inc({ result: a.taken ? "reminder_gone" : "reminder_there" });
      log(`${cam.id} ${p.id}: package left at ${clockAt(p.since, o.reminder!.timeZone)} ${a.taken ? "is gone" : "is still there"} (${a.description.trim()})`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      rec("failed", msg, isTransient(err) ? tries + 1 : MAX_ATTEMPTS);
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
    return () => clearInterval(t);
  }

  return { tick, start };
}
