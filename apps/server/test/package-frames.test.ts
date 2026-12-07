import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CameraSchema, type CameraConfig } from "../src/config.js";
import { createDeliveryChecker, DeliveryStore, STAY_MIN_FREE, stayStop, type Delivery } from "../src/deliveries.js";
import { metrics } from "../src/metrics.js";
import { PackageTracker } from "../src/packages.js";
import type { MomentSource } from "../src/source.js";
import { VerdictStore } from "../src/verdicts.js";

// Stay frames (docs/parcels-plan.md, section 7): pictures of a package while it sits on the porch, for training a
// package detector later. Shadow only: no Claude call, no push.

const LEFT = 1_800_000_000; // the visit that left it ended here
const porch: CameraConfig = {
  id: "front_porch", name: "Front porch", live: { tile: "s", full: "s" }, indoor: false, describe: true,
  note: "the front porch", record: { stream: "porch_cam", days: 5, eventsOnly: false }, deliveries: true,
  alerts: { labels: ["person"] }, onlyInZones: [], notify: { labels: ["person", "package"] },
  packageFrames: { everyMinutes: 30, hours: 24, until: "2027-03-07" },
};
const done = (over: Partial<Delivery>): Delivery =>
  ({ status: "done", at: LEFT + 20, model: "m", attempts: 1, camera: "front_porch", end: LEFT, left: true, taken: false, description: "A box.", ...over });

function setup(o: {
  cam?: CameraConfig; dir?: string; frames?: boolean; free?: number | null; busy?: () => boolean;
  list?: () => Promise<unknown[]>; stayFrameAt?: (at: number) => Promise<Buffer | null | "busy">;
} = {}) {
  const dir = o.dir ?? mkdtempSync(path.join(os.tmpdir(), "porchlight-stay-"));
  const store = new DeliveryStore(dir);
  if (!o.dir) store.set("pkg1", done({}));
  if (o.free !== undefined) store.freeBytes = () => o.free!;
  let t = LEFT + 3600;
  const tracker = new PackageTracker(store, null, "front_porch", () => t);
  const asked: number[] = [];
  const logs: string[] = [];
  let judged = 0;
  let pushed = 0;
  const checker = createDeliveryChecker({
    cameras: [o.cam ?? porch], source: { list: o.list ?? (async () => []), get: async () => null } as unknown as MomentSource,
    verdicts: new VerdictStore(null), store, maxPerHour: 10, now: () => t, log: (m) => void logs.push(m), packages: tracker,
    judge: { model: "test", judge: async () => (judged++, { left: false, taken: false, description: "" }) },
    frameAt: async (_c, at) => (asked.push(at), o.frames === false ? null : Buffer.from(`jpeg@${at}`)),
    stayFrameAt: o.stayFrameAt
      ? async (_c, at) => (asked.push(at), o.stayFrameAt!(at))
      : o.busy ? async (_c, at) => (o.busy!() ? "busy" : (asked.push(at), Buffer.from(`jpeg@${at}`))) : undefined,
    onDelivery: async () => void pushed++,
    reminder: { at: "21:00", timeZone: "UTC", onReminder: async () => void pushed++ },
  });
  const stays = () =>
    (existsSync(path.join(dir, "dataset")) ? readdirSync(path.join(dir, "dataset"), { recursive: true }) : []).map(String).filter((f) => f.includes("-stay-")).sort();
  return { dir, store, checker, asked, logs, stays, setNow: (n: number) => (t = n), judged: () => judged, pushed: () => pushed };
}

