import Anthropic from "@anthropic-ai/sdk";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { CameraConfig } from "../src/config.js";
import { createDeliveryChecker, DeliveryStore, type Delivery, type DeliveryJudge } from "../src/deliveries.js";
import type { Moment } from "../src/moments.js";
import { createNotifier, type NotifyPayload } from "../src/notifier.js";
import { dayAt, howLong, OPEN_HOURS, PackageTracker, reminderPrompt, type Package } from "../src/packages.js";
import type { MomentSource } from "../src/source.js";
import { VerdictStore } from "../src/verdicts.js";

const TZ = "America/New_York";
// Friday 2026-11-20, house time (EST = UTC-5)
const at = (hh: number, mm: number, dayOffset = 0) => Date.UTC(2026, 10, 20 + dayOffset, hh + 5, mm) / 1000;
const porch: CameraConfig = {
  id: "front_porch", name: "Front porch", live: { tile: "s", full: "s" }, indoor: false, describe: true,
  note: "the front porch", record: { stream: "porch_cam", days: 5, eventsOnly: false }, deliveries: true,
  alerts: { labels: ["person"] }, onlyInZones: [], notify: { labels: ["person", "package"] },
};
const side: CameraConfig = { ...porch, id: "side_door", name: "Side door" };
const done = (t: number, o: Partial<Delivery>): Delivery => ({
  status: "done", at: t + 25, model: "m", attempts: 1, left: false, taken: false, description: "", camera: "front_porch", end: t, ...o,
});
const moment = (id: string, end: number, over: Partial<Moment> = {}): Moment => ({
  id, cameraId: "front_porch", cameraName: "Front porch", start: end - 60, end, severity: "alert", reviewed: false,
  objects: ["person"], zones: [], title: "Person", eventIds: [`e-${id}`], key: `e-${id}`, ...over,
});

function tracker(entries: Record<string, Delivery>, now: number, dir: string | null = null) {
  const store = new DeliveryStore(dir);
  for (const [k, v] of Object.entries(entries)) store.set(k, v);
  return { store, tr: new PackageTracker(store, dir, "front_porch", () => now) };
}

