import { describe, expect, it } from "vitest";
import { listenLocal } from "./listen.js";
import express from "express";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CameraConfig } from "../src/config.js";
import { homekitRoutes, newDeviceId, setupUri } from "../src/homekit.js";

/** go2rtc's HomeKit + config API as v1.9.14 answers it (checked against the real binary 2026-10-19). PATCH merges
 * like go2rtc's mergeYAML (maps merge, lists are replaced); restart re-reads the state, briefly unavailable. */
async function fakeGo2rtc(state: Record<string, { name: string; pin: string; pairings: string[] }>) {
  let down = false;
  const calls: string[] = [];
  const app = express();
  app.use(express.text({ type: "*/*" }));
  app.get("/api/homekit", (_req, res) => {
    if (down) return res.status(503).end();
    res.json(
      Object.fromEntries(
        Object.entries(state).map(([id, s]) => [id, { name: s.name, device_id: "0E:11:22:33:44:55", category_id: "17", paired: s.pairings.length || undefined, ...(s.pairings.length ? {} : { setup_code: s.pin, setup_id: "DE17" }) }]),
      ),
    );
  });
  app.get("/api/config", (_req, res) => res.type("application/yaml").send(`homekit: ${JSON.stringify(state)}\n`));
  app.patch("/api/config", (req, res) => {
    calls.push(`PATCH ${req.body}`);
    const p = JSON.parse(req.body as string) as { homekit: Record<string, Partial<(typeof state)[string]>> };
    for (const [id, v] of Object.entries(p.homekit)) state[id] = { ...state[id], ...v };
    res.end();
  });
  app.post("/api/restart", (_req, res) => {
    calls.push("restart");
    down = true;
    setTimeout(() => (down = false), 300);
    res.destroy(); // it re-execs: no answer
  });
  const server = await listenLocal(app);
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, state, calls, close: () => server.close() };
}

const cams = [
  { id: "back_yard", name: "Back yard", live: { tile: "yard_cam_720", full: "yard_cam" } },
  { id: "front_porch", name: "Front porch", live: { tile: "porch_cam", full: "porch_cam" } },
] as unknown as CameraConfig[];

async function serve(g: Awaited<ReturnType<typeof fakeGo2rtc>>, admin = true) {
  const backupDir = path.join(mkdtempSync(path.join(tmpdir(), "porchlight-homekit-")), "backups");
  const app = express();
  app.use("/h", homekitRoutes({ go2rtcUrl: g.url, cameras: () => cams, backupDir, isAdmin: () => admin, log: () => {} }));
  const server = await listenLocal(app);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/h`;
  const post = (p: string, body?: unknown) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  return { base, post, backupDir, close: () => server.close() };
}

describe("apple home", () => {
  it("builds the setup payload HAP-NodeJS does (decoded the way its own test decodes it)", () => {
    const uri = setupUri("271-82-818", "DE17", 17);
    expect(uri).toMatch(/^X-HM:\/\/[0-9A-Z]{9}DE17$/);
    const payload = parseInt(uri.slice(7, 16), 36);
    const low = payload % 0x100000000;
    const high = Math.floor(payload / 0x100000000);
    expect(low & 0x7ffffff).toBe(27182818); // setup code
    expect((low >>> 28) & 1).toBe(1); // IP accessory
    expect((low >>> 27) & 1).toBe(0); // not paired
    expect(((low >>> 31) & 1) + ((high & 0x7f) << 1)).toBe(17); // IP camera
    expect(setupUri("000-00-001", "AB12", 2)).toBe(`X-HM://${(2 ** 32 + 2 ** 28 + 1).toString(36).toUpperCase().padStart(9, "0")}AB12`);
  });

  it("makes MAC-shaped, locally administered device ids", () => {
    for (let i = 0; i < 50; i++) {
      const id = newDeviceId();
      expect(id).toMatch(/^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/);
      expect(parseInt(id.slice(0, 2), 16) & 0x03).toBe(0x02);
    }
  });

  it("lists each HomeKit camera with its Porchlight camera, and a code only while unpaired", async () => {
    const g = await fakeGo2rtc({ yard_cam_720: { name: "Back Cam", pin: "271-82-818", pairings: ["a", "b"] }, porch_cam: { name: "Porch Cam", pin: "123-45-678", pairings: [] } });
    const s = await serve(g);
    const { cameras } = (await (await fetch(s.base)).json()) as { cameras: { id: string; camera: { id: string }; paired: number; setupCode: string | null; setupUri: string | null }[] };
    expect(cameras.map((c) => [c.id, c.camera.id, c.paired, c.setupCode])).toEqual([
      ["yard_cam_720", "back_yard", 2, null],
      ["porch_cam", "front_porch", 0, "123-45-678"],
    ]);
    expect(cameras[1].setupUri).toMatch(/^X-HM:\/\/.{9}DE17$/);
    s.close();
    g.close();
  });

  it("reset forgets every pairing, keeps a 0600 backup, restarts go2rtc and waits for it", async () => {
    const g = await fakeGo2rtc({ porch_cam: { name: "Porch Cam", pin: "123-45-678", pairings: ["admin", "jordan", "hub"] } });
    const s = await serve(g);
    const r = await s.post("/porch_cam/reset");
    expect(r.status).toBe(200);
    const { cameras } = (await r.json()) as { cameras: { paired: number; setupCode: string }[] };
    expect(cameras[0]).toMatchObject({ paired: 0, setupCode: "123-45-678" });
    expect(g.calls).toHaveLength(2);
    expect(g.calls[1]).toBe("restart");
    const patch = JSON.parse(g.calls[0].slice(6)).homekit.porch_cam;
    expect(patch.pairings).toEqual([]);
    expect(patch.device_id).toMatch(/^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/); // fresh identity: iOS won't re-add an old one
    expect(patch.device_private).toMatch(/^[0-9a-f]{64}$/);
    expect(g.state.porch_cam.pin).toBe("123-45-678"); // same setup code
    const [b] = readdirSync(s.backupDir);
    expect(readFileSync(path.join(s.backupDir, b), "utf8")).toContain("jordan");
    expect(statSync(path.join(s.backupDir, b)).mode & 0o777).toBe(0o600);
    s.close();
    g.close();
  });

  it("renames with a safe name only (go2rtc substitutes ${…} in its raw YAML)", async () => {
    const g = await fakeGo2rtc({ porch_cam: { name: "Porch Cam (old name)", pin: "123-45-678", pairings: [] } });
    const s = await serve(g);
    for (const bad of ["x${CAM_pass}", "a\nb", "", "\"quoted\"", "#x"]) expect((await s.post("/porch_cam/name", { name: bad })).status).toBe(400);
    expect(g.calls).toEqual([]);
    expect((await s.post("/porch_cam/name", { name: "Front porch" })).status).toBe(200);
    expect(g.state.porch_cam.name).toBe("Front porch");
    expect((await s.post("/nope/reset")).status).toBe(404);
    s.close();
    g.close();
  });

  it("is admins only", async () => {
    const g = await fakeGo2rtc({ porch_cam: { name: "Porch Cam", pin: "123-45-678", pairings: ["a"] } });
    const s = await serve(g, false);
    expect((await fetch(s.base)).status).toBe(403);
    expect((await s.post("/porch_cam/reset")).status).toBe(403);
    expect(g.state.porch_cam.pairings).toEqual(["a"]);
    s.close();
    g.close();
  });
});
