import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { CameraConfig } from "../src/config.js";
import { metrics, render } from "../src/metrics.js";
import { createOffsite, isImportant, objectKey, offsiteCameras, OffsiteStore, partWindow, type Important } from "../src/offsite.js";
import { StarStore } from "../src/stars.js";
import { memorySource, moment } from "./memory-source.js";

const NOW = 1_800_000_000;
const rec = { stream: "s", days: 5, eventsOnly: false };
const cameras = [
  { id: "back_yard", name: "Back yard", indoor: false, record: rec },
  { id: "front_porch", name: "Front porch", indoor: false, record: rec },
  { id: "kitchen", name: "Kitchen", indoor: true, record: { ...rec, eventsOnly: true } },
  { id: "garage", name: "Garage", indoor: false },
] as CameraConfig[];

function setup(
  moments: ReturnType<typeof moment>[],
  o: {
    fail?: () => boolean;
    noRecording?: boolean;
    file?: string;
    cutFail?: (s: number) => boolean;
    hideFail?: (key: string) => boolean;
    onPut?: () => void;
    important?: Important;
    stars?: StarStore;
    starredKeepDays?: number;
  } = {},
) {
  let t = NOW;
  const dir = mkdtempSync(path.join(os.tmpdir(), "porchlight-offsite-"));
  const clipFile = path.join(dir, "clip.mp4");
  writeFileSync(clipFile, "x".repeat(2048));
  const cuts: [string, number, number][] = [];
  const puts: { key: string; meta: Record<string, string> }[] = [];
  const hid: string[] = [];
  const store = new OffsiteStore(o.file ?? path.join(dir, "offsite.json"));
  const off = createOffsite({
    cameras: offsiteCameras(cameras),
    source: memorySource(moments),
    store,
    clip: async (cam, s, e) => {
      cuts.push([cam.id, s, e]);
      if (o.cutFail?.(s)) throw new Error("ffmpeg: killed after 60 s");
      return o.noRecording ? null : clipFile;
    },
    put: async (key, _f, meta) => {
      if (o.fail?.()) throw new Error("S3 503 ServiceUnavailable");
      o.onPut?.();
      puts.push({ key, meta });
    },
    hide: async (key) => {
      if (o.fail?.() || o.hideFail?.(key)) throw new Error("S3 503 ServiceUnavailable");
      hid.push(key);
    },
    prefix: "porchlight/",
    timeZone: "America/New_York",
    keepDays: 30,
    important: o.important,
    stars: o.stars,
    starredKeepDays: o.starredKeepDays,
    now: () => t,
    log: () => {},
  });
  return { off, cuts, puts, hid, store, dir, later: (s: number) => (t += s) };
}