describe("package tracking", () => {
  it("opens a package on a left check and closes it at the next taken check on that camera", () => {
    const { tr } = tracker(
      {
        box: done(at(13, 0), { left: true, description: "A box by the door." }),
        other: done(at(14, 0), { taken: true, camera: "side_door" }), // another camera: doesn't close it
        took: done(at(16, 0), { taken: true }),
      },
      at(17, 0),
    );
    expect(tr.get("box")).toMatchObject({ camera: "front_porch", since: at(13, 0), until: at(16, 0), takenBy: "took" });
    expect(tr.takenIn("took").map((p) => p.id)).toEqual(["box"]);
    expect(tr.takenIn("other")).toEqual([]);
    expect(tr.satFor("took")).toBe(3 * 3600);
    expect(tr.open("front_porch")).toEqual([]);
    expect(tr.decorate(moment("box", at(13, 0))).package).toEqual({ state: "taken", since: at(13, 0), until: at(16, 0) });
    expect(tr.decorate(moment("took", at(16, 0))).package).toEqual({ state: "taken", since: at(13, 0), until: at(16, 0) });
    expect(tr.decorate(moment("unrelated", at(15, 0))).package).toBeUndefined();
  });

  it("one visit takes every open package; the push says how long the newest one sat", () => {
    const { tr } = tracker(
      { a: done(at(9, 0), { left: true }), b: done(at(12, 0), { left: true }), took: done(at(12, 30), { taken: true }) },
      at(13, 0),
    );
    expect(tr.takenIn("took").map((p) => p.id)).toEqual(["a", "b"]);
    expect(tr.satFor("took")).toBe(30 * 60);
  });

  it(`stops tracking after ${OPEN_HOURS} h: a taken days later doesn't close it, and its moment says nothing`, () => {
    const { tr } = tracker(
      { old: done(at(15, 0), { left: true }), decoration: done(at(15, 0, 3), { taken: true }) },
      at(16, 0, 3),
    );
    expect(tr.get("old")?.until).toBeUndefined();
    expect(tr.satFor("decoration")).toBeUndefined();
    expect(tr.open("front_porch")).toEqual([]);
    expect(tr.decorate(moment("old", at(15, 0))).package).toBeUndefined();
  });

  it("an open one is waiting; a check that wasn't done or found nothing changes nothing", () => {
    const { tr } = tracker(
      {
        box: done(at(13, 0), { left: true }),
        nothing: done(at(14, 0), {}),
        failed: { ...done(at(15, 0), { taken: true }), status: "failed" },
      },
      at(18, 0),
    );
    expect(tr.open("front_porch").map((p) => p.id)).toEqual(["box"]);
    expect(tr.decorate(moment("box", at(13, 0))).package).toEqual({ state: "waiting", since: at(13, 0) });
  });

  it("checks stored before checks named their camera count as the one deliveries camera's, at the check's time", () => {
    const store = new DeliveryStore(null);
    store.set("legacy", { status: "done", at: at(13, 0), model: "m", attempts: 1, left: true, taken: false, description: "" });
    expect(new PackageTracker(store, null, "front_porch", () => at(14, 0)).get("legacy")).toMatchObject({ camera: "front_porch", since: at(13, 0) });
    expect(new PackageTracker(store, null, undefined, () => at(14, 0)).get("legacy")).toBeUndefined(); // two cameras: unknown
  });

  it("survives a restart: worked out again from deliveries.json, the reminder outcome from packages.json", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "porchlight-pkg-"));
    const { tr } = tracker({ box: done(at(13, 0), { left: true }) }, at(21, 5), dir);
    tr.setReminder("box", { day: "2026-11-20", at: at(21, 5), result: "there", attempts: 1, pushed: true });
    const again = new PackageTracker(new DeliveryStore(dir), dir, "front_porch", () => at(21, 10));
    expect(again.get("box")).toMatchObject({ since: at(13, 0), stillThere: true });
    expect(again.reminder("box")).toMatchObject({ result: "there", pushed: true });
    expect(again.decorate(moment("box", at(13, 0))).package?.state).toBe("still_there");
  });

  it("an evening check that found it gone closes it then", () => {
    const { tr } = tracker({ box: done(at(13, 0), { left: true }) }, at(21, 10));
    tr.setReminder("box", { day: "2026-11-20", at: at(21, 5), result: "gone", attempts: 1, pushed: false });
    expect(tr.get("box")).toMatchObject({ until: at(21, 5), takenBy: "confirm" });
    expect(tr.decorate(moment("box", at(13, 0))).package).toEqual({ state: "taken", since: at(13, 0), until: at(21, 5) });
  });

  it("a deleted moment's check is forgotten", () => {
    const { store, tr } = tracker({ box: done(at(13, 0), { left: true }) }, at(14, 0));
    expect(tr.open("front_porch")).toHaveLength(1);
    store.forget("box", at(12, 59));
    expect(tr.open("front_porch")).toEqual([]);
  });

  it("formats", () => {
    expect([howLong(40), howLong(25 * 60), howLong(3 * 3600 + 600), howLong(3 * 86400)]).toEqual(["1 min", "25 min", "3 h", "3 days"]);
    expect(dayAt(at(23, 30), TZ)).toBe("2026-11-20");
    expect(reminderPrompt("the front porch")).toContain("If it is still there, or you can't tell, set taken to false");
  });
});

