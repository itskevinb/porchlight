import { mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { listenLocal } from "./listen.js";
import os from "node:os";
import path from "node:path";
import { describe as group, expect, it } from "vitest";
import { createAim, describe, movePoint, shiftZones, type AimCamera } from "../src/aim.js";
import type { CameraConfig } from "../src/config.js";
import type { NotifyPayload } from "../src/notifier.js";
import { ZoneStore, type Zone } from "../src/zones.js";

const NOW = 1_800_000_000;
const UP19 = [[1, 0, 0], [0, 1, -0.19]];
const moved = (over: Partial<AimCamera> = {}): AimCamera => ({
  status: "moved", since: NOW - 60, checked: NOW, refs: 2, still: ["clock"],
  shift: { dx: 0.004, dy: -0.19, scale: 1, rot: 0, inliers: 120, affine: UP19 }, ...over,
});
const zone = (id: string, kind: "zone" | "mask", points: [number, number][]): Zone => ({ id, kind, name: id, points, labels: [], alert: false, minSize: 0, dwellSeconds: 0 });

group("aim", () => {
  it("moves zone points with the camera, keeps frame-edge points and still overlays", () => {
    expect(movePoint([0.5, 0.6], UP19)).toEqual([0.5, 0.41]);
    expect(movePoint([0.5, 1], UP19)).toEqual([0.5, 1]); // runs to the bottom edge: still does
    expect(movePoint([0, 0.1], UP19)).toEqual([0, 0]); // clamped inside the frame
    const out = shiftZones([zone("steps", "zone", [[0.2, 0.6], [0.8, 0.6], [0.8, 1]]), zone("clock", "mask", [[0.7, 0], [1, 0], [1, 0.09]])], UP19, ["clock"]);
    expect(out[0].points).toEqual([[0.2, 0.41], [0.8, 0.41], [0.8, 1]]);
    expect(out[1].points).toEqual([[0.7, 0], [1, 0], [1, 0.09]]);
  });

  it("says how the picture moved", () => {
    expect(describe(moved())).toBe("Picture moved up 19%");
    expect(describe(moved({ shift: { dx: -0.05, dy: 0.07, scale: 1.06, rot: 4, inliers: 50, affine: UP19 } }))).toBe("Picture moved left 5% and down 7%, turned 4°, zoomed in 6%");
    expect(describe(moved({ status: "covered", shift: null }))).toBe("Covered");
  });

  function setup(state: Record<string, AimCamera>) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "porchlight-aim-"));
    writeFileSync(path.join(dir, "aim.json"), JSON.stringify({ cameras: state }));
    const zones = new ZoneStore(null);
    zones.set("front_porch", [zone("steps", "zone", [[0.2, 0.6], [0.8, 0.6], [0.8, 1]]), zone("clock", "mask", [[0.7, 0], [1, 0], [1, 0.09]])]);
    const sent: [string, NotifyPayload][] = [];
    const users = [{ id: "avery", name: "avery", admin: true }, { id: "jo", name: "jo", admin: false }];
    const aim = createAim({
      dir, requests: path.join(dir, "req"), zones, publicUrl: "https://pl.example",
      cameras: [{ id: "front_porch", name: "Front porch" } as CameraConfig],
      auth: { users: () => users } as never,
      notify: async (u, p) => void sent.push([u, p]),
      now: () => NOW, log: () => {},
    });
    return { aim, zones, sent, dir };
  }

  it("tells the admins once per new state, and not about old ones", async () => {
    const s = setup({ front_porch: moved() });
    expect(await s.aim.tick()).toBe(1);
    expect(s.sent.map(([u, p]) => [u, p.title, p.message, p.url])).toEqual([
      ["avery", "Front porch: camera moved", "Picture moved up 19%. Its zones no longer line up: tap to fix.", "https://pl.example/settings/aim/front_porch"],
    ]);
    expect(await s.aim.tick()).toBe(0);
    const old = setup({ front_porch: moved({ since: NOW - 7200 }) });
    expect(await old.aim.tick()).toBe(0);
  });

  it("tells the admins once when a camera is lost (no reference matched for a day, aim status 6)", async () => {
    const s = setup({ front_porch: moved({ status: "lost", shift: null }) });
    expect(await s.aim.tick()).toBe(1);
    expect(s.sent.map(([u, p]) => [u, p.title, p.label])).toEqual([["avery", "Front porch: camera lost its aim", "aim:lost"]]);
    expect(await s.aim.tick()).toBe(0);
    expect(describe(moved({ status: "lost", shift: null }))).toBe("Doesn't match its usual view");
    expect(describe(moved({ status: "lost" }))).toBe("Doesn't match its usual view"); // an old shift isn't this camera's state
  });

  it("shifts the zones on request, and a keep request touches the camera's file", async () => {
    const s = setup({ front_porch: moved() });
    const app = (await import("express")).default();
    app.use((req, _res, next) => ((req as unknown as { user: object }).user = { id: "avery", admin: req.headers["x-user"] !== "jo" }, next()));
    app.use("/api/aim", s.aim.router);
    const server = await listenLocal(app);
    const base = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/api/aim`;
    try {
      const list = (await (await fetch(base)).json()) as { cameras: { id: string; describe: string }[] };
      expect(list.cameras[0]).toMatchObject({ id: "front_porch", describe: "Picture moved up 19%" });
      expect((await fetch(`${base}/front_porch/shift`, { method: "POST" })).status).toBe(200);
      expect(s.zones.get("front_porch")[0].points[0]).toEqual([0.2, 0.41]);
      expect(s.zones.get("front_porch")[1].points[0]).toEqual([0.7, 0]);
      // FEAT-6: a second tap before the next aim check must not shift the shifted zones again
      expect((await fetch(`${base}/front_porch/shift`, { method: "POST" })).status).toBe(409);
      expect(s.zones.get("front_porch")[0].points[0]).toEqual([0.2, 0.41]);
      expect(((await (await fetch(base)).json()) as { cameras: { shifted: boolean }[] }).cameras[0].shifted).toBe(true);
      expect((await fetch(`${base}/front_porch/keep`, { method: "POST" })).status).toBe(200);
      expect(statSync(path.join(s.dir, "req", "front_porch")).isFile()).toBe(true);
      mkdirSync(path.join(s.dir, "front_porch"));
      writeFileSync(path.join(s.dir, "front_porch", "latest.jpg"), "jpeg");
      expect((await fetch(`${base}/front_porch/latest.jpg`)).status).toBe(200);
      expect((await fetch(`${base}/front_porch/other.jpg`)).status).toBe(404);
      expect((await fetch(base, { headers: { "x-user": "jo" } })).status).toBe(403); // admins only
    } finally {
      server.close();
    }
  });
});
