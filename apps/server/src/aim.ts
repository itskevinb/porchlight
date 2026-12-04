import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import express, { type Router } from "express";
import { adminOnly, isAdmin } from "./admin.js";
import type { AuthStore } from "./auth.js";
import type { CameraConfig } from "./config.js";
import type { NotifyPayload } from "./notifier.js";
import type { Zone, ZoneStore } from "./zones.js";

// Camera moved / covered (services/aim, 2026-10-18): the aim service compares a frame per camera every 5 min with
// the aim its zones were drawn on and writes aim.json. Here: tell the admins when a camera moves or is covered, show
// before/after, and the two ways out: shift the zones to follow the camera (what was done by hand after the porch
// re-aim of 2026-10-16), or keep the new aim as it is. Either one makes the aim service start over from the current
// picture (zones changed / a request file).

export interface AimCamera {
  // dark = lights off, no night vision; lost = no reference has matched for over a day (moved too far to measure, PY-11)
  status: "learning" | "ok" | "moved" | "covered" | "dark" | "unknown" | "lost";
  since: number;
  checked: number;
  shift: { dx: number; dy: number; scale: number; rot: number; inliers: number; affine: number[][] } | null;
  still: string[]; // ignore areas holding a still overlay (the camera's clock): not shifted
  refs: number;
  // blurry lens (services/aim sharpness, health.ts): unknown = no look to compare the picture with yet
  sharp?: { status: "ok" | "blurry" | "unknown"; since: number; ratio: number | null };
}

export function readAim(dir: string): Record<string, AimCamera> {
  try {
    return (JSON.parse(readFileSync(path.join(dir, "aim.json"), "utf8")) as { cameras: Record<string, AimCamera> }).cameras ?? {};
  } catch {
    return {};
  }
}

const EDGE = 0.001;

/** A zone point after the camera's move (normalised affine, reference → current). Frame-edge points stay on the edge
 * (a zone running to the bottom of the picture still does), the rest are kept inside the frame. */
export function movePoint([x, y]: [number, number], a: number[][]): [number, number] {
  const nx = a[0][0] * x + a[0][1] * y + a[0][2];
  const ny = a[1][0] * x + a[1][1] * y + a[1][2];
  const clamp = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 10000) / 10000;
  return [x <= EDGE || x >= 1 - EDGE ? x : clamp(nx), y <= EDGE || y >= 1 - EDGE ? y : clamp(ny)];
}

export function shiftZones(zones: Zone[], affine: number[][], still: string[]): Zone[] {
  return zones.map((z) => (still.includes(z.id) ? z : { ...z, points: z.points.map((p) => movePoint(p, affine)) }));
}

export interface AimOptions {
  dir: string; // the aim service's state folder (aim.json, <camera>/baseline.jpg + latest.jpg)
  requests: string; // where "keep this aim" is asked for: one file per camera, touched
  cameras: CameraConfig[];
  zones: ZoneStore;
  auth?: AuthStore;
  /** Push to one person (their quiet hours apply). */
  notify?: (userId: string, p: NotifyPayload) => Promise<unknown>;
  publicUrl?: string;
  now?: () => number;
  log?: (msg: string) => void;
}

/** The states admins are pushed about, once each (moved's message says how the picture moved). */
const TOLD: Partial<Record<AimCamera["status"], { title: string; message: string }>> = {
  moved: { title: "camera moved", message: "" },
  covered: { title: "camera covered", message: "The picture has had almost no detail for 15 minutes: something may be over the lens." },
  lost: { title: "camera lost its aim", message: "Nothing in the picture has matched its usual view for over a day: it may have been turned a long way. Tap to look." },
};