describe("package reminder", () => {
  function setup(o: {
    entries: Record<string, Delivery>;
    now: number;
    answer?: DeliveryJudge["judge"];
    reminder?: string | null;
    cameras?: CameraConfig[];
    maxPerHour?: number;
    dir?: string;
    frames?: boolean;
  }) {
    const dir = o.dir ?? mkdtempSync(path.join(os.tmpdir(), "porchlight-rem-"));
    const store = new DeliveryStore(dir);
    if (!o.dir) for (const [k, v] of Object.entries(o.entries)) store.set(k, v);
    let t = o.now;
    const tr = new PackageTracker(store, dir, "front_porch", () => t);
    const judged: { before: string; after: string; prompt?: string }[] = [];
    const frames: number[] = [];
    const pushes: { id: string; cam: string; pkgs: Package[] }[] = [];
    const moments = Object.entries(o.entries).map(([id, d]) => moment(id, d.end!));
    const source = {
      list: async () => [],
      get: async (id: string) => moments.find((m) => m.id === id) ?? null,
    } as unknown as MomentSource;
    const checker = createDeliveryChecker({
      cameras: o.cameras ?? [porch], source, verdicts: new VerdictStore(null), store, maxPerHour: o.maxPerHour ?? 30,
      now: () => t, log: () => {},
      judge: {
        model: "test",
        judge: async (i) => {
          judged.push({ before: i.before.toString(), after: i.after.toString(), prompt: i.prompt });
          return (o.answer ?? (async () => ({ left: false, taken: false, description: "A box on the mat." })))(i);
        },
      },
      frameAt: async (_c, ft) => (frames.push(ft), o.frames === false ? null : Buffer.from(`frame@${ft}`)),
      packages: tr,
      reminder: o.reminder === null ? undefined : { at: o.reminder ?? "21:00", timeZone: TZ, onReminder: async (m, cam, pkgs) => void pushes.push({ id: m.id, cam: cam.id, pkgs }) },
    });
    return { checker, tr, store, dir, judged, frames, pushes, setNow: (x: number) => (t = x) };
  }

  const today = { box: done(at(13, 0), { left: true, description: "A box by the door." }) };

  it("is off unless configured: no Claude call, no push", async () => {
    const s = setup({ entries: today, now: at(21, 5), reminder: null });
    expect(await s.checker.tick()).toBe(0);
    expect(s.judged).toEqual([]);
    expect(s.pushes).toEqual([]);
  });

  it("at the set time: one check per open package against its kept after picture, then one push per camera", async () => {
    const s = setup({ entries: { ...today, bag: done(at(17, 0), { left: true }) }, now: at(20, 59) });
    const day = new Date((at(13, 0) - 60) * 1000).toISOString().slice(0, 10);
    mkdirSync(path.join(s.dir, "dataset", day), { recursive: true });
    writeFileSync(path.join(s.dir, "dataset", day, "box-after.jpg"), "kept-after");
    expect(await s.checker.tick()).toBe(0); // 20:59: not yet
    s.setNow(at(21, 0));
    expect(await s.checker.tick()).toBe(2);
    expect(s.judged[0]).toMatchObject({ before: "kept-after", after: `frame@${at(21, 0) - 30}` });
    expect(s.judged[0].prompt).toBe(reminderPrompt("the front porch"));
    expect(s.judged[1].before).toBe(`frame@${at(17, 0) + 10}`); // no kept picture: from the recording
    expect(s.pushes).toHaveLength(1);
    expect(s.pushes[0]).toMatchObject({ id: "bag", cam: "front_porch" });
    expect(s.pushes[0].pkgs.map((p) => p.id)).toEqual(["box", "bag"]);
    expect(s.tr.decorate(moment("box", at(13, 0))).package?.state).toBe("still_there");
    // later passes and a restart: no second call, no second push
    s.setNow(at(21, 30));
    expect(await s.checker.tick()).toBe(0);
    const again = setup({ entries: today, now: at(21, 40), dir: s.dir });
    expect(await again.checker.tick()).toBe(0);
    expect(again.judged).toEqual([]);
    expect(again.pushes).toEqual([]);
  });

  it("a package found gone is closed and not pushed", async () => {
    const s = setup({ entries: today, now: at(21, 1), answer: async () => ({ left: false, taken: true, description: "The porch is empty." }) });
    expect(await s.checker.tick()).toBe(1);
    expect(s.pushes).toEqual([]);
    expect(s.tr.get("box")).toMatchObject({ takenBy: "confirm" });
  });

  it("leaves out packages taken before, left after the time, or left another day, and skips when > 2 h late", async () => {
    const s = setup({
      entries: {
        taken: done(at(10, 0), { left: true }), took: done(at(11, 0), { taken: true }),
        late: done(at(21, 30), { left: true }),
        yesterday: done(at(18, 0, -1), { left: true }),
      },
      now: at(21, 45),
    });
    expect(await s.checker.tick()).toBe(0);
    expect(s.judged).toEqual([]);
    const l = setup({ entries: today, now: at(23, 1) });
    expect(await l.checker.tick()).toBe(0);
    expect(l.judged).toEqual([]);
  });

  it("no call for a camera whose alerts leave packages out", async () => {
    const s = setup({ entries: today, now: at(21, 5), cameras: [{ ...porch, notify: { labels: ["person"] } }] });
    expect(await s.checker.tick()).toBe(0);
    expect(s.judged).toEqual([]);
  });

  it("stays under the hourly Claude budget and finishes on a later pass", async () => {
    const s = setup({ entries: { a: done(at(12, 0), { left: true }), b: done(at(14, 0), { left: true }) }, now: at(21, 5), maxPerHour: 1 });
    expect(await s.checker.tick()).toBe(1);
    expect(s.pushes).toEqual([]); // waits until both are answered
    s.setNow(at(22, 6));
    expect(await s.checker.tick()).toBe(1);
    expect(s.pushes).toHaveLength(1);
    expect(s.pushes[0].pkgs.map((p) => p.id)).toEqual(["a", "b"]);
  });

  it("retries a transient failure, then gives up without a push; no recording = no call", async () => {
    let n = 0;
    const s = setup({
      entries: today, now: at(21, 5),
      answer: async () => {
        n++;
        throw new Anthropic.InternalServerError(500, undefined, "boom", new Headers());
      },
    });
    for (let i = 0; i < 5; i++) await s.checker.tick();
    expect(n).toBe(3);
    expect(s.tr.reminder("box")).toMatchObject({ result: "failed", attempts: 3 });
    expect(s.pushes).toEqual([]);

    const nf = setup({ entries: today, now: at(21, 5), frames: false });
    for (let i = 0; i < 4; i++) await nf.checker.tick();
    expect(nf.judged).toEqual([]);
    expect(nf.pushes).toEqual([]);
  });
});

