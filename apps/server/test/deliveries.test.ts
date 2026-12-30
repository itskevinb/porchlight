import Anthropic from "@anthropic-ai/sdk";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { CameraConfig } from "../src/config.js";
import { createDeliveryChecker, deliveryPrompt, DeliveryStore, type DeliveryJudge } from "../src/deliveries.js";
import type { Moment } from "../src/moments.js";
import { createNotifier, type NotifyPayload } from "../src/notifier.js";
import { PackageTracker } from "../src/packages.js";
import type { MomentSource } from "../src/source.js";
import { VerdictStore } from "../src/verdicts.js";

const NOW = 1_800_000_000;
const porch: CameraConfig = {
  id: "front_porch", name: "Front porch", live: { tile: "s", full: "s" }, indoor: false, describe: true,
  note: "the front porch", record: { stream: "porch_cam", days: 5, eventsOnly: false }, deliveries: true,
  alerts: { labels: ["person"] }, onlyInZones: [], notify: { labels: ["person", "package"] },
};
const yard: CameraConfig = { ...porch, id: "back_yard", name: "Back yard", deliveries: false };
const moment = (over: Partial<Moment> = {}): Moment => ({
  id: "m1", cameraId: "front_porch", cameraName: "Front porch", start: NOW - 120, end: NOW - 60, severity: "alert", reviewed: false,
  objects: ["person"], zones: [], title: "Person", eventIds: ["e1"], key: "e1", ...over,
});

function setup(moments: Moment[], answer: DeliveryJudge["judge"], frames = true, cameras = [porch, yard]) {
  const verdicts = new VerdictStore(null);
  for (const m of moments) verdicts.set(m.id, { status: "verified", checked: "person", actual: "person", description: "", model: "m", at: NOW });
  const dir = mkdtempSync(path.join(os.tmpdir(), "porchlight-deliv-"));
  const store = new DeliveryStore(dir);
  const asked: number[] = [];
  const sent: string[] = [];
  const source = { list: async () => moments } as unknown as MomentSource;
  let now = NOW;
  const checker = createDeliveryChecker({
    cameras, source, verdicts, store, maxPerHour: 10, now: () => now, log: () => {},
    judge: { model: "test", judge: answer },
    frameAt: async (_c, t) => (asked.push(t), frames ? Buffer.from(`jpeg@${t}`) : null),
    onDelivery: async (m, _c, d) => void sent.push(`${m.id}:${d.left}`),
  });
  return { checker, store, verdicts, dir, asked, sent, advance: () => { now += 10; } };
}

