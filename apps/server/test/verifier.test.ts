import Anthropic from "@anthropic-ai/sdk";
import { describe, expect, it } from "vitest";
import type { CameraConfig } from "../src/config.js";
import type { DescribeInput, DescribeResult, Describer } from "../src/describer.js";
import { prompt } from "../src/describer.js";
import type { Moment } from "../src/moments.js";
import type { MomentSource } from "../src/source.js";
import { type Verdict, VerdictStore } from "../src/verdicts.js";
import { createVerifier, otherKindOf, otherRealKind, MAX_PERSON_CHECKS, statusOf, trackVerdictId } from "../src/verifier.js";
import { memorySource, moment } from "./memory-source.js";

const NOW = 1_800_000_000;
const cam = (over: Partial<CameraConfig>): CameraConfig => ({
  id: "x", name: "X", live: { tile: "x", full: "x" }, indoor: false, describe: false, ...over,
});
const cameras = [
  cam({ id: "front_porch", name: "Front porch", describe: true, note: "the front porch" }),
  cam({ id: "kitchen", name: "Kitchen", indoor: true, describe: true }), // schema refuses this; the verifier must still skip it (rule 7)
];
const CAM: Record<string, string> = { porch_cam: "front_porch", panel_cam: "kitchen" };
const review = (id: string, camera: string, over: Partial<Moment> = {}): Moment =>
  moment({ id, cameraId: CAM[camera] ?? camera, start: NOW - 600, end: NOW - 590, severity: "alert", objects: ["person"], eventIds: [`ev-${id}`], ...over });
const source = (moments: Moment[]) => memorySource(moments);

function describer(answer: (i: DescribeInput) => DescribeResult | Error): Describer & { seen: DescribeInput[] } {
  const seen: DescribeInput[] = [];
  return {
    model: "test-model",
    seen,
    describe: async (i) => {
      seen.push(i);
      const a = answer(i);
      if (a instanceof Error) throw a;
      return a;
    },
  };
}

const ok = (is_real: boolean, actual: DescribeResult["actual"] = is_real ? "person" : "object_or_decoration"): DescribeResult => ({
  is_real, actual, description: " A person walks up the steps. ",
});

describe("verifier", () => {
  it("only asks about describe cameras and finished moments, and stores verdicts", async () => {
    // "b" is ongoing but only 1 s old (no snapshot yet): not eligible yet. Ongoing moments ≥ 3 s old are.
    const f = source([review("a", "porch_cam"), review("b", "porch_cam", { start: NOW - 1, end: null }), review("c", "panel_cam")]);
    const store = new VerdictStore(null);
    const d = describer(() => ok(true));
    const v = createVerifier({ cameras, source: f, describer: d, store, maxPerHour: 10, now: () => NOW, log: () => {} });
    expect(await v.tick()).toBe(1);
    expect(f.asked[0]).toEqual(["front_porch"]);
    expect(d.seen[0]).toMatchObject({ label: "person", cameraNote: "the front porch" });
    expect(store.get("a")).toMatchObject({ status: "verified", checked: "person", description: "A person walks up the steps.", model: "test-model" });
    expect(store.get("b")).toBeUndefined();
    expect(store.get("c")).toBeUndefined();
    expect(await v.tick()).toBe(0); // already decided
  });

  it("never asks Claude about what a camera heard: alarms, glass, barks", async () => {
    const heard = ["smoke_alarm", "glass_break", "dog_bark"].map((o, i) => review(`h${i}`, "porch_cam", { objects: [o] }));
    const store = new VerdictStore(null);
    const d = describer(() => ok(true));
    const v = createVerifier({ cameras, source: source(heard), describer: d, store, maxPerHour: 10, now: () => NOW, log: () => {} });
    expect(await v.tick()).toBe(0);
    expect(d.seen).toEqual([]);
  });

  it("hushes a rejected detection and marks unclear ones unsure", async () => {
    const store = new VerdictStore(null);
    const d = describer((i) => (i.score! > 0.75 ? ok(false) : ok(false, "unclear")));
    const v = createVerifier({ cameras, source: source([review("aa", "porch_cam"), review("b", "porch_cam")]), describer: d, store, maxPerHour: 10, now: () => NOW, log: () => {} });
    await v.tick();
    expect(store.get("aa")?.status).toBe("hushed"); // event "ev-aa" → score 0.81 → rejected
    expect(store.get("b")?.status).toBe("unsure"); // event "ev-b" → score 0.71 → "unclear"
  });

  it("respects the hourly budget", async () => {
    const store = new VerdictStore(null);
    const reviews = ["a", "b", "c", "d"].map((id) => review(id, "porch_cam"));
    const v = createVerifier({ cameras, source: source(reviews), describer: describer(() => ok(true)), store, maxPerHour: 2, now: () => NOW, log: () => {} });
    expect(await v.tick()).toBe(2);
    expect(await v.tick()).toBe(0);
    expect([...store.entries()].filter(([id]) => !id.startsWith("track:"))).toHaveLength(2); // moments (each person's copy is under track:)
  });

  it("retries transient errors up to 3 attempts, then records failed", async () => {
    const store = new VerdictStore(null);
    const transient = new Anthropic.InternalServerError(500, undefined, "boom", new Headers());
    let t = NOW;
    const v = createVerifier({ cameras, source: source([review("a", "porch_cam")]), describer: describer(() => transient), store, maxPerHour: 100, now: () => (t += 1), log: () => {} });
    await v.tick();
    expect(store.get("a")).toMatchObject({ status: "failed", attempts: 1 });
    await v.tick();
    await v.tick();
    expect(store.get("a")).toMatchObject({ status: "failed", attempts: 3 });
    expect(await v.tick()).toBe(0);
  });

  it("does not retry a non-transient error", async () => {
    const store = new VerdictStore(null);
    const v = createVerifier({ cameras, source: source([review("a", "porch_cam")]), describer: describer(() => new Error("bad request")), store, maxPerHour: 100, now: () => NOW, log: () => {} });
    await v.tick();
    expect(store.get("a")).toMatchObject({ status: "failed", attempts: 3, description: "bad request" });
  });
});

