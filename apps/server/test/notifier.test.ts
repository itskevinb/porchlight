import { describe, expect, it } from "vitest";
import type { CameraConfig } from "../src/config.js";
import type { Moment } from "../src/moments.js";
import { createNotifier, type NotifyPayload } from "../src/notifier.js";
import type { Verdict } from "../src/verdicts.js";

const NOW = 1_800_000_000;
const porch: CameraConfig = {
  id: "front_porch", name: "Front porch", live: { tile: "s", full: "s" }, indoor: false, describe: true,
  notify: { labels: ["person", "car"] },
};
const yard: CameraConfig = { ...porch, id: "back_yard", name: "Back yard", notify: undefined };
const review = (over: Partial<Moment> = {}): Moment => ({
  id: "1800000000.1-abc", cameraId: "front_porch", cameraName: "Front porch", start: NOW - 20, end: null, severity: "alert", reviewed: false,
  objects: ["person"], zones: [], title: "Person", eventIds: ["1800000000.2-ev"], ...over,
});
const verdict = (over: Partial<Verdict> = {}): Verdict => ({
  status: "verified", checked: "person", actual: "person", description: "A courier walks up the steps with a box.", model: "m", at: NOW, ...over,
});

function setup(cooldown = 30, extra: Partial<Parameters<typeof createNotifier>[0]> = {}) {
  const sent: { body: NotifyPayload }[] = [];
  let fail: false | Error = false;
  let nobody = false;
  let t = NOW;
  const later: { fn: () => void; ms: number }[] = []; // retries, run by hand (never a real timer)
  const n = createNotifier({
    publicUrl: "http://porchlight.local:8090/", cooldownSeconds: cooldown,
    now: () => t, log: () => {},
    zoneNames: () => ({ steps_2: "Front steps" }),
    schedule: (fn, ms) => void later.push({ fn, ms }),
    channels: [
      async (body) => {
        if (fail) throw fail;
        if (nobody) return 0;
        sent.push({ body });
        return 1;
      },
    ],
    ...extra,
  });
  const runLater = async () => {
    const due = later.splice(0);
    for (const x of due) {
      t += x.ms / 1000;
      x.fn();
    }
    await new Promise((r) => setTimeout(r, 0));
  };
  return {
    n, sent, later, runLater, advance: (s: number) => (t += s),
    failNext: (v: boolean | Error) => (fail = v === true ? new Error("down") : v),
    nobodyWants: (v: boolean) => (nobody = v),
  };
}