describe("package pictures while a package sits there", () => {
  it("keeps a frame every everyMinutes once recorded, a few a pass, with no Claude call and no push", async () => {
    const s = setup(); // an hour after it was left: the 30 min slot is due, the 60 min one is under 60 s old
    await s.checker.stayTick();
    expect(s.asked).toEqual([LEFT + 1800]);
    s.setNow(LEFT + 4 * 3600);
    await s.checker.stayTick();
    expect(s.asked).toEqual([LEFT + 1800, LEFT + 3600, LEFT + 5400, LEFT + 7200]); // 3 a pass, oldest first
    await s.checker.stayTick();
    expect(s.asked.length).toBe(7);
    const day = new Date(LEFT * 1000).toISOString().slice(0, 10);
    expect(s.stays()).toContain(path.join(day, `pkg1-stay-${LEFT + 1800}.jpg`));
    expect(s.stays().length).toBe(7);
    expect(s.judged()).toBe(0);
    expect(s.pushed()).toBe(0);
  });

  it("stops after `hours`, and at the visit that took it", async () => {
    const s = setup({ cam: { ...porch, packageFrames: { everyMinutes: 60, hours: 3, until: "2027-03-07" } } });
    s.setNow(LEFT + 10 * 3600);
    for (let i = 0; i < 3; i++) await s.checker.stayTick();
    expect(s.asked).toEqual([LEFT + 3600, LEFT + 7200, LEFT + 10800]);

    const t = setup();
    t.store.set("taker", done({ end: LEFT + 5000, at: LEFT + 5020, left: false, taken: true }));
    t.setNow(LEFT + 10 * 3600);
    for (let i = 0; i < 5; i++) await t.checker.stayTick();
    expect(t.asked).toEqual([LEFT + 1800, LEFT + 3600]); // nothing after it was taken at +5000
  });

  it("is off without packageFrames, and for packages left on or after `until`", async () => {
    const { packageFrames: _, ...plain } = porch;
    const s = setup({ cam: plain });
    s.setNow(LEFT + 6 * 3600);
    await s.checker.stayTick();
    expect(s.asked).toEqual([]);
    const day = new Date(LEFT * 1000).toISOString().slice(0, 10);
    const u = setup({ cam: { ...porch, packageFrames: { everyMinutes: 30, hours: 24, until: day } } });
    u.setNow(LEFT + 6 * 3600);
    await u.checker.stayTick();
    expect(u.asked).toEqual([]);
    const bad = setup({ cam: { ...porch, packageFrames: { everyMinutes: 30, hours: 24, until: "2027-02-30" } } });
    bad.setNow(LEFT + 6 * 3600);
    await bad.checker.stayTick();
    expect(bad.asked).toEqual([]); // not a real date: off, never "never stops"
  });

  it("reads what is done from the folder: a restart neither repeats nor loses a slot", async () => {
    const s = setup();
    s.setNow(LEFT + 2 * 3600);
    await s.checker.stayTick();
    expect(s.asked).toEqual([LEFT + 1800, LEFT + 3600, LEFT + 5400]);
    const again = setup({ dir: s.dir });
    again.setNow(LEFT + 2 * 3600 + 120);
    await again.checker.stayTick();
    expect(again.asked).toEqual([LEFT + 7200]);
  });

  it("leaves slots with no recording, and those over 4 days old, alone", async () => {
    const before = metrics.packageFrames.values.get('result="no_recording"') ?? 0;
    const s = setup({ frames: false });
    s.setNow(LEFT + 3600);
    await s.checker.stayTick();
    await s.checker.stayTick();
    expect(s.asked).toEqual([LEFT + 1800]); // tried once, not every pass
    expect(metrics.packageFrames.values.get('result="no_recording"')).toBe(before + 1);
    expect(s.stays()).toEqual([]);
    const old = setup();
    old.setNow(LEFT + 5 * 86400 + 3600); // the slots of its 24 h are all past the 4-day lookback
    await old.checker.stayTick();
    expect(old.asked).toEqual([]);
  });

  it("takes nothing while the disk is low", async () => {
    const s = setup({ free: STAY_MIN_FREE - 1 });
    s.setNow(LEFT + 3 * 3600);
    await s.checker.stayTick();
    expect(s.asked).toEqual([]);
    const ok = setup({ free: STAY_MIN_FREE + 1 });
    ok.setNow(LEFT + 3 * 3600);
    await ok.checker.stayTick();
    expect(ok.asked.length).toBe(3);
  });

  it("deleting the moment deletes its stay frames", async () => {
    const s = setup();
    s.setNow(LEFT + 2 * 3600);
    await s.checker.stayTick();
    expect(s.stays().length).toBe(3);
    s.store.forget("pkg1", LEFT - 60);
    expect(s.stays()).toEqual([]);
  });

  it("a saved frame is the picture frameAt gave, with no tmp file left", async () => {
    const s = setup();
    await s.checker.stayTick();
    const f = path.join(s.dir, "dataset", new Date(LEFT * 1000).toISOString().slice(0, 10), `pkg1-stay-${LEFT + 1800}.jpg`);
    expect(readFileSync(f, "utf8")).toBe(`jpeg@${LEFT + 1800}`);
    expect(existsSync(`${f}.tmp`)).toBe(false);
  });
});

