import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { listenLocal } from "./listen.js";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Config } from "../src/config.js";
import { DeletedStore, eraseBacklog, eraseFiles, eraseQueued, eraseRequest, queueErase, withoutDeleted, type EraseRequest } from "../src/deleted.js";
import { EventLog } from "../src/eventlog.js";
import { ReviewedStore } from "../src/reviewed.js";
import { detectorSource } from "../src/source.js";
import { ZoneStore } from "../src/zones.js";

const NOW = 1_792_090_000; // 2026-10-15 18:46:40 UTC

/** A recording segment file for wall-clock second t (UTC folders, 10 s each, as the recorder names them). */
function segment(rec: string, cam: string, t: number) {
  const d = new Date(t * 1000);
  const dir = path.join(rec, cam, d.toISOString().slice(0, 10), String(d.getUTCHours()).padStart(2, "0"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${String(d.getUTCMinutes()).padStart(2, "0")}-${String(d.getUTCSeconds()).padStart(2, "0")}.ts`), "ts");
}
const segmentsOf = (rec: string, cam: string) =>
  existsSync(path.join(rec, cam)) ? readdirSync(path.join(rec, cam), { recursive: true }).filter((f) => String(f).endsWith(".ts")).length : 0;

function fixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "porchlight-del-"));
  const rec = path.join(dir, "rec");
  mkdirSync(path.join(dir, "events"));
  mkdirSync(path.join(dir, "snapshots", "2026-10-15"), { recursive: true });
  const line = (o: object) => appendFileSync(path.join(dir, "events", "2026-10-15.jsonl"), JSON.stringify(o) + "\n");
  const base = { camera: "back_yard", box: [0.1, 0.1, 0.2, 0.3], score: 0.9, zones: [] };
  // the moment to delete: a dog then a person, NOW-300 .. NOW-260
  line({ type: "start", id: "d1", label: "dog", start: NOW - 300, ...base, snapshot: "2026-10-15/d1abcdef.jpg" });
  line({ type: "end", id: "d1", label: "dog", start: NOW - 300, end: NOW - 280, ...base, snapshot: "2026-10-15/d1abcdef.jpg" });
  line({ type: "start", id: "p1", label: "person", start: NOW - 275, ...base, snapshot: "2026-10-15/p1abcdef.jpg" });
  line({ type: "end", id: "p1", label: "person", start: NOW - 275, end: NOW - 260, ...base, snapshot: "2026-10-15/p1abcdef.jpg" });
  // another back-yard moment ten minutes earlier, which must survive
  line({ type: "start", id: "x1", label: "dog", start: NOW - 900, ...base, snapshot: "2026-10-15/x1abcdef.jpg" });
  line({ type: "end", id: "x1", label: "dog", start: NOW - 900, end: NOW - 890, ...base, snapshot: "2026-10-15/x1abcdef.jpg" });
  // still happening in the kitchen
  line({ type: "start", id: "k1", label: "person", start: NOW - 60, ...base, camera: "kitchen" });
  for (const id of ["d1abcdef", "p1abcdef", "x1abcdef"]) for (const s of ["", "-crop", "-thumb"]) writeFileSync(path.join(dir, "snapshots", "2026-10-15", `${id}${s}.jpg`), "jpg");
  for (let t = NOW - 960; t < NOW - 840; t += 10) segment(rec, "back_yard", t); // 12 around x1
  for (let t = NOW - 340; t < NOW - 220; t += 10) segment(rec, "back_yard", t); // 12 around the moment
  const config: Config = {
    port: 0, go2rtcUrl: "http://g.invalid", webDir: "/x", stateDir: dir, recordingsDir: rec, detectDir: dir, soundDir: path.join(dir, "sound"),
    momentGapSeconds: 30,
    claude: { model: "m", maxPerHour: 0 }, ask: { model: "m", days: 7, maxLines: 100, maxPerHour: 0, timeZone: "UTC" },
    cameras: [
      { id: "back_yard", name: "Back yard", live: { tile: "a", full: "a" }, indoor: false, describe: true, alerts: { labels: ["person"] }, onlyInZones: [], record: { stream: "a", days: 5 } },
      { id: "kitchen", name: "Kitchen", live: { tile: "k", full: "k" }, indoor: true, describe: false, alerts: { labels: ["person"] }, onlyInZones: [] },
    ],
  } as Config;
  const roots = { recordingsDir: rec, detectDir: dir, soundDir: path.join(dir, "sound"), cameras: new Set(["back_yard", "kitchen"]) };
  return { dir, rec, config, roots };
}

describe("deleting moments", () => {
  it("admins delete a moment: gone from the list at once, its footage and pictures erased, others untouched", async () => {
    const { dir, rec, config, roots } = fixture();
    const store = new DeletedStore(path.join(dir, "deleted.json"));
    const source = detectorSource({ config, zones: new ZoneStore(null), reviewed: new ReviewedStore(null), now: () => NOW, log: withoutDeleted(new EventLog(dir), store) });
    const { app } = createApp({ config, source, deletes: {
      store,
      erase: (r) => {
        queueErase(dir, r);
        eraseQueued(dir, roots, () => {});
      },
    } });
    const server = await listenLocal(app);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const list = async () => ((await (await fetch(`${base}/api/moments?after=${NOW - 3600}&limit=50`)).json()) as { moments: { id: string }[] }).moments.map((m) => m.id).sort();
    const del = (ids: string[]) => fetch(`${base}/api/moments/delete`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids }) });
    try {
      expect(await list()).toEqual(["d1", "k1", "x1"]);
      const r = await (await del(["d1", "k1", "nope"])).json();
      expect(r.deleted).toEqual(["d1"]);
      expect(r.skipped).toEqual([{ id: "k1", why: "still happening" }, { id: "nope", why: "not found" }]);
      expect(await list()).toEqual(["k1", "x1"]);
      expect((await fetch(`${base}/api/moments/d1`)).status).toBe(404);

      // footage: the window NOW-303 .. NOW-257 in whole 10 s segments (NOW-310 .. NOW-250: 6 of the 12); x1's 12 stay
      expect(segmentsOf(rec, "back_yard")).toBe(24 - 6);
      const pics = readdirSync(path.join(dir, "snapshots", "2026-10-15")).sort();
      expect(pics).toEqual(["x1abcdef-crop.jpg", "x1abcdef-thumb.jpg", "x1abcdef.jpg"]);
      expect(readdirSync(path.join(dir, "erase"))).toEqual([]); // the request was used up
      // kept across a restart
      expect(new DeletedStore(path.join(dir, "deleted.json")).has("p1")).toBe(true);
      expect((await (await del(["x1"])).json()).deleted).toEqual(["x1"]);
      expect(segmentsOf(rec, "back_yard")).toBe(18 - 3); // x1's window NOW-903..-887: the segments at -910, -900, -890
    } finally {
      server.close();
    }
  });
});

describe("glass / bark pictures (porchlight-heard's own folder)", () => {
  it("a deleted glass moment's picture is erased from the heard folder, and only from there", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "porchlight-heard-erase-"));
    const heard = path.join(dir, "heard");
    const sound = path.join(dir, "sound");
    for (const d of [heard, sound, dir]) mkdirSync(path.join(d, "snapshots", "2026-10-15"), { recursive: true });
    for (const d of [heard, sound, dir]) writeFileSync(path.join(d, "snapshots", "2026-10-15", "g1abcdef.jpg"), "x");
    const r = eraseRequest("back_yard", 100, 200, [{ snapshot: "2026-10-15/g1abcdef.jpg", snapDir: path.join(heard, "snapshots") }], sound, heard);
    expect(r.snapshots).toEqual([{ root: "heard", rel: "2026-10-15/g1abcdef.jpg" }]);
    const roots = { recordingsDir: path.join(dir, "rec"), detectDir: dir, soundDir: sound, heardDir: heard, cameras: new Set(["back_yard"]) };
    expect(eraseFiles(r, roots).snapshots).toBe(1);
    expect(existsSync(path.join(heard, "snapshots", "2026-10-15", "g1abcdef.jpg"))).toBe(false);
    expect(existsSync(path.join(sound, "snapshots", "2026-10-15", "g1abcdef.jpg"))).toBe(true);
    expect(existsSync(path.join(dir, "snapshots", "2026-10-15", "g1abcdef.jpg"))).toBe(true);
    expect(() => eraseFiles(r, { ...roots, heardDir: undefined })).toThrow(/bad snapshot/); // no heard folder known: refused
  });

  it("erases the picture of an event on a camera with a 32-character id (names up to 120 characters)", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "porchlight-long-erase-"));
    const heard = path.join(dir, "heard");
    const cam = "garage_side_door_and_back_alleys"; // 32: the longest id the app gives (camerasetup ID)
    const name = `${cam}-glass_break-1792090000-123456`; // 61 characters: the old {6,40} skipped it for 400 days
    mkdirSync(path.join(heard, "snapshots", "2026-10-15"), { recursive: true });
    for (const s of ["", "-thumb"]) writeFileSync(path.join(heard, "snapshots", "2026-10-15", `${name}${s}.jpg`), "x");
    const r = eraseRequest(cam, 100, 200, [{ snapshot: `2026-10-15/${name}.jpg`, snapDir: path.join(heard, "snapshots") }], path.join(dir, "sound"), heard);
    expect(r.snapshots).toEqual([{ root: "heard", rel: `2026-10-15/${name}.jpg` }]);
    expect(eraseFiles(r, { recordingsDir: path.join(dir, "rec"), detectDir: dir, soundDir: path.join(dir, "sound"), heardDir: heard, cameras: new Set([cam]) }).snapshots).toBe(2);
    // still no way out of the folder
    expect(() => eraseFiles({ ...r, snapshots: [{ root: "heard", rel: "2026-10-15/../../x.jpg" }] }, { recordingsDir: dir, detectDir: dir, soundDir: dir, heardDir: heard, cameras: new Set([cam]) })).toThrow(/bad snapshot/);
  });
});

describe("the eraser", () => {
  const req = (over: Partial<EraseRequest> = {}): EraseRequest => ({ camera: "back_yard", from: NOW - 303, to: NOW - 257, snapshots: [], ...over });

  it("refuses anything outside the rules, and sets a bad request aside without retrying it", () => {
    const { dir, rec, roots } = fixture();
    expect(() => eraseFiles(req({ camera: "garage" }), roots)).toThrow(/unknown camera/);
    expect(() => eraseFiles(req({ camera: "../back_yard" }), roots)).toThrow(/unknown camera/);
    expect(() => eraseFiles(req({ from: NOW - 30000, to: NOW }), roots)).toThrow(/bad window/); // more than 6 h
    expect(() => eraseFiles(req({ from: NOW, to: NOW - 10 }), roots)).toThrow(/bad window/);
    expect(() => eraseFiles(req({ snapshots: [{ root: "detect", rel: "../../events/2026-10-15.jsonl" }] }), roots)).toThrow(/bad snapshot/);
    expect(() => eraseFiles(req({ snapshots: [{ root: "detect", rel: "2026-10-15/../../x.jpg" }] }), roots)).toThrow(/bad snapshot/);
    expect(segmentsOf(rec, "back_yard")).toBe(24); // nothing touched

    queueErase(dir, req({ camera: "garage" }));
    queueErase(dir, req());
    const lines: string[] = [];
    expect(eraseQueued(dir, roots, (m) => lines.push(m))).toBe(1);
    expect(lines.some((l) => /refused: unknown camera/.test(l))).toBe(true);
    expect(lines.some((l) => /6 segments, 0 pictures/.test(l))).toBe(true);
    // the watched folder always ends empty (systemd restarts the eraser while it isn't); the bad one is kept aside
    expect(readdirSync(path.join(dir, "erase"))).toEqual([]);
    expect(readdirSync(path.join(dir, "erase-refused"))).toHaveLength(1);
    expect(eraseQueued(dir, roots, () => {})).toBe(0);
    writeFileSync(path.join(dir, "erase", "stray.txt"), "?");
    writeFileSync(path.join(dir, "erase", "junk.json"), "{not json");
    eraseQueued(dir, roots, () => {});
    expect(readdirSync(path.join(dir, "erase"))).toEqual([]);
    expect(readdirSync(path.join(dir, "erase-refused")).sort()).toHaveLength(3);
    // for monitoring: nothing waiting, three refused; a request waiting 20 min shows its age
    expect(eraseBacklog(dir)).toEqual({ oldest: 0, refused: 3 });
    const name = queueErase(dir, req());
    expect(eraseBacklog(dir, Number(name.split("-")[0]) + 20 * 60_000).oldest).toBe(1200);
  });

  it("only admins can delete", async () => {
    const { mkdtempSync: mk } = await import("node:fs");
    const { AuthStore } = await import("../src/auth.js");
    const { dir, config, roots } = fixture();
    const auth = new AuthStore(path.join(mk(path.join(os.tmpdir(), "porchlight-del-auth-")), "auth.json"));
    const viewer = auth.addUser("sam", "Sam", false).user;
    const cookie = `porchlight_session=${auth.startSession(viewer.id, "t")}`;
    const store = new DeletedStore(path.join(dir, "deleted.json"));
    const source = detectorSource({ config, zones: new ZoneStore(null), reviewed: new ReviewedStore(null), now: () => NOW, log: withoutDeleted(new EventLog(dir), store) });
    const cfg = { ...config, auth: { rpId: "x.example", origins: ["https://x.example"], publicUrl: "https://x.example", trustProxy: "loopback" } } as Config;
    const { app } = createApp({ config: cfg, source, auth, deletes: {
      store,
      erase: (r) => eraseFiles(r, roots),
    } });
    const server = await listenLocal(app);
    try {
      const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/moments/delete`, { method: "POST", headers: { "content-type": "application/json", cookie }, body: JSON.stringify({ ids: ["d1"] }) });
      expect(r.status).toBe(403);
      expect(store.size).toBe(0);
    } finally {
      server.close();
    }
  });
});
