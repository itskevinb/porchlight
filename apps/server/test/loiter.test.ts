import { describe, expect, it } from "vitest";
import { parseConfig, type CameraConfig } from "../src/config.js";
import type { Track } from "../src/grouping.js";
import { createLoiter, stretch } from "../src/loiter.js";
import type { Moment } from "../src/moments.js";
import { createNotifier, type NotifyPayload } from "../src/notifier.js";
import type { MomentSource } from "../src/source.js";
import type { Verdict } from "../src/verdicts.js";

const NOW = 1_800_000_000;
const porch = {
  id: "porch", name: "Porch", live: { tile: "p", full: "p" }, indoor: false, describe: true,
  alerts: { labels: ["person"] }, onlyInZones: [], notify: { labels: ["person"] }, loiter: { seconds: 120, labels: ["person"] },
} as unknown as CameraConfig;
const den = { ...porch, id: "den", name: "Den", indoor: true, describe: false, notify: undefined } as CameraConfig;
const shed = { ...porch, id: "shed", name: "Shed", loiter: undefined } as CameraConfig;

const track = (id: string, camera: string, start: number, end: number | null, label = "person"): Track => ({
  id, camera, label, start, end, score: 0.8, box: [0.1, 0.1, 0.3, 0.6], zones: [],
});
const moment = (id: string, camera: string, tracks: Track[]): Moment => ({
  id, cameraId: camera, cameraName: camera, start: Math.min(...tracks.map((t) => t.start)),
  end: tracks.some((t) => t.end === null) ? null : Math.max(...tracks.map((t) => t.end!)),
  severity: "alert", reviewed: false, objects: [...new Set(tracks.map((t) => t.label))], zones: [], title: "Person",
  eventIds: tracks.map((t) => t.id),
});
const verdict = (over: Partial<Verdict> = {}): Verdict => ({
  status: "verified", checked: "person", actual: "person", description: "A courier waits at the door.", model: "m", at: NOW, ...over,
});

function setup(opts: { claude?: boolean; verdicts?: Record<string, Verdict>; cameras?: CameraConfig[] } = {}) {
  let t = NOW;
  const tracks: Track[] = [];
  const moments: Moment[] = [];
  const verdicts = opts.verdicts ?? {};
  const add = (id: string, camera: string, ts: Track[]) => {
    tracks.push(...ts);
    const m = moment(id, camera, ts);
    moments.push(m);
    return m;
  };
  const source = { list: async () => [...moments] } as unknown as MomentSource;
  const loiter = createLoiter({
    cameras: opts.cameras ?? [porch, den, shed],
    trackLog: { tracks: (a, b) => tracks.filter((x) => x.start >= a && x.start <= b) },
    source,
    verdictOf: (m) => verdicts[m.id],
    claudeChecks: (c) => (opts.claude ?? true) && c.describe && !c.indoor,
    now: () => t,
    log: () => {},
  });
  const sent: NotifyPayload[] = [];
  const marked = new Set<string>();
  const notifier = createNotifier({
    publicUrl: "https://porchlight.example.com", cooldownSeconds: 30, now: () => t, log: () => {},
    channels: [async (p) => void sent.push(p)],
    suppress: async (m) => marked.has(m.id),
  });
  return { loiter, add, sent, verdicts, marked, tick: () => loiter.tick(notifier.send), at: (x: number) => (t = x) };
}

describe("stretch", () => {
  it("bridges gaps of up to 30 s between the label's tracks, counts open ones to now, ignores other labels", () => {
    const ts = [track("a", "porch", 0, 50), track("b", "porch", 70, 130), track("c", "porch", 200, null), track("d", "porch", 0, 900, "dog")];
    expect(stretch(ts, ["person"], 260)).toEqual({ seconds: 130, from: 0 });
    expect(stretch(ts, ["person"], 400)).toEqual({ seconds: 200, from: 200 }); // c is still open
    expect(stretch(ts, ["dog"], 400).seconds).toBe(900);
    expect(stretch([], ["person"], 400).seconds).toBe(0);
  });

  it("a track open for hours counts as ended after 2 h (a detector that died mid-track)", () => {
    expect(stretch([track("a", "porch", 0, null)], ["person"], 10 * 3600).seconds).toBe(7200);
  });
});