describe("package pushes", () => {
  const sent: NotifyPayload[] = [];
  const t = at(21, 5);
  const n = createNotifier({ publicUrl: "https://porchlight.example", cooldownSeconds: 30, now: () => t, log: () => {}, channels: [async (b) => void sent.push(b)] });

  it("a pick-up says how long it sat; without an open package, as before", async () => {
    const d = { left: false, taken: true, description: "The box is gone." };
    expect((await n.onDelivery(moment("p1", t - 30), porch, { ...d, sat: 3 * 3600 + 120 }))?.title).toBe("Front porch: Package picked up after 3 h");
    expect((await n.onDelivery(moment("p2", t - 30), side, d))?.title).toBe("Side door: Package picked up");
  });

  it("the reminder: own cooldown key, kind package_reminder, when it was left", async () => {
    const pkg = (id: string, since: number, description = ""): Package => ({ id, camera: "front_porch", since, description });
    const one = await n.onPackageReminder(moment("box", at(13, 0)), porch, [pkg("box", at(13, 0), "A box by the door.")], TZ);
    expect(one).toMatchObject({ title: "Front porch: Package still there", message: "Left at 1:00 PM. A box by the door.", facts: { kind: "package_reminder" }, label: "package" });
    expect(one?.url).toBe("https://porchlight.example/moments/box");
    const two = await n.onPackageReminder(moment("b", at(17, 0)), side, [pkg("a", at(12, 0)), pkg("b", at(17, 30))], TZ);
    expect(two).toMatchObject({ title: "Side door: 2 packages still there", message: "Left at 12:00 PM, 5:30 PM." });
    expect(await n.onPackageReminder(moment("x", at(13, 0)), porch, [pkg("x", at(13, 0))], TZ)).toBeNull(); // cooldown
    expect(await n.onPackageReminder(moment("y", at(13, 0)), { ...porch, id: "c3", notify: { labels: ["person"] } }, [pkg("y", at(13, 0))], TZ)).toBeNull();
  });
});
