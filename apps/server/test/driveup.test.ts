import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { claudeMaySee, type CameraConfig } from "../src/config.js";
import type { DescribeInput, Describer } from "../src/describer.js";
import type { Track } from "../src/grouping.js";
import { createPresence } from "../src/presence.js";
import { ReviewedStore } from "../src/reviewed.js";
import { detectorSource } from "../src/source.js";
import { VerdictStore } from "../src/verdicts.js";
import { createVerifier, trackVerdictId } from "../src/verifier.js";
import { ZoneStore } from "../src/zones.js";
import { camera, testConfig } from "./fixtures.js";

// A drive-up visit end to end (PR 81: a person checked under a car's key). The reference install had none in 8 days
// of live data (pr81 measurement, 2026-12-13), so the path is proven here: the real moment source over detector
// tracks, the app's checkedMoments, the real verifier and verdict store, and the real presence tracker, wired as
// index.ts wires them. Only Claude is faked.

const T0 = 1_796_000_000;
const porch = camera("front_porch", "Front porch", {
  detect: { stream: "porch_cam" }, describe: true, onlyInZones: ["car"], alerts: { labels: ["person", "car"] },
} as Partial<CameraConfig>);

function zones() {
  const z = new ZoneStore(null);
  z.set("front_porch", [
    { id: "front_porch", kind: "zone", name: "Front porch", points: [[0, 0], [1, 0], [1, 1]], labels: ["person"], alert: true, minSize: 0, dwellSeconds: 0, sensitivity: "normal" },
    { id: "zone_1", kind: "zone", name: "Driveway", points: [[0, 0], [1, 0], [1, 1]], labels: ["car"], alert: true, minSize: 0.12, dwellSeconds: 10, sensitivity: "normal" },
  ]);
  return z;
}

function driveUp() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "porchlight-driveup-"));
  for (const id of ["c", "p", "q"]) for (const s of ["", "-crop"]) writeFileSync(path.join(dir, `${id}${s}.jpg`), `${id}${s}`);
  let now = T0;
  const tracks: Track[] = [];
  const config = testConfig({ cameras: [porch], momentGapSeconds: 30, detectDir: dir });
  const z = zones();
  const source = detectorSource({ config, zones: z, reviewed: new ReviewedStore(null), log: { tracks: (a, b) => tracks.filter((t) => t.start >= a && t.start <= b).map((t) => ({ ...t })) }, now: () => now });
  const verdicts = new VerdictStore(null);
  const { checkedMoments } = createApp({ config, source, verdicts });
  const asked: DescribeInput[] = [];
  const claude: Describer = {
    model: "test-model",
    describe: async (i) => (asked.push(i), { is_real: true, actual: i.label === "car" ? "car" : "person", description: `a ${i.label}` }),
  };
  const pushed: string[] = [];
  const logs: string[] = [];
  const verifier = createVerifier({ cameras: [porch], source, describer: claude, store: verdicts, maxPerHour: 120, waitSeconds: 0, now: () => now, log: (m) => logs.push(m), onVerdict: async (m) => void pushed.push(m.id) });
  const presence = createPresence({
    cameras: [porch],
    zones: z,
    tracks: (a, b) => tracks.filter((t) => t.start >= a && t.start <= b).map((t) => ({ ...t })),
    moments: checkedMoments,
    claudeChecks: claudeMaySee,
    trackVerdict: (id) => {
      const v = verdicts.get(trackVerdictId(id));
      return v && v.status !== "failed" ? v.status : undefined;
    },
    holdSeconds: 30,
    verifyTimeoutSeconds: 5,
    now: () => now,
    log: () => {},
  });
  const track = (id: string, over: Partial<Track>): Track => ({ id, camera: "front_porch", label: "person", start: now, end: null, score: 0.8, box: [0.4, 0.4, 0.6, 0.9], zones: [], snapshot: `${id}.jpg`, snapDir: dir, ...over });
  const at = async (t: number) => {
    now = T0 + t;
    await verifier.tick();
    return (await presence.tick())[0];
  };
  return { tracks, track, at, verdicts, asked, pushed, logs };
}