describe("loiter alerts", () => {
  it("pushes once when a person has been on the porch past the bar, with its own kind and wording", async () => {
    const s = setup({ verdicts: {} });
    await s.tick(); // seed: nothing yet
    s.add("m1", "porch", [track("m1", "porch", NOW - 100, null)]);
    s.verdicts.m1 = verdict();
    expect(await s.tick()).toBe(0); // 100 s: not yet
    s.at(NOW + 25);
    expect(await s.tick()).toBe(1);
    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toMatchObject({
      camera: "porch", label: "person", status: "verified", title: "Porch: Still there",
      message: "Someone has been at the Porch for 2 min", facts: { kind: "loiter" },
    });
    s.at(NOW + 300);
    expect(await s.tick()).toBe(0); // once per moment
  });

  it("never replays a loiter that was already one when the app started", async () => {
    const s = setup({ verdicts: { m1: verdict() } });
    s.add("m1", "porch", [track("m1", "porch", NOW - 200, null)]);
    expect(await s.tick()).toBe(0);
    expect(await s.tick()).toBe(0);
    expect(s.sent).toHaveLength(0);
  });

  it("a person who stood still (tracks the detector split) still adds up; a short visit doesn't", async () => {
    const s = setup({ verdicts: { a: verdict(), b: verdict() } });
    await s.tick();
    s.add("a", "porch", [track("a", "porch", NOW - 140, NOW - 90), track("a2", "porch", NOW - 70, NOW - 10)]);
    s.add("b", "porch", [track("b", "porch", NOW - 300, NOW - 240)]);
    expect(await s.tick()).toBe(1);
    expect(s.sent.map((p) => p.moment_id)).toEqual(["a"]);
  });

  it("on a camera Claude checks: waits for the verdict, never on a hushed moment or one Claude says is a dog", async () => {
    const s = setup();
    await s.tick();
    s.add("skeleton", "porch", [track("skeleton", "porch", NOW - 900, null)]); // the seated decoration
    s.add("waiting", "porch", [track("waiting", "porch", NOW - 130, null)]);
    s.add("pup", "porch", [track("pup", "porch", NOW - 130, null)]);
    s.verdicts.skeleton = verdict({ status: "hushed", actual: "object_or_decoration" });
    s.verdicts.pup = verdict({ actual: "dog" }); // "real" but a dog
    expect(await s.tick()).toBe(0);
    s.verdicts.waiting = verdict({ status: "unsure", actual: "unclear" });
    expect(await s.tick()).toBe(1);
    expect(s.sent.map((p) => [p.moment_id, p.status])).toEqual([["waiting", "unsure"]]);
  });

  it("a moment Claude never checked in time is dropped, not pushed late", async () => {
    const s = setup();
    await s.tick();
    s.add("m", "porch", [track("m", "porch", NOW - 130, null)]);
    expect(await s.tick()).toBe(0);
    s.at(NOW + 400);
    s.verdicts.m = verdict({ status: "failed" });
    expect(await s.tick()).toBe(0);
    s.verdicts.m = verdict();
    expect(await s.tick()).toBe(0); // already given up on
    expect(s.sent).toHaveLength(0);
  });

  it("indoor (no Claude): straight from the detector, marked as such", async () => {
    const s = setup();
    await s.tick();
    s.add("k", "den", [track("k", "den", NOW - 130, null)]);
    expect(await s.tick()).toBe(1);
    expect(s.sent[0]).toMatchObject({ camera: "den", status: "detected", message: "Someone has been at the Den for 2 min" });
  });

  it("without an API key the porch pushes from the detector too (the skeleton would: docs say so)", async () => {
    const s = setup({ claude: false });
    await s.tick();
    s.add("m", "porch", [track("m", "porch", NOW - 130, null)]);
    expect(await s.tick()).toBe(1);
    expect(s.sent[0].status).toBe("detected");
  });

  it("off without a loiter block; pets and parked cars aren't loiterers by default", async () => {
    const s = setup();
    await s.tick();
    s.add("sh", "shed", [track("sh", "shed", NOW - 600, null)]);
    s.add("dog", "den", [track("dog", "den", NOW - 600, null, "dog")]);
    s.add("car", "den", [track("car", "den", NOW - 600, null, "car")]);
    expect(await s.tick()).toBe(0);
    expect(s.sent).toHaveLength(0);
  });

  it("the look-alike check (marked incorrect) still applies through notifier.send", async () => {
    const s = setup();
    await s.tick();
    s.add("m", "den", [track("m", "den", NOW - 130, null)]);
    s.marked.add("m");
    expect(await s.tick()).toBe(0);
    expect(s.sent).toHaveLength(0);
  });

  it("a moment whose id changed (an earlier track written later) isn't pushed twice", async () => {
    const s = setup();
    await s.tick();
    const tr = track("late", "den", NOW - 130, null);
    s.add("late", "den", [tr]);
    expect(await s.tick()).toBe(1);
    s.add("early", "den", [track("early", "den", NOW - 135, NOW - 134), tr]);
    expect(await s.tick()).toBe(0);
  });
});

describe("loiter decorator", () => {
  it("sets Moment.loiter on moments past the bar, not on hushed ones, short ones or cameras without it", () => {
    const s = setup();
    const long = s.add("m", "porch", [track("m", "porch", NOW - 400, NOW - 100)]);
    expect(s.loiter.decorate(long).loiter).toEqual({ seconds: 300 });
    expect(s.loiter.decorate({ ...long, verdict: { status: "hushed", actual: "object_or_decoration", description: "" } }).loiter).toBeUndefined();
    expect(s.loiter.decorate({ ...long, verdict: { status: "verified", actual: "dog", description: "" } }).loiter).toBeUndefined();
    const short = s.add("q", "porch", [track("q", "porch", NOW - 60, NOW - 10)]);
    expect(s.loiter.decorate(short).loiter).toBeUndefined();
    const other = s.add("o", "shed", [track("o", "shed", NOW - 900, NOW - 10)]);
    expect(s.loiter.decorate(other)).toBe(other);
  });
});

describe("loiter config", () => {
  const cam = (loiter?: unknown) => ({ id: "yard", name: "Yard", live: { tile: "y", full: "y" }, ...(loiter ? { loiter } : {}) });
  it("is off when absent, person by default, and refuses a bar under 30 s", () => {
    expect(parseConfig({ cameras: [cam()] }).cameras[0].loiter).toBeUndefined();
    expect(parseConfig({ cameras: [cam({ seconds: 120 })] }).cameras[0].loiter).toEqual({ seconds: 120, labels: ["person"] });
    expect(() => parseConfig({ cameras: [cam({ seconds: 5 })] })).toThrow();
  });
});