describe("order", () => {
  it("checks an alert on a camera that pushes before older moments elsewhere, and sees moments that start meanwhile", async () => {
    // 2026-11-24: one call at a time, oldest first, the whole queue per pass: a porch visitor waited behind back-yard checks
    const cams2 = [{ ...cameras[0], notify: { labels: ["person"] } }, cam({ id: "back_yard", name: "Back yard", describe: true })];
    const ms = [review("old1", "back_yard", { start: NOW - 300 }), review("old2", "back_yard", { start: NOW - 200 })];
    const order: string[] = [];
    const d = describer(() => {
      if (d.seen.length === 1) ms.push(review("porch", "porch_cam", { start: NOW - 5, end: null })); // arrives during the first call
      return ok(true);
    });
    const v = createVerifier({
      cameras: cams2, source: source(ms), describer: d, store: new VerdictStore(null), maxPerHour: 10, now: () => NOW, log: () => {},
      onVerdict: async (m) => void order.push(m.id),
    });
    expect(await v.tick()).toBe(3);
    expect(order).toEqual(["old1", "porch", "old2"]);
  });
});

describe("verifier → notifier hook", () => {
  it("checks an ongoing moment and hands the stored verdict to onVerdict", async () => {
    const store = new VerdictStore(null);
    const seen: string[] = [];
    const v = createVerifier({
      cameras, source: source([review("live", "porch_cam", { start: NOW - 10, end: null })]),
      describer: describer(() => ok(true)), store, maxPerHour: 10, now: () => NOW, log: () => {},
      onVerdict: async (r, cam, verdict) => void seen.push(`${r.id}:${cam.id}:${verdict.status}`),
    });
    expect(await v.tick()).toBe(1);
    expect(seen).toEqual(["live:front_porch:verified"]);
  });
});

describe("re-check", () => {
  it("skips dog moments, then checks once a person walks in, and only once", async () => {
    const store = new VerdictStore(null);
    let m: Moment = { id: "m1", cameraId: "front_porch", cameraName: "Front porch", start: NOW - 60, end: null, severity: "detection",
      reviewed: false, objects: ["dog"], zones: [], title: "Dog", eventIds: ["d"], key: "d" };
    const src: MomentSource = {
      list: async () => [m], get: async () => m, markReviewed: async () => {}, media: async () => null,
      verifyInput: async (x) => ({ key: x.key!, label: x.key === "p" ? "person" : "dog", score: 0.9, frame: Buffer.from(""), closeup: Buffer.from("") }),
    };
    const d = describer((i) => ok(true, i.label === "person" ? "person" : "dog"));
    const v = createVerifier({ cameras, source: src, describer: d, store, maxPerHour: 10, now: () => NOW, log: () => {} });
    expect(await v.tick()).toBe(0); // a dog-only detection: not worth a call
    m = { ...m, severity: "alert", objects: ["person", "dog"], eventIds: ["d", "p"], key: "p" };
    expect(await v.tick()).toBe(1);
    expect(store.get("m1")).toMatchObject({ checked: "person", track: "p" });
    m = { ...m, key: "p2" }; // another person scores higher: no new call
    expect(await v.tick()).toBe(0);
  });

  it("passes a verdict on again, once, when its moment becomes an alert after it was checked", async () => {
    // 2026-10-28: the cleaners' car parked first; Claude verified the person 3.5 s before they reached the porch zone
    const store = new VerdictStore(null);
    let m: Moment = { id: "m2", cameraId: "front_porch", cameraName: "Front porch", start: NOW - 6, end: null, severity: "detection",
      reviewed: false, objects: ["person", "car"], zones: [], title: "Person", eventIds: ["c", "p"], key: "p" };
    const src: MomentSource = {
      list: async () => [m], get: async () => m, markReviewed: async () => {}, media: async () => null,
      verifyInput: async (x) => ({ key: x.key!, label: "person", score: 0.9, frame: Buffer.from(""), closeup: Buffer.from("") }),
    };
    const seen: string[] = [];
    const v = createVerifier({
      cameras, source: src, describer: describer(() => ok(true)), store, maxPerHour: 10, now: () => NOW, log: () => {},
      onVerdict: async (r, _cam, verdict) => void seen.push(`${r.id}:${r.severity}:${verdict.status}`),
    });
    expect(await v.tick()).toBe(1);
    expect(seen).toEqual(["m2:detection:verified"]);
    await v.tick(); // still not an alert: nothing more
    expect(seen).toHaveLength(1);
    m = { ...m, severity: "alert" };
    expect(await v.tick()).toBe(0); // no new Claude call
    expect(seen).toEqual(["m2:detection:verified", "m2:alert:verified"]);
    await v.tick();
    expect(seen).toHaveLength(2); // only once
  });
});