describe("a drive-up visit, end to end", () => {
  it("the car is checked as the moment, the driver under the car's key, and presence turns on at that answer", async () => {
    const s = driveUp();
    // a car pulls into the driveway; it counts once it has stayed the driveway's 10 s
    s.tracks.push(s.track("c", { label: "car", score: 0.95, zones: ["zone_1"] }));
    let st = await s.at(1);
    expect(st.vehicle.on).toBe(false);
    expect(s.asked).toEqual([]); // a car in the driveway for 1 s is no alert yet: nothing to ask
    s.tracks[0].dwelled = ["zone_1"];
    st = await s.at(11);
    expect(s.asked.map((x) => x.label)).toEqual(["car"]); // the moment's check: its key, the car
    expect(st.vehicle).toMatchObject({ on: true, check: "verified" });
    expect(st.person.on).toBe(false);
    expect(s.pushed).toEqual(["c"]); // the moment (id = its first track) handed to the notifier once

    // the driver gets out and crosses the driveway: not at the door yet, so no person and no check
    s.tracks.push(s.track("p", { start: T0 + 14, zones: ["zone_1"] }));
    st = await s.at(15);
    expect(st.person.on).toBe(false);
    expect(st.activity.on).toBe(true);
    expect(s.asked).toHaveLength(1);

    // reaches the porch: an alert track under the car's key (the car still outscores them), checked on its own
    s.tracks[1].zones = ["zone_1", "front_porch"];
    st = await s.at(22);
    expect(s.asked.map((x) => x.label)).toEqual(["car", "person"]);
    expect(s.asked[1].closeup.toString()).toBe("p-crop"); // the driver's own close-up, not the car's
    expect(s.verdicts.get("c")).toMatchObject({ checked: "car", track: "c" }); // the moment's verdict is still the car's
    expect(s.verdicts.get(trackVerdictId("p"))).toMatchObject({ status: "verified", checked: "person", track: "p", extra: true });
    expect(s.logs.some((l) => l.includes("person p (under car key) → verified"))).toBe(true);
    expect(st.person).toMatchObject({ on: true, check: "verified", moment: "c", since: T0 + 22 }); // at the answer, not after 5 s
    expect(s.pushed).toEqual(["c"]); // the person's own check pushes nothing

    // they go in; the car stays parked. The person clears 30 s after the detector writes their end, the car stays on
    s.tracks[1].end = T0 + 30;
    await s.at(36);
    st = await s.at(66);
    expect(st.person).toMatchObject({ on: false });
    expect(st.vehicle).toMatchObject({ on: true, check: "verified" });
    expect(s.asked).toHaveLength(2); // nobody asked twice
  });

  it("two people from the car at the door: each gets their own check, the one who came first too", async () => {
    const s = driveUp();
    s.tracks.push(s.track("c", { label: "car", score: 0.95, zones: ["zone_1"], dwelled: ["zone_1"] }));
    await s.at(1);
    s.tracks.push(s.track("p", { start: T0 + 5, zones: ["zone_1", "front_porch"] }), s.track("q", { start: T0 + 8, zones: ["zone_1", "front_porch"] }));
    const st = await s.at(9);
    expect(s.asked.map((x) => x.closeup.toString())).toEqual(["c-crop", "p-crop", "q-crop"]);
    expect([s.verdicts.get(trackVerdictId("p"))?.extra, s.verdicts.get(trackVerdictId("q"))?.extra]).toEqual([true, true]);
    expect(st.person).toMatchObject({ on: true, check: "verified" });
  });

  it("a driver Claude says isn't a person never turns presence on, timeout or not; the car stays verified", async () => {
    const s = driveUp();
    s.tracks.push(s.track("c", { label: "car", score: 0.95, zones: ["zone_1"], dwelled: ["zone_1"] }));
    await s.at(1);
    s.verdicts.set(trackVerdictId("p"), { status: "hushed", checked: "person", actual: "object_or_decoration", description: "a bin", model: "x", at: T0, track: "p", extra: true });
    s.tracks.push(s.track("p", { start: T0 + 5, zones: ["zone_1", "front_porch"] }));
    for (const t of [6, 12, 20, 40]) {
      const st = await s.at(t);
      expect(st.person.on).toBe(false);
      expect(st.vehicle).toMatchObject({ on: true, check: "verified" });
    }
    expect(s.asked.map((x) => x.label)).toEqual(["car"]); // a hush is final for that track: never asked again
  });
});