describe("notifier", () => {
  it("sends a verified alert with Claude's description, its snapshot and a link to the moment", async () => {
    const { n, sent } = setup();
    const p = await n.onVerdict(review(), porch, verdict());
    expect(sent).toHaveLength(1);
    expect(p).toMatchObject({
      title: "Front porch: Person",
      message: "A courier walks up the steps with a box.",
      image: "http://porchlight.local:8090/api/moments/1800000000.1-abc/snapshot.jpg",
      url: "http://porchlight.local:8090/moments/1800000000.1-abc",
      status: "verified",
    });
  });

  it("errs toward telling the owner when Claude isn't sure", async () => {
    const { n } = setup();
    const p = await n.onVerdict(review(), porch, verdict({ status: "unsure" }));
    expect(p?.message).toBe("Person (Claude wasn't sure)");
  });

  it("never sends hushed or failed checks, detections, unlisted labels, old moments or cameras without notify", async () => {
    const { n, sent } = setup();
    await n.onVerdict(review(), porch, verdict({ status: "hushed" }));
    await n.onVerdict(review(), porch, verdict({ status: "failed" }));
    await n.onVerdict(review({ severity: "detection" }), porch, verdict());
    await n.onVerdict(review(), porch, verdict({ checked: "dog" }));
    await n.onVerdict(review({ start: NOW - 600 }), porch, verdict());
    await n.onVerdict(review({ cameraId: "back_yard" }), yard, verdict());
    expect(sent).toHaveLength(0);
  });

  it("applies a per-camera cooldown, and a failed send doesn't use it up", async () => {
    const { n, sent, advance, failNext } = setup(30);
    failNext(true);
    expect(await n.onVerdict(review(), porch, verdict())).toBeNull();
    failNext(false);
    expect(await n.onVerdict(review({ id: "b" }), porch, verdict())).not.toBeNull();
    advance(10);
    expect(await n.onVerdict(review({ id: "c" }), porch, verdict())).toBeNull(); // within 30 s
    advance(25);
    expect(await n.onVerdict(review({ id: "d", start: NOW + 20 }), porch, verdict())).not.toBeNull();
    expect(sent.map((s) => s.body.moment_id)).toEqual(["b", "d"]);
  });

  // CORE-3: age counts from the track the push is about, not the moment's first track.
  it("pushes a person who arrives late in a long moment", async () => {
    const { n, sent } = setup();
    const long = review({ start: NOW - 600, key: "p", keyStart: NOW - 8 });
    expect(await n.onVerdict(long, porch, verdict({ track: "p" }))).not.toBeNull();
    expect(await n.onDetection({ ...long, id: "l2" }, { ...porch, id: "garage" }, "person")).not.toBeNull();
    // the checked track itself is old: still too old
    expect(await n.onVerdict(review({ id: "o", cameraId: "x", start: NOW - 600, key: "p", keyStart: NOW - 500 }), { ...porch, id: "x" }, verdict({ track: "p" }))).toBeNull();
    expect(sent).toHaveLength(2);
  });

  // CORE-5: a failed push is tried again with backoff while it's still fresh, but not when every device is gone.
  it("retries a failed push a few times, then gives up", async () => {
    const s = setup();
    s.failNext(true);
    expect(await s.n.onVerdict(review(), porch, verdict())).toBeNull();
    expect(s.later.map((x) => x.ms)).toEqual([5000]);
    await s.runLater(); // still down: tried again after 15 s next
    expect(s.later.map((x) => x.ms)).toEqual([15000]);
    s.failNext(false);
    await s.runLater();
    expect(s.sent.map((x) => x.body.moment_id)).toEqual(["1800000000.1-abc"]);
    expect(s.later).toHaveLength(0);

    const g = setup();
    g.failNext(true);
    await g.n.onVerdict(review(), porch, verdict());
    for (let i = 0; i < 5; i++) await g.runLater();
    expect(g.sent).toHaveLength(0);
    expect(g.later).toHaveLength(0); // 3 retries, then nothing more

    const p = setup();
    p.failNext(Object.assign(new Error("every device has unsubscribed"), { permanent: true }));
    await p.n.onVerdict(review(), porch, verdict());
    expect(p.later).toHaveLength(0);
  });

  it("a retry is dropped once the moment is too old, or another push for the camera went out", async () => {
    const s = setup();
    s.failNext(true);
    await s.n.onVerdict(review({ start: NOW - 298 }), porch, verdict());
    s.failNext(false);
    await s.runLater(); // 5 s later it is older than 300 s
    expect(s.sent).toHaveLength(0);

    const c = setup();
    c.failNext(true);
    await c.n.onVerdict(review(), porch, verdict());
    c.failNext(false);
    await c.n.onVerdict(review({ id: "other" }), porch, verdict());
    await c.runLater();
    expect(c.sent.map((x) => x.body.moment_id)).toEqual(["other"]);
  });

  // CORE-17: nobody wanted it (rules, quiet hours): not counted as sent, and the cooldown stays free.
  it("a push nobody wanted isn't counted as sent and doesn't start the cooldown", async () => {
    const { metrics } = await import("../src/metrics.js");
    const s = setup();
    const sentBefore = metrics.notifications.values.get('result="sent"') ?? 0;
    s.nobodyWants(true);
    expect(await s.n.onVerdict(review(), porch, verdict())).toBeNull();
    expect(metrics.notifications.values.get('result="sent"') ?? 0).toBe(sentBefore);
    s.nobodyWants(false);
    expect(await s.n.onVerdict(review({ id: "b" }), porch, verdict())).not.toBeNull();
  });
});