describe("off-site copies", () => {
  it("copies outdoor recorded cameras only", () => {
    expect(offsiteCameras(cameras).map((c) => c.id)).toEqual(["back_yard", "front_porch"]);
    expect(offsiteCameras(cameras, ["front_porch", "kitchen"]).map((c) => c.id)).toEqual(["front_porch"]);
  });

  it("names objects by camera, house date and title", () => {
    // 2027-01-15 03:00 UTC = 22:00 the day before in New York
    expect(objectKey("porchlight/", { cameraId: "front_porch", start: Date.UTC(2027, 0, 15, 3, 0, 5) / 1000, title: "Person in Driveway" }, 0, "America/New_York")).toBe(
      "porchlight/front_porch/2027-01-14/22-00-05-person-in-driveway.mp4",
    );
    expect(objectKey("p/", { cameraId: "c", start: 0, title: "Smoke alarm!" }, 2, "UTC")).toBe("p/c/1970-01-01/00-00-00-smoke-alarm-part3.mp4");
  });

  it("cuts two-minute parts with 10 s around the moment", () => {
    expect(partWindow({ start: 1000, end: 1030 }, 0, 1065)).toEqual({ start: 990, end: 1040, ready: true });
    expect(partWindow({ start: 1000, end: 1030 }, 0, 1064)?.ready).toBe(false);
    expect(partWindow({ start: 1000, end: 1030 }, 1, 2000)).toBeNull();
    expect(partWindow({ start: 1000, end: null }, 0, 1135)).toEqual({ start: 990, end: 1110, ready: true });
    expect(partWindow({ start: 1000, end: null }, 1, 1135)).toEqual({ start: 1110, end: 1230, ready: false });
    expect(partWindow({ start: 1000, end: null }, 15, 99999)).toBeNull();
  });

  it("uploads an ended alert once, and skips detections, indoor cameras and moments still recording", async () => {
    const s = setup([
      moment({ id: "a1", cameraId: "back_yard", start: NOW - 100, end: NOW - 60, severity: "alert", title: "Person" }),
      moment({ id: "d1", cameraId: "back_yard", start: NOW - 100, end: NOW - 60, severity: "detection" }),
      moment({ id: "k1", cameraId: "kitchen", start: NOW - 100, end: NOW - 60, severity: "alert" }),
      moment({ id: "a2", cameraId: "front_porch", start: NOW - 30, end: NOW - 20, severity: "alert" }), // tail not recorded yet
    ]);
    expect(await s.off.tick()).toEqual({ uploaded: 1, pending: 1 });
    expect(s.cuts).toEqual([["back_yard", NOW - 110, NOW - 50]]);
    expect(s.puts[0].meta).toMatchObject({ moment: "a1", camera: "back_yard", title: "Person" });
    expect(s.off.of("a1")).toMatchObject({ parts: 1, done: true, failing: false, until: NOW - 100 + 30 * 86400 });
    expect(s.off.of("k1")).toBeUndefined();
    expect(await s.off.tick()).toEqual({ uploaded: 0, pending: 1 });
    s.later(30);
    expect(await s.off.tick()).toEqual({ uploaded: 1, pending: 0 });
    expect(s.puts).toHaveLength(2);
  });

  it("sends a long visit off-site while it's still going on", async () => {
    const m = moment({ id: "long", cameraId: "front_porch", start: NOW - 120, end: null, severity: "alert", title: "Person" });
    const s = setup([m]);
    expect((await s.off.tick()).uploaded).toBe(0); // first part runs to NOW-10 and is closed at NOW+15
    s.later(15);
    expect((await s.off.tick()).uploaded).toBe(1);
    expect(s.off.of("long")).toMatchObject({ parts: 1, done: false });
    m.end = NOW + 50; // visit ends; part 2 runs to end + 10
    s.later(100);
    expect((await s.off.tick()).uploaded).toBe(1);
    expect(s.cuts[1]).toEqual(["front_porch", NOW - 10, NOW + 60]);
    expect(s.puts[1].key).toMatch(/-person-part2\.mp4$/);
    expect(s.off.of("long")).toMatchObject({ parts: 2, done: true });
  });

  it("backs off after a failed upload, then catches up", async () => {
    let failing = true;
    const s = setup([moment({ id: "a1", cameraId: "back_yard", start: NOW - 100, end: NOW - 60, severity: "alert" })], { fail: () => failing });
    expect(await s.off.tick()).toEqual({ uploaded: 0, pending: 1 });
    expect(s.off.of("a1")).toMatchObject({ parts: 0, failing: true });
    failing = false;
    s.later(30);
    expect((await s.off.tick()).uploaded).toBe(0); // still waiting out the first minute
    s.later(31);
    expect((await s.off.tick()).uploaded).toBe(1);
    expect(s.off.of("a1")).toMatchObject({ parts: 1, failing: false });
  });

  it("marks a stretch with no recording and moves on", async () => {
    const s = setup([moment({ id: "a1", cameraId: "back_yard", start: NOW - 100, end: NOW - 60, severity: "alert" })], { noRecording: true });
    expect(await s.off.tick()).toEqual({ uploaded: 0, pending: 0 });
    expect(s.puts).toHaveLength(0);
    expect(s.off.of("a1")).toBeUndefined();
  });

  it("remembers what went across a restart", async () => {
    const ms = [moment({ id: "a1", cameraId: "back_yard", start: NOW - 100, end: NOW - 60, severity: "alert" })];
    const s = setup(ms);
    await s.off.tick();
    const file = path.join(s.dir, "offsite.json");
    expect(JSON.parse(readFileSync(file, "utf8")).a1.parts).toHaveLength(1);
    const again = setup(ms, { file });
    expect(await again.off.tick()).toEqual({ uploaded: 0, pending: 0 });
    expect(again.puts).toHaveLength(0);
  });

  it("a deleted moment's copy is hidden on the next pass, not after keepDays", async () => {
    const s = setup([moment({ id: "a1", cameraId: "back_yard", start: NOW - 100, end: NOW - 60, severity: "alert", title: "Person" })]);
    await s.off.tick();
    expect(s.puts).toHaveLength(1);
    s.off.forget("a1");
    s.off.forget("never-copied"); // nothing to do
    await s.off.tick();
    expect(s.hid).toEqual([s.puts[0].key]);
    expect(s.off.of("a1")).toBeUndefined();
  });

  it("hides copies after keepDays and then forgets them", async () => {
    let failing = false;
    const ms = [moment({ id: "a1", cameraId: "back_yard", start: NOW - 100, end: NOW - 60, severity: "alert" })];
    const s = setup(ms, { fail: () => failing });
    await s.off.tick();
    const key = s.puts[0].key;
    s.later(29 * 86400);
    await s.off.tick();
    expect(s.hid).toEqual([]);
    failing = true;
    s.later(86400);
    await s.off.tick(); // hide failed: kept, tried again after its backoff
    expect(s.store.get("a1")?.parts[0].hidden).toBeUndefined();
    failing = false;
    await s.off.tick();
    expect(s.hid).toEqual([]); // still waiting out the first minute
    s.later(60);
    await s.off.tick();
    expect(s.hid).toEqual([key]);
    expect(s.off.of("a1")).toBeUndefined();
    await s.off.tick();
    expect(s.hid).toHaveLength(1); // only once
    expect(s.store.get("a1")).toBeUndefined(); // forgotten: nothing left to hide
  });

  // FEAT-9: one hide that always fails used to stop the sweep, so nothing after it was ever hidden
  it("a hide that keeps failing backs off on its own and doesn't hold back the others", async () => {
    const ms = ["a1", "a2"].map((id, i) => moment({ id, cameraId: "back_yard", start: NOW - 300 + i * 150, end: NOW - 260 + i * 150, severity: "alert" }));
    const s = setup(ms, { hideFail: (key) => key === s.puts[0]?.key });
    s.later(60);
    await s.off.tick();
    expect(s.puts).toHaveLength(2);
    s.later(31 * 86400);
    await s.off.tick();
    expect(s.hid).toEqual([s.puts[1].key]);
    expect(s.store.get("a1")?.parts[0]).toMatchObject({ hideFails: 1, hideRetryAt: expect.any(Number) });
    const before = s.store.get("a1")!.parts[0].hideRetryAt!;
    await s.off.tick(); // not tried again during its backoff
    expect(s.store.get("a1")?.parts[0].hideFails).toBe(1);
    s.later(before - (NOW + 60 + 31 * 86400));
    await s.off.tick();
    expect(s.store.get("a1")?.parts[0]).toMatchObject({ hideFails: 2 });
  });

  // FEAT-4: a failed or killed ffmpeg used to count as "nothing recorded" and that part was never copied
  it("retries a part ffmpeg failed to cut, and skips it after four failures so later parts still go", async () => {
    let cutFailing = true;
    const s = setup([moment({ id: "a1", cameraId: "back_yard", start: NOW - 100, end: NOW - 60, severity: "alert" })], { cutFail: () => cutFailing });
    expect(await s.off.tick()).toEqual({ uploaded: 0, pending: 1 });
    expect(s.store.get("a1")).toMatchObject({ parts: [], cutFails: 1, fails: 0 });
    cutFailing = false;
    s.later(60);
    expect(await s.off.tick()).toEqual({ uploaded: 1, pending: 0 });
    expect(s.puts).toHaveLength(1);

    const long = moment({ id: "b1", cameraId: "front_porch", start: NOW, end: NOW + 200, severity: "alert" });
    const t = setup([long], { cutFail: (start) => start === NOW - 10 });
    t.later(400);
    for (const wait of [0, 60, 300, 900]) {
      t.later(wait);
      await t.off.tick();
    }
    expect(t.store.get("b1")?.parts.map((p) => !!p.cutFailed)).toEqual([true, false]);
    expect(t.puts.map((p) => p.key)).toEqual([expect.stringMatching(/-part2\.mp4$/)]);
  });

  // FEAT-10: a moment deleted while its first part uploaded kept that copy for keepDays
  it("hides a first part whose moment was deleted while it uploaded", async () => {
    let off: { forget: (id: string) => void } | undefined;
    const s = setup([moment({ id: "a1", cameraId: "back_yard", start: NOW - 100, end: NOW - 60, severity: "alert" })], { onPut: () => off?.forget("a1") });
    off = s.off;
    await s.off.tick();
    expect(s.store.get("a1")).toMatchObject({ deleted: true, done: true });
    await s.off.tick();
    expect(s.hid).toEqual([s.puts[0].key]);
  });
});