describe("package pictures never hold anything else up", () => {
  it("the delivery check's pass takes none (they have their own pass)", async () => {
    const s = setup();
    s.setNow(LEFT + 4 * 3600);
    await s.checker.tick();
    expect(s.asked).toEqual([]);
    await s.checker.stayTick();
    expect(s.asked.length).toBe(3);
  });

  it("while something else is cutting, the slot waits for the next pass, untouched", async () => {
    let busy = true;
    const s = setup({ busy: () => busy });
    s.setNow(LEFT + 3600);
    await s.checker.stayTick();
    expect(s.asked).toEqual([]);
    expect(s.stays()).toEqual([]);
    busy = false;
    await s.checker.stayTick();
    expect(s.asked).toEqual([LEFT + 1800]); // not marked as tried: taken once the cutter was free
  });
});

describe("package pictures beside the delivery check (secondary review)", () => {
  afterEach(() => vi.useRealTimers());

  it("waits while a delivery check pass runs, and stops mid-pass when one starts", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const s = setup({ list: async () => (await gate, []) });
    s.setNow(LEFT + 4 * 3600);
    const pass = s.checker.tick(); // a check pass in flight (waiting on the moment list)
    expect(await s.checker.stayTick()).toBe(0);
    expect(s.asked).toEqual([]);
    release();
    await pass;
    await s.checker.stayTick();
    expect(s.asked.length).toBe(3);

    // a check pass that starts while a picture is being cut: the pass ends after that one
    let started!: Promise<number>;
    let release2!: () => void;
    const gate2 = new Promise<void>((r) => (release2 = r));
    const t = setup({ list: async () => (await gate2, []), stayFrameAt: async (at) => ((started ??= t.checker.tick()), Buffer.from(`jpeg@${at}`)) });
    t.setNow(LEFT + 4 * 3600);
    await t.checker.stayTick();
    expect(t.asked.length).toBe(1);
    release2();
    await started;
  });

  it("runs half a period after the check pass, never in the same timer turn", async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    const s = setup({ list: async () => (order.push(`check@${Date.now() % 100_000}`), []), stayFrameAt: async (at) => (order.push(`picture@${Date.now() % 100_000}`), Buffer.from(`jpeg@${at}`)) });
    s.setNow(LEFT + 3600);
    const t0 = Date.now() % 100_000;
    const stop = s.checker.start(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(order).toEqual([`check@${(t0 + 10_000) % 100_000}`]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(order).toEqual([`check@${(t0 + 10_000) % 100_000}`, `picture@${(t0 + 15_000) % 100_000}`]);
    stop();
  });

  it("never writes a picture back for a moment deleted while it was being cut", async () => {
    const s = setup({ stayFrameAt: async (at) => (s.store.forget("pkg1", LEFT - 60), Buffer.from(`jpeg@${at}`)) });
    await s.checker.stayTick();
    expect(s.asked).toEqual([LEFT + 1800]);
    expect(s.stays()).toEqual([]);
  });

  it("a write that fails is not cut again every pass", async () => {
    const before = metrics.packageFrames.values.get('result="failed"') ?? 0;
    const s = setup();
    s.store.saveStay = () => {
      throw new Error("EROFS: read-only file system");
    };
    await s.checker.stayTick();
    await s.checker.stayTick();
    expect(s.asked).toEqual([LEFT + 1800]);
    expect(metrics.packageFrames.values.get('result="failed"')).toBe(before + 1);
    expect(s.logs.some((l) => l.includes("not written"))).toBe(true);
  });

  it("logs once when collecting stops for a low disk, and once when it resumes", async () => {
    let free = STAY_MIN_FREE - 1;
    const s = setup();
    s.store.freeBytes = () => free;
    s.setNow(LEFT + 3 * 3600);
    await s.checker.stayTick();
    await s.checker.stayTick();
    expect(s.logs.filter((l) => l.includes("stopped"))).toHaveLength(1);
    free = STAY_MIN_FREE + 1;
    await s.checker.stayTick();
    await s.checker.stayTick();
    expect(s.logs.filter((l) => l.includes("resumed"))).toHaveLength(1);
  });

  it("a stray file in the dataset folder never makes pruning (and so a stored check) throw", () => {
    const s = setup();
    mkdirSync(path.join(s.dir, "dataset"), { recursive: true });
    writeFileSync(path.join(s.dir, "dataset", "2020-01-01"), "not a folder");
    s.store.keepStayUntil = Date.now() / 1000 + 86400;
    expect(() => s.store.prune(Date.now() / 1000 - 90 * 86400)).not.toThrow();
    // a check stored now prunes on the way: it must stay done
    s.store.set("m2", done({ end: LEFT + 50 }), { before: Buffer.from("b"), after: Buffer.from("a"), camera: "front_porch", start: LEFT });
    expect(s.store.get("m2")?.status).toBe("done");
  });
});