describe("delivery checker", () => {
  it("asks the judge for the visit's camera and records that judge's model", async () => {
    const verdicts = new VerdictStore(null);
    verdicts.set("m1", { status: "verified", checked: "person", actual: "person", description: "", model: "m", at: NOW });
    const store = new DeliveryStore(mkdtempSync(path.join(os.tmpdir(), "porchlight-deliv-")));
    const asked: string[] = [];
    const judge = (c: CameraConfig): DeliveryJudge => ({ model: `model-for-${c.id}`, judge: async () => (asked.push(c.id), { left: false, taken: false, description: "" }) });
    const checker = createDeliveryChecker({
      cameras: [porch, yard], source: { list: async () => [moment()] } as unknown as MomentSource, verdicts, store, maxPerHour: 10, now: () => NOW, log: () => {},
      judge, frameAt: async (_c, t) => Buffer.from(`jpeg@${t}`),
    });
    expect(await checker.tick()).toBe(1);
    expect(asked).toEqual(["front_porch"]);
    expect(store.get("m1")).toMatchObject({ status: "done", model: "model-for-front_porch" });
  });

  it("never sends an indoor camera's frames to Claude, even with describe and deliveries set (rule 7)", async () => {
    let calls = 0;
    const s = setup([moment()], async () => (calls++, { left: true, taken: false, description: "" }), true, [{ ...porch, indoor: true }, yard]);
    expect(await s.checker.tick()).toBe(0);
    expect(calls).toBe(0);
    expect(s.asked).toEqual([]);
  });

  it("checks finished real-person porch visits with before/after frames, keeps the pair, and notifies on a package", async () => {
    const s = setup(
      [moment(), moment({ id: "live", end: null }), moment({ id: "recent", end: NOW - 5 }), moment({ id: "dog", objects: ["dog"] }), moment({ id: "yard", cameraId: "back_yard" })],
      async ({ before, after }) => ({ left: before.toString() !== after.toString(), taken: false, description: " A box by the door. " }),
    );
    expect(await s.checker.tick()).toBe(1);
    expect(s.asked).toEqual([NOW - 125, NOW - 50]); // 5 s before arrival, 10 s after leaving
    expect(s.store.get("m1")).toMatchObject({ status: "done", left: true, description: "A box by the door." });
    expect(s.sent).toEqual(["m1:true"]);
    const day = new Date((NOW - 120) * 1000).toISOString().slice(0, 10);
    expect(existsSync(path.join(s.dir, "dataset", day, "m1-before.jpg"))).toBe(true);
    expect(JSON.parse(readFileSync(path.join(s.dir, "dataset", day, "m1.json"), "utf8"))).toMatchObject({ camera: "front_porch", left: true });
    expect(await s.checker.tick()).toBe(0); // done once
  });

  it("skips hushed visits and retries transient errors", async () => {
    let calls = 0;
    const s = setup([moment()], async () => {
      calls++;
      throw new Anthropic.InternalServerError(500, undefined, "boom", new Headers());
    });
    await s.checker.tick();
    expect(s.store.get("m1")).toMatchObject({ status: "failed", attempts: 1 });
    await s.checker.tick();
    await s.checker.tick();
    await s.checker.tick();
    expect(calls).toBe(3);

    const h = setup([moment()], async () => ({ left: true, taken: false, description: "" }));
    h.verdicts.set("m1", { status: "hushed", checked: "person", actual: "object_or_decoration", description: "", model: "m", at: NOW });
    expect(await h.checker.tick()).toBe(0);
  });

  it("stops after three failed frame pairs without judging, notifying or reopening old skips", async () => {
    let calls = 0;
    const s = setup([moment()], async () => (calls++, { left: true, taken: false, description: "" }), false);
    for (let i = 1; i <= 3; i++) {
      expect(await s.checker.tick()).toBe(1);
      expect(s.store.get("m1")).toMatchObject({ status: i < 3 ? "failed" : "no_frames", attempts: i,
        description: "before: extraction failed, after: extraction failed" });
      expect(await s.checker.tick()).toBe(0);
      s.advance();
    }
    expect(await s.checker.tick()).toBe(0);
    s.store.set("m1", { ...s.store.get("m1")!, attempts: 1 }); // legacy no_frames
    expect(await s.checker.tick()).toBe(0);
    expect(calls).toBe(0);
    expect(s.sent).toEqual([]);
  });

  it("rechecks a late segment on a later pass with exactly one judgment and push", async () => {
    const s = setup([moment()], async () => { throw Error("unused"); });
    let now = NOW, judged = 0, sent = 0;
    const checker = createDeliveryChecker({
      cameras: [porch], source: { list: async () => [moment()] } as unknown as MomentSource,
      verdicts: s.verdicts, store: s.store, maxPerHour: 1, now: () => now, log: () => {},
      judge: { model: "test", judge: async ({ before, after }) => {
        judged++;
        expect(before.toString()).toBe(String(NOW - 125));
        expect(after.toString()).toBe(String(NOW - 50));
        return { left: true, taken: false, description: "" };
      } },
      frameAt: async (_cam, t) => t === NOW - 50 && now === NOW ? "missing" : Buffer.from(String(t)),
      onDelivery: async () => { sent++; },
    });
    await checker.tick();
    expect(s.store.get("m1")).toMatchObject({ status: "failed", description: "before: ok, after: segment missing" });
    expect([judged, sent]).toEqual([0, 0]);
    now += 10;
    await checker.tick();
    expect(s.store.get("m1")).toMatchObject({ status: "done", attempts: 2 });
    now += 10;
    expect(await checker.tick()).toBe(0);
    expect([judged, sent]).toEqual([1, 1]);
  });

  it("a frame grab that throws is a failed try, not a pass that stops for 6 h (CORE-15)", async () => {
    let grabs = 0;
    const s = setup([moment(), moment({ id: "m2", start: NOW - 100 })], async () => ({ left: false, taken: false, description: "" }));
    const checker = createDeliveryChecker({
      cameras: [porch], source: { list: async () => [moment(), moment({ id: "m2", start: NOW - 100 })] } as unknown as MomentSource,
      verdicts: s.verdicts, store: s.store, maxPerHour: 100, now: () => NOW, log: () => {},
      judge: { model: "test", judge: async () => ({ left: false, taken: false, description: "" }) },
      frameAt: async (_c, t) => {
        grabs++;
        if (t < NOW - 110) throw new Error("ffmpeg died"); // m1's "before" frame
        return Buffer.from("jpeg");
      },
    });
    s.verdicts.set("m2", { status: "verified", checked: "person", actual: "person", description: "", model: "m", at: NOW });
    expect(await checker.tick()).toBe(2); // m2 behind it is still checked
    expect(s.store.get("m1")).toMatchObject({ status: "failed", attempts: 1 });
    expect(s.store.get("m2")?.status).toBe("done");
    for (let i = 0; i < 5; i++) await checker.tick();
    expect(s.store.get("m1")).toMatchObject({ status: "failed", attempts: 3 }); // then it stops
    const after = grabs;
    await checker.tick();
    expect(grabs).toBe(after);
  });

  it("stores the visit's camera and end, and tells a pick-up how long the package sat (packages.ts)", async () => {
    const ms = [moment({ id: "drop", start: NOW - 4000, end: NOW - 3700 }), moment({ id: "pick", start: NOW - 120, end: NOW - 60 })];
    const s = setup(ms, async () => ({ left: false, taken: false, description: "" })); // for its stores; the checker is below
    const got: { id: string; sat?: number }[] = [];
    const checker = createDeliveryChecker({
      cameras: [porch], source: { list: async () => ms } as unknown as MomentSource, verdicts: s.verdicts, store: s.store, maxPerHour: 10,
      now: () => NOW, log: () => {}, judge: { model: "test", judge: async (i) => (i.before.toString() === `jpeg@${NOW - 4005}` ? { left: true, taken: false, description: "" } : { left: false, taken: true, description: "" }) },
      frameAt: async (_c, t) => Buffer.from(`jpeg@${t}`),
      packages: new PackageTracker(s.store, null, undefined, () => NOW),
      onDelivery: async (m, _c, d) => void got.push({ id: m.id, sat: d.sat }),
    });
    expect(await checker.tick()).toBe(2);
    expect(s.store.get("drop")).toMatchObject({ camera: "front_porch", end: NOW - 3700 });
    expect(got).toEqual([{ id: "drop", sat: undefined }, { id: "pick", sat: 3640 }]);
  });

  it("prompt compares the frames and ignores people and decorations", () => {
    const p = deliveryPrompt("the front porch");
    expect(p).toContain("Image 1 is from just before");
    expect(p).toContain("Ignore people, pets, vehicles, lighting and decorations");
  });
});

