import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import express, { type Request } from "express";
import { adminOnly } from "./admin.js";
import type { Authed } from "./auth.js";
import type { CameraConfig } from "./config.js";

// Apple Home (2026-10-19): go2rtc's HAP server shares cameras with Apple Home (live view + snapshots). The pairing
// state lives in go2rtc's FIRST config file, which only go2rtc's own API reads and writes here (that API stays on
// localhost; the /go2rtc passthrough never forwards it). Removing a camera in the Home app can leave other Apple
// devices' pairings behind (2026-10-19: 1 of 4 removed), and an accessory with any pairing left won't be offered for
// adding again. Reset pairing clears them all AND gives the accessory a fresh identity (device id + key): on 2026-10-19
// iOS found the reset cameras but never tried to pair with their old ids, and only a new id let them be added. The
// setup code and QR stay the same (the setup id comes from the stream name).

export interface HomeKitServer {
  name: string;
  device_id: string;
  paired?: number;
  category_id?: string;
  setup_code?: string; // only while unpaired
  setup_id?: string;
  connections?: unknown[];
}

export interface HomeKitCamera {
  id: string; // go2rtc stream
  name: string; // shown in Apple Home when added
  camera: { id: string; name: string } | null; // the Porchlight camera on that stream
  paired: number; // Apple devices paired (0 = ready to add)
  connected: number; // Apple devices connected right now
  setupCode: string | null; // XXX-XX-XXX, only while unpaired
  setupUri: string | null; // what the QR code holds
}

/** A random locally administered MAC-style id (go2rtc's HomeKit needs this shape or iOS silently refuses to pair). */
export function newDeviceId(): string {
  const b = randomBytes(6);
  b[0] = (b[0] & 0xfc) | 0x02;
  return [...b].map((x) => x.toString(16).padStart(2, "0").toUpperCase()).join(":");
}

/** HAP setup payload for a QR code (as HAP-NodeJS builds it): category, "IP accessory" flag and the 8-digit code in
 * base 36, then the 4-character setup id that the accessory's Bonjour hash (sh=) is made from. */
export function setupUri(code: string, setupId: string, category: number): string {
  const digits = BigInt(code.replace(/\D/g, ""));
  const payload = (BigInt(category) << 31n) | (1n << 28n) | digits;
  return `X-HM://${payload.toString(36).toUpperCase().padStart(9, "0")}${setupId}`;
}