describe("keeping the pictures until they are copied off", () => {
  const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
  it("past the pairs' 90 days, stay frames stay until keepStayUntil; then the whole day goes", async () => {
    const s = setup();
    s.setNow(LEFT + 2 * 3600);
    await s.checker.stayTick();
    const pair = path.join(s.dir, "dataset", day(LEFT));
    const { writeFileSync } = await import("node:fs");
    writeFileSync(path.join(pair, "old-before.jpg"), "x");
    const after90 = LEFT + 91 * 86400;
    s.store.keepStayUntil = after90 + 86400;
    s.store.prune(after90 - 90 * 86400, after90);
    expect(existsSync(path.join(pair, "old-before.jpg"))).toBe(false); // the pair follows its 90 days
    expect(s.stays().length).toBe(3); // the stay frames are kept
    s.store.prune(after90 + 2 * 86400 - 90 * 86400, after90 + 2 * 86400);
    expect(existsSync(pair)).toBe(false);
  });

  it("without keepStayUntil (no packageFrames), stay frames go with their day, as before", async () => {
    const s = setup();
    s.setNow(LEFT + 2 * 3600);
    await s.checker.stayTick();
    s.store.prune(LEFT + 86400, LEFT + 91 * 86400);
    expect(s.stays()).toEqual([]);
  });

  it("until is midnight UTC of that date", () => {
    expect(stayStop("2027-03-07")).toBe(Date.UTC(2027, 2, 7) / 1000);
    expect(stayStop("2027-02-30")).toBeNaN();
  });
});

describe("packageFrames config", () => {
  it("refuses a date that doesn't exist (it would read as off)", () => {
    const cam = { id: "front_porch", name: "Front porch", live: { tile: "s", full: "s" }, describe: true, deliveries: true, record: { stream: "porch_cam", days: 5 } };
    for (const until of ["2027-02-30", "2027-13-01", "2027-04-31"]) expect(CameraSchema.safeParse({ ...cam, packageFrames: { until } }).success, until).toBe(false);
    expect(CameraSchema.safeParse({ ...cam, packageFrames: { until: "2028-02-29" } }).success).toBe(true);
  });

  const base = { id: "front_porch", name: "Front porch", live: { tile: "s", full: "s" }, describe: true, record: { stream: "porch_cam", days: 5 } };
  it("needs deliveries", () => {
    expect(CameraSchema.safeParse({ ...base, packageFrames: { until: "2027-03-07" } }).success).toBe(false);
    const ok = CameraSchema.parse({ ...base, deliveries: true, packageFrames: { until: "2027-03-07" } });
    expect(ok.packageFrames).toEqual({ everyMinutes: 30, hours: 24, until: "2027-03-07" });
  });
});