describe("delivery push", () => {
  it("sends once per cooldown, only for cameras that notify packages, with the moment's snapshot", async () => {
    const sent: NotifyPayload[] = [];
    let t = NOW;
    const n = createNotifier({
      publicUrl: "https://porchlight.example", cooldownSeconds: 30, now: () => t, log: () => {},
      channels: [async (b) => void sent.push(b)],
    });
    const d = { left: true, taken: false, description: "A brown box on the mat." };
    const p = await n.onDelivery(moment(), porch, d);
    expect(p).toMatchObject({ title: "Front porch: Package delivered", message: "A brown box on the mat.", label: "package" });
    expect(p?.image).toMatch(/^https:\/\/porchlight\.example\/api\/moments\/.+\/snapshot\.jpg$/);
    expect(await n.onDelivery(moment({ id: "m2" }), porch, d)).toBeNull(); // cooldown
    t += 31;
    expect(await n.onDelivery(moment({ id: "m3" }), { ...porch, notify: { labels: ["person"] } }, d)).toBeNull(); // not a package camera
    expect((await n.onDelivery(moment({ id: "m4", end: t - 60 }), porch, { ...d, left: false, taken: true }))?.title).toBe("Front porch: Package picked up");
    expect(await n.onDelivery(moment({ id: "old", end: t - 3600 }), porch, d)).toBeNull(); // hours ago: no push
    expect(sent).toHaveLength(2);
  });
});