const NAME = /^[\p{L}\p{N}][\p{L}\p{N} '’.-]{0,39}$/u;

export interface HomeKitOptions {
  go2rtcUrl: string;
  cameras: () => CameraConfig[];
  /** A copy of go2rtc's state file goes here before every change (it holds the accessories' keys: owner-only). */
  backupDir: string;
  isAdmin: (req: Request) => boolean;
  /** How long to wait for go2rtc to come back after its restart. */
  restartWaitMs?: number;
  log?: (msg: string) => void;
}

export function homekitRoutes(o: HomeKitOptions) {
  const log = o.log ?? ((m: string) => console.log(`[homekit] ${m}`));
  const g = (p: string, init?: RequestInit) => fetch(`${o.go2rtcUrl}${p}`, { ...init, signal: AbortSignal.timeout(5000) });
  let busy = false;

  async function servers(): Promise<Record<string, HomeKitServer>> {
    const r = await g("/api/homekit");
    if (!r.ok) throw new Error(`go2rtc answered ${r.status}`);
    return ((await r.json()) as Record<string, HomeKitServer> | null) ?? {};
  }

  function cameraOn(stream: string) {
    const cams = o.cameras();
    const c =
      cams.find((x) => x.live?.tile === stream || x.live?.full === stream) ??
      cams.find((x) => x.record?.stream === stream || x.detect?.stream === stream);
    return c ? { id: c.id, name: c.name } : null;
  }

  async function list(): Promise<HomeKitCamera[]> {
    return Object.entries(await servers())
      .map(([id, s]) => {
        const code = !s.paired && s.setup_code ? s.setup_code : null;
        return {
          id,
          name: s.name,
          camera: cameraOn(id),
          paired: s.paired ?? 0,
          connected: s.connections?.length ?? 0,
          setupCode: code,
          setupUri: code && s.setup_id ? setupUri(code, s.setup_id, Number(s.category_id) || 17) : null,
        };
      })
      .sort((a, b) => (a.camera?.name ?? a.name).localeCompare(b.camera?.name ?? b.name));
  }

  /** Back up go2rtc's state file, merge `patch` into it, restart go2rtc and wait until it answers again. */
  async function change(stream: string, patch: Record<string, unknown>, what: string) {
    const cfg = await g("/api/config");
    if (!cfg.ok) throw new Error(`can't read go2rtc's config (${cfg.status})`);
    const before = await cfg.text();
    mkdirSync(o.backupDir, { recursive: true, mode: 0o700 });
    const file = path.join(o.backupDir, `go2rtc-state-${new Date().toISOString().replace(/[:.]/g, "-")}.yaml`);
    writeFileSync(file, before, { mode: 0o600 });
    chmodSync(file, 0o600);
    const old = readdirSync(o.backupDir).filter((f) => f.startsWith("go2rtc-state-")).sort();
    for (const f of old.slice(0, Math.max(0, old.length - 10))) unlinkSync(path.join(o.backupDir, f));

    const r = await g("/api/config", { method: "PATCH", body: JSON.stringify({ homekit: { [stream]: patch } }) });
    if (!r.ok) throw new Error(`go2rtc refused the change (${r.status}): ${(await r.text()).trim()}`);
    log(`${stream}: ${what}; go2rtc restarting (backup ${path.basename(file)})`);
    await g("/api/restart", { method: "POST" }).catch(() => {}); // it re-execs: the answer may never come
    const until = Date.now() + (o.restartWaitMs ?? 20_000);
    await new Promise((res) => setTimeout(res, 1000));
    while (Date.now() < until) {
      try {
        const s = (await servers())[stream];
        if (s) return;
      } catch {
        /* still starting */
      }
      await new Promise((res) => setTimeout(res, 500));
    }
    throw new Error("go2rtc didn't come back within 20 s");
  }

  const r = express.Router();
  r.use(express.json({ limit: "4kb" }));
  r.use(adminOnly(o.isAdmin, "Only an admin can manage Apple Home"));

  r.get("/", async (_req, res) => {
    try {
      res.json({ cameras: await list() });
    } catch (e) {
      res.status(502).json({ error: `Can't reach go2rtc: ${e instanceof Error ? e.message : e}` });
    }
  });

  async function act(req: Request, res: express.Response, fn: (stream: string, s: HomeKitServer) => Promise<void>) {
    const stream = String(req.params.stream);
    if (busy) return res.status(409).json({ error: "Another Apple Home change is still running" });
    busy = true;
    try {
      const s = (await servers())[stream];
      if (!s) return res.status(404).json({ error: "That camera isn't shared with Apple Home" });
      await fn(stream, s);
      res.json({ cameras: await list() });
    } catch (e) {
      res.status(502).json({ error: e instanceof Error ? e.message : String(e) });
    } finally {
      busy = false;
    }
  }

  r.post("/:stream/reset", (req, res) =>
    act(req, res, async (stream, s) => {
      const who = (req as Authed).user?.name ?? "admin";
      const id = newDeviceId();
      await change(stream, { pairings: [], device_id: id, device_private: randomBytes(32).toString("hex") }, `${who} reset pairing (${s.paired ?? 0} Apple devices forgotten, new id ${id})`);
    }),
  );

  r.post("/:stream/name", (req, res) => {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
    if (!NAME.test(name)) return res.status(400).json({ error: "Use letters, numbers and spaces (up to 40)" });
    return act(req, res, async (stream, s) => {
      if (s.name === name) return;
      await change(stream, { name }, `renamed "${s.name}" → "${name}"`);
    });
  });

  return r;
}