describe("detector alerts (cameras Claude doesn't check)", () => {
  it("sends a plainly labelled alert with the same cooldown and age rules", async () => {
    const { n, sent, advance } = setup();
    const p = await n.onDetection(review({ zones: ["driveway"] }), porch, "person");
    expect(p).toMatchObject({ status: "detected", title: "Front porch: Person", message: "Person in driveway" });
    expect(await n.onDetection(review({ id: "x2" }), porch, "person")).toBeNull(); // cooldown
    advance(31);
    expect(await n.onDetection(review({ id: "x3", start: NOW - 400 }), porch, "person")).toBeNull(); // too old
    expect(await n.onDetection(review({ id: "x4", severity: "detection" }), porch, "person")).toBeNull();
    expect(await n.onDetection(review({ id: "x5" }), porch, "dog")).toBeNull(); // not a notify label
    expect(await n.onDetection(review({ id: "x6" }), yard, "person")).toBeNull(); // camera without alerts
    expect(sent).toHaveLength(1);
  });

  it("glass breaking and barks say they were heard, never a zone", async () => {
    const { n } = setup();
    const cam = { ...porch, notify: { labels: ["glass_break"] } };
    const p = await n.onDetection(review({ objects: ["glass_break"], zones: [] }), cam, "glass_break");
    expect(p).toMatchObject({ status: "detected", label: "glass_break", title: "Front porch: Glass breaking", message: "Glass breaking heard by the camera's microphone" });
  });

  it("names zones as the moment's title does, not by id (CORE-19)", async () => {
    const { n } = setup();
    expect(await n.onDetection(review({ zones: ["steps_2", "side_path"] }), porch, "person")).toMatchObject({ message: "Person in Front steps, side path" });
  });

  it("runs the enrichers in order before a push, once, and sends without one that throws", async () => {
    const calls: string[] = [];
    const { n, sent } = setup(30, {
      cameraOf: (id) => (id === porch.id ? porch : undefined),
      enrich: [
        (_m, cam, p) => (calls.push(cam.id), { ...p, title: p.title.replace("Person", "Sam") }),
        () => {
          throw new Error("broken");
        },
        async (_m, _c, p) => ({ ...p, facts: { ...p.facts, unusual: true } }),
      ],
    });
    await n.onVerdict(review(), porch, verdict());
    expect(sent[0].body).toMatchObject({ title: "Front porch: Sam", facts: { unusual: true } });
    expect(calls).toEqual(["front_porch"]);
  });

  it("sends other alert kinds on their own cooldown key, while still fresh", async () => {
    const { n, sent, advance } = setup(30);
    const m = review();
    const base = { moment_id: m.id, camera: "front_porch", camera_name: "Front porch", label: "person", status: "verified" as const, title: "Front porch: Someone is staying", message: "2 min", facts: { kind: "loiter" as const } };
    expect(await n.send(m, base, { key: "front_porch:loiter", from: NOW - 10, maxAge: 300, note: "loiter" })).toMatchObject({ url: "http://porchlight.local:8090/moments/1800000000.1-abc" });
    expect(await n.onVerdict(review(), porch, verdict())).not.toBeNull(); // the camera's own cooldown is separate
    expect(await n.send(m, base, { key: "front_porch:loiter", from: NOW - 10, maxAge: 300, note: "loiter" })).toBeNull(); // cooldown
    advance(400);
    expect(await n.send(m, base, { key: "front_porch:loiter", from: NOW - 10, maxAge: 300, note: "loiter" })).toBeNull(); // too old
    expect(sent).toHaveLength(2);
  });

  // PR 70 second review: an outage across a car and the person who got out of it
  it("a person's retry that the car's retry got ahead of waits out the cooldown instead of being dropped", async () => {
    const { n, sent, later, advance, failNext } = setup(30, { retryDelays: [5] });
    const visit = review({ objects: ["car", "person"] });
    failNext(true);
    expect(await n.onDetection(visit, { ...porch, describe: false }, "car")).toBeNull(); // retry at +5
    advance(3);
    expect(await n.onDetection(visit, { ...porch, describe: false }, "person")).toBeNull(); // retry at +8
    failNext(false);
    const [car, person] = later.splice(0);
    advance(2);
    car.fn(); // t = NOW + 5: the car goes out
    await new Promise((r) => setTimeout(r, 0));
    advance(3);
    person.fn(); // t = NOW + 8: inside the car's cooldown
    await new Promise((r) => setTimeout(r, 0));
    expect(sent.map((x) => x.body.label)).toEqual(["car"]);
    expect(later.map((x) => x.ms)).toEqual([27_000]); // when the car's cooldown ends
    advance(27);
    later.splice(0)[0].fn();
    await new Promise((r) => setTimeout(r, 0));
    expect(sent.map((x) => x.body.label)).toEqual(["car", "person"]);
  });

  it("a detector push pins its track's picture even when that track is the key now", async () => {
    const { n } = setup();
    const p = await n.onDetection(review({ key: "p1", alertBy: { person: { track: "p1", since: NOW - 5, zones: [] } } }), porch, "person");
    expect(p?.track).toBe("p1");
  });

  it("a pause comes before the cooldown: a moment during a pause is held as paused", async () => {
    let paused = false;
    const { n, advance } = setup(120, { paused: () => paused });
    expect(await n.onDetection(review({ id: "m1" }), porch, "person")).not.toBeNull();
    advance(10);
    paused = true;
    const why: string[] = [];
    await n.onDetection(review({ id: "m2" }), porch, "person", (w) => why.push(w));
    expect(why).toEqual(["paused"]);
  });
});