describe("asking early", () => {
  it("asks as soon as waitSeconds allows, and checks again when a hushed key is taken over by another track", async () => {
    // 2026-11-24: the close-up is written once, at confirmation; asking at once only risks a fluke being the first key
    const store = new VerdictStore(null);
    let m: Moment = { id: "e1", cameraId: "front_porch", cameraName: "Front porch", start: NOW - 1, end: null, severity: "alert",
      reviewed: false, objects: ["person"], zones: [], title: "Person", eventIds: ["f"], key: "f" };
    const src: MomentSource = {
      list: async () => [m], get: async () => m, markReviewed: async () => {}, media: async () => null,
      verifyInput: async (x) => ({ key: x.key!, label: "person", score: 0.9, frame: Buffer.from(""), closeup: Buffer.from("") }),
    };
    const d = describer(() => ok(d.seen.at(-1) === undefined || m.key !== "f"));
    const late = createVerifier({ cameras, source: src, describer: d, store, maxPerHour: 10, now: () => NOW, log: () => {} });
    expect(await late.tick()).toBe(0); // default 3 s: too soon
    const v = createVerifier({ cameras, source: src, describer: d, store, maxPerHour: 10, now: () => NOW, log: () => {}, waitSeconds: 0 });
    expect(await v.tick()).toBe(1);
    expect(store.get("e1")).toMatchObject({ status: "hushed", track: "f", checks: 1 }); // the fluke
    expect(await v.tick()).toBe(0);
    m = { ...m, eventIds: ["f", "p"], key: "p" }; // a real person a second later
    expect(await v.tick()).toBe(1);
    expect(store.get("e1")).toMatchObject({ status: "verified", track: "p", checks: 2 });
    m = { ...m, eventIds: ["f", "p", "p2"], key: "p2" }; // verified: no more calls
    expect(await v.tick()).toBe(0);
  });

  it("re-checks a moment at most three times", async () => {
    const store = new VerdictStore(null);
    let m: Moment = { id: "e2", cameraId: "front_porch", cameraName: "Front porch", start: NOW - 10, end: null, severity: "alert",
      reviewed: false, objects: ["person"], zones: [], title: "Person", eventIds: ["k0"], key: "k0" };
    const src: MomentSource = {
      list: async () => [m], get: async () => m, markReviewed: async () => {}, media: async () => null,
      verifyInput: async (x) => ({ key: x.key!, label: "person", score: 0.9, frame: Buffer.from(""), closeup: Buffer.from("") }),
    };
    const v = createVerifier({ cameras, source: src, describer: describer(() => ok(false)), store, maxPerHour: 100, now: () => NOW, log: () => {} });
    let calls = 0;
    for (let i = 1; i <= 6; i++) {
      calls += await v.tick();
      m = { ...m, key: `k${i}`, eventIds: [...m.eventIds, `k${i}`] };
    }
    expect(calls).toBe(3);
  });

  const porchMoment = (over: Partial<Moment> = {}): Moment => ({ id: "m1", cameraId: "front_porch", cameraName: "Front porch", start: NOW - 10, end: null,
    severity: "alert", reviewed: false, objects: ["person"], zones: [], title: "Person", eventIds: ["m1"], key: "m1", ...over });
  const sourceOf = (get: () => Moment, input = true): MomentSource => ({
    list: async () => [get()], get: async () => get(), markReviewed: async () => {}, media: async () => null,
    verifyInput: async (x) => (input ? { key: x.key!, label: "person", score: 0.9, frame: Buffer.from(""), closeup: Buffer.from("") } : null),
  });

  // CORE-6: verdicts.json on a full disk. The push must still go out and Claude must not be asked again every second.
  it("pushes even when the verdict can't be saved, and doesn't ask Claude again", async () => {
    const store = new VerdictStore(null);
    const set = store.set.bind(store);
    store.set = (id, v) => {
      set(id, v); // held in memory (as VerdictStore does before it writes)
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    };
    const d = describer(() => ok(true));
    const pushed: string[] = [];
    const v = createVerifier({ cameras, source: sourceOf(() => porchMoment()), describer: d, store, maxPerHour: 100, now: () => NOW, log: () => {},
      onVerdict: async (m, _c, x) => void pushed.push(`${m.id}:${x.status}`) });
    await v.tick();
    await v.tick();
    expect(pushed).toEqual(["m1:verified"]);
    expect(d.seen).toHaveLength(1);
  });

  // CORE-9: a re-check that fails keeps the earlier verdict instead of writing "failed" over it, and is capped.
  it("a failed re-check keeps the earlier verdict and stops after three tries", async () => {
    const store = new VerdictStore(null);
    let m = porchMoment({ objects: ["person"], key: "a", eventIds: ["a"] });
    let answer: () => DescribeResult | Error = () => ok(false);
    const d = describer(() => answer());
    const v = createVerifier({ cameras, source: sourceOf(() => m), describer: d, store, maxPerHour: 100, now: () => NOW, log: () => {} });
    await v.tick();
    expect(store.get("m1")).toMatchObject({ status: "hushed", track: "a" });
    m = { ...m, key: "b", eventIds: ["a", "b"] };
    answer = () => new Anthropic.InternalServerError(500, undefined, "boom", new Headers());
    for (let i = 0; i < 5; i++) await v.tick();
    expect(d.seen).toHaveLength(1 + 3);
    expect(store.get("m1")).toMatchObject({ status: "hushed", track: "a", description: "A person walks up the steps.", recheckAttempts: 3 });
  });

  // CORE-4: an earlier-seen track lands late and the moment's id changes; its verdict follows (no second call).
  it("moves a verdict to the moment's new id instead of asking Claude again", async () => {
    const store = new VerdictStore(null);
    let m = porchMoment({ id: "late", eventIds: ["late"], key: "late" });
    const d = describer(() => ok(true));
    const v = createVerifier({ cameras, source: sourceOf(() => m), describer: d, store, maxPerHour: 100, now: () => NOW, log: () => {} });
    await v.tick();
    m = { ...m, id: "early", eventIds: ["early", "late"] };
    expect(await v.tick()).toBe(0);
    expect(d.seen).toHaveLength(1);
    expect(store.get("early")).toMatchObject({ status: "verified", track: "late" });
  });

  // CORE-2: no verdict means no push on these cameras, so what couldn't be checked is counted for an alert rule.
  it("counts alerts it couldn't check and moments waiting on a spent budget", async () => {
    const { metrics } = await import("../src/metrics.js");
    const before = metrics.verifierUnchecked.values.get('camera="front_porch",reason="no_snapshot"') ?? 0;
    const store = new VerdictStore(null);
    const v = createVerifier({ cameras, source: sourceOf(() => porchMoment({ id: "n1" }), false), describer: describer(() => ok(true)), store, maxPerHour: 100, now: () => NOW, log: () => {} });
    await v.tick();
    expect(metrics.verifierUnchecked.values.get('camera="front_porch",reason="no_snapshot"')).toBe(before + 1);

    const logs: string[] = [];
    let t = NOW;
    const moments = ["b1", "b2", "b3"].map((id) => porchMoment({ id, eventIds: [id], key: id }));
    const src: MomentSource = { ...sourceOf(() => moments[0]), list: async () => moments };
    const w = createVerifier({ cameras, source: src, describer: describer(() => ok(true)), store: new VerdictStore(null), maxPerHour: 1, now: () => t, log: (x) => logs.push(x) });
    await w.tick();
    expect(metrics.verifierBudgetWaiting.values.get("")).toBe(2);
    for (let i = 0; i < 70; i++) {
      t += 1;
      await w.tick();
    }
    expect(logs.filter((x) => x.includes("hourly budget")).length).toBe(2); // CORE-16: once a minute, not once ever
  });
});