describe("important moments (offsite.important)", () => {
  const starsAt = () => new StarStore(path.join(mkdtempSync(path.join(os.tmpdir(), "porchlight-offsite-stars-")), "stars.json"));
  const all: Important = { alerts: true, people: true, starred: true };

  it("picks alerts, people and starred as configured", () => {
    const none = () => false;
    const alert = { id: "a", severity: "alert" as const, objects: ["car"] };
    const person = { id: "p", severity: "detection" as const, objects: ["dog", "person"] };
    const dog = { id: "d", severity: "detection" as const, objects: ["dog"] };
    const pick = (imp: Important, starred: (id: string) => boolean) => [alert, person, dog].filter((m) => isImportant(m, imp, starred)).map((m) => m.id);
    expect(pick({ alerts: true, people: false, starred: false }, none)).toEqual(["a"]);
    expect(pick({ alerts: false, people: true, starred: false }, none)).toEqual(["p"]);
    expect(pick({ alerts: false, people: false, starred: true }, (id) => id === "d")).toEqual(["d"]);
  });

  it("copies people and starred moments only when turned on, hushed ones too, indoor never", async () => {
    const stars = starsAt();
    const ms = [
      moment({ id: "alert", cameraId: "back_yard", start: NOW - 100, end: NOW - 60, severity: "alert", verdict: { status: "hushed", actual: "shadow", description: "" } }),
      moment({ id: "person", cameraId: "back_yard", start: NOW - 100, end: NOW - 60, severity: "detection", objects: ["person"] }),
      moment({ id: "star", cameraId: "front_porch", start: NOW - 100, end: NOW - 60, severity: "detection", objects: ["cat"] }),
      moment({ id: "kitchen", cameraId: "kitchen", start: NOW - 100, end: NOW - 60, severity: "alert", objects: ["person"] }),
      moment({ id: "dog", cameraId: "back_yard", start: NOW - 100, end: NOW - 60, severity: "detection", objects: ["dog"] }),
    ];
    for (const id of ["star", "kitchen"]) stars.add(id, { by: "u", camera: ms.find((m) => m.id === id)!.cameraId, start: NOW - 100 }, NOW);
    const def = setup(ms, { stars });
    await def.off.tick();
    expect(def.puts.map((p) => p.meta.moment)).toEqual(["alert"]); // today's behaviour: alerts only, the hushed one too
    const on = setup(ms, { stars, important: all });
    await on.off.tick();
    expect(on.puts.map((p) => p.meta.moment).sort()).toEqual(["alert", "person", "star"]);
    expect(on.cuts.some(([cam]) => cam === "kitchen")).toBe(false); // rule 7, starred or not
  });

  it("copies a moment starred after the catch-up day while its camera still has the recording", async () => {
    const stars = starsAt();
    const old = moment({ id: "old", cameraId: "front_porch", start: NOW - 3 * 86400, end: NOW - 3 * 86400 + 30, severity: "detection" });
    const gone = moment({ id: "gone", cameraId: "front_porch", start: NOW - 6 * 86400, end: NOW - 6 * 86400 + 30, severity: "detection" }); // kept 5 days
    for (const m of [old, gone]) stars.add(m.id, { by: "u", camera: m.cameraId, start: m.start }, NOW);
    const s = setup([old, gone], { stars, important: { alerts: true, people: false, starred: true } });
    await s.off.tick();
    expect(s.puts.map((p) => p.meta.moment)).toEqual(["old"]);
    await s.off.tick();
    expect(s.puts).toHaveLength(1); // done: not fetched again
  });

  it("keeps a starred copy for starredKeepDays, and back to keepDays once unstarred", async () => {
    const stars = starsAt();
    const m = moment({ id: "s1", cameraId: "back_yard", start: NOW - 100, end: NOW - 60, severity: "alert" });
    stars.add("s1", { by: "u", camera: "back_yard", start: m.start }, NOW);
    const s = setup([m], { stars, important: all, starredKeepDays: 90 });
    await s.off.tick();
    expect(s.off.of("s1")?.until).toBe(m.start + 90 * 86400);
    expect(s.off.status().recent[0]).toMatchObject({ momentId: "s1", starred: true, keptUntil: m.start + 90 * 86400 });
    s.later(31 * 86400);
    await s.off.tick();
    expect(s.hid).toEqual([]); // starred: kept
    stars.remove("s1", NOW);
    await s.off.tick();
    expect(s.hid).toEqual([s.puts[0].key]); // unstarred: never deleted early, it just ages out by keepDays
  });

  it("status: what is in the bucket, pending, failures in the last hour", async () => {
    let failing = true;
    const s = setup(
      [
        moment({ id: "a1", cameraId: "back_yard", start: NOW - 300, end: NOW - 260, severity: "alert" }),
        moment({ id: "a2", cameraId: "front_porch", start: NOW - 100, end: NOW - 60, severity: "alert" }),
      ],
      { fail: () => failing },
    );
    await s.off.tick();
    let st = s.off.status();
    expect(st).toMatchObject({ enabled: true, pending: 2, lastSuccess: null, failuresLastHour: 2, lastError: "S3 503 ServiceUnavailable", copies: { moments: 0, parts: 0, bytes: 0 } });
    expect(st.recent.map((r) => [r.momentId, r.failing])).toEqual([["a2", true], ["a1", true]]);
    failing = false;
    s.later(61);
    await s.off.tick();
    st = s.off.status();
    expect(st).toMatchObject({ pending: 0, lastSuccess: NOW + 61, lastError: null, failuresLastHour: 2, copies: { moments: 2, parts: 2, bytes: 4096 } });
    s.later(3600);
    expect(s.off.status().failuresLastHour).toBe(0);
  });

  it("reports how long the oldest recorded part has waited (PorchlightOffsiteBehind)", async () => {
    const gauge = () => Number(/^porchlight_offsite_oldest_pending_seconds (\d+)$/m.exec(render())?.[1]);
    let failing = true;
    const s = setup([moment({ id: "a1", cameraId: "back_yard", start: NOW - 100, end: NOW - 60, severity: "alert" })], { fail: () => failing });
    await s.off.tick(); // closed at NOW - 50 + 25: waited 25 s
    expect(gauge()).toBe(25);
    s.later(600);
    await s.off.tick();
    expect(gauge()).toBe(625);
    failing = false;
    s.later(300);
    await s.off.tick();
    expect(gauge()).toBe(0);
    expect(metrics.offsiteEnabled.values.get("")).toBe(1);
  });

  it("sets the last-pass gauge at start, so a first pass that hangs still trips PorchlightOffsiteStuck", () => {
    metrics.offsiteLastPass.set({}, 0);
    setup([]);
    expect(metrics.offsiteLastPass.values.get("")).toBeGreaterThan(0);
  });
});
