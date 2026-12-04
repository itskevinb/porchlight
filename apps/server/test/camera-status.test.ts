import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { AuthStore } from "../src/auth.js";
import { camera, testAuth, testConfig } from "./fixtures.js";
import { listenLocal } from "./listen.js";
import { memorySource } from "./memory-source.js";

// GET /api/camera-status: the iPhone app's "Cameras" widget. Recording freshness per camera the person sees.

function seg(root: string, cam: string, t: number) {
  const d = new Date(t * 1000);
  const dir = path.join(root, cam, d.toISOString().slice(0, 10), String(d.getUTCHours()).padStart(2, "0"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${String(d.getUTCMinutes()).padStart(2, "0")}-${String(d.getUTCSeconds()).padStart(2, "0")}.ts`), "ts");
}

describe("camera status", () => {
  it("says how fresh each recorded camera's footage is, only for cameras this person sees, signed in", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "porchlight-camstatus-"));
    const now = Math.floor(Date.now() / 1000);
    seg(root, "back_yard", now - 25); // recording: newest second ~15 s ago
    seg(root, "front_porch", now - 400); // stalled: nothing for ~6 min
    const auth = new AuthStore(path.join(root, "auth.json"));
    const avery = auth.addUser("avery", "Avery", true).user;
    const jo = auth.addUser("jo", "Jo", false, ["back_yard", "den"]).user;
    const config = testConfig({
      recordingsDir: root,
      auth: testAuth(),
      cameras: [
        camera("back_yard", "Back yard", { record: { stream: "a", days: 5 } }),
        camera("front_porch", "Front porch", { record: { stream: "b", days: 5 } }),
        camera("den", "Den", { indoor: true, record: { stream: "c", days: 5, eventsOnly: true } }),
        camera("garage", "Garage"),
      ],
    });
    const { app } = createApp({ config, source: memorySource([]), auth });
    const server = await listenLocal(app);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const as = (id: string) => ({ headers: { cookie: `porchlight_session=${auth.startSession(id, "t")}` } });
    try {
      expect((await fetch(`${base}/api/camera-status`)).status).toBe(401);
      const all = (await (await fetch(`${base}/api/camera-status`, as(avery.id))).json()).cameras;
      const by = Object.fromEntries(all.map((c: { id: string }) => [c.id, c]));
      expect(by.back_yard).toMatchObject({ recorded: true, eventsOnly: false, ok: true });
      expect(by.back_yard.newestAge).toBeLessThan(60);
      expect(by.front_porch).toMatchObject({ recorded: true, ok: false });
      expect(by.front_porch.newestAge).toBeGreaterThan(120);
      expect(by.den).toMatchObject({ recorded: true, eventsOnly: true, ok: null, newestAge: null }); // quiet isn't broken
      expect(by.garage).toEqual({ id: "garage", recorded: false, ok: null, newestAge: null });
      const mine = (await (await fetch(`${base}/api/camera-status`, as(jo.id))).json()).cameras.map((c: { id: string }) => c.id);
      expect(mine).toEqual(["back_yard", "den"]);
    } finally {
      server.close();
    }
  });
});