describe("prompt", () => {
  it("says what the camera covers and never lists look-alikes to ignore in the scene", () => {
    const p = prompt({ label: "person", score: 0.8, cameraNote: "the front porch" });
    expect(p).toContain("covering the front porch");
    expect(p).toContain("shows a person (confidence 0.80)");
    expect(p).not.toMatch(/\bbox\b/); // "box" read as a cardboard box: a man carrying a parcel was hushed as a package
    expect(p).toContain("a person carrying a parcel is a person");
    expect(p).not.toMatch(/halloween|ghost|scarecrow|bbq/i);
  });
});

describe("a person the moment's verdict doesn't cover (PR 81 secondary review)", () => {
  // a drive-up visit: the car outscores the person and is the key; Claude checked the car only
  const carVisit = (over: Partial<Moment> = {}): Moment => ({
    id: "m1", cameraId: "front_porch", cameraName: "Front porch", start: NOW - 20, end: null, severity: "alert", reviewed: false,
    objects: ["car", "person"], zones: [], title: "Car", eventIds: ["c", "p"], key: "c",
    alertBy: { car: { track: "c", since: NOW - 20, zones: [] }, person: { track: "p", since: NOW - 3, zones: [] } }, ...over,
  });
  function setup(moments: () => Moment[], maxPerHour = 10) {
    const store = new VerdictStore(null);
    const src: MomentSource = {
      list: async () => moments(), get: async () => null, markReviewed: async () => {}, media: async () => null,
      verifyInput: async (x) => ({ key: x.key!, label: x.key!.startsWith("c") ? "car" : "person", score: 0.9, frame: Buffer.from(""), closeup: Buffer.from("") }),
    };
    const d = describer((i) => ok(true, i.label === "person" ? "person" : "car"));
    const pushed: string[] = [];
    const v = createVerifier({ cameras, source: src, describer: d, store, maxPerHour, now: () => NOW, log: () => {}, onVerdict: async (m) => void pushed.push(m.id) });
    return { store, d, v, pushed };
  }

  it("checks the person under a car's key once, keeps it by track, and pushes nothing for it", async () => {
    const s = setup(() => [carVisit()]);
    expect(await s.v.tick()).toBe(2); // the car (the moment), then the person
    expect(s.d.seen.map((x) => x.label)).toEqual(["car", "person"]);
    expect(s.store.get("m1")).toMatchObject({ checked: "car", track: "c" });
    expect(s.store.get(trackVerdictId("p"))).toMatchObject({ status: "verified", checked: "person", track: "p", extra: true });
    expect(s.pushed).toEqual(["m1"]); // the moment's verdict only
    expect(await s.v.tick()).toBe(0);
  });

  it("a person key's verdict is kept for that track too, and its track isn't checked a second time", async () => {
    const m = carVisit({ objects: ["person", "car"], key: "p" });
    const s = setup(() => [m]);
    expect(await s.v.tick()).toBe(1);
    expect(s.store.get(trackVerdictId("p"))).toMatchObject({ status: "verified", track: "p" });
    expect(s.store.get(trackVerdictId("p"))?.extra).toBeUndefined();
  });

  it("at most MAX_PERSON_CHECKS per moment, none for a moment that ended over a minute ago, out of the same hourly budget", async () => {
    let n = 0;
    let m = carVisit();
    const s = setup(() => [m]);
    s.store.set("m1", { status: "verified", checked: "car", actual: "car", description: "", model: "x", at: NOW, track: "c" });
    for (let i = 0; i < MAX_PERSON_CHECKS + 2; i++) {
      const t = `p${i}`;
      m = { ...m, eventIds: [...m.eventIds, t], alertBy: { ...m.alertBy, person: { track: t, since: NOW - 3, zones: [] } } };
      n += await s.v.tick();
    }
    expect(n).toBe(MAX_PERSON_CHECKS);
    const ended = setup(() => [carVisit({ end: NOW - 61 })]);
    ended.store.set("m1", { status: "verified", checked: "car", actual: "car", description: "", model: "x", at: NOW, track: "c" });
    expect(await ended.v.tick()).toBe(0);
    const tight = setup(() => [carVisit()], 1);
    expect(await tight.v.tick()).toBe(1); // the car; the person waits for budget like any check
    expect(tight.store.get(trackVerdictId("p"))).toBeUndefined();
  });

  // PR 81 fix check, F1: a person who IS the key but whom the moment's check won't look at again
  const verdict = (over: Partial<Verdict>): Verdict => ({ status: "verified", checked: "person", actual: "person", description: "", model: "x", at: NOW, ...over });

  it("a second person who outscores a verified first one gets their own check (the moment's check doesn't re-check after a verified person)", async () => {
    const m = carVisit({ objects: ["person"], key: "p2", eventIds: ["p1", "p2"], alertBy: { person: { track: "p2", since: NOW - 3, zones: [] } } });
    const s = setup(() => [m]);
    s.store.set("m1", verdict({ track: "p1" }));
    expect(await s.v.tick()).toBe(1);
    expect(s.d.seen).toHaveLength(1);
    expect(s.store.get(trackVerdictId("p2"))).toMatchObject({ status: "verified", track: "p2", extra: true });
    expect(s.store.get("m1")).toMatchObject({ track: "p1" }); // the moment's verdict (and its push) untouched
    expect(s.pushed).toEqual([]);
    expect(await s.v.tick()).toBe(0);
  });

  it("a person who takes the key after the moment's checks are used up gets their own check", async () => {
    const m = carVisit({ objects: ["person", "car"], key: "p" });
    const s = setup(() => [m]);
    s.store.set("m1", verdict({ checked: "car", actual: "car", track: "c", checks: 3 }));
    expect(await s.v.tick()).toBe(1);
    expect(s.store.get(trackVerdictId("p"))).toMatchObject({ status: "verified", extra: true });
    // the same after a re-check that failed for good
    const t = setup(() => [m]);
    t.store.set("m1", verdict({ status: "hushed", track: "p0", recheckAttempts: 3 }));
    expect(await t.v.tick()).toBe(1);
    expect(t.store.get(trackVerdictId("p"))).toMatchObject({ extra: true });
  });

  it("a person key the moment's check will look at isn't checked twice (no verdict yet, a retry left, or due a re-check)", async () => {
    const m = carVisit({ objects: ["person", "car"], key: "p" });
    for (const prior of [undefined, verdict({ status: "failed", attempts: 1 }), verdict({ status: "hushed", track: "p0" }), verdict({ checked: "car", actual: "car", track: "c" })]) {
      const s = setup(() => [m]);
      if (prior) s.store.set("m1", prior);
      expect(await s.v.tick()).toBe(1);
      expect(s.d.seen).toHaveLength(1);
      expect(s.store.get("m1")).toMatchObject({ track: "p" }); // the moment's check did it
      expect(s.store.get(trackVerdictId("p"))?.extra).toBeUndefined();
    }
  });

  it("a hush from a person's own check is final for that track (the owner's call: drive-ups like walk-ups): never asked again", async () => {
    const s = setup(() => [carVisit()]);
    s.store.set("m1", verdict({ checked: "car", actual: "car", track: "c" }));
    s.store.set(trackVerdictId("p"), verdict({ status: "hushed", actual: "object_or_decoration", track: "p", extra: true }));
    expect(await s.v.tick()).toBe(0);
    expect(s.store.get(trackVerdictId("p"))?.status).toBe("hushed");
  });

  it("every check is kept by its track too, cars included (a hushed car stays hushed for presence after a person takes the key)", async () => {
    const s = setup(() => [carVisit()]);
    await s.v.tick();
    expect(s.store.get(trackVerdictId("c"))).toMatchObject({ checked: "car", track: "c" });
  });

  it("every person at the door the moment's verdict doesn't cover gets a check, not only the newest (12-08 15:33 ET)", async () => {
    // the moment's verdict is about the key, a person across the street; two more walk up to the door, the older first
    const people = { person: [{ track: "p1", since: NOW - 14, end: null }, { track: "p2", since: NOW - 4, end: null }] };
    const m = carVisit({ objects: ["person"], key: "k", eventIds: ["k", "p1", "p2"], alertBy: { person: { track: "p2", since: NOW - 4, zones: [] } }, alertTracks: people });
    const s = setup(() => [m]);
    s.store.set("m1", verdict({ track: "k" }));
    expect(await s.v.tick()).toBe(2);
    expect(s.store.get(trackVerdictId("p1"))).toMatchObject({ status: "verified", track: "p1", extra: true });
    expect(s.store.get(trackVerdictId("p2"))).toMatchObject({ status: "verified", track: "p2", extra: true });
    expect(s.pushed).toEqual([]);
    expect(await s.v.tick()).toBe(0);
  });

  it("checking every person keeps the limits: MAX_PERSON_CHECKS per moment (open ones first), none for a track gone over a minute, none before waitSeconds", async () => {
    const many = Array.from({ length: 5 }, (_, i) => ({ track: `p${i}`, since: NOW - 30 + i, end: i === 0 ? NOW - 10 : null }));
    const m = carVisit({ objects: ["person"], key: "k", eventIds: ["k", ...many.map((x) => x.track)], alertTracks: { person: many } });
    const s = setup(() => [m]);
    s.store.set("m1", verdict({ track: "k" }));
    expect(await s.v.tick()).toBe(MAX_PERSON_CHECKS);
    expect(["p1", "p2", "p3"].map((t) => s.store.get(trackVerdictId(t))?.extra)).toEqual([true, true, true]); // open ones, oldest first
    expect(s.store.get(trackVerdictId("p0"))).toBeUndefined();
    expect(await s.v.tick()).toBe(0);
    const old = setup(() => [carVisit({ objects: ["person"], key: "k", eventIds: ["k", "g", "n"], alertTracks: { person: [{ track: "g", since: NOW - 200, end: NOW - 61 }, { track: "n", since: NOW - 1, end: null }] } })]);
    old.store.set("m1", verdict({ track: "k" }));
    expect(await old.v.tick()).toBe(0); // g left over a minute ago, n turned up 1 s ago (waitSeconds 3)
    const tight = setup(() => [m], 1);
    tight.store.set("m1", verdict({ track: "k" }));
    expect(await tight.v.tick()).toBe(1); // the hourly budget is shared: one call, the rest wait
  });

  it("an extra check that failed and is retrying keeps its slot: it retries, and the cap of 3 holds", async () => {
    // p1 (left 10 s ago) was asked once and hit a transient error; three newer people are at the door
    const four = [{ track: "p1", since: NOW - 30, end: NOW - 10 }, ...[2, 3, 4].map((i) => ({ track: `p${i}`, since: NOW - 20 + i, end: null }))];
    const m = carVisit({ objects: ["person"], key: "k", eventIds: ["k", ...four.map((x) => x.track)], alertTracks: { person: four } });
    const s = setup(() => [m]);
    s.store.set("m1", verdict({ track: "k" }));
    s.store.set(trackVerdictId("p1"), verdict({ status: "failed", actual: "", attempts: 1, track: "p1", extra: true }));
    expect(await s.v.tick()).toBe(3);
    expect(await s.v.tick()).toBe(0);
    expect(s.store.get(trackVerdictId("p1"))).toMatchObject({ status: "verified", extra: true }); // the retry ran
    expect(["p2", "p3"].map((t) => s.store.get(trackVerdictId(t))?.status)).toEqual(["verified", "verified"]);
    expect(s.store.get(trackVerdictId("p4"))).toBeUndefined(); // 3 extras a moment, retries included
  });

  it("calls in order: a newer moment's own check first, then the person still at the door, then those who left (PR 88 review)", async () => {
    // two people left the porch 20-50 s ago unchecked; a third is at the door now; a newer moment waits for its check
    const people = [{ track: "p1", since: NOW - 80, end: NOW - 50 }, { track: "p2", since: NOW - 60, end: NOW - 20 }, { track: "p3", since: NOW - 4, end: null }];
    const busy = carVisit({ start: NOW - 90, objects: ["person"], key: "k", eventIds: ["k", "p1", "p2", "p3"], alertTracks: { person: people } });
    const newer = carVisit({ id: "m2", start: NOW - 10, objects: ["person"], key: "q", eventIds: ["q"], alertBy: { person: { track: "q", since: NOW - 10, zones: [] } } });
    const s = setup(() => [busy, newer]);
    s.store.set("m1", verdict({ track: "k" }));
    const order: string[] = [];
    const keep = s.store.set.bind(s.store);
    s.store.set = (id: string, v: Verdict, alsoAs?: string) => (order.push(id), keep(id, v, alsoAs));
    expect(await s.v.tick()).toBe(4);
    expect(order).toEqual(["m2", trackVerdictId("p3"), trackVerdictId("p1"), trackVerdictId("p2")]);
  });

  it("a person check waits its turn from when that person turned up, not from its moment's start", async () => {
    const parked = carVisit({ start: NOW - 3000 });
    const fresh = carVisit({ id: "m2", start: NOW - 20, objects: ["person"], key: "q", eventIds: ["q"], alertBy: { person: { track: "q", since: NOW - 20, zones: [] } } });
    const s = setup(() => [parked, fresh]);
    s.store.set("m1", verdict({ checked: "car", actual: "car", track: "c" }));
    await s.v.tick();
    expect(s.d.seen.map((x) => x.label)).toEqual(["person", "person"]);
    expect(s.store.get("m2")).toBeDefined();
    expect(Object.keys(Object.fromEntries(s.store.entries()))).toEqual(["m1", "m2", trackVerdictId("q"), trackVerdictId("p")]);
  });
});