export function createAim(o: AimOptions) {
  const now = o.now ?? (() => Date.now() / 1000);
  const log = o.log ?? ((m: string) => console.log(`[aim] ${m}`));
  const byId = new Map(o.cameras.map((c) => [c.id, c]));
  const told = new Set<string>(); // camera:status:since already pushed
  // camera -> the move (its since) whose shift was applied. aim.json only changes at the aim service's next check (up
  // to 5 min), so a double tap, a retry or a second admin would shift the zones twice (FEAT-6).
  const shifted = new Map<string, number>();

  /** Push the admins once per new moved / covered / lost state (not states older than an hour: a restart doesn't repeat). */
  async function tick(): Promise<number> {
    if (!o.notify || !o.auth) return 0;
    let n = 0;
    for (const [id, a] of Object.entries(readAim(o.dir))) {
      const cam = byId.get(id);
      if (!cam || !TOLD[a.status]) continue;
      const key = `${id}:${a.status}:${a.since}`;
      if (told.has(key)) continue;
      told.add(key);
      if (now() - a.since > 3600) continue;
      const base = (o.publicUrl ?? "").replace(/\/$/, "");
      const p: NotifyPayload = {
        moment_id: `aim-${id}`,
        camera: id,
        camera_name: cam.name,
        label: `aim:${a.status}`,
        status: "detected",
        title: `${cam.name}: ${TOLD[a.status]!.title}`,
        message: a.status === "moved" ? `${describe(a)}. Its zones no longer line up: tap to fix.` : TOLD[a.status]!.message,
        image: "",
        url: `${base}/settings/aim/${encodeURIComponent(id)}`,
      };
      for (const u of o.auth.users().filter((x) => x.admin)) {
        await Promise.resolve(o.notify(u.id, p)).catch((e) => log(`${id}: push to ${u.name} failed: ${e}`));
      }
      log(`${id}: ${a.status}, admins told`);
      n++;
    }
    return n;
  }

  function start(intervalMs = 60_000): () => void {
    const timer = setInterval(() => void tick().catch((e) => log(`pass failed: ${e}`)), intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  const r = express.Router();
  r.use(adminOnly((req) => isAdmin(o.auth, req), "Only an admin can see camera aim"));

  r.get("/", (_req, res) => {
    const st = readAim(o.dir);
    res.json({ cameras: o.cameras.filter((c) => st[c.id]).map((c) => ({ id: c.id, name: c.name, ...st[c.id], describe: describe(st[c.id]), shifted: shifted.get(c.id) === st[c.id].since })) });
  });

  r.get("/:camera/:which.jpg", (req, res) => {
    const id = String(req.params.camera);
    const which = String(req.params.which);
    if (!byId.has(id) || (which !== "baseline" && which !== "latest")) return res.status(404).end();
    const f = path.join(o.dir, id, `${which}.jpg`);
    if (!existsSync(f)) return res.status(404).end();
    res.setHeader("cache-control", "private, no-store");
    res.sendFile(f);
  });

  r.post("/:camera/shift", (req, res) => {
    const id = String(req.params.camera);
    const a = readAim(o.dir)[id];
    if (!byId.has(id) || !a) return res.status(404).json({ error: "not found" });
    if (a.status !== "moved" || !a.shift?.affine) return res.status(409).json({ error: "This camera isn't marked as moved" });
    if (shifted.get(id) === a.since) return res.status(409).json({ error: "The zones were already shifted for this move: the aim check confirms it within 5 minutes" });
    const before = o.zones.get(id);
    shifted.set(id, a.since);
    o.zones.set(id, shiftZones(before, a.shift.affine, a.still));
    log(`${id}: ${before.length} zones shifted (${describe(a)}), kept in place: ${a.still.join(", ") || "none"}`);
    res.json({ zones: o.zones.get(id) });
  });

  r.post("/:camera/keep", (req, res) => {
    const id = String(req.params.camera);
    if (!byId.has(id)) return res.status(404).json({ error: "not found" });
    mkdirSync(o.requests, { recursive: true });
    const f = path.join(o.requests, id);
    writeFileSync(f, "");
    const t = new Date();
    utimesSync(f, t, t);
    log(`${id}: keep this aim`);
    res.json({ ok: true });
  });

  return { router: r, tick, start };
}

/** "Picture moved up 19%" / "Picture moved left 5% and down 7%" / "Picture turned 4°" */
export function describe(a: AimCamera | undefined): string {
  if (a?.status === "lost") return "Doesn't match its usual view";
  if (!a?.shift) return a?.status === "covered" ? "Covered" : "";
  const parts: string[] = [];
  const pct = (v: number) => `${Math.round(Math.abs(v) * 100)}%`;
  if (Math.abs(a.shift.dx) >= 0.02) parts.push(`${a.shift.dx < 0 ? "left" : "right"} ${pct(a.shift.dx)}`);
  if (Math.abs(a.shift.dy) >= 0.02) parts.push(`${a.shift.dy < 0 ? "up" : "down"} ${pct(a.shift.dy)}`);
  const turn = Math.abs(a.shift.rot) >= 1.5 ? `turned ${Math.round(Math.abs(a.shift.rot))}°` : "";
  const zoom = Math.abs(a.shift.scale - 1) >= 0.04 ? `zoomed ${a.shift.scale > 1 ? "in" : "out"} ${pct(a.shift.scale - 1)}` : "";
  const moved = parts.length ? `moved ${parts.join(" and ")}` : "";
  const all = [moved, turn, zoom].filter(Boolean).join(", ");
  return all ? `Picture ${all}` : "Picture moved";
}