describe("Claude's actual must be the kind of thing checked (2026-12-07 comparison: is_real true, actual dog, for a person)", () => {
  it("a real thing of another kind is hushed, never verified", () => {
    const real = (label: string, actual: DescribeResult["actual"]) => statusOf(label, { is_real: true, actual });
    expect(real("person", "person")).toBe("verified");
    expect(real("person", "dog")).toBe("hushed");
    for (const a of ["cat", "other_animal"] as const) expect(real("person", a)).toBe("hushed");
    expect(real("car", "car")).toBe("verified");
    expect(real("car", "dog")).toBe("hushed");
    expect(real("dog", "dog")).toBe("verified");
    expect(real("dog", "cat")).toBe("hushed");
    expect(real("dog", "person")).toBe("hushed");
    expect(real("cat", "cat")).toBe("verified");
    expect(real("cat", "dog")).toBe("hushed");
    // the detector's "animal" is COCO's other animals: any animal Claude names is one
    for (const a of ["dog", "cat", "other_animal"] as const) expect(real("animal", a)).toBe("verified");
    expect(real("animal", "person")).toBe("hushed");
  });

  it("a vague answer keeps Claude's is_real: a motorcycle on the car label, a person carrying a parcel", () => {
    const real = (label: string, actual: DescribeResult["actual"]) => statusOf(label, { is_real: true, actual });
    expect(real("car", "object_or_decoration")).toBe("verified"); // COCO motorcycle, bus, truck are "car" (detect_core COCO91)
    expect(real("person", "package")).toBe("verified");
    expect(real("person", "object_or_decoration")).toBe("verified");
    expect(otherRealKind("person", "package")).toBe(false);
    expect(otherRealKind("person", undefined)).toBe(false);
    expect(otherRealKind("bird", "bird")).toBe(false); // a label without a row: the same word only
    expect(otherRealKind("bird", "other_animal")).toBe(true);
  });

  it("person and car accept each other, as before the rule (PR 87 review)", () => {
    const real = (label: string, actual: DescribeResult["actual"]) => statusOf(label, { is_real: true, actual });
    expect(real("person", "car")).toBe("verified");
    expect(real("car", "person")).toBe("verified");
    expect(otherKindOf("person", { is_real: true, actual: "car" })).toEqual({});
  });

  it("only a hush for a real thing of another kind is marked otherKind; not real and unclear never are", () => {
    expect(otherKindOf("person", { is_real: true, actual: "dog" })).toEqual({ otherKind: true });
    expect(otherKindOf("person", { is_real: false, actual: "dog" })).toEqual({});
    expect(otherKindOf("person", { is_real: true, actual: "person" })).toEqual({});
    expect(otherKindOf("person", { is_real: true, actual: "unclear" })).toEqual({});
    expect(otherKindOf("person", { is_real: true, actual: "package" })).toEqual({});
  });

  it("not real stays hushed and unclear stays unsure, whatever the kind", () => {
    expect(statusOf("person", { is_real: false, actual: "person" })).toBe("hushed");
    expect(statusOf("person", { is_real: false, actual: "dog" })).toBe("hushed");
    expect(statusOf("person", { is_real: true, actual: "unclear" })).toBe("unsure");
    expect(statusOf("person", { is_real: false, actual: "unclear" })).toBe("unsure");
  });

  it("a person moment Claude calls a real dog is stored hushed with what Claude saw, and handed on hushed", async () => {
    const store = new VerdictStore(null);
    const got: Verdict[] = [];
    const d = describer((i) => (i.score! > 0.75 ? ok(true, "dog") : ok(true, "person")));
    const v = createVerifier({ cameras, source: source([review("aa", "porch_cam"), review("b", "porch_cam")]), describer: d, store, maxPerHour: 10, now: () => NOW, log: () => {}, onVerdict: async (_m, _c, x) => void got.push(x) });
    await v.tick();
    expect(store.get("aa")).toMatchObject({ status: "hushed", checked: "person", actual: "dog", otherKind: true }); // score 0.81 → dog
    expect(store.get("b")).toMatchObject({ status: "verified", checked: "person", actual: "person" });
    expect(store.get("b")?.otherKind).toBeUndefined();
    expect(store.get(trackVerdictId("ev-aa"))).toMatchObject({ status: "hushed", actual: "dog" }); // presence reads this one
    expect(got.map((x) => x.status).sort()).toEqual(["hushed", "verified"]);
  });

  it("a person's own check (under a car's key) that Claude calls a real dog is hushed for that track", async () => {
    const m: Moment = {
      id: "m1", cameraId: "front_porch", cameraName: "Front porch", start: NOW - 20, end: null, severity: "alert", reviewed: false,
      objects: ["car", "person"], zones: [], title: "Car", eventIds: ["c", "p"], key: "c",
      alertBy: { car: { track: "c", since: NOW - 20, zones: [] }, person: { track: "p", since: NOW - 3, zones: [] } },
    };
    const store = new VerdictStore(null);
    const src: MomentSource = {
      list: async () => [m], get: async () => null, markReviewed: async () => {}, media: async () => null,
      verifyInput: async (x) => ({ key: x.key!, label: x.key!.startsWith("c") ? "car" : "person", score: 0.9, frame: Buffer.from(""), closeup: Buffer.from("") }),
    };
    const d = describer((i) => ok(true, i.label === "person" ? "dog" : "car"));
    const v = createVerifier({ cameras, source: src, describer: d, store, maxPerHour: 10, now: () => NOW, log: () => {} });
    expect(await v.tick()).toBe(2);
    expect(store.get("m1")).toMatchObject({ status: "verified", checked: "car" });
    expect(store.get(trackVerdictId("p"))).toMatchObject({ status: "hushed", checked: "person", actual: "dog", extra: true, otherKind: true });
  });

  it("a car Claude answers person and a person it answers car stay verified (as before)", async () => {
    const m: Moment = {
      id: "m1", cameraId: "front_porch", cameraName: "Front porch", start: NOW - 20, end: null, severity: "alert", reviewed: false,
      objects: ["car", "person"], zones: [], title: "Car", eventIds: ["c", "p"], key: "c",
      alertBy: { car: { track: "c", since: NOW - 20, zones: [] }, person: { track: "p", since: NOW - 3, zones: [] } },
    };
    const store = new VerdictStore(null);
    const src: MomentSource = {
      list: async () => [m], get: async () => null, markReviewed: async () => {}, media: async () => null,
      verifyInput: async (x) => ({ key: x.key!, label: x.key!.startsWith("c") ? "car" : "person", score: 0.9, frame: Buffer.from(""), closeup: Buffer.from("") }),
    };
    const d = describer((i) => ok(true, i.label === "person" ? "car" : "person"));
    const v = createVerifier({ cameras, source: src, describer: d, store, maxPerHour: 10, now: () => NOW, log: () => {} });
    expect(await v.tick()).toBe(2);
    expect(store.get("m1")).toMatchObject({ status: "verified", checked: "car", actual: "person" });
    expect(store.get(trackVerdictId("p"))).toMatchObject({ status: "verified", checked: "person", actual: "car" });
  });
});

describe("a model per camera", () => {
  it("asks each camera's own describer and records its model", async () => {
    const yard = cam({ id: "back_yard", name: "Back yard", describe: true });
    const all = [...cameras, yard];
    const store = new VerdictStore(null);
    const big = { ...describer(() => ok(true)), model: "big" };
    const small = { ...describer(() => ok(true)), model: "small" };
    const pick = (c: CameraConfig) => (c.id === "back_yard" ? small : big);
    const v = createVerifier({ cameras: all, source: source([review("a", "porch_cam"), review("y", "back_yard")]), describer: pick, store, maxPerHour: 10, now: () => NOW, log: () => {} });
    expect(await v.tick()).toBe(2);
    expect(store.get("a")?.model).toBe("big");
    expect(store.get("y")?.model).toBe("small");
    expect(big.seen).toHaveLength(1);
    expect(small.seen).toHaveLength(1);
  });
});
